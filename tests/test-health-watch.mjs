#!/usr/bin/env node
/**
 * tests/test-health-watch.mjs — superagent 的 health error 条目 -> wca-box anomaly。
 *
 * 覆盖（全部离线，临时数据根）：
 *   - `healthErrors()` 只取 `state === 'error'`（starting/paused/ready 不报）；
 *   - 去抖：同一 entry + detail 指纹要持续超过 `graceMs` 才写 anomaly（30s 抖动不报）；
 *   - 去重：同一指纹只写一次（第二轮不再新增）；恢复（ready）清掉游标且不新增；
 *   - 新指纹（detail 变了）重新计时并重新记录；
 *   - 归因：detail 里的 `worker-<ticketId>` 对到已知工单的 project/thread/ticket；否则合成 ticket；
 *   - orchestratorPlane 把 `health.state.health` 的 error 条目带在 `plane.health` 上，
 *     `scanLiveness` 一轮就把它接进 anomaly（真实工作流：轮询 API -> health -> box）。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listEntries } from '../src/shared/box.js'
import { healthErrors, healthFingerprint, sessionIdsIn, watchHealth } from '../src/spv/liveness/health-watch.js'
import { orchestratorPlane } from '../src/spv/liveness/planes.js'
import { scanLiveness } from '../src/spv/liveness/patrol.js'

const MIN = 60 * 1000
const GRACE = 5 * MIN
const T0 = Date.parse('2026-01-01T00:00:00Z')
const iso = ms => new Date(ms).toISOString()
const WORKER_ERROR = 'AggregateError: Stopping the background work of worker-t1 failed'
const MODELS_ERROR = 'worker-t2: commandcode is over its model budget; retried 3 times, waiting since 2026-01-01T00:00:00.000Z'

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

async function main() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-health-'))
  try {
    // Pure helpers.
    assert.deepEqual(healthErrors(null), {})
    assert.deepEqual(healthErrors({ runtime: { state: 'ready' }, sources: { state: 'starting' } }), {})
    const errors = healthErrors({
      worker: { state: 'error', detail: WORKER_ERROR, at: iso(T0) },
      models: { state: 'error', detail: MODELS_ERROR, at: iso(T0) },
      runtime: { state: 'ready', detail: 'ok' },
    })
    assert.deepEqual(Object.keys(errors).sort(), ['models', 'worker'])
    assert.equal(errors.worker.detail, WORKER_ERROR)
    assert.equal(healthFingerprint('worker', WORKER_ERROR).length, 24)
    assert.notEqual(healthFingerprint('worker', WORKER_ERROR), healthFingerprint('worker', `${WORKER_ERROR} `))
    assert.notEqual(healthFingerprint('worker', WORKER_ERROR), healthFingerprint('models', WORKER_ERROR))
    assert.deepEqual(sessionIdsIn(WORKER_ERROR), ['t1'])
    assert.deepEqual(sessionIdsIn(MODELS_ERROR), ['t2'])
    assert.deepEqual(sessionIdsIn('no session here'), [])
    assert.deepEqual(sessionIdsIn('subspv-alpha failed'), ['alpha'])
    ok('helpers: error filtering, fingerprint by entry+detail, worker/subspv session ids')

    // Debounce + attribution: a worker error is held for the grace window, then recorded once as an
    // anomaly attributed to the known ticket; the next poll dedupes; recovery clears silently.
    const root = join(base, 'debounce')
    const tickets = [{
      id: 't1',
      title: 'Alpha ticket',
      mandate: { basis: { scope: { project: 'tools/alpha', thread: 'ops' } } },
      assignments: [{ id: 'a1', state: 'running' }],
    }]
    const entry = { project: 'tools/alpha', stateDir: join(base, 'state'), queueDir: join(base, 'state', 'spv'), port: 41100 }
    // A 1-minute jitter shorter than the grace never records.
    const health = { worker: { state: 'error', detail: WORKER_ERROR, at: iso(T0) }, runtime: { state: 'ready', detail: 'ok' } }
    const first = await watchHealth({ health, dataRoot: root, tickets, entry, now: iso(T0) })
    assert.equal(first.errors, 1)
    assert.equal(first.recorded, 0)
    assert.equal(first.pending, 1)
    const short = await watchHealth({ health, dataRoot: root, tickets, entry, now: iso(T0 + 30 * 1000) })
    assert.equal(short.recorded, 0, 'a 30s error does not reach the box')
    const recovered = await watchHealth({
      health: { worker: { state: 'ready', detail: 'Worker events are handled' }, runtime: { state: 'ready', detail: 'ok' } },
      dataRoot: root,
      tickets,
      entry,
      now: iso(T0 + 60 * 1000),
    })
    assert.equal(recovered.recorded, 0, 'recovery before the grace window records nothing')
    assert.equal((await listEntries(root, { status: 'all', now: iso(T0 + 2 * MIN) })).entries.length, 0)
    // It returns later and stays for longer than the grace: one anomaly, with the worker's ticket.
    await watchHealth({ health, dataRoot: root, tickets, entry, now: iso(T0 + 2 * MIN) })
    const after = await watchHealth({ health, dataRoot: root, tickets, entry, now: iso(T0 + 2 * MIN + GRACE) })
    assert.equal(after.recorded, 1)
    const entries = (await listEntries(root, { status: 'all', now: iso(T0 + 2 * MIN + GRACE) })).entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].kind, 'anomaly')
    assert.equal(entries[0].source, 'superagent-health')
    assert.equal(entries[0].project, 'tools/alpha')
    assert.equal(entries[0].ticket, 't1', 'the worker session id names the ticket')
    assert.equal(entries[0].thread, 'ops')
    assert.match(entries[0].detail, /AggregateError: Stopping the background work of worker-t1 failed/, 'the raw detail is kept verbatim')
    assert.match(entries[0].title, /superagent 健康异常：worker/)
    const duplicate = await watchHealth({ health, dataRoot: root, tickets, entry, now: iso(T0 + 3 * MIN + GRACE) })
    assert.equal(duplicate.recorded, 0)
    assert.equal(duplicate.duplicates, 1)
    assert.equal((await listEntries(root, { status: 'all', now: iso(T0 + 3 * MIN + GRACE) })).entries.length, 1)
    // Recovery after recording does not spam: the next poll records nothing and clears the cursor slot.
    const ready = await watchHealth({
      health: { worker: { state: 'ready', detail: 'Worker events are handled' } },
      dataRoot: root,
      tickets,
      entry,
      now: iso(T0 + 4 * MIN + GRACE),
    })
    assert.equal(ready.recorded, 0)
    assert.equal(ready.errors, 0)
    const cursor = JSON.parse(await readFile(join(root, 'records', 'health-watch.json'), 'utf8'))
    assert.deepEqual(cursor.entries, {}, 'recovery clears the entry so a future error starts a new episode')
    ok('debounce: below the window nothing is recorded, after it one anomaly attributed to the ticket, dedupe and silent recovery')

    // models errors also count; a new fingerprint starts a new observation (new episode).
    const root2 = join(base, 'models')
    await watchHealth({ health: { models: { state: 'error', detail: MODELS_ERROR, at: iso(T0) } }, dataRoot: root2, tickets, entry, now: iso(T0) })
    const modelsRec = await watchHealth({ health: { models: { state: 'error', detail: MODELS_ERROR, at: iso(T0) } }, dataRoot: root2, tickets, entry, now: iso(T0 + GRACE) })
    assert.equal(modelsRec.recorded, 1)
    const modelsEntry = (await listEntries(root2, { status: 'all', now: iso(T0 + GRACE + MIN) })).entries[0]
    assert.equal(modelsEntry.ticket, 't2', 'models detail names the worker session that holds the ticket')
    assert.equal(modelsEntry.source, 'superagent-health')
    assert.match(modelsEntry.detail, /over its model budget/)
    const changed = 'worker-t2: commandcode is over its model budget; retried 7 times, waiting since 2026-01-01T00:10:00.000Z'
    const newFingerprint = await watchHealth({ health: { models: { state: 'error', detail: changed, at: iso(T0) } }, dataRoot: root2, tickets, entry, now: iso(T0 + GRACE + 2 * MIN) })
    assert.equal(newFingerprint.recorded, 0, 'a changed detail starts the new episode at zero, not at the old firstSeenAt')
    assert.equal(newFingerprint.pending, 1)
    const newEpisode = await watchHealth({ health: { models: { state: 'error', detail: changed, at: iso(T0) } }, dataRoot: root2, tickets, entry, now: iso(T0 + 2 * GRACE + 2 * MIN) })
    assert.equal(newEpisode.recorded, 1)
    ok('models error: recorded with the session attribution; a changed detail is a new episode with its own grace window')

    // A subspv session id (`subspv-<slug>`) is matched the same way as worker sessions: the known
    // ticket whose deployment slug owns it supplies project/thread/ticket; an unknown one falls back
    // to the deployment project + synthetic ticket (never silently dropped or attributed as worker).
    {
      const rootSub = join(base, 'subspv-attribution')
      const slash = { ...entry, project: 'tools/subproject' }
      const subDetail = 'subspv-subproject stalled: context pressure'
      const subTickets = [{
        id: 't3',
        title: 'Sub project ticket',
        mandate: { basis: { scope: { project: 'tools/subproject', thread: 'work', queueId: 'q-sub', source: 'subspv_tools' } } },
        assignments: [],
      }]
      await watchHealth({ health: { models: { state: 'error', detail: subDetail, at: iso(T0) } }, dataRoot: rootSub, tickets: subTickets, entry: slash, now: iso(T0) })
      const subRec = await watchHealth({ health: { models: { state: 'error', detail: subDetail, at: iso(T0) } }, dataRoot: rootSub, tickets: subTickets, entry: slash, now: iso(T0 + GRACE) })
      assert.equal(subRec.recorded, 1)
      const subEntry = (await listEntries(rootSub, { status: 'all', now: iso(T0 + GRACE + MIN) })).entries[0]
      assert.equal(subEntry.ticket, 't3', 'the subspv slug resolves the project ticket')
      assert.equal(subEntry.project, 'tools/subproject')
      assert.equal(subEntry.thread, 'work')
      assert.match(subEntry.detail, /去抖窗口 5 分钟/)
      // A custom graceMs is reflected in the anomaly body (not hardcoded to the 5-minute default).
      const rootGrace = join(base, 'custom-grace')
      const customDetail = 'runtime exploded'
      const custom = { runtime: { state: 'error', detail: customDetail, at: iso(T0) } }
      await watchHealth({ health: custom, dataRoot: rootGrace, tickets, entry, now: iso(T0), config: { graceMs: 2 * MIN } })
      const customRec = await watchHealth({ health: custom, dataRoot: rootGrace, tickets, entry, now: iso(T0 + 2 * MIN), config: { graceMs: 2 * MIN } })
      assert.equal(customRec.recorded, 1)
      const customEntry = (await listEntries(rootGrace, { status: 'all', now: iso(T0 + 2 * MIN + MIN) })).entries[0]
      assert.match(customEntry.detail, /去抖窗口 2 分钟后才记录/, 'the body names the actual grace window')
      ok('subspv attribution: slug resolves a known ticket; a custom graceMs is named in the body')
    }

    // A generic (no session id) health entry falls back to the deployment project and a synthetic ticket.
    const root3 = join(base, 'generic')
    const generic = { runtime: { state: 'error', detail: 'runtime exploded', at: iso(T0) } }
    await watchHealth({ health: generic, dataRoot: root3, tickets, entry, now: iso(T0) })
    const genericRec = await watchHealth({ health: generic, dataRoot: root3, tickets, entry, now: iso(T0 + GRACE) })
    assert.equal(genericRec.recorded, 1)
    const genericEntry = (await listEntries(root3, { status: 'all', now: iso(T0 + GRACE + MIN) })).entries[0]
    assert.equal(genericEntry.project, 'tools/alpha', 'the deployment project is the fallback attribution')
    assert.match(genericEntry.ticket, /^superagent-health-runtime$/)
    assert.match(genericEntry.detail, /runtime exploded/)
    ok('generic entry: deployment project + synthetic ticket attribution')

    // A probe with no health board (old deployment / partial state) records nothing and does not throw.
    const root4 = join(base, 'missing')
    const missing = await watchHealth({ health: null, dataRoot: root4, tickets, entry, now: iso(T0) })
    assert.deepEqual(missing, { observed: 0, errors: 0, recorded: 0, duplicates: 0, pending: 0 })
    assert.equal((await listEntries(root4, { status: 'all', now: iso(T0 + MIN) })).entries.length, 0)
    ok('missing health board: no observation, no anomaly')

    // orchestratorPlane carries the error entries on `plane.health` (never the full ready board).
    const orch = await orchestratorPlane(
      { port: 41100 },
      {
        probeImpl: async () => ({ alive: true, statusCode: 200, state: { health: { worker: { state: 'error', detail: WORKER_ERROR }, models: { state: 'ready', detail: 'ok' } } } }),
        listenerPid: () => process.pid,
        alive: () => true,
      },
    )
    assert.equal(orch.state, 'running')
    assert.deepEqual(Object.keys(orch.health), ['worker'])
    assert.equal(orch.health.worker.detail, WORKER_ERROR)
    const noBoard = await orchestratorPlane(
      { port: 41100 },
      { probeImpl: async () => ({ alive: true, statusCode: 200, state: {} }), listenerPid: () => process.pid, alive: () => true },
    )
    assert.equal(noBoard.health, undefined, 'no health board means no observation, not an empty "all recovered" board')
    ok('orchestratorPlane: error entries attached to the plane, absent board stays undefined')

    // End-to-end through scanLiveness: the probe's health error flows into the mailbox in the same round.
    const root5 = join(base, 'scan')
    const dataRoot = join(root5, 'data')
    const stateDir = join(root5, 'state')
    const dshHome = join(root5, 'dsh')
    await mkdir(dataRoot, { recursive: true })
    await mkdir(stateDir, { recursive: true })
    await mkdir(join(dshHome, '.artifacts'), { recursive: true })
    await import('node:fs/promises').then(async ({ writeFile }) => {
      await writeFile(join(dshHome, '.artifacts', 'superagent.log'), 'tick\n')
    })
    const probe = async () => ({
      alive: true,
      statusCode: 200,
      state: { health: { worker: { state: 'error', detail: WORKER_ERROR, at: iso(T0) } } },
    })
    const scanEntry = { project: 'tools/alpha', port: 41100, stateDir, queueDir: join(stateDir, 'spv') }
    const deps = {
      listenerPid: () => process.pid,
      alive: () => true,
      orchestrator: { probeImpl: probe, listenerPid: () => process.pid, alive: () => true },
      subspv: { readHost: async () => ({ kind: 'absent' }), hostState: async () => ({}), lifecycle: () => ({ state: 'stopped', reason: '未启动' }) },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ tickets }) }),
      dshHome,
    }
    const firstScan = await scanLiveness({ entry: scanEntry, dataRoot, tickets, now: iso(T0), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps })
    assert.equal(firstScan.health.recorded, 0, 'the first observation only starts the grace window')
    const secondScan = await scanLiveness({ entry: scanEntry, dataRoot, tickets, now: iso(T0 + GRACE), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps })
    assert.equal(secondScan.health.recorded, 1)
    const scanned = (await listEntries(dataRoot, { status: 'all', now: iso(T0 + GRACE + MIN) })).entries
    assert.equal(scanned.length, 1)
    assert.equal(scanned[0].source, 'superagent-health')
    assert.equal(scanned[0].ticket, 't1')
    ok('scanLiveness: the probe health error reaches the mailbox in the same round after the grace window')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
