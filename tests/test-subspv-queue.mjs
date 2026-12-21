#!/usr/bin/env node
/**
 * tests/test-subspv-queue.mjs — batch 2: subspv queue and protocol (pure file/state layer).
 *
 * The corrected concurrency contract:
 *   - one subspv project has one subspv and a serial queue; `runtime_status().busy` says whether a task
 *     is being processed and there is no `running`/`≤2` in that view;
 *   - the limit of two is an SPV-project slot budget kept in `<stateDir>/subspv/state.json`:
 *     `dispatch_subspv` marks the first two `queued-to-subspv` and the third `waiting-slot`,
 *     `promoteWaitingTasks` moves exactly the oldest one after a report;
 *   - a corrupt state file reads as empty state and never throws.
 *
 * 用法：node tests/test-subspv-queue.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { execFileTracked, mkdtempTracked } from './lib/hygiene.mjs'
import { createServer } from 'node:http'
import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { formatResult, startResultInjector } from '../src/spv/injector.js'
import { defineSpvTools } from '../src/spv/tools.js'
import { createSubspvMessage } from '../src/subspv/notify.js'
import { dirsOf } from '../src/shared/queue.js'
import { get } from '../src/shared/dispatch-ledger.js'
import { TASK_STATES, claimSubspvTask, dispatchSubspvTask, markSubspvTaskDone, readPendingTasks, writeTaskFile, promoteWaitingTasks } from '../src/shared/subspv/tasks.js'
import { emptyState, readState, statePathOf, subspvRootOf } from '../src/shared/subspv/state.js'
import { releaseStoppedProjectTasks } from '../src/shared/subspv/release.js'
import { QUESTION_TIMEOUT_MS, expireQuestions, readQuestions, readSpvMessages, subspvMessageSpv, subspvStatus, writeSpvMessage, writeSyntheticReport } from '../src/shared/subspv/messages.js'
import { parseTask } from '../src/shared/subspv/schema.js'

const CLI = fileURLToPath(new URL('../bin/wheelchair-agent.mjs', import.meta.url))
const SANDBOXES = []

async function sandbox() {
  const base = await mkdtempTracked(join(tmpdir(), 'wheelchair-agent-subspv-test-'))
  SANDBOXES.push(base)
  const box = {
    base,
    home: join(base, 'home'),
    dsh: join(base, 'dsh'),
    data: join(base, 'data'),
    state: join(base, 'state'),
    queue: join(base, 'state', 'spv'),
  }
  for (const dir of [box.home, box.dsh, box.data]) await mkdir(dir, { recursive: true })
  // Each sandbox gets its own dispatch ledger; several cases deliberately reuse task ids.
  process.env.WCA_DISPATCH_DB = join(box.data, 'dispatch.db')
  box.root = join(box.state, 'subspv')
  return box
}

function envFor(box, extra = {}) {
  const env = { ...process.env }
  for (const key of ['SPV_QUEUE_DIR', 'DSH_SUPERAGENT_URL', 'DSH_SUPERAGENT_PORT', 'SPV_SUPERAGENT_URL', 'DSH_SUPERAGENT_PROFILE']) delete env[key]
  return {
    ...env,
    HOME: box.home,
    DSH_HOME: box.dsh,
    WHEELCHAIR_AGENT_HOME: box.data,
    DSH_SUPERAGENT_STATE_DIR: box.state,
    ...extra,
  }
}

async function cli(box, argv) {
  try {
    const { stdout, stderr } = await execFileTracked(process.execPath, [CLI, ...argv], {
      env: envFor(box),
      encoding: 'utf8',
      cwd: box.base,
      timeout: 60_000,
    })
    return { status: 0, stdout, stderr }
  } catch (error) {
    return { status: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function withStateEnv(box, work) {
  const saved = {}
  const keys = ['WHEELCHAIR_AGENT_HOME', 'DSH_SUPERAGENT_STATE_DIR', 'DSH_SUPERAGENT_URL', 'SPV_QUEUE_DIR']
  for (const key of keys) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  process.env.WHEELCHAIR_AGENT_HOME = box.data
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  try {
    return await work()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function waitUntil(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}

/** A panel that only knows the settings/state routes `ensureDispatchAllowed` touches. */
async function panel({ policy = { rules: [], sources: {} }, prepare = '', putStatus = 0 } = {}) {
  const state = { policy: structuredClone(policy), prepare, revision: 5, executorRevision: 7 }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length === 0 ? null : JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const json = (value, status = 200) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(value))
    }
    if (request.method === 'GET' && request.url === '/orchestrator/api/settings') {
      json({
        blocks: {
          policy: { revision: state.revision, value: state.policy },
          executor: { revision: state.executorRevision, value: { prepare: state.prepare } },
        },
        sources: [],
      })
      return
    }
    if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/policy') {
      if (putStatus) return json({ error: 'policy exploded' }, putStatus)
      state.policy = body.value
      state.revision += 1
      return json({ saved: true, revision: state.revision })
    }
    if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/executor') {
      state.prepare = body.value.prepare
      state.executorRevision += 1
      return json({ saved: true, revision: state.executorRevision })
    }
    if (request.method === 'GET' && request.url === '/orchestrator/api/state') {
      return json({ setup: { accounts: { repository: 'nihaoWX/alpha' } } })
    }
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    state,
    close: () => new Promise(resolve => {
      server.closeAllConnections()
      server.close(resolve)
    }),
  }
}

