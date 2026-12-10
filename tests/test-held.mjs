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
  writeHeld,
} from '../src/spv/liveness/held.js'

const T0 = Date.parse('2026-01-01T00:00:00Z')
const MIN = 60 * 1000
const iso = ms => new Date(ms).toISOString()
// Reads use a simulated post-event clock; the fixture's 2026-01 timestamps must not expire against
// the real clock now that lazy sweep is always on.
const READ_AT = iso(T0 + 6 * 24 * 60 * MIN)
const listAt = (root, fields = {}) => listEntries(root, { ...fields, now: READ_AT })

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
    let boxes = (await listAt(a)).entries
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
    // The held card is closed on success; it must not stay open promising an auto-release.
    const releasedCardEntry = (await listAt(a, { status: 'all' })).entries[0]
    assert.match(releasedCardEntry.title, /^已释放（task-1）：/)
    assert.match(releasedCardEntry.detail, /已释放：task-1/)
    assert.doesNotMatch(releasedCardEntry.title, /已挂起|自动释放/)
    assert.equal(releasedCardEntry.status, 'resolved', 'the released card is resolved, not just renamed')
    ok('held tick: provider recovery releases the task once, with the dispatch id and a closed card')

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

    // D1: an operator stop that lands while a release is in flight is not lost when that release
    // fails: the record becomes stopped (no more 15m probes) and its card turns terminal.
    const d = join(base, 'd')
    const heldD = await holdTask({ dataRoot: d, kind: 'worker', project: 'tools/demo', thread: 'main', payload: { task: 'stop during release' }, reason: 'provider-credit', cause: 'provider-credit', now: iso(T0) })
    let stopSaw = null
    const stopDuring = await tickHeld({
      dataRoot: d,
      now: iso(T0 + HELD_PROBE_MS),
      preflight: async () => ({ result: 'ok' }),
      release: async value => {
        // The operator stops while the dispatch is running, then the dispatch fails.
        stopSaw = await stopHeld({ dataRoot: d, id: value.id, now: iso(T0 + HELD_PROBE_MS) })
        return { ok: false, reason: 'queue is read-only' }
      },
    })
    assert.equal(stopSaw.stopped, 0, 'the record was in flight, not waiting, when the stop arrived')
    assert.equal(stopDuring.failed, 1)
    const stoppedRecord = (await readHeld(d)).tasks[heldD.record.id]
    assert.equal(stoppedRecord.state, 'stopped')
    assert.equal(stoppedRecord.stopReason, 'operator stop')
    assert.equal(stoppedRecord.nextAt, null)
    assert.equal(stoppedRecord.stopRequested, true)
    const stoppedCards = (await listAt(d)).entries
    assert.equal(stoppedCards.length, 1)
    assert.match(stoppedCards[0].title, /^已停止（operator stop）：/)
    assert.match(stoppedCards[0].detail, /不会自动重试：operator stop/)
    let stoppedProbes = 0
    const afterStop = await tickHeld({
      dataRoot: d,
      now: iso(T0 + 5 * HELD_PROBE_MS),
      preflight: async () => {
        stoppedProbes += 1
        return { result: 'ok' }
      },
      release: async () => ({ ok: true }),
    })
    assert.equal(stoppedProbes, 0)
    assert.equal(afterStop.probed, 0, 'a stopped-in-flight failure is never probed again')
    ok('held stop during a release: a failed dispatch honours the stop and closes the card')

    // D2: a successful release after the same in-flight stop is still recorded as released.
    const e = join(base, 'e')
    const heldE = await holdTask({ dataRoot: e, kind: 'worker', project: 'tools/demo', thread: 'main', payload: { task: 'stop during successful release' }, reason: 'provider-credit', cause: 'provider-credit', now: iso(T0) })
    await tickHeld({
      dataRoot: e,
      now: iso(T0 + HELD_PROBE_MS),
      preflight: async () => ({ result: 'ok' }),
      release: async value => {
        await stopHeld({ dataRoot: e, id: value.id, now: iso(T0 + HELD_PROBE_MS) })
        return { ok: true, id: 'task-e' }
      },
    })
    const releasedE = (await readHeld(e)).tasks[heldE.record.id]
    assert.equal(releasedE.state, 'released')
    assert.equal(releasedE.releasedId, 'task-e')
    const releasedCardE = (await listAt(e, { status: 'all' })).entries[0]
    assert.match(releasedCardE.title, /^已释放（task-e）：/)
    assert.match(releasedCardE.detail, /operator stop 请求时已释放/)
    assert.doesNotMatch(releasedCardE.title, /已挂起/)
    ok('held release during a stop request: the real dispatch wins and the card says released')

    const c = join(base, 'c')
    const heldC = await holdTask({ dataRoot: c, kind: 'worker', project: 'tools/demo', thread: 'main', payload: { task: '长期挂起' }, reason: 'provider-rate', cause: 'provider-rate', now: iso(T0) })
    await tickHeld({ dataRoot: c, now: iso(T0 + HELD_PROBE_MS), preflight: async () => ({ result: 'rate' }) })
    const day = await tickHeld({ dataRoot: c, now: iso(T0 + 25 * 60 * MIN), preflight: async () => ({ result: 'rate' }) })
    assert.equal(day.reminders, 1)
    const later = await tickHeld({ dataRoot: c, now: iso(T0 + 25 * 60 * MIN + 20 * MIN), preflight: async () => ({ result: 'rate' }) })
    assert.equal(later.reminders, 0)
    assert.equal((await readHeld(c)).tasks[heldC.record.id].history.filter(item => item.event === 'reminder').length, 1)
    const box = (await listAt(c)).entries[0]
    assert.match(box.detail, /仍在挂起/)
    assert.match(box.detail, /provider-rate/)
    ok('reminder: one "still held" line after 24h, none on the next probe')

    assert.equal((await stopHeld({ dataRoot: c, id: heldC.record.id, now: iso(T0 + 26 * 60 * MIN) })).stopped, 1)
    record = (await readHeld(c)).tasks[heldC.record.id]
    assert.equal(record.state, 'stopped')
    assert.equal(record.stopReason, 'operator stop')
    const stoppedBox = (await listAt(c, { status: 'all' })).entries[0]
    assert.match(stoppedBox.title, /已停止（operator stop）/)
    assert.doesNotMatch(stoppedBox.title, /已挂起|自动释放/, 'a stopped card must not promise an auto-release')
    assert.match(stoppedBox.detail, /不会自动重试：operator stop/)
    assert.equal((await tickHeld({ dataRoot: c, now: iso(T0 + 48 * 60 * MIN), preflight: async () => ({ result: 'ok' }) })).probed, 0)
    ok('stop: a stopped held task is never probed again and its card turns terminal')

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

    // Auth gate: a dead key still holds (nothing is dispatched), but the note names the real fix, and
    // the persisted reason distinguishes it from a spent balance.
    const authRoot = join(base, 'auth')
    const authGate = await providerGate({
      config: { dataRoot: authRoot, preflight: async () => ({ result: 'credit', auth: true, reason: '密钥无效：所有槽位 401' }) },
      kind: 'worker',
      project: 'tools/demo',
      thread: 'main',
      payload: { task: '密钥过期的任务' },
    })
    assert.equal(authGate.held, true)
    assert.equal(authGate.reason, 'auth')
    assert.match(authGate.note, /密钥无效/)
    assert.match(authGate.note, /COMMANDCODE_API_KEY_2/)
    record = (await readHeld(authRoot)).tasks[authGate.id]
    assert.equal(record.reason, 'auth')
    assert.match((await listAt(authRoot)).entries[0].title, /已挂起（auth）/)
    ok('auth gate: holds with a key-switch note instead of a balance note')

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

    // B1: a throwing preflight must not turn an existing held task into a second dispatch.
    {
      const dataRoot = join(base, 'gate-throw')
      const payload = { task: '预检抛错也不许重派' }
      const held = await holdTask({ dataRoot, kind: 'worker', project: 'tools/demo', thread: 'main', payload, reason: 'provider-credit', cause: 'provider-credit', now: iso(T0) })
      const thrown = await providerGate({
        config: { dataRoot, preflight: async () => { throw new Error('ECONNRESET') } },
        kind: 'worker',
        project: 'tools/demo',
        thread: 'main',
        payload,
      })
      assert.equal(thrown.held, true)
      assert.equal(thrown.id, held.record.id)
      assert.equal(thrown.fresh, false)
      assert.match(thrown.note, /provider 无法确认：ECONNRESET/)
      assert.equal(Object.keys((await readHeld(dataRoot)).tasks).length, 1)
      ok('B1: a throwing preflight with an existing held task keeps that record and queues nothing')
    }

    // B2: two concurrent ticks claim the record before dispatching, so exactly one dispatch happens.
    {
      const dataRoot = join(base, 'concurrent')
      await holdTask({ dataRoot, kind: 'worker', project: 'tools/demo', thread: 'main', payload: { task: '并发释放' }, reason: 'provider-credit', cause: 'provider-credit', now: iso(T0) })
      let dispatches = 0
      let releaseGate
      const blocker = new Promise(resolve => { releaseGate = resolve })
      const release = async record => {
        dispatches += 1
        await blocker
        return { ok: true, id: `task-${record.id}` }
      }
      const tickAt = iso(T0 + HELD_PROBE_MS)
      const first = tickHeld({ dataRoot, now: tickAt, preflight: async () => ({ result: 'ok' }), release })
      const second = tickHeld({ dataRoot, now: tickAt, preflight: async () => ({ result: 'ok' }), release })
      await new Promise(resolve => setTimeout(resolve, 60))
      releaseGate()
      const results = await Promise.all([first, second])
      assert.equal(dispatches, 1)
      assert.equal(results[0].released + results[1].released, 1)
      assert.equal(results.reduce((sum, item) => sum + item.abandoned, 0), 0)
      const record = Object.values((await readHeld(dataRoot)).tasks)[0]
      assert.equal(record.state, 'released')
      ok('B2: two concurrent held ticks dispatch exactly once (claim under the lock)')
    }

    // B2: a crash after the claim (state `releasing`, past the grace window) never re-dispatches.
    {
      const dataRoot = join(base, 'crash')
      const held = await holdTask({ dataRoot, kind: 'worker', project: 'tools/demo', thread: 'main', payload: { task: '崩溃后不重派' }, reason: 'provider-credit', cause: 'provider-credit', now: iso(T0) })
      const ledger = await readHeld(dataRoot)
      const record = ledger.tasks[held.record.id]
      record.state = 'releasing'
      record.releasingAt = iso(T0 + HELD_PROBE_MS)
      record.history.push({ at: iso(T0 + HELD_PROBE_MS), event: 'releasing', by: 'provider recovery' })
      await writeHeld(dataRoot, ledger)
      let dispatches = 0
      const release = async () => {
        dispatches += 1
        return { ok: true, id: 'never' }
      }
      const abandoned = await tickHeld({ dataRoot, now: iso(T0 + HELD_PROBE_MS + 6 * 60 * 1000), preflight: async () => ({ result: 'ok' }), release })
      assert.equal(dispatches, 0)
      assert.equal(abandoned.abandoned, 1)
      const after = (await readHeld(dataRoot)).tasks[held.record.id]
      assert.equal(after.state, 'releasing')
      assert.ok(after.history.some(item => item.event === 'abandoned'))
      const notes = (await listAt(dataRoot, { status: 'all' })).entries.filter(entry => entry.id === after.boxId)
      assert.equal(notes.length, 1)
      assert.match(notes[0].detail, /释放中断/)
      const second = await tickHeld({ dataRoot, now: iso(T0 + HELD_PROBE_MS + 12 * 60 * 1000), preflight: async () => ({ result: 'ok' }), release })
      assert.equal(second.abandoned, 0)
      assert.equal(dispatches, 0)
      ok('B2: a crash after the claim is at-most-once — no re-dispatch, one note')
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

    // An in-flight release is not an error: `--force` must report it and succeed, not throw.
    {
      const progRoot = join(base, 'progress')
      const prog = await holdTask({
        dataRoot: progRoot,
        kind: 'worker',
        project: 'tools/demo',
        thread: 'main',
        payload: { task: 'release already in progress' },
        reason: 'provider-credit',
        cause: 'provider-credit',
        now: iso(T0),
      })
      const progLedger = await readHeld(progRoot)
      progLedger.tasks[prog.record.id].state = 'releasing'
      progLedger.tasks[prog.record.id].releasingAt = new Date().toISOString()
      await writeHeld(progRoot, progLedger)
      const env = {
        ...process.env,
        WHEELCHAIR_AGENT_HOME: progRoot,
        SPV_INBOX_DIR: join(progRoot, 'inbox'),
        SPV_QUEUE_DIR: join(progRoot, 'spv'),
        DSH_SUPERAGENT_STATE_DIR: join(progRoot, 'state'),
      }
      const run = spawnSync(
        process.execPath,
        [join(import.meta.dirname, '..', 'bin', 'wheelchair-agent.mjs'), 'retry', '--force', prog.record.id],
        { env, encoding: 'utf8' },
      )
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /a release is already running/)
      ok('retry --force: an in-flight release is reported and exits 0 instead of throwing')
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
