#!/usr/bin/env node
/**
 * tests/test-held.mjs — held dispatch: persisted instead of dropped, idempotent by task text, released
 * when the provider recovers, immediately with `--force`, one 24h reminder, and stoppable.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listEntries } from '../src/shared/box.js'
import { defineSpvTools } from '../src/spv/tools.js'
import { providerGate } from '../src/spv/liveness/gate.js'
import {
  HELD_PROBE_MS,
  heldId,
  holdTask,
  readHeld,
  releaseHeld,
  statusHeld,
  stopHeld,
  tickHeld,
} from '../src/spv/liveness/held.js'

const T0 = Date.parse('2026-01-01T00:00:00Z')
const MIN = 60 * 1000
const iso = ms => new Date(ms).toISOString()

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

async function main() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-held-'))
  process.env.WHEELCHAIR_AGENT_HOME = join(base, 'home')
  process.env.SPV_INBOX_DIR = join(base, 'inbox')
  process.env.SPV_QUEUE_DIR = join(base, 'spv')
  process.env.DSH_SUPERAGENT_STATE_DIR = join(base, 'state')
  try {
    const a = join(base, 'a')
    const payload = { task: '修复登录按钮', preset: 'proj-dev' }
    const first = await holdTask({ dataRoot: a, kind: 'worker', project: 'tools/demo', thread: 'main', payload, reason: 'provider-credit', cause: 'provider-credit', now: iso(T0) })
    const again = await holdTask({ dataRoot: a, kind: 'worker', project: 'tools/demo', thread: 'main', payload, reason: 'provider-credit', cause: 'provider-credit', now: iso(T0 + MIN) })
    assert.equal(first.fresh, true)
    assert.equal(again.fresh, false)
    assert.equal(first.record.id, again.record.id)
    const ledgerA = await readHeld(a)
    assert.equal(Object.keys(ledgerA.tasks).length, 1)
    assert.equal(ledgerA.tasks[first.record.id].nextAt, iso(T0 + HELD_PROBE_MS))
    let boxes = (await listEntries(a)).entries
    assert.equal(boxes.length, 1)
    assert.match(boxes[0].title, /^已挂起（provider-credit）：修复登录按钮/)
    assert.equal(boxes[0].status, 'open')
    ok('hold: the same task twice is one record and one anomaly; the next probe is 15m out')

    assert.equal((await tickHeld({ dataRoot: a, now: iso(T0), preflight: async () => ({ result: 'ok' }) })).probed, 0)
    const waitingTick = await tickHeld({ dataRoot: a, now: iso(T0 + HELD_PROBE_MS), preflight: async () => ({ result: 'credit', reason: 'no credits' }) })
    assert.equal(waitingTick.probed, 1)
    assert.equal(waitingTick.waiting, 1)
    let record = (await readHeld(a)).tasks[first.record.id]
    assert.equal(record.state, 'held')
    assert.equal(record.nextAt, iso(T0 + 2 * HELD_PROBE_MS))
    ok('held tick: waits out a credit verdict and reprobes 15m later')

    let released = []
    const recovered = await tickHeld({
      dataRoot: a,
      now: iso(T0 + 2 * HELD_PROBE_MS),
      preflight: async () => ({ result: 'ok', reason: 'fine' }),
      release: async value => {
        released.push(value.id)
        return { ok: true, id: 'task-1' }
      },
    })
    assert.equal(recovered.released, 1)
    assert.deepEqual(released, [first.record.id])
    record = (await readHeld(a)).tasks[first.record.id]
    assert.equal(record.state, 'released')
    assert.equal(record.releasedBy, 'provider recovery')
    assert.equal(record.releasedId, 'task-1')
    assert.equal(record.nextAt, null)
    ok('held tick: provider recovery releases the task once, with the dispatch id')

    const b = join(base, 'b')
    const heldB = await holdTask({ dataRoot: b, kind: 'subspv', project: 'tools/demo', thread: 'main', payload: { goal: '把工单做完' }, reason: 'provider-rate', cause: 'provider-rate', now: iso(T0) })
    const failedRelease = await tickHeld({
      dataRoot: b,
      now: iso(T0 + HELD_PROBE_MS),
      preflight: async () => ({ result: 'ok' }),
      release: async () => ({ ok: false, reason: 'queue is read-only' }),
    })
    assert.equal(failedRelease.failed, 1)
    record = (await readHeld(b)).tasks[heldB.record.id]
    assert.equal(record.state, 'held')
    assert.equal(record.nextAt, iso(T0 + 2 * HELD_PROBE_MS))
    assert.equal(record.history.at(-1).event, 'error')

    const forced = await releaseHeld({ dataRoot: b, id: heldB.record.id, now: iso(T0 + 2 * HELD_PROBE_MS) })
    assert.equal(forced.released, true)
    let preflightCalls = 0
    const forcedTick = await tickHeld({
      dataRoot: b,
      now: iso(T0 + 2 * HELD_PROBE_MS),
      preflight: async () => {
        preflightCalls += 1
        return { result: 'credit' }
      },
      release: async () => ({ ok: true, id: 'task-2' }),
    })
    assert.equal(preflightCalls, 0)
    assert.equal(forcedTick.released, 1)
    record = (await readHeld(b)).tasks[heldB.record.id]
    assert.equal(record.releasedBy, 'operator --force')
    assert.equal((await releaseHeld({ dataRoot: b, id: heldB.record.id })).released, false)
    assert.equal((await releaseHeld({ dataRoot: b, id: 'held-nope' })).record, null)
    ok('--force: bypasses the provider verdict, and releasing twice is a no-op')

    const c = join(base, 'c')
    const heldC = await holdTask({ dataRoot: c, kind: 'worker', project: 'tools/demo', thread: 'main', payload: { task: '长期挂起' }, reason: 'provider-rate', cause: 'provider-rate', now: iso(T0) })
    await tickHeld({ dataRoot: c, now: iso(T0 + HELD_PROBE_MS), preflight: async () => ({ result: 'rate' }) })
    const day = await tickHeld({ dataRoot: c, now: iso(T0 + 25 * 60 * MIN), preflight: async () => ({ result: 'rate' }) })
    assert.equal(day.reminders, 1)
    const later = await tickHeld({ dataRoot: c, now: iso(T0 + 25 * 60 * MIN + 20 * MIN), preflight: async () => ({ result: 'rate' }) })
    assert.equal(later.reminders, 0)
    assert.equal((await readHeld(c)).tasks[heldC.record.id].history.filter(item => item.event === 'reminder').length, 1)
    const box = (await listEntries(c)).entries[0]
    assert.match(box.detail, /仍在挂起/)
    assert.match(box.detail, /provider-rate/)
    ok('reminder: one "still held" line after 24h, none on the next probe')

    assert.equal((await stopHeld({ dataRoot: c, id: heldC.record.id, now: iso(T0 + 26 * 60 * MIN) })).stopped, 1)
    record = (await readHeld(c)).tasks[heldC.record.id]
    assert.equal(record.state, 'stopped')
    assert.equal(record.stopReason, 'operator stop')
    assert.equal((await tickHeld({ dataRoot: c, now: iso(T0 + 48 * 60 * MIN), preflight: async () => ({ result: 'ok' }) })).probed, 0)
    ok('stop: a stopped held task is never probed again')

    assert.equal(heldId({ kind: 'worker', project: 'p', thread: 'main', task: 't' }), heldId({ kind: 'worker', project: 'p', thread: 'main', task: 't' }))
    assert.notEqual(heldId({ kind: 'worker', project: 'p', thread: 'main', task: 't' }), heldId({ kind: 'subspv', project: 'p', thread: 'main', task: 't' }))
    // H: the dispatch gate holds a credit verdict once per task, and --force skips the gate.
    const h = join(base, 'h')
    const config = { dataRoot: h, preflight: async () => ({ result: 'credit', reason: 'no credits' }) }
    const gate = { config, kind: 'worker', project: 'tools/demo', thread: 'main', payload: { task: '预检挡住的任务' } }
    const firstGate = await providerGate(gate)
    const secondGate = await providerGate(gate)
    assert.equal(firstGate.held, true)
    assert.equal(secondGate.held, true)
    assert.equal(firstGate.id, secondGate.id)
    assert.equal(secondGate.fresh, false)
    assert.match(firstGate.note, /已挂起（provider credit）/)
    assert.match(firstGate.note, /--force 可立即放行/)
    assert.equal(Object.keys((await readHeld(h)).tasks).length, 1)
    const forcedGate = await providerGate({ ...gate, force: true })
    assert.equal(forcedGate.held, false)
    assert.equal(forcedGate.release.id, firstGate.id)
    assert.equal((await readHeld(h)).tasks[firstGate.id].force, undefined, 'the gate does not pre-mark the record')
    const marked = await releaseHeld({ dataRoot: h, id: firstGate.id, by: 'operator --force' })
    assert.equal(marked.released, true)
    assert.equal((await readHeld(h)).tasks[firstGate.id].force, true)
    let forcedPreflights = 0
    const forcedRelease = await tickHeld({
      dataRoot: h,
      now: new Date().toISOString(),
      preflight: async () => {
        forcedPreflights += 1
        return { result: 'credit' }
      },
      release: async () => ({ ok: true, id: 'task-h' }),
    })
    assert.equal(forcedPreflights, 0)
    assert.equal(forcedRelease.released, 1)
    ok('dispatch gate: holds once by task text, explains the wait, and --force skips the verdict')

    // The acceptance case goes through `dispatch_worker.execute`, not just the gate: a credit verdict
    // must return `state: 'held'` with a reason and write nothing into the queue; `--force` dispatches.
    const spvDir = join(base, 'dispatch-queue')
    await mkdir(spvDir, { recursive: true })
    const hosted = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"paused":false}')
    })
    await new Promise(done => hosted.listen(0, '127.0.0.1', done))
    const savedUrl = process.env.DSH_SUPERAGENT_URL
    process.env.DSH_SUPERAGENT_URL = `http://127.0.0.1:${hosted.address().port}`
    const pending = async () => {
      try {
        return (await readdir(join(spvDir, 'pending'))).filter(name => name.endsWith('.json')).length
      } catch (error) {
        if (error?.code === 'ENOENT') return 0
        throw error
      }
    }
    try {
      const dataDir = join(base, 'dispatch-data')
      const tools = defineSpvTools(spvDir, {}, {
        queueDir: spvDir,
        dataRoot: dataDir,
        preflight: async () => ({ result: 'credit', reason: 'insufficient credits' }),
      })
      const dispatch = tools.find(tool => tool.name === 'dispatch_worker')
      assert.ok(dispatch)
      const heldResult = await dispatch.execute({ project: 'tools/demo', task: '预检挡住的任务' }, {})
      assert.equal(heldResult.state, 'held')
      assert.match(heldResult.note, /已挂起（provider credit）/)
      assert.equal(await pending(), 0)
      assert.equal(Object.keys((await readHeld(dataDir)).tasks).length, 1)
      const rendered = dispatch.output.render({}, heldResult).map(part => part.text).join('\n')
      assert.match(rendered, /Do not wait for it/)
      assert.doesNotMatch(rendered, /Dispatched /)
      const forcedResult = await dispatch.execute({ project: 'tools/demo', task: '预检挡住的任务', force: true }, {})
      assert.equal(forcedResult.state, undefined)
      assert.equal(forcedResult.project, 'tools/demo')
      assert.equal(await pending(), 1)
      const forcedRecord = Object.values((await readHeld(dataDir)).tasks)[0]
      assert.equal(forcedRecord.state, 'released', '--force releases the persisted record, not just queues a copy')
      const extraTick = await tickHeld({ dataRoot: dataDir, now: new Date().toISOString() })
      assert.equal(extraTick.released, 0, 'a later tick must not release the same task again')
      assert.equal(await pending(), 1, 'exactly one queue entry after the force and a later tick')
      ok('dispatch_worker: a credit verdict returns held; --force releases once, no duplicate tick')
    } finally {
      if (savedUrl === undefined) delete process.env.DSH_SUPERAGENT_URL
      else process.env.DSH_SUPERAGENT_URL = savedUrl
      await new Promise(done => hosted.close(done))
    }

    // I: a repeat dispatch after recovery releases the persisted held copy instead of queueing twice.
    {
      const queue2 = join(base, 'recovery-queue')
      await mkdir(queue2, { recursive: true })
      const dataDir2 = join(base, 'recovery-data')
      // The tool checks that a deployment is running before it writes anything; point it at a fake
      // service so the test does not depend on a real one (CI has none).
      const hostedReply = createServer((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"paused":false}')
      })
      await new Promise(done => hostedReply.listen(0, '127.0.0.1', done))
      const savedReplyUrl = process.env.DSH_SUPERAGENT_URL
      process.env.DSH_SUPERAGENT_URL = `http://127.0.0.1:${hostedReply.address().port}`
      try {
        let verdict = { result: 'credit', reason: 'insufficient credits' }
        const tools = defineSpvTools(queue2, {}, {
          queueDir: queue2,
          dataRoot: dataDir2,
          preflight: async () => verdict,
        })
        const dispatch = tools.find(tool => tool.name === 'dispatch_worker')
        const first = await dispatch.execute({ project: 'tools/demo', task: '恢复后重复派活' }, {})
        assert.equal(first.state, 'held')
        verdict = { result: 'ok', reason: 'credits back' }
        const second = await dispatch.execute({ project: 'tools/demo', task: '恢复后重复派活' }, {})
        assert.equal(second.state, undefined)
        const entries = (await readdir(join(queue2, 'pending'))).filter(name => name.endsWith('.json'))
        assert.equal(entries.length, 1, 'the recovered dispatch queues exactly one task')
        const record = Object.values((await readHeld(dataDir2)).tasks)[0]
        assert.equal(record.state, 'released')
        const lateTick = await tickHeld({
          dataRoot: dataDir2,
          now: iso(Date.parse(record.updatedAt) + 15 * MIN),
          preflight: async () => ({ result: 'ok' }),
          release: async () => ({ ok: true, id: 'duplicate' }),
        })
        assert.equal(lateTick.released, 0, 'the released record is not released again')
        assert.equal((await readdir(join(queue2, 'pending'))).filter(name => name.endsWith('.json')).length, 1)
      } finally {
        if (savedReplyUrl === undefined) delete process.env.DSH_SUPERAGENT_URL
        else process.env.DSH_SUPERAGENT_URL = savedReplyUrl
        await new Promise(done => hostedReply.close(done))
      }
      ok('repeat dispatch: after recovery the held copy is released once, never queued twice')
    }

    // J: the subspv arm returns the same release signal (the tool path needs a real registry).
    {
      const dataRoot = join(base, 'subspv-signal')
      const held = await holdTask({
        dataRoot,
        kind: 'subspv',
        project: 'tools/demo',
        thread: 'main',
        payload: { goal: 'subspv 放行' },
        reason: 'provider-rate',
        cause: 'provider-rate',
        now: iso(T0),
      })
      const gate = await providerGate({
        config: { dataRoot, preflight: async () => ({ result: 'rate', reason: 'still limited' }) },
        force: true,
        kind: 'subspv',
        project: 'tools/demo',
        thread: 'main',
        payload: { goal: 'subspv 放行' },
      })
      assert.equal(gate.held, false)
      assert.equal(gate.release.id, held.record.id)
      ok('providerGate: a forced subspv dispatch returns the persisted record to release, not a second copy')
    }

    // H: `retry --force` releases synchronously; with no deployment it reports the failure, not "queued".
    {
      const cliRoot = join(base, 'cli')
      const cliHeld = await holdTask({
        dataRoot: cliRoot,
        kind: 'worker',
        project: 'tools/demo',
        thread: 'main',
        payload: { task: 'CLI 放行' },
        reason: 'provider-rate',
        cause: 'provider-rate',
        now: iso(T0),
      })
      const cliOther = await holdTask({
        dataRoot: cliRoot,
        kind: 'worker',
        project: 'tools/other',
        thread: 'main',
        payload: { task: '另一个挂起任务' },
        reason: 'provider-rate',
        cause: 'provider-rate',
        now: iso(T0),
      })
      const env = {
        ...process.env,
        WHEELCHAIR_AGENT_HOME: cliRoot,
        SPV_INBOX_DIR: join(cliRoot, 'inbox'),
        SPV_QUEUE_DIR: join(cliRoot, 'spv'),
        DSH_SUPERAGENT_STATE_DIR: join(cliRoot, 'state'),
      }
      const run = spawnSync(
        process.execPath,
        [join(import.meta.dirname, '..', 'bin', 'wheelchair-agent.mjs'), 'retry', '--force', cliHeld.record.id],
        { env, encoding: 'utf8' },
      )
      assert.equal(run.status, 1, run.stderr)
      assert.match(run.stderr, /release failed/)
      assert.doesNotMatch(run.stdout, /queued/)
      const after = (await readHeld(cliRoot)).tasks[cliHeld.record.id]
      assert.equal(after.state, 'held', 'a failed release keeps the task held for the next attempt')
      assert.ok(after.history.some(item => item.event === 'error'))
      const untouched = (await readHeld(cliRoot)).tasks[cliOther.record.id]
      assert.equal(untouched.state, 'held', '--force must not touch another due held task')
      assert.equal(untouched.history.some(item => item.event === 'error'), false)
      assert.doesNotMatch(run.stdout + run.stderr, new RegExp(cliOther.record.id))
      ok('retry --force: releases only that id, immediately, and reports failure instead of "queued"')
    }

    const rows = await statusHeld({ dataRoot: a })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].state, 'released')
    ok('id + status: deterministic per task and kind; released rows still visible')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