async function pendingNames(root) {
  try {
    return (await readdir(dirsOf(root).pending)).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function makeTask(index, project = 'tools/alpha', extra = {}) {
  return parseTask({
    id: `task-${String(index).padStart(4, '0')}`,
    project,
    thread: 'main',
    goal: `goal ${index}`,
    acceptance: `accept ${index}`,
    allowMerge: false,
    timeoutMs: 3_600_000,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    requestedBy: 'spv',
    ...extra,
  })
}

// ---------------------------------------------------------------- task lifecycle

async function testWriteClaimComplete() {
  const box = await sandbox()
  await writeTaskFile(box.root, makeTask(1))
  assert.deepEqual(await pendingNames(box.root), ['task-0001.json'])
  const [pending] = await readPendingTasks(box.root)
  assert.equal(pending.goal, 'goal 1')
  const claimed = await claimSubspvTask(box.root, 'task-0001', { now: '2026-01-01T01:00:00.000Z' })
  assert.equal(claimed.state, TASK_STATES.processing)
  assert.deepEqual(await pendingNames(box.root), [], 'claim renames the task out of pending/')
  const done = await markSubspvTaskDone(box.root, 'task-0001', { now: '2026-01-01T02:00:00.000Z' })
  assert.equal(done.state, TASK_STATES.done)
  const record = JSON.parse(await readFile(join(box.root, 'done', 'task-0001.json'), 'utf8'))
  assert.equal(record.state, 'done')
  assert.equal(record.doneAt, '2026-01-01T02:00:00.000Z')
}

// ---------------------------------------------------------------- missing queue warning

/**
 * A queue directory that does not exist warns ONCE per path, not on every 2 s poll.
 *
 * The first version of this warning claimed "say it once" but ran on every read, so a host polling a
 * mis-configured or unmounted queue logged every 2 s (the third review measured it). The warn is now
 * deduplicated per path; the empty list is still returned so a first `dispatch_subspv` need not
 * pre-create the directory.
 */
async function testMissingPendingWarnsOncePerPath() {
  const box = await sandbox()
  const warned = []
  const logger = { info: () => {}, warn: line => warned.push(String(line)) }
  const missing = join(box.base, 'not-created-yet', 'subspv')
  for (let round = 0; round < 5; round += 1) {
    const tasks = await readPendingTasks(missing, { logger })
    assert.deepEqual(tasks, [], 'a missing queue reads as empty')
  }
  assert.equal(warned.length, 1, `one warning for five polls, got ${warned.length}: ${warned.join(' | ')}`)
  assert.match(warned[0], /does not exist; treating the queue as empty/, 'the warning says what it did')
  // A different missing path is its own warning: the dedup is per directory, not global.
  await readPendingTasks(join(box.base, 'another-missing', 'subspv'), { logger })
  assert.equal(warned.length, 2, 'a second path warns once as well')
  // Once the queue exists there is nothing to warn about any more.
  const real = join(box.base, 'real', 'subspv')
  await mkdir(join(real, 'pending'), { recursive: true })
  await readPendingTasks(real, { logger })
  assert.equal(warned.length, 2, 'an existing queue adds no warning')
}

// ---------------------------------------------------------------- slot budget ①–③

async function testSlotBudgetAndPromotion() {
  const box = await sandbox()
  const now = '2026-01-01T10:00:00.000Z'
  const states = []
  for (const index of [1, 2, 3]) {
    const sent = await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(index), now })
    states.push(sent.slot)
  }
  assert.deepEqual(states, [TASK_STATES.queued, TASK_STATES.queued, TASK_STATES.waiting], '① first two wakeable, third waits')
  const ledger = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
  assert.deepEqual(ledger.running, ['task-0001', 'task-0002'])
  assert.deepEqual(ledger.waiting, ['task-0003'])
  assert.equal(ledger.spvProject, 'tools/alpha')

  // ② the report ends task-0001; exactly one promotion, the oldest waiting task (task-0003).
  await subspvMessageSpv(box.root, { kind: 'report', body: 'done', taskId: 'task-0001', now: '2026-01-01T10:10:00.000Z' })
  const promoted = await promoteWaitingTasks('tools/alpha', '2026-01-01T10:11:00.000Z', { root: box.root })
  assert.deepEqual(promoted.map(task => task.id), ['task-0003'], '② promotes the third, and only one')
  assert.equal(promoted[0].state, TASK_STATES.queued)
  const again = await promoteWaitingTasks('tools/alpha', '2026-01-01T10:12:00.000Z', { root: box.root })
  assert.deepEqual(again, [], 'a second promotion has nothing left to promote')
  const after = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
  assert.deepEqual(after.running.sort(), ['task-0002', 'task-0003'])
  assert.deepEqual(after.waiting, [])
  const promotedFile = JSON.parse(await readFile(join(box.root, 'pending', 'task-0003.json'), 'utf8'))
  assert.equal(promotedFile.state, 'queued-to-subspv')
  assert.equal(promotedFile.promotedAt, '2026-01-01T10:11:00.000Z')
  assert.equal(promotedFile.spvStateFile, statePathOf(box.root), 'promotion copies the ledger path from the ledger entry')
}

