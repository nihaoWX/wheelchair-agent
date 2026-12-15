#!/usr/bin/env node
/**
 * tests/test-dispatch-ledger.mjs — the write side of the dispatch ledger.
 *
 * The CLI contract is exercised through a fake `wca-tools` binary so every failure semantic can be
 * produced deterministically; one end-to-end case runs the real release binary when it exists. The
 * properties are the ones the dispatch path depends on: register before the pending file, idempotent
 * duplicate handling, refusal on a real conflict, degrade-and-deliver on storage failures, one
 * anomaly for a broken ledger, and no ledger call at all for a message to a live worker.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { advance, get, recordDispatch, ANOMALY_TITLE, PARENT_ANOMALY_TITLE, QUEUE_ANOMALY_TITLE } from '../src/shared/dispatch-ledger.js'
import { submitMessage, submitTask } from '../src/spv/dispatch.js'
import { advanceDispatches, startInboxWatcher } from '../src/spv/inbox/watcher.js'
import { dirsOf } from '../src/shared/queue.js'
import { searchEntries } from '../src/shared/box.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = dirname(HERE)
const TEMPS = []
let passed = 0

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  TEMPS.push(dir)
  return dir
}

function ok(name) {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

async function queue(prefix = 'wca-dl-queue-') {
  const root = await tempDir(prefix)
  await mkdir(join(root, 'pending'), { recursive: true })
  await mkdir(join(root, 'done'), { recursive: true })
  return dirsOf(root)
}

async function jsonLines(file) {
  try {
    return (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const sub = argv[argv.length - 1]
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
const here = new URL('.', import.meta.url)
const pendingBefore = process.env.QUEUE_PENDING === undefined
  ? null
  : existsSync(join(process.env.QUEUE_PENDING, input.id + '.json'))
appendFileSync(new URL('calls.jsonl', here), JSON.stringify({ sub, argv, input, pendingBefore }) + '\\n')
const behaviorFile = new URL('behavior.json', here)
const behavior = JSON.parse(readFileSync(behaviorFile, 'utf8'))
const list = behavior[sub] ?? []
let next
if (list.length > 1) {
  next = list.shift()
  writeFileSync(behaviorFile, JSON.stringify({ ...behavior, [sub]: list }) + String.fromCharCode(10))
} else {
  next = list[0]
}
if (next === 'success') {
  const dispatch = {
    ...input,
    state: 'dispatched',
    ticket_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
  process.stdout.write(JSON.stringify({ ok: true, dispatch }) + '\\n')
} else if (next === 'slow') {
  await new Promise(resolve => setTimeout(resolve, 500))
  process.stdout.write(JSON.stringify({ ok: true, dispatch: { ...input, state: 'dispatched' } }) + '\\n')
} else {
  process.stdout.write(JSON.stringify(next) + '\\n')
}
`

async function fakeBinary(dir, behavior) {
  await writeFile(join(dir, 'fake.mjs'), FAKE, { mode: 0o755 })
  await chmod(join(dir, 'fake.mjs'), 0o755)
  await writeFile(join(dir, 'behavior.json'), `${JSON.stringify(behavior, null, 2)}\n`)
  return join(dir, 'fake.mjs')
}

function ledgerOptions(dataRoot, binary) {
  return {
    dataRoot,
    env: {
      WCA_TOOLS_BIN: binary,
      WHEELCHAIR_AGENT_HOME: dataRoot,
      QUEUE_PENDING: '',
    },
  }
}

async function submit(dirs, dataRoot, binary) {
  return submitTask(dirs, {
    project: 'tools/demo',
    task: 'do it',
    thread: 'main',
    ledger: ledgerOptions(dataRoot, binary),
  })
}

async function testSuccessRegistersBeforePending() {
  const dir = await tempDir('wca-dl-success-')
  const binary = await fakeBinary(dir, { register: ['success'] })
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const options = ledgerOptions(dataRoot, binary)
  options.env.QUEUE_PENDING = dirs.pending
  const record = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'do it',
    thread: 'main',
    ledger: options,
  })
  const calls = await jsonLines(join(dir, 'calls.jsonl'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sub, 'register')
  assert.equal(calls[0].pendingBefore, false, 'register runs before pending/ exists')
  assert.equal(calls[0].input.id, record.id)
  assert.equal(calls[0].input.parent_id, null)
  assert.equal(calls[0].input.actor, 'spv')
  assert.equal(calls[0].input.target, 'worker')
  assert.equal(calls[0].input.project, 'tools/demo')
  assert.equal(calls[0].input.thread, 'main')
  assert.equal(calls[0].input.ask, 'do it')
  assert.deepEqual(JSON.parse(await readFile(join(dirs.pending, `${record.id}.json`), 'utf8')).text, 'do it')
  ok('register succeeds, runs before the pending file, and uses the spv/worker identity')
}

async function testSubspvActorAndTarget() {
  const dir = await tempDir('wca-dl-subspv-')
  const binary = await fakeBinary(dir, { register: ['success'] })
  const dataRoot = await tempDir('wca-dl-data-')
  const root = await tempDir('wca-dl-subspv-queue-')
  const subspvRoot = join(root, 'subspv')
  await mkdir(join(subspvRoot, 'pending'), { recursive: true })
  await mkdir(join(subspvRoot, 'done'), { recursive: true })
  const dirs = dirsOf(subspvRoot)
  const record = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'do it',
    thread: 'main',
    source: 'subspv_tools',
    target: 'subspv',
    parentId: 'parent-1',
    ledger: ledgerOptions(dataRoot, binary),
  })
  const calls = await jsonLines(join(dir, 'calls.jsonl'))
  assert.equal(calls[0].input.actor, 'subspv:tools/demo')
  assert.equal(calls[0].input.target, 'subspv')
  assert.equal(calls[0].input.parent_id, 'parent-1')
  assert.ok(record.id)
  ok('a subspv queue gets actor subspv:<project> and target subspv')
}

async function testCliActorIsOperator() {
  const dir = await tempDir('wca-dl-cli-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, { register: ['success'] })
  await submitTask(dirs, {
    project: 'tools/demo',
    task: 'from the CLI',
    thread: 'main',
    source: 'cli',
    ledger: ledgerOptions(dataRoot, binary),
  })
  const calls = await jsonLines(join(dir, 'calls.jsonl'))
  assert.equal(calls[0].input.actor, 'operator')
  assert.equal(calls[0].input.target, 'worker')
  ok('a CLI dispatch is recorded as operator')
}

async function testDuplicateSameIsIdempotent() {
  const dir = await tempDir('wca-dl-dupe-')
  const dataRoot = await tempDir('wca-dl-data-')
  const binary = await fakeBinary(dir, {
    register: [{ ok: false, code: 'duplicate_id', message: 'already there' }],
    get: [{
      ok: true,
      dispatch: {
        id: 'd-same',
        parent_id: null,
        actor: 'spv',
        target: 'worker',
        project: 'tools/demo',
        thread: 'main',
        ask: 'do it',
        state: 'dispatched',
        ticket_id: null,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    }],
  })
  const result = await recordDispatch(
    { id: 'd-same', parent_id: null, actor: 'spv', target: 'worker', project: 'tools/demo', thread: 'main', ask: 'do it' },
    ledgerOptions(dataRoot, binary),
  )
  assert.equal(result.ok, true)
  assert.equal(result.duplicate, true)
  const calls = await jsonLines(join(dir, 'calls.jsonl'))
  assert.deepEqual(calls.map(call => call.sub), ['register', 'get'])
  ok('duplicate_id with identical fields is idempotent')
}

async function testDuplicateDifferentFieldsRefuses() {
  const dir = await tempDir('wca-dl-conflict-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, {
    register: [{ ok: false, code: 'duplicate_id', message: 'already there' }],
    get: [{
      ok: true,
      dispatch: {
        id: 'fixed',
        parent_id: null,
        actor: 'spv',
        target: 'worker',
        project: 'tools/demo',
        thread: 'other',
        ask: 'different ask',
        state: 'dispatched',
        ticket_id: null,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    }],
  })
  await assert.rejects(
    submitTask(dirs, { project: 'tools/demo', task: 'do it', thread: 'main', ledger: ledgerOptions(dataRoot, binary) }),
    error => error.code === 'duplicate_id' && /different fields: .*thread.*ask/.test(error.message),
  )
  assert.deepEqual(await readdir(dirs.pending), [])
  const calls = await jsonLines(join(dir, 'calls.jsonl'))
  assert.deepEqual(calls.map(call => call.sub), ['register', 'get'])
  ok('a duplicate id with different fields is refused before anything is queued')
}

async function testDuplicateGetFailureDegrades() {
  const dir = await tempDir('wca-dl-dupe-get-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, {
    register: [{ ok: false, code: 'duplicate_id', message: 'already there' }],
    get: [{ ok: false, code: 'storage_error', message: 'database is busy' }],
  })
  const record = await submitTask(dirs, { project: 'tools/demo', task: 'do it', thread: 'main', ledger: ledgerOptions(dataRoot, binary) })
  assert.ok((await readdir(dirs.pending)).includes(`${record.id}.json`), 'a failed duplicate check still delivers')
  assert.deepEqual((await jsonLines(join(dir, 'calls.jsonl'))).map(call => call.sub), ['register', 'get'])
  const found = await searchEntries(dataRoot, { query: ANOMALY_TITLE, status: 'all' })
  assert.equal((found.entries ?? []).length, 1, 'the read failure is degraded, not a refusal')
  ok('a duplicate_id whose get() fails degrades to delivery plus one anomaly')
}

async function testBadInputRefuses() {
  const dir = await tempDir('wca-dl-bad-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, { register: [{ ok: false, code: 'bad_input', message: 'bad actor' }] })
  await assert.rejects(
    submitTask(dirs, { project: 'tools/demo', task: 'do it', thread: 'main', ledger: ledgerOptions(dataRoot, binary) }),
    error => error.code === 'bad_input',
  )
  assert.deepEqual(await readdir(dirs.pending), [])
  ok('bad_input refuses the dispatch and leaves pending/ empty')
}

async function testStorageRetrySucceeds() {
  const dir = await tempDir('wca-dl-retry-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, {
    register: [
      { ok: false, code: 'storage_error', message: 'database is busy' },
      'success',
    ],
  })
  const record = await submitTask(dirs, { project: 'tools/demo', task: 'do it', thread: 'main', ledger: ledgerOptions(dataRoot, binary) })
  const calls = await jsonLines(join(dir, 'calls.jsonl'))
  assert.equal(calls.length, 2, 'one retry')
  assert.ok(record.id)
  assert.ok((await readdir(dirs.pending)).includes(`${record.id}.json`), 'delivered after the retry')
  const found = await searchEntries(dataRoot, { query: ANOMALY_TITLE, status: 'all' }).catch(() => ({ entries: [] }))
  assert.equal((found.entries ?? []).length, 0, 'a recovered ledger writes no anomaly')
  ok('storage_error retries once and then records the dispatch')
}

async function testStorageFailureDegrades() {
  const dir = await tempDir('wca-dl-degrade-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, {
    register: [
      { ok: false, code: 'storage_error', message: 'database is busy' },
      { ok: false, code: 'storage_error', message: 'database is busy' },
    ],
  })
  const record = await submitTask(dirs, { project: 'tools/demo', task: 'do it', thread: 'main', ledger: ledgerOptions(dataRoot, binary) })
  assert.equal((await jsonLines(join(dir, 'calls.jsonl'))).length, 2)
  assert.ok((await readdir(dirs.pending)).includes(`${record.id}.json`), 'delivered despite the ledger failure')
  const found = await searchEntries(dataRoot, { query: ANOMALY_TITLE, status: 'all' }).catch(() => ({ entries: [] }))
  assert.equal((found.entries ?? []).length, 1, 'one anomaly for the degraded ledger')
  ok('a persistent storage_error delivers and records one anomaly')
}

async function testBinaryMissingRecordsOneAnomaly() {
  const dataRoot = await tempDir('wca-dl-missing-')
  const dirs = await queue()
  const binary = join(dataRoot, 'does-not-exist')
  const one = await submitTask(dirs, { project: 'tools/demo', task: 'do it', thread: 'main', ledger: ledgerOptions(dataRoot, binary) })
  const two = await submitTask(dirs, { project: 'tools/demo', task: 'do it again', thread: 'main', ledger: ledgerOptions(dataRoot, binary) })
  assert.ok(one.id && two.id)
  assert.equal((await readdir(dirs.pending)).length, 2, 'both dispatches are delivered')
  const found = await searchEntries(dataRoot, { query: ANOMALY_TITLE, status: 'all' })
  assert.equal((found.entries ?? []).length, 1, 'binary missing does not spam the box')
  ok('a missing binary delivers, and repeated failures share one anomaly')
}

async function testTimeoutDegrades() {
  const dir = await tempDir('wca-dl-timeout-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, { register: ['slow'] })
  const record = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'do it',
    thread: 'main',
    ledger: { ...ledgerOptions(dataRoot, binary), timeoutMs: 40 },
  })
  assert.ok(record.id)
  assert.ok((await readdir(dirs.pending)).includes(`${record.id}.json`))
  ok('a timeout is a degraded ledger: the dispatch is still delivered')
}

async function testInstalledBinDirIsFound() {
  const real = join(REPO_ROOT, 'target/release/wca-tools')
  try {
    await access(real, constants.X_OK)
  } catch {
    process.stdout.write('SKIP real wca-tools binary is not built\n')
    return
  }
  const dataRoot = await tempDir('wca-dl-installed-')
  const binDir = await tempDir('wca-dl-bin-')
  const installed = join(binDir, 'wca-tools')
  await copyFile(real, installed)
  await chmod(installed, 0o755)
  const dirs = await queue()
  const env = { SPV_BIN_DIR: binDir, WHEELCHAIR_AGENT_HOME: dataRoot, PATH: '', HOME: dataRoot }
  const record = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'installed layout',
    thread: 'main',
    ledger: { dataRoot, env },
  })
  assert.ok((await readdir(dirs.pending)).includes(`${record.id}.json`))
  const db = await access(join(dataRoot, 'dispatch.db')).then(() => true, () => false)
  assert.equal(db, true, 'the installed layout really creates dispatch.db')
  const readBack = await get(record.id, { dataRoot, env })
  assert.equal(readBack.ok, true)
  assert.equal(readBack.dispatch.ask, 'installed layout')
  ok('an installed BIN_DIR layout (src/ + wca-tools) really records and reads back')
}

async function testTimeoutKillsTheProcessGroup() {
  const dir = await tempDir('wca-dl-timeout-group-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const marker = join(dir, 'grandchild.pid')
  const binary = join(dir, 'wrapper.sh')
  await writeFile(binary, '#!/bin/sh\nsleep 30 &\nprintf "%s" "$!" > "$WCA_TIMEOUT_MARKER"\nwait\n', { mode: 0o755 })
  await chmod(binary, 0o755)
  const record = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'timeout group',
    thread: 'main',
    ledger: {
      ...ledgerOptions(dataRoot, binary),
      env: { ...ledgerOptions(dataRoot, binary).env, WCA_TIMEOUT_MARKER: marker },
      timeoutMs: 100,
    },
  })
  assert.ok((await readdir(dirs.pending)).includes(`${record.id}.json`))
  const pid = Number(await readFile(marker, 'utf8'))
  assert.ok(pid > 0)
  let alive = true
  for (let attempt = 0; attempt < 20 && alive; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100))
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
  }
  assert.equal(alive, false, 'the shell wrapper grandchild is gone within 2 s')
  ok('a timeout kills the whole process group, including the shell wrapper child')
}

async function testSubmitMessageNeverUsesTheLedger() {
  const dir = await tempDir('wca-dl-message-')
  const dataRoot = await tempDir('wca-dl-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, { register: ['success'] })
  const saved = process.env.WCA_TOOLS_BIN
  process.env.WCA_TOOLS_BIN = binary
  try {
    const result = await submitMessage(dirs, { project: 'tools/demo', thread: 'main', text: 'hello', attemptKey: 'a1' })
    assert.equal(result.duplicate, false)
  } finally {
    if (saved === undefined) delete process.env.WCA_TOOLS_BIN
    else process.env.WCA_TOOLS_BIN = saved
  }
  assert.equal((await jsonLines(join(dir, 'calls.jsonl'))).length, 0, 'submitMessage never writes a ledger row')
  ok('submitting a message to a live worker makes zero ledger calls')
}

async function testPendingWriteFailureMarksTheRowFailed() {
  const real = join(REPO_ROOT, 'target/release/wca-tools')
  try {
    await access(real, constants.X_OK)
  } catch {
    process.stdout.write('SKIP real wca-tools binary is not built\n')
    return
  }
  if (process.getuid?.() === 0) {
    process.stdout.write('SKIP the write-failure case cannot chmod as root\n')
    return
  }
  const dataRoot = await tempDir('wca-dl-phantom-')
  const dirs = await queue()
  await chmod(dirs.pending, 0o555)
  let failed
  try {
    await assert.rejects(
      () => submitTask(dirs, {
        project: 'tools/demo',
        task: 'write must fail',
        thread: 'main',
        ledger: { dataRoot, env: { WHEELCHAIR_AGENT_HOME: dataRoot } },
      }),
      error => {
        failed = error
        return error?.code === 'EACCES' && typeof error.dispatchId === 'string'
      },
    )
  } finally {
    await chmod(dirs.pending, 0o755)
  }
  const readBack = await get(failed.dispatchId, { dataRoot, env: { WHEELCHAIR_AGENT_HOME: dataRoot } })
  assert.equal(readBack.ok, true)
  assert.equal(readBack.dispatch.state, 'failed', 'the phantom row is explainable, not left dispatched')
  const found = await searchEntries(dataRoot, { query: QUEUE_ANOMALY_TITLE, status: 'all' })
  assert.equal((found.entries ?? []).length, 1, 'the failed queue write leaves one explainable anomaly')
  ok('a pending write failure marks the recorded row failed and writes one anomaly')
}

async function testRealBinaryAdvanceMapping() {
  const real = join(REPO_ROOT, 'target/release/wca-tools')
  try {
    await access(real, constants.X_OK)
  } catch {
    process.stdout.write('SKIP real wca-tools binary is not built\n')
    return
  }
  const { DatabaseSync } = await import('node:sqlite')
  const dataRoot = await tempDir('wca-dl-advance-')
  const stateDir = await tempDir('wca-dl-advance-state-')
  const env = { WHEELCHAIR_AGENT_HOME: dataRoot, WCA_TOOLS_BIN: real }
  const options = { dataRoot, env }

  // --- worker rows: accepted -> running -> done, plus failed and unknown outcomes.
  const workerQueue = await queue()
  const worker = await submitTask(workerQueue, {
    project: 'tools/demo',
    task: 'worker mapping',
    thread: 'worker-map',
    ledger: { dataRoot, env },
  })
  const stopped = await submitTask(workerQueue, {
    project: 'tools/demo',
    task: 'worker stopped',
    thread: 'worker-stopped',
    ledger: { dataRoot, env },
  })
  const unknown = await submitTask(workerQueue, {
    project: 'tools/demo',
    task: 'worker unknown',
    thread: 'worker-unknown',
    ledger: { dataRoot, env },
  })
  const database = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'))
  database.exec('CREATE TABLE ticket(id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const ticketOf = (id, value) => database.prepare('INSERT INTO ticket(id, value) VALUES (?, ?)').run(id, JSON.stringify(value))
  const ticketValue = (queueId, extra = {}) => ({
    mandate: { basis: { scope: { queueId } } },
    assignments: [],
    ...extra,
  })
  ticketOf('ticket-worker', ticketValue(worker.id))
  ticketOf('ticket-stopped', ticketValue(stopped.id, {
    assignments: [{ id: 'a1', state: 'ended', startedAt: '2026-12-15T00:00:01.000Z', endedAt: '2026-12-15T00:00:02.000Z' }],
    ended: { at: '2026-12-15T00:00:02.000Z', by: 'human', outcome: 'stopped' },
  }))
  ticketOf('ticket-unknown', ticketValue(unknown.id, {
    assignments: [{ id: 'a1', state: 'ended', startedAt: '2026-12-15T00:00:01.000Z' }],
    ended: { at: '2026-12-15T00:00:02.000Z', by: 'executor', outcome: 'future-outcome' },
  }))
  database.close()

  let result = await advance([stateDir], options)
  assert.equal(result.ok, true)
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
  assert.equal((await get(worker.id, options)).dispatch.state, 'accepted')
  assert.equal((await get(worker.id, options)).dispatch.ticket_id, 'ticket-worker')
  assert.equal((await get(stopped.id, options)).dispatch.state, 'failed')
  assert.equal((await get(unknown.id, options)).dispatch.state, 'running', 'a known running signal still moves, the unknown terminal never guesses')

  // Change the fixture: the next tick walks accepted -> running.
  let update = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'))
  update.prepare('UPDATE ticket SET value = ? WHERE id = ?').run(JSON.stringify(ticketValue(worker.id, {
    assignments: [{ id: 'a1', state: 'running', startedAt: '2026-12-15T00:00:01.000Z' }],
  })), 'ticket-worker')
  update.close()
  result = await advance([stateDir], options)
  assert.equal((await get(worker.id, options)).dispatch.state, 'running')
  assert.equal(result.advanced[0].from, 'accepted')
  assert.equal(result.advanced[0].to, 'running')

  update = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'))
  update.prepare('UPDATE ticket SET value = ? WHERE id = ?').run(JSON.stringify(ticketValue(worker.id, {
    assignments: [{ id: 'a1', state: 'ended', startedAt: '2026-12-15T00:00:01.000Z', endedAt: '2026-12-15T00:00:02.000Z' }],
    ended: { at: '2026-12-15T00:00:02.000Z', by: 'executor', outcome: 'merged' },
  })), 'ticket-worker')
  update.close()
  result = await advance([stateDir], options)
  assert.equal((await get(worker.id, options)).dispatch.state, 'done')

  // --- subspv rows: ledger state, task-file timestamps and reports.
  const subspvRoot = join(stateDir, 'subspv')
  const subspvQueue = dirsOf(subspvRoot)
  await mkdir(subspvQueue.pending, { recursive: true })
  await mkdir(subspvQueue.done, { recursive: true })
  await mkdir(join(subspvRoot, 'outbox', 'read'), { recursive: true })
  const subspv = {}
  for (const name of ['queued', 'processing', 'report', 'synthetic', 'failed', 'unknown', 'released', 'done-no-report']) {
    subspv[name] = await submitTask(subspvQueue, {
      project: 'tools/demo',
      task: `subspv ${name}`,
      thread: `subspv-${name}`,
      target: 'subspv',
      source: 'subspv_tools',
      parentId: worker.id,
      ledger: { dataRoot, env },
    })
  }
  await writeFile(join(subspvRoot, 'state.json'), JSON.stringify({
    tasks: {
      [subspv.queued.id]: { state: 'queued-to-subspv' },
      [subspv.processing.id]: { state: 'processing' },
      [subspv.report.id]: { state: 'done', reportAt: '2026-12-15T00:00:02.000Z' },
      [subspv.synthetic.id]: { state: 'done', endedAt: '2026-12-15T00:00:03.000Z', synthetic: true },
      [subspv.failed.id]: { state: 'processing' },
      [subspv.unknown.id]: { state: 'future-state' },
      [subspv.released.id]: { state: 'done' },
      [subspv['done-no-report'].id]: { state: 'done' },
    },
  }))
  await writeFile(join(subspvRoot, 'done', `${subspv.processing.id}.json`), JSON.stringify({
    state: 'processing', claimedAt: '2026-12-15T00:00:01.000Z',
  }))
  await writeFile(join(subspvRoot, 'done', `${subspv.failed.id}.json`), JSON.stringify({
    state: 'done', failedAt: '2026-12-15T00:00:04.000Z',
  }))
  // subspv stop / release: ledger state done, consumed task file carries releasedAt/releasedBy and
  // no reportAt. The dispatch must fail, not stay running forever.
  await writeFile(join(subspvRoot, 'done', `${subspv.released.id}.json`), JSON.stringify({
    state: 'done',
    claimedAt: '2026-12-15T00:00:01.000Z',
    releasedAt: '2026-12-15T00:00:04.000Z',
    releasedBy: 'subspv stop',
  }))
  // The synthetic-report write failed: the consumer closed the task with state done/doneAt only.
  await writeFile(join(subspvRoot, 'done', `${subspv['done-no-report'].id}.json`), JSON.stringify({
    state: 'done', doneAt: '2026-12-15T00:00:03.000Z',
  }))
  await writeFile(join(subspvRoot, 'outbox', 'read', '1.json'), JSON.stringify({
    kind: 'report', taskId: subspv.report.id, synthetic: false,
  }))
  await writeFile(join(subspvRoot, 'outbox', '2.json'), JSON.stringify({
    kind: 'report', taskId: subspv.synthetic.id, synthetic: true,
  }))

  result = await advance([stateDir], options)
  assert.equal(result.ok, true)
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
  assert.equal((await get(subspv.queued.id, options)).dispatch.state, 'accepted')
  assert.equal((await get(subspv.processing.id, options)).dispatch.state, 'running')
  assert.equal((await get(subspv.report.id, options)).dispatch.state, 'done')
  assert.equal((await get(subspv.synthetic.id, options)).dispatch.state, 'failed')
  assert.equal((await get(subspv.failed.id, options)).dispatch.state, 'failed')
  assert.equal((await get(subspv.unknown.id, options)).dispatch.state, 'dispatched')
  assert.equal((await get(subspv.released.id, options)).dispatch.state, 'failed', 'a subspv stop release is a terminal failure')
  assert.equal((await get(subspv['done-no-report'].id, options)).dispatch.state, 'failed', 'done without a report is a terminal failure')
  // The subspv rows carry the parent link recorded by dispatch_subspv/submitTask.
  assert.equal((await get(subspv.queued.id, options)).dispatch.parent_id, worker.id)

  // Idempotent: a second pass with unchanged evidence changes nothing.
  result = await advance([stateDir], options)
  assert.equal(result.ok, true)
  assert.deepEqual(result.advanced, [])
  assert.deepEqual(result.errors, [])

  // A broken source is reported, and an unrelated row still advances.
  const broken = await tempDir('wca-dl-advance-broken-')
  await writeFile(join(broken, 'orchestrator.sqlite'), 'not a database')
  await writeFile(join(broken, 'subspv-state.json'), 'ignored')
  const other = await submitTask(workerQueue, {
    project: 'tools/demo',
    task: 'worker after broken source',
    thread: 'worker-after-broken',
    ledger: { dataRoot, env },
  })
  const goodState = await tempDir('wca-dl-advance-good-')
  const goodDb = new DatabaseSync(join(goodState, 'orchestrator.sqlite'))
  goodDb.exec('CREATE TABLE ticket(id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  goodDb.prepare('INSERT INTO ticket(id, value) VALUES (?, ?)').run('ticket-other', JSON.stringify(ticketValue(other.id)))
  goodDb.close()
  result = await advance([broken, goodState], options)
  assert.equal(result.ok, true)
  assert.ok(result.errors.length >= 1, 'the broken source is named in errors')
  assert.equal((await get(other.id, options)).dispatch.state, 'accepted')
  ok('the real binary advances worker and subspv rows from their evidence, idempotently, with broken sources isolated')
}

async function testParentMissingDegradesAndDelivers() {
  const dir = await tempDir('wca-dl-parent-')
  const dataRoot = await tempDir('wca-dl-parent-data-')
  const dirs = await queue()
  const binary = await fakeBinary(dir, {
    register: [
      { ok: false, code: 'parent_missing', message: 'parent lost-parent-1 does not exist' },
      'success',
      { ok: false, code: 'parent_missing', message: 'parent lost-parent-2 does not exist' },
      'success',
    ],
  })
  const ledger = ledgerOptions(dataRoot, binary)
  const first = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'child one',
    thread: 'main',
    parentId: 'lost-parent-1',
    ledger,
  })
  const second = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'child two',
    thread: 'main',
    parentId: 'lost-parent-2',
    ledger,
  })
  assert.ok((await readdir(dirs.pending)).includes(`${first.id}.json`), 'the first child is delivered')
  assert.ok((await readdir(dirs.pending)).includes(`${second.id}.json`), 'the second child is delivered')
  const calls = await jsonLines(join(dir, 'calls.jsonl'))
  assert.deepEqual(calls.map(call => call.input.parent_id), ['lost-parent-1', null, 'lost-parent-2', null])
  const found = await searchEntries(dataRoot, { query: PARENT_ANOMALY_TITLE, status: 'all' })
  assert.equal((found.entries ?? []).length, 1, 'repeated lost parents share one deduplicated anomaly')
  assert.match(found.entries[0].detail, /lost-parent-1/, 'the anomaly names the lost parent id')
  ok('parent_missing degrades to parent_id null, delivers, and records one deduplicated anomaly naming the lost parent')
}

async function testWatcherTickAdvancesDispatches() {
  const real = join(REPO_ROOT, 'target/release/wca-tools')
  try {
    await access(real, constants.X_OK)
  } catch {
    process.stdout.write('SKIP real wca-tools binary is not built\n')
    return
  }
  const { DatabaseSync } = await import('node:sqlite')
  const dataRoot = await tempDir('wca-dl-watch-data-')
  const stateDir = await tempDir('wca-dl-watch-state-')
  const queueDir = join(stateDir, 'spv')
  const inboxRoot = join(dataRoot, 'inbox')
  const projectsRoot = join(dataRoot, 'projects')
  const binDir = await tempDir('wca-dl-watch-bin-')
  const orderLog = join(binDir, 'order.log')
  await mkdir(queueDir, { recursive: true })
  await mkdir(inboxRoot, { recursive: true })
  await mkdir(projectsRoot, { recursive: true })
  // Give the poll loop one owned repo so its gh call writes "poll" after the advance wrapper's "advance".
  const repoDir = join(projectsRoot, 'tools', 'demo')
  await mkdir(repoDir, { recursive: true })
  assert.equal(spawnSync('git', ['init', '-q', repoDir], { encoding: 'utf8' }).status, 0, 'git init for the watcher fixture')
  assert.equal(spawnSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/nihaoWX/wheelchair-agent.git'], { encoding: 'utf8' }).status, 0,
    'git remote for the watcher fixture')
  await writeFile(join(binDir, 'gh'), `#!/bin/sh\nprintf 'poll\\n' >> ${JSON.stringify(orderLog)}\nprintf []\n`, { mode: 0o755 })
  await chmod(join(binDir, 'gh'), 0o755)
  const wrappedTools = join(binDir, 'wca-tools')
  await writeFile(wrappedTools, `#!/bin/sh\nprintf 'advance\\n' >> ${JSON.stringify(orderLog)}\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 })
  await chmod(wrappedTools, 0o755)
  await writeFile(join(dataRoot, 'deployments.json'), JSON.stringify({
    version: 1,
    deployments: [{
      project: 'tools/demo',
      profile: 'superagent',
      stateDir,
      queueDir,
      port: 1,
      installedSha: null,
    }],
  }))
  const env = { WHEELCHAIR_AGENT_HOME: dataRoot, WCA_TOOLS_BIN: real, SPV_QUEUE_DIR: queueDir }
  const queueDirs = dirsOf(queueDir)
  await mkdir(queueDirs.pending, { recursive: true })
  await mkdir(queueDirs.done, { recursive: true })
  const record = await submitTask(queueDirs, {
    project: 'tools/demo',
    task: 'watcher tick',
    thread: 'main',
    ledger: { dataRoot, env },
  })
  const database = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'))
  database.exec('CREATE TABLE ticket(id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  database.prepare('INSERT INTO ticket(id, value) VALUES (?, ?)').run(
    'ticket-watch',
    JSON.stringify({ mandate: { basis: { scope: { queueId: record.id } } }, assignments: [] }),
  )
  database.close()

  // The runtime event log lives under the deployment data root; the watcher consumes complete lines.
  const eventLine = `${JSON.stringify({
    v: 1,
    at: '2026-12-15T00:00:00.000Z',
    kind: 'ticket.created',
    ticketId: 'ticket-watch',
    state: 'open',
  })}\n`
  const eventLog = join(dataRoot, 'events.jsonl')
  await writeFile(eventLog, `${eventLine}{"v":1,"partial":`)

  const saved = {
    home: process.env.WHEELCHAIR_AGENT_HOME,
    bin: process.env.WCA_TOOLS_BIN,
    queue: process.env.SPV_QUEUE_DIR,
    db: process.env.WCA_DISPATCH_DB,
    event: process.env.WCA_EVENT_LOG,
  }
  const logs = []
  process.env.WHEELCHAIR_AGENT_HOME = dataRoot
  process.env.WCA_TOOLS_BIN = wrappedTools
  process.env.SPV_QUEUE_DIR = queueDir
  process.env.WCA_EVENT_LOG = relative(process.cwd(), eventLog)
  delete process.env.WCA_DISPATCH_DB
  try {
    const watcher = startInboxWatcher({
      root: inboxRoot,
      projectsRoot,
      gh: join(binDir, 'gh'),
      log: message => logs.push(message),
      once: true,
      dataRoot,
    })
    await watcher.done
    watcher.stop()
    const row = await get(record.id, { dataRoot, env })
    assert.equal(row.ok, true)
    assert.equal(row.dispatch.state, 'accepted', `the watcher tick must advance the ledger from ticket evidence; logs: ${logs.join(' | ')}`)
    assert.ok(!logs.some(line => /dispatch advance failed/.test(line)), `advance failed: ${logs.filter(line => /dispatch advance/.test(line)).join('; ')}`)
    const ledgerDatabase = new DatabaseSync(join(dataRoot, 'dispatch.db'))
    const cursorRow = ledgerDatabase.prepare("SELECT value FROM kv WHERE key = 'event_log.cursor'").get()
    ledgerDatabase.close()
    assert.ok(cursorRow, 'the watcher tick must persist the event-log cursor in dispatch.db')
    const savedCursor = JSON.parse(cursorRow.value)
    assert.equal(savedCursor.path, eventLog)
    assert.equal(savedCursor.offset, Buffer.byteLength(eventLine), 'the trailing partial line must stay unconsumed')
    const order = (await readFile(orderLog, 'utf8')).trim().split('\n')
    assert.ok(order.includes('advance'), `the watcher must call advance; order: ${order.join(', ')}`)
    assert.ok(order.includes('poll'), `the watcher must poll gated on its tick; order: ${order.join(', ')}`)
    assert.ok(order.indexOf('advance') < order.indexOf('poll'), `advance must run before poll; order: ${order.join(', ')}`)
  } finally {
    if (saved.home === undefined) delete process.env.WHEELCHAIR_AGENT_HOME
    else process.env.WHEELCHAIR_AGENT_HOME = saved.home
    if (saved.bin === undefined) delete process.env.WCA_TOOLS_BIN
    else process.env.WCA_TOOLS_BIN = saved.bin
    if (saved.queue === undefined) delete process.env.SPV_QUEUE_DIR
    else process.env.SPV_QUEUE_DIR = saved.queue
    if (saved.db === undefined) delete process.env.WCA_DISPATCH_DB
    else process.env.WCA_DISPATCH_DB = saved.db
    if (saved.event === undefined) delete process.env.WCA_EVENT_LOG
    else process.env.WCA_EVENT_LOG = saved.event
  }
  ok('the inbox tick runs advance before poll against registered state dirs and advances the ledger')
}

async function testAdvanceErrorsWarnOncePerFailingPath() {
  const dataRoot = await tempDir('wca-dl-warn-data-')
  const stateDir = await tempDir('wca-dl-warn-state-')
  const binDir = await tempDir('wca-dl-warn-bin-')
  await mkdir(join(stateDir, 'spv'), { recursive: true })
  await writeFile(join(dataRoot, 'deployments.json'), JSON.stringify({
    version: 1,
    deployments: [{
      project: 'tools/demo',
      profile: 'superagent',
      stateDir,
      queueDir: join(stateDir, 'spv'),
      port: 1,
      installedSha: null,
    }],
  }))
  const fake = join(binDir, 'wca-tools')
  await writeFile(fake, '#!/bin/sh\ncat >/dev/null\nprintf \'%s\\n\' \'{"ok":true,"advanced":[],"errors":[{"state_dir":"/broken/state","message":"boom"}],"event_log":null}\'\n', { mode: 0o755 })
  await chmod(fake, 0o755)
  const saved = process.env.WCA_TOOLS_BIN
  const savedEvent = process.env.WCA_EVENT_LOG
  process.env.WCA_TOOLS_BIN = fake
  process.env.WCA_EVENT_LOG = ''
  const logs = []
  const warned = new Set()
  try {
    await advanceDispatches({ dataRoot, log: message => logs.push(message), warned })
    await advanceDispatches({ dataRoot, log: message => logs.push(message), warned })
    assert.equal(logs.filter(line => /warning: dispatch advance/.test(line)).length, 1,
      `a persistent advance error must warn once per path; logs: ${logs.join(' | ')}`)
  } finally {
    if (saved === undefined) delete process.env.WCA_TOOLS_BIN
    else process.env.WCA_TOOLS_BIN = saved
    if (savedEvent === undefined) delete process.env.WCA_EVENT_LOG
    else process.env.WCA_EVENT_LOG = savedEvent
  }
  ok('a repeated advance error from one evidence path warns once')
}

async function testAdvanceReportsEventLogConsumption() {
  const dataRoot = await tempDir('wca-dl-observe-')
  const binDir = await tempDir('wca-dl-observe-bin-')
  const fake = join(binDir, 'wca-tools')
  await writeFile(fake, '#!/bin/sh\ncat >/dev/null\nprintf \'%s\\n\' \'{"ok":true,"advanced":[],"errors":[],"event_log":{"consumed":2,"cursor":{"path":"/events.jsonl","inode":7,"offset":42}}}\'\n', { mode: 0o755 })
  await chmod(fake, 0o755)
  const inputFile = join(binDir, 'advance-input.json')
  await writeFile(fake, `#!/bin/sh\ncat > ${JSON.stringify(inputFile)}\nprintf '%s\\n' '{"ok":true,"advanced":[],"errors":[],"event_log":{"consumed":2,"cursor":{"path":"/events.jsonl","inode":7,"offset":42}}}'\n`, { mode: 0o755 })
  await chmod(fake, 0o755)
  const result = await advance([dataRoot], {
    dataRoot,
    env: { ...process.env, WHEELCHAIR_AGENT_HOME: dataRoot, WCA_TOOLS_BIN: fake },
    eventLog: 'relative/events.jsonl',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.event_log, {
    consumed: 2,
    cursor: { path: '/events.jsonl', inode: 7, offset: 42 },
  }, 'the advance envelope must expose the event-log consumed count and cursor')
  const sent = JSON.parse(await readFile(inputFile, 'utf8'))
  assert.equal(sent.event_log, resolve('relative/events.jsonl'), 'the ledger resolves an injected event-log path before spawning')
  ok('advance exposes the event-log consumed count and cursor and resolves its input path')
}

async function testRealBinaryE2E() {
  const real = join(REPO_ROOT, 'target/release/wca-tools')
  try {
    await access(real, constants.X_OK)
  } catch {
    process.stdout.write('SKIP real wca-tools binary is not built\n')
    return
  }
  const dataRoot = await tempDir('wca-dl-real-')
  const dirs = await queue()
  const record = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'real ledger e2e',
    thread: 'main',
    ledger: { dataRoot, env: { WHEELCHAIR_AGENT_HOME: dataRoot } },
  })
  assert.ok((await readdir(dirs.pending)).includes(`${record.id}.json`))
  const readBack = await get(record.id, { dataRoot, env: { WHEELCHAIR_AGENT_HOME: dataRoot } })
  assert.equal(readBack.ok, true)
  assert.equal(readBack.dispatch.id, record.id)
  assert.equal(readBack.dispatch.actor, 'spv')
  assert.equal(readBack.dispatch.target, 'worker')
  assert.equal(readBack.dispatch.ask, 'real ledger e2e')
  const orphan = await submitTask(dirs, {
    project: 'tools/demo',
    task: 'orphan child',
    thread: 'main',
    parentId: 'missing-parent',
    ledger: { dataRoot, env: { WHEELCHAIR_AGENT_HOME: dataRoot } },
  })
  assert.ok((await readdir(dirs.pending)).includes(`${orphan.id}.json`), 'a lost parent never blocks delivery')
  const orphanBack = await get(orphan.id, { dataRoot, env: { WHEELCHAIR_AGENT_HOME: dataRoot } })
  assert.equal(orphanBack.ok, true)
  assert.equal(orphanBack.dispatch.parent_id, null, 'the row is written with parent_id null')
  const parentAnomalies = await searchEntries(dataRoot, { query: PARENT_ANOMALY_TITLE, status: 'all' })
  assert.equal((parentAnomalies.entries ?? []).length, 1)
  assert.match(parentAnomalies.entries[0].detail, /missing-parent/)
  ok('the real binary records the dispatch, degrades a lost parent, and get reads the rows back')
}

async function main() {
  // `submitTask()` also writes a hook spool file; keep that side effect inside this test's temp root
  // rather than the operator's real data root. The ledger tests pass their own dataRoot explicitly.
  const sandboxHome = await tempDir('wca-dl-home-')
  const savedHome = process.env.WHEELCHAIR_AGENT_HOME
  const savedDb = process.env.WCA_DISPATCH_DB
  const savedBin = process.env.WCA_TOOLS_BIN
  process.env.WHEELCHAIR_AGENT_HOME = sandboxHome
  delete process.env.WCA_DISPATCH_DB
  delete process.env.WCA_TOOLS_BIN
  try {
  await testSuccessRegistersBeforePending()
  await testSubspvActorAndTarget()
  await testCliActorIsOperator()
  await testDuplicateSameIsIdempotent()
  await testDuplicateDifferentFieldsRefuses()
  await testDuplicateGetFailureDegrades()
  await testBadInputRefuses()
  await testStorageRetrySucceeds()
  await testPendingWriteFailureMarksTheRowFailed()
  await testStorageFailureDegrades()
  await testBinaryMissingRecordsOneAnomaly()
  await testTimeoutDegrades()
  await testTimeoutKillsTheProcessGroup()
  await testInstalledBinDirIsFound()
  await testSubmitMessageNeverUsesTheLedger()
  await testParentMissingDegradesAndDelivers()
  await testRealBinaryE2E()
  await testRealBinaryAdvanceMapping()
  await testWatcherTickAdvancesDispatches()
  await testAdvanceErrorsWarnOncePerFailingPath()
  await testAdvanceReportsEventLogConsumption()
  } finally {
    if (savedHome === undefined) delete process.env.WHEELCHAIR_AGENT_HOME
    else process.env.WHEELCHAIR_AGENT_HOME = savedHome
    if (savedDb === undefined) delete process.env.WCA_DISPATCH_DB
    else process.env.WCA_DISPATCH_DB = savedDb
    if (savedBin === undefined) delete process.env.WCA_TOOLS_BIN
    else process.env.WCA_TOOLS_BIN = savedBin
  }
  process.stdout.write(`OK ${passed} dispatch-ledger cases\n`)
}

try {
  await main()
} finally {
  await Promise.all(TEMPS.map(dir => rm(dir, { recursive: true, force: true })))
}