async function testPromotionPicksOldestWaiting() {
  const box = await sandbox()
  // t4 is dispatched last but was created before t3: the ledger must promote by createdAt, not by arrival.
  const older = makeTask(4, 'tools/alpha', { createdAt: '2026-01-01T09:00:00.000Z' })
  const newer = makeTask(3, 'tools/alpha', { createdAt: '2026-01-01T09:30:00.000Z' })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(2), now: '2026-01-01T10:00:01.000Z' })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: newer, now: '2026-01-01T10:00:02.000Z' })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: older, now: '2026-01-01T10:00:03.000Z' })
  await subspvMessageSpv(box.root, { kind: 'report', body: 'done', taskId: 'task-0001', now: '2026-01-01T10:10:00.000Z' })
  const promoted = await promoteWaitingTasks('tools/alpha', '2026-01-01T10:11:00.000Z', { root: box.root })
  assert.deepEqual(promoted.map(task => task.id), ['task-0004'], 'createdAt wins over arrival order')
  const ledger = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
  assert.deepEqual(ledger.waiting, ['task-0003'])
}

async function testDonePromotesWaiting() {
  const box = await sandbox()
  const now = '2026-01-01T10:00:00.000Z'
  for (const index of [1, 2, 3]) {
    await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(index), now })
  }
  // The "done + promote" host path used to throw after writing the done file (missing `dirname`).
  const done = await markSubspvTaskDone(box.root, 'task-0001', { now: '2026-01-01T10:05:00.000Z', promote: true })
  assert.deepEqual(done.promoted.map(task => task.id), ['task-0003'], 'done promotes exactly one waiter')
  const ledger = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
  assert.deepEqual(ledger.running.sort(), ['task-0002', 'task-0003'])
  assert.deepEqual(ledger.waiting, [])
  const promotedFile = JSON.parse(await readFile(join(box.root, 'pending', 'task-0003.json'), 'utf8'))
  assert.equal(promotedFile.state, 'queued-to-subspv')
}

async function testPromotionMissingFileField() {
  const box = await sandbox()
  for (const index of [1, 2, 3]) {
    await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(index), now: '2026-01-01T10:00:00.000Z' })
  }
  await subspvMessageSpv(box.root, { kind: 'report', body: 'done', taskId: 'task-0001', now: '2026-01-01T10:10:00.000Z' })
  // A recovered ledger (crash, hand edit, or an older writer) may have no `file` on a task. Promotion
  // must derive it from its own ledger root instead of throwing ReferenceError after taking the lock.
  const stateFile = statePathOf(box.root)
  const ledger = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(ledger.tasks['task-0003'].file, join(box.root, 'pending', 'task-0003.json'))
  delete ledger.tasks['task-0003'].file
  await writeFile(stateFile, JSON.stringify(ledger), 'utf8')
  const promoted = await promoteWaitingTasks('tools/alpha', '2026-01-01T10:11:00.000Z', { root: box.root })
  assert.deepEqual(promoted.map(task => task.id), ['task-0003'], 'missing file does not stop the promotion')
  assert.equal(promoted[0].file, join(box.root, 'pending', 'task-0003.json'), 'the task file is derived from the ledger root')
  const after = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.ok(after.running.includes('task-0003'), 'the promoted task is in running')
  assert.deepEqual(after.waiting, [])
  const record = JSON.parse(await readFile(join(box.root, 'pending', 'task-0003.json'), 'utf8'))
  assert.equal(record.state, 'queued-to-subspv', 'the derived file is patched')
}

async function testPromoteDefaultsToSpvStateDir() {
  const box = await sandbox()
  await withStateEnv(box, async () => {
    for (const index of [1, 2, 3]) {
      await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(index), now: '2026-01-01T10:00:00.000Z' })
    }
    await subspvMessageSpv(box.root, { kind: 'report', body: 'done', taskId: 'task-0001', now: '2026-01-01T10:05:00.000Z' })
    const promoted = await promoteWaitingTasks('tools/alpha', '2026-01-01T10:06:00.000Z')
    assert.deepEqual(promoted.map(task => task.id), ['task-0003'], 'the 2-arg form targets <stateDir>/subspv')
  })
}

async function testCorruptStateReadsEmpty() {
  const box = await sandbox()
  await mkdir(box.root, { recursive: true })
  await writeFile(statePathOf(box.root), '{ this is not json', 'utf8')
  const warnings = []
  const state = await readState(statePathOf(box.root), { logger: { warn: message => warnings.push(message) } })
  assert.deepEqual(state, emptyState(), '③ corrupt state.json falls back to empty state')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /not valid JSON/)
  // Dispatch still works: an empty ledger means zero running tasks.
  const sent = await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  assert.equal(sent.slot, TASK_STATES.queued)
}

/**
 * The `session` field is a first-class ledger field, not a note `subspv-watch` keeps on the side.
 *
 * Regression: `normalizeState` dropped every field it did not know, so the `session: {id, createdAt}`
 * that `subspv-watch` wrote was silently erased by the next dispatch/claim/close/release. The host
 * then lost its recorded id and fell back to guessing a session from `cwd` (which is how a real
 * dispatch collided with the deployment's own session write lease). Every write path of the ledger
 * must keep it intact.
 */
async function testSessionSurvivesEveryLedgerWrite() {
  const box = await sandbox()
  const session = { id: 'session-7c1d2e3f-1111-4222-8333-944445555666', createdAt: '2026-01-01T00:00:00.000Z' }
  await mkdir(box.root, { recursive: true })
  const stateFile = statePathOf(box.root)
  await writeFile(
    stateFile,
    `${JSON.stringify({ spvProject: 'tools/alpha', running: [], waiting: [], tasks: {}, updatedAt: null, session }, null, 2)}\n`,
  )
  const read = async () => JSON.parse(await readFile(stateFile, 'utf8'))
  assert.deepEqual((await readState(stateFile)).session, session, '① readState keeps the recorded session')
  assert.deepEqual((await read()).session, session, '① the raw file still has it')

  const now = '2026-01-01T10:00:00.000Z'
  for (const index of [1, 2, 3]) {
    await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(index), now })
  }
  assert.deepEqual((await read()).session, session, '② dispatch keeps the session')

  await claimSubspvTask(box.root, 'task-0001', { now: '2026-01-01T10:01:00.000Z' })
  assert.deepEqual((await read()).session, session, '③ claim keeps the session')

  await markSubspvTaskDone(box.root, 'task-0001', { now: '2026-01-01T10:02:00.000Z', promote: true })
  assert.deepEqual((await read()).session, session, '④ done + promote keeps the session')

  const released = await releaseStoppedProjectTasks(box.root, {
    project: 'tools/alpha',
    queueRoot: box.root,
    now: '2026-01-01T10:03:00.000Z',
    logger: { warn() {} },
  })
  assert.equal(released.wrote, true, 'the release wrote the ledger')
  assert.deepEqual((await read()).session, session, '⑤ release keeps the session')

  // Malformed values are dropped instead of corrupting the field.
  await writeFile(stateFile, `${JSON.stringify({ spvProject: 'tools/alpha', session: { id: '   ', createdAt: 5 } })}\n`)
  const empty = await readState(stateFile)
  assert.equal(empty.session, null, 'an empty id is not a session')
  await writeFile(stateFile, `${JSON.stringify({ spvProject: 'tools/alpha', session: { id: 's-1', createdAt: 7 } })}\n`)
  const partial = await readState(stateFile)
  assert.deepEqual(partial.session, { id: 's-1' }, 'a non-string createdAt is dropped, the id survives')
  await writeFile(stateFile, `${JSON.stringify({ spvProject: 'tools/alpha', session: 'nope' })}\n`)
  assert.equal((await readState(stateFile)).session, null, 'a non-object session is dropped')
}

// ---------------------------------------------------------------- status and messages

async function testStatusBusy() {
  const box = await sandbox()
  const idle = await subspvStatus(box.root)
  assert.deepEqual(idle, { queued: 0, busy: false, lastReportAt: null, lastSyntheticReportAt: null, openQuestions: [], inbox: [] }, '④ idle: busy=false')
  assert.equal('running' in idle, false, 'subspv_status never exposes running')

  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  const busy = await subspvStatus(box.root)
  assert.equal(busy.busy, true, '④ a dispatched task makes busy=true')
  assert.equal(busy.queued, 1)
  assert.equal(JSON.stringify(busy).includes('≤2'), false)

  await claimSubspvTask(box.root, 'task-0001', { now: '2026-01-01T10:01:00.000Z' })
  assert.equal((await subspvStatus(box.root)).busy, true, 'claiming keeps busy=true while the task runs')
  await subspvMessageSpv(box.root, { kind: 'report', body: 'done', taskId: 'task-0001', now: '2026-01-01T10:02:00.000Z' })
  const finished = await subspvStatus(box.root)
  assert.equal(finished.busy, false, 'a report ends the task')
  assert.equal(finished.lastReportAt, '2026-01-01T10:02:00.000Z')
}

async function testReportOnlyOnce() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  await subspvMessageSpv(box.root, { kind: 'report', body: 'first', taskId: 'task-0001', now: '2026-01-01T10:01:00.000Z' })
  await assert.rejects(
    () => subspvMessageSpv(box.root, { kind: 'report', body: 'second', taskId: 'task-0001', now: '2026-01-01T10:02:00.000Z' }),
    /already reported/,
  )
  const reports = (await readdir(join(box.root, 'outbox'))).filter(name => name.endsWith('.json'))
  assert.equal(reports.length, 1, 'the second report writes no file')
  const ledger = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
  assert.equal(ledger.tasks['task-0001'].reportAt, '2026-01-01T10:01:00.000Z')
}

async function testSyntheticReportIsNotARealReport() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  const synthetic = await writeSyntheticReport(box.root, {
    taskId: 'task-0001',
    body: 'spv: 这一轮结束了，没有收到 report。',
    now: '2026-01-01T10:00:30.000Z',
  })
  assert.equal(synthetic.kind, 'report', 'the fallback is report-shaped for the injector')
  assert.equal(synthetic.synthetic, true, 'but it says it is synthetic')
  assert.equal(synthetic.taskId, 'task-0001')
  assert.equal(synthetic.thread, 'main')
  const before = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
  assert.equal(before.tasks['task-0001'].reportAt, undefined, 'a synthetic report does not set reportAt')

  // The real report is still accepted after the fallback, and it is the one that records reportAt.
  const real = await subspvMessageSpv(box.root, { kind: 'report', body: '补发：干完了。', taskId: 'task-0001', now: '2026-01-01T10:01:00.000Z' })
  assert.equal(real.released, true, 'a real report after a synthetic one is accepted')
  const ledger = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
  assert.equal(ledger.tasks['task-0001'].reportAt, '2026-01-01T10:01:00.000Z', 'only the real report records reportAt')

  // Once a real report exists, the host must not manufacture another placeholder.
  assert.equal(
    await writeSyntheticReport(box.root, { taskId: 'task-0001', body: 'again', now: '2026-01-01T10:02:00.000Z' }),
    null,
    'a real report suppresses a later synthetic report',
  )
  const reports = (await readdir(join(box.root, 'outbox'))).filter(name => name.endsWith('.json'))
  assert.equal(reports.length, 2, 'exactly the synthetic placeholder and the real report are on disk')
}

async function testQuestionDeadlineAndExpiry() {
  const box = await sandbox()
  const asked = '2026-01-01T10:00:00.000Z'
  const question = await subspvMessageSpv(box.root, { kind: 'question', body: 'which branch?', now: asked })
  assert.equal(question.deadlineAt, '2026-01-01T11:00:00.000Z', 'question deadline = askedAt + 1h')
  assert.equal(QUESTION_TIMEOUT_MS, 3_600_000)
  const [record] = await readQuestions(box.root)
  assert.equal(record.askedAt, asked)
  assert.equal(record.deadlineAt, '2026-01-01T11:00:00.000Z')
  assert.equal(record.resolvedAt, null)
  const open = await subspvStatus(box.root)
  assert.deepEqual(open.openQuestions, [{ id: question.id, deadlineAt: '2026-01-01T11:00:00.000Z' }])

  assert.deepEqual(await expireQuestions(box.root, '2026-01-01T10:59:59.999Z'), [], 'not yet: no notice')
  const due = await expireQuestions(box.root, '2026-01-01T11:00:00.000Z')
  assert.equal(due.length, 1, 'exactly at the deadline expires')
  assert.match(due[0].notice, /自行决定/)
  assert.deepEqual(await expireQuestions(box.root, '2026-01-01T11:00:00.001Z'), [], 'already resolved: no second notice')
  assert.equal((await readQuestions(box.root))[0].resolvedAt, '2026-01-01T11:00:00.000Z')
  assert.deepEqual((await subspvStatus(box.root)).openQuestions, [])
}

async function testInboxBuffersInOrder() {
  const box = await sandbox()
  const first = await writeSpvMessage(box.root, { body: 'first', thread: 'main', now: '2026-01-01T10:00:00.000Z' })
  const second = await writeSpvMessage(box.root, { body: 'second', thread: 'main', now: '2026-01-01T10:00:01.000Z' })
  assert.notEqual(first.id, second.id)
  const buffered = await readSpvMessages(box.root)
  assert.deepEqual(buffered.map(message => message.body), ['first', 'second'], 'buffer keeps write order')
  const status = await subspvStatus(box.root, { thread: 'main' })
  assert.deepEqual(status.inbox.map(message => message.body), ['first', 'second'])
  assert.deepEqual(await subspvStatus(box.root, { thread: 'other' }).then(value => value.inbox), [])
}

async function testQuestionInjectionCarriesDeadline() {
  const box = await sandbox()
  await withStateEnv(box, async () => {
    const text = formatResult({ kind: 'question', body: 'which branch?', deadlineAt: '2026-01-01T11:00:00.000Z' })
    assert.match(text, /which branch\?/)
    assert.match(text, /question deadline: 2026-01-01T11:00:00.000Z/)
  })
}

// ---------------------------------------------------------------- tools

/**
 * Regression for the silent failure: a session whose very first tool call is `dispatch_subspv` used to
 * leave the injector without `getAgent()`, so the subspv report was never consumed. Mount the injector
 * first (like a live session), then dispatch and write a report; the report must arrive by itself.
 */
async function testFirstDispatchSubspvRecordsTheSessionAgent() {
  const box = await sandbox()
  const p = await panel()
  let stop
  try {
    const added = await cli(box, ['deployment', 'add', 'tools/alpha', '--repo', 'nihaoWX/alpha', '--state-dir', box.state, '--queue-dir', box.queue, '--port', String(p.port)])
    assert.equal(added.status, 0, added.stderr)
    await withStateEnv(box, async () => {
      const state = { agent: undefined }
      const injected = []
      const agent = { id: 'session-agent', followup() {} }
      const tools = defineSpvTools(undefined, state, { stateDir: box.state, startSubspvHost: async () => ({ started: false }) })
      const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
      assert.ok(dispatch)
      stop = startResultInjector({
        queues: [{ root: box.root }],
        getAgent: () => state.agent,
        inject: (_agent, text, message) => injected.push({ text, message }),
        logger: { warn() {} },
        intervalMs: 20,
        dataRoot: box.data,
      })
      // `startResultInjector` takes its mount baseline synchronously, before the report exists;
      // otherwise this would be the documented "old result at mount" case, not the bug being fixed.

      const dispatched = await dispatch.execute({
        project: 'tools/alpha',
        goal: 'prove the first dispatch keeps the session handle',
        acceptance: 'the report arrives without another tool call',
      }, { agent })
      assert.equal(dispatched.state, 'queued-to-subspv')

      const report = await subspvMessageSpv(box.root, {
        kind: 'report',
        body: 'subspv report arrived by itself',
        taskId: dispatched.id,
        thread: dispatched.thread,
      })
      assert.equal(report.released, true)

      await waitUntil(() => injected.length === 1, 'the subspv report to be injected')
      assert.match(injected[0].text, /subspv report arrived by itself/)
      assert.equal(state.agent, agent, 'dispatch_subspv remembers the session agent')
      await waitUntil(
        async () => (await readdir(join(box.root, 'outbox', 'read')).catch(() => [])).length === 1,
        'the report to be consumed',
      )
    })
  } finally {
    stop?.()
    await p.close()
  }
}

/**
 * 句柄记录不能依赖模型先调哪个工具：对 `defineSpvTools()` 返回的每个工具各起一份新状态，
 * 用它作为**第一次**调用，断言 `exec.agent` 已被记下。以后新增工具会自动进入这个循环。
 */
async function testEveryToolRecordsTheFirstAgent() {
  const box = await sandbox()
  await withStateEnv(box, async () => {
    const tools = defineSpvTools(undefined, { agent: undefined }, {})
    assert.equal(tools.length, 9, 'the guarded tool table is the nine registered tools; update this count deliberately')
    for (const tool of tools) {
      const state = { agent: undefined }
      const scoped = defineSpvTools(undefined, state, {}).find(item => item.name === tool.name)
      assert.ok(scoped, `${tool.name} is registered`)
      const agent = { id: `first-${tool.name}` }
      try {
        // 参数错误在执行体里抛，但包装层必须先发生；这里只关心句柄是否被记下。
        await scoped.execute({}, { agent })
      } catch {
        // expected for tools with required arguments
      }
      assert.equal(state.agent, agent, `${tool.name} records the session agent on its first call`)
    }
  })
}

async function testToolDispatchAndWaitingNote() {
  const box = await sandbox()
  const p = await panel()
  try {
    const added = await cli(box, ['deployment', 'add', 'tools/alpha', '--repo', 'nihaoWX/alpha', '--state-dir', box.state, '--queue-dir', box.queue, '--port', String(p.port)])
    assert.equal(added.status, 0, added.stderr)
    await withStateEnv(box, async () => {
      // Production SPV sessions have no deployment identity: `apply()` leaves root undefined. The
      // dispatch must still put the shared ledger under the SPV state dir, not under a deployment.
      const tools = defineSpvTools(undefined, {}, { stateDir: box.state, startSubspvHost: async () => ({ started: false }) })
      const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
      assert.ok(dispatch)
      const sent = []
      for (let index = 1; index <= 3; index += 1) {
        sent.push(await dispatch.execute({
          project: 'tools/alpha',
          goal: `goal ${index}`,
          acceptance: `accept ${index}`,
          allowMerge: index === 2,
          thread: 'main',
        }, {}))
      }
      assert.deepEqual(sent.map(value => value.state), ['queued-to-subspv', 'queued-to-subspv', 'waiting-slot'])
      assert.equal(sent[2].note, '排队中：当前 2 个 subspv 在跑')
      assert.deepEqual(sent.map(value => value.queued), [true, true, true])
      assert.equal((await pendingNames(box.root)).length, 3)
      const files = await readPendingTasks(box.root)
      assert.equal(files.find(task => task.goal === 'goal 2').allowMerge, true)
      assert.equal(files.every(task => task.requestedBy === 'spv'), true)
      const ledger = JSON.parse(await readFile(statePathOf(box.root), 'utf8'))
      assert.equal(ledger.running.length, 2)
      assert.equal(ledger.waiting.length, 1)
    })
  } finally {
    await p.close()
  }
}

async function testDispatchSubspvRecordsTheProductionLedger() {
  const real = fileURLToPath(new URL('../target/release/wca-tools', import.meta.url))
  try {
    await access(real)
  } catch {
    process.stdout.write('SKIP real wca-tools binary is not built\n')
    return
  }
  const box = await sandbox()
  const p = await panel()
  const savedBin = process.env.WCA_TOOLS_BIN
  try {
    const added = await cli(box, ['deployment', 'add', 'tools/alpha', '--repo', 'nihaoWX/alpha', '--state-dir', box.state, '--queue-dir', box.queue, '--port', String(p.port)])
    assert.equal(added.status, 0, added.stderr)
    await withStateEnv(box, async () => {
      process.env.WCA_TOOLS_BIN = real
      const tools = defineSpvTools(undefined, {}, { stateDir: box.state, startSubspvHost: async () => ({ started: false }) })
      const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
      const sent = await dispatch.execute({
        project: 'tools/alpha',
        goal: 'record the subspv production path',
        acceptance: 'the ledger row exists',
        thread: 'main',
      }, {})
      assert.equal(sent.state, 'queued-to-subspv')
      const row = await get(sent.id, { dataRoot: box.data, env: { WHEELCHAIR_AGENT_HOME: box.data } })
      assert.equal(row.ok, true, JSON.stringify(row))
      assert.equal(row.dispatch.actor, 'spv')
      assert.equal(row.dispatch.target, 'subspv')
      assert.equal(row.dispatch.project, 'tools/alpha')
      assert.equal(row.dispatch.thread, 'main')
      assert.equal(row.dispatch.ask, 'record the subspv production path')
      assert.ok((await readdir(dirsOf(box.root).pending)).includes(`${sent.id}.json`), 'the task file and the row coexist')
    })
    process.stdout.write('PASS dispatch_subspv records the real ledger through the production tool\n')
  } finally {
    if (savedBin === undefined) delete process.env.WCA_TOOLS_BIN
    else process.env.WCA_TOOLS_BIN = savedBin
    await p.close()
  }
}

async function testDispatchWritesNoFileWhenProjectResolutionFails() {
  const box = await sandbox()
  await withStateEnv(box, async () => {
    const tools = defineSpvTools(join(box.state, 'spv'), {}, {})
    const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
    await assert.rejects(
      () => dispatch.execute({ project: 'tools/missing', goal: 'do it', acceptance: 'done' }, {}),
      /no deployment for project "tools\/missing"/,
    )
    assert.deepEqual(await pendingNames(box.root), [], 'no task file when project resolution fails')
  })
}

async function testDispatchWritesNoFileWhenAdmissionFails() {
  const box = await sandbox()
  const p = await panel({ putStatus: 500 })
  try {
    const added = await cli(box, ['deployment', 'add', 'tools/alpha', '--repo', 'nihaoWX/alpha', '--state-dir', box.state, '--queue-dir', box.queue, '--port', String(p.port)])
    assert.equal(added.status, 0, added.stderr)
    await withStateEnv(box, async () => {
      // Production SPV sessions have no deployment identity: `apply()` leaves root undefined. The
      // dispatch must still put the shared ledger under the SPV state dir, not under a deployment.
      const tools = defineSpvTools(undefined, {}, { stateDir: box.state, startSubspvHost: async () => ({ started: false }) })
      const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
      await assert.rejects(
        () => dispatch.execute({ project: 'tools/alpha', goal: 'do it', acceptance: 'done' }, {}),
        error => /could not let "subspv:alpha" dispatch into tools\/alpha/.test(error.message) && /Nothing was queued/.test(error.message),
      )
      assert.deepEqual(await pendingNames(box.root), [], 'no task file when admission fails')
    })
  } finally {
    await p.close()
  }
}

async function testDispatchStartsHostBeforeWritingTask() {
  const box = await sandbox()
  const p = await panel()
  try {
    const added = await cli(box, ['deployment', 'add', 'tools/alpha', '--repo', 'nihaoWX/alpha', '--state-dir', box.state, '--queue-dir', box.queue, '--port', String(p.port)])
    assert.equal(added.status, 0, added.stderr)
    await withStateEnv(box, async () => {
      const calls = []
      const tools = defineSpvTools(undefined, {}, {
        stateDir: box.state,
        startSubspvHost: async project => {
          calls.push({ project, pending: (await pendingNames(box.root)).length })
          return { project, started: true }
        },
      })
      const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
      await dispatch.execute({ project: 'tools/alpha', goal: 'do it', acceptance: 'done' }, {})
      assert.deepEqual(calls, [{ project: 'tools/alpha', pending: 0 }], 'the host starts before any task file exists')
      assert.equal((await pendingNames(box.root)).length, 1, 'the task is written after the start')
    })
  } finally {
    await p.close()
  }
}

async function testDispatchWritesNoFileWhenHostStartFails() {
  const box = await sandbox()
  const p = await panel()
  try {
    const added = await cli(box, ['deployment', 'add', 'tools/alpha', '--repo', 'nihaoWX/alpha', '--state-dir', box.state, '--queue-dir', box.queue, '--port', String(p.port)])
    assert.equal(added.status, 0, added.stderr)
    await withStateEnv(box, async () => {
      const tools = defineSpvTools(undefined, {}, {
        stateDir: box.state,
        startSubspvHost: async () => {
          throw new Error('could not start the subspv host for "tools/alpha": nope. Nothing was queued.')
        },
      })
      const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
      await assert.rejects(
        () => dispatch.execute({ project: 'tools/alpha', goal: 'do it', acceptance: 'done' }, {}),
        /could not start the subspv host/,
      )
      assert.deepEqual(await pendingNames(box.root), [], 'no task file when the host cannot start')
    })
  } finally {
    await p.close()
  }
}

async function testSubspvMessageBuffersThroughTool() {
  const box = await sandbox()
  const p = await panel()
  try {
    const added = await cli(box, ['deployment', 'add', 'tools/alpha', '--repo', 'nihaoWX/alpha', '--state-dir', box.state, '--queue-dir', box.queue, '--port', String(p.port)])
    assert.equal(added.status, 0, added.stderr)
    await withStateEnv(box, async () => {
      const state = { agent: undefined }
      const agent = { id: 'session-agent' }
      const tools = defineSpvTools(join(box.state, 'spv'), state, {})
      const send = tools.find(tool => tool.name === 'message_subspv')
      const first = await send.execute({ project: 'tools/alpha', body: 'context one' }, { agent })
      const second = await send.execute({ project: 'tools/alpha', body: 'context two' }, { agent })
      assert.equal(state.agent, agent, 'message_subspv remembers the session agent')
      assert.equal(first.buffered, true)
      assert.notEqual(first.id, second.id)
      const buffered = await readSpvMessages(box.root)
      assert.deepEqual(buffered.map(message => message.body), ['context one', 'context two'])
    })
  } finally {
    await p.close()
  }
}

async function testNotifyWritesUserInbox() {
  const box = await sandbox()
  const inbox = join(box.data, 'inbox')
  const item = await createSubspvMessage(inbox, { body: '合并了 #12', mergedBySubspv: true })
  assert.equal(item.kind, 'subspv_message')
  assert.match(item.body, /由 subspv 合并/)
  const stored = JSON.parse(await readFile(join(inbox, `${item.id}.json`), 'utf8'))
  assert.equal(stored.kind, 'subspv_message')
  assert.match(stored.body, /由 subspv 合并/)
}

async function testToolSharesSlotBudgetAcrossDeployments() {
  const box = await sandbox()
  const stateBeta = join(box.base, 'state-beta')
  const queueBeta = join(stateBeta, 'spv')
  const p = await panel()
  const pBeta = await panel()
  try {
    for (const [project, stateDir, queueDir, port] of [
      ['tools/alpha', box.state, box.queue, p.port],
      ['tools/beta', stateBeta, queueBeta, pBeta.port],
    ]) {
      const added = await cli(box, [
        'deployment', 'add', project,
        '--repo', `nihaoWX/${project.split('/').at(-1)}`,
        '--state-dir', stateDir,
        '--queue-dir', queueDir,
        '--port', String(port),
      ])
      assert.equal(added.status, 0, added.stderr)
    }
    await withStateEnv(box, async () => {
      // Production SPV sessions have no deployment identity: `apply()` leaves root undefined. The
      // dispatch must still put the shared ledger under the SPV state dir, not under a deployment.
      const tools = defineSpvTools(undefined, {}, { stateDir: box.state, startSubspvHost: async () => ({ started: false }) })
      const dispatch = tools.find(tool => tool.name === 'dispatch_subspv')
      const sent = []
      for (const project of ['tools/alpha', 'tools/beta', 'tools/alpha']) {
        sent.push(await dispatch.execute({ project, goal: `goal ${project}`, acceptance: 'done' }, {}))
      }
      // Two different subspv deployments consume ONE SPV project's two slots.
      assert.deepEqual(sent.map(value => value.state), ['queued-to-subspv', 'queued-to-subspv', 'waiting-slot'])
      const sharedLedger = join(box.state, 'subspv', 'state.json')
      const ledger = JSON.parse(await readFile(sharedLedger, 'utf8'))
      assert.equal(ledger.spvProject, box.state, 'the ledger names the SPV project, never the subspv deployment')
      assert.deepEqual(ledger.running, [sent[0].id, sent[1].id])
      assert.deepEqual(ledger.waiting, [sent[2].id])

      // The second deployment's queue has no ledger of its own: the state file is SPV-wide.
      const rootBeta = join(stateBeta, 'subspv')
      await assert.rejects(access(join(rootBeta, 'state.json')), 'the deployment queue must not grow a local ledger')
      await claimSubspvTask(rootBeta, sent[1].id, { now: '2026-01-01T10:01:00.000Z' })
      assert.equal((await subspvStatus(rootBeta)).busy, true, 'a claimed task keeps busy=true without a local ledger')

      // A report written from the other deployment frees the shared slot and can promote the waiter.
      await subspvMessageSpv(rootBeta, {
        kind: 'report', body: 'done', taskId: sent[1].id, now: '2026-01-01T10:02:00.000Z',
      })
      const afterReport = JSON.parse(await readFile(sharedLedger, 'utf8'))
      assert.deepEqual(afterReport.running, [sent[0].id])
      assert.deepEqual(afterReport.waiting, [sent[2].id])
      const promoted = await promoteWaitingTasks('spv', '2026-01-01T10:03:00.000Z', { root: join(box.state, 'subspv') })
      assert.deepEqual(promoted.map(task => task.id), [sent[2].id], 'promotion works across deployments')
      const promotedFile = JSON.parse(await readFile(join(box.root, 'pending', `${sent[2].id}.json`), 'utf8'))
      assert.equal(promotedFile.state, 'queued-to-subspv')
    })
  } finally {
    await p.close()
    await pBeta.close()
  }
}

try {
  await testWriteClaimComplete()
  await testMissingPendingWarnsOncePerPath()
  await testSlotBudgetAndPromotion()
  await testDonePromotesWaiting()
  await testPromotionMissingFileField()
  await testPromoteDefaultsToSpvStateDir()
  await testPromotionPicksOldestWaiting()
  await testCorruptStateReadsEmpty()
  await testSessionSurvivesEveryLedgerWrite()
  await testStatusBusy()
  await testReportOnlyOnce()
  await testSyntheticReportIsNotARealReport()
  await testQuestionDeadlineAndExpiry()
  await testInboxBuffersInOrder()
  await testQuestionInjectionCarriesDeadline()
  await testFirstDispatchSubspvRecordsTheSessionAgent()
  await testEveryToolRecordsTheFirstAgent()
  await testToolDispatchAndWaitingNote()
  await testDispatchSubspvRecordsTheProductionLedger()
  await testToolSharesSlotBudgetAcrossDeployments()
  await testDispatchWritesNoFileWhenProjectResolutionFails()
  await testDispatchWritesNoFileWhenAdmissionFails()
  await testDispatchStartsHostBeforeWritingTask()
  await testDispatchWritesNoFileWhenHostStartFails()
  await testSubspvMessageBuffersThroughTool()
  await testNotifyWritesUserInbox()
  process.stdout.write('ok\n')
} catch (error) {
  process.stderr.write(`not ok: ${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  for (const base of SANDBOXES) await rm(base, { recursive: true, force: true }).catch(() => {})
}
