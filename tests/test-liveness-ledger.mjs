#!/usr/bin/env node
/**
 * tests/test-liveness-ledger.mjs — the liveness patrol reading the dispatch ledger first, the
 * read-only `wca-tools list` query, and the pure liveness decisions moved into `wca-core`.
 *
 * The ledger is the authoritative index for dispatch identity/owner/project/thread; assignment and
 * report details still come from the ticket API (the old path) and stay as the fallback when the
 * ledger is missing, unreadable, or behind an older `wca-tools`. All HTTP in this file is loopback
 * against a local test server; no outside network is touched.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { spawnTracked } from './lib/hygiene.mjs'
import { waitFor } from './lib/wait.mjs'
import { listDispatches } from '../src/shared/dispatch-ledger.js'
import { livenessOp } from '../src/shared/queue.js'
import { listEntries } from '../src/shared/box.js'
import {
  orchestratorPlane,
  servicePlane,
  sessionPlane,
  staleAssignments,
} from '../src/spv/liveness/planes.js'
import { scanLiveness } from '../src/spv/liveness/patrol.js'
import {
  causeOfAssignment,
  causeOfStale,
  classifyCause,
  retryableCause,
} from '../src/spv/liveness/cause.js'
import { retryBlocker } from '../src/spv/liveness/tickets.js'
import { parseDuration, retryConfig, rungFor } from '../src/spv/liveness/retry.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = dirname(HERE)
const REAL_TOOLS = join(REPO_ROOT, 'target/release/wca-tools')
const MIN = 60 * 1000
const TEMPS = []
let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  TEMPS.push(dir)
  return dir
}

function runTools(args, input, env = {}) {
  return spawnSync(REAL_TOOLS, args, {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function registerRow(binary, database, row) {
  const result = spawnSync(binary, ['--db', database, 'register'], {
    input: JSON.stringify(row),
    encoding: 'utf8',
    env: { ...process.env, WHEELCHAIR_AGENT_HOME: dirname(database) },
  })
  assert.equal(result.status, 0, `register failed: ${result.stdout} ${result.stderr}`)
}

async function testReadOnlyList() {
  await access(REAL_TOOLS, constants.X_OK)
  const dir = await tempDir('wca-liveness-ledger-list-')
  const database = join(dir, 'dispatch.db')
  await registerRow(REAL_TOOLS, database, {
    id: 'd-1',
    actor: 'spv',
    target: 'worker',
    project: 'tools/demo',
    thread: 'main',
    ask: 'do the thing',
  })
  await registerRow(REAL_TOOLS, database, {
    id: 'd-2',
    parent_id: 'd-1',
    actor: 'subspv:tools/demo',
    target: 'subspv',
    project: 'tools/other',
    thread: 'ops',
    ask: 'child ask',
  })
  const before = sha256(await readFile(database))

  const listed = runTools(['--db', database, 'list'], '{}')
  assert.equal(listed.status, 0, `list failed: ${listed.stdout} ${listed.stderr}`)
  assert.equal(listed.stdout.trim().split('\n').length, 1, 'one JSON line')
  const envelope = JSON.parse(listed.stdout)
  assert.equal(envelope.ok, true)
  assert.equal(envelope.present, true)
  assert.equal(envelope.dispatches.length, 2)
  assert.deepEqual(Object.keys(envelope.dispatches[0]), [
    'id', 'parent_id', 'actor', 'target', 'project', 'thread', 'state', 'ticket_id', 'created_at', 'updated_at',
  ])
  assert.equal(envelope.dispatches[0].id, 'd-1')
  assert.equal(envelope.dispatches[0].state, 'dispatched')
  assert.equal(envelope.dispatches[0].ticket_id, null)
  assert.equal(envelope.dispatches[1].parent_id, 'd-1')
  assert.equal(envelope.dispatches[1].actor, 'subspv:tools/demo')
  assert.equal(envelope.dispatches[1].target, 'subspv')
  assert.equal(envelope.dispatches[1].thread, 'ops')
  assert.equal(Object.hasOwn(envelope.dispatches[0], 'ask'), false, 'the read-only list never selects ask')
  assert.equal(sha256(await readFile(database)), before, 'the main database bytes are unchanged')

  // A missing ledger must not be created by a read.
  const missing = join(dir, 'nested', 'missing.db')
  const none = runTools(['--db', missing, 'list'], '{}')
  assert.equal(none.status, 0, none.stderr)
  const noneEnvelope = JSON.parse(none.stdout)
  assert.deepEqual(noneEnvelope, { ok: true, present: false, dispatches: [] })
  await assert.rejects(access(missing), 'the read did not create the database')

  // An empty file is simply "no ledger yet", not an error.
  const empty = join(dir, 'empty.db')
  await writeFile(empty, '')
  const emptyResult = runTools(['--db', empty, 'list'], '{}')
  assert.equal(emptyResult.status, 0, emptyResult.stderr)
  assert.deepEqual(JSON.parse(emptyResult.stdout), { ok: true, present: false, dispatches: [] })

  // Corrupt bytes are reported as storage_error, never silently empty, and are left untouched.
  const corrupt = join(dir, 'corrupt.db')
  await writeFile(corrupt, 'not a sqlite database at all')
  const corruptBefore = sha256(await readFile(corrupt))
  const corruptResult = runTools(['--db', corrupt, 'list'], '{}')
  assert.equal(corruptResult.status, 1, corruptResult.stderr)
  const corruptEnvelope = JSON.parse(corruptResult.stdout)
  assert.equal(corruptEnvelope.ok, false)
  assert.equal(corruptEnvelope.code, 'storage_error')
  assert.equal(sha256(await readFile(corrupt)), corruptBefore)

  ok('wca-tools list: read-only rows without ask, missing/empty/corrupt ledgers degrade honestly')
}

async function testListDispatchesWrapper() {
  const dir = await tempDir('wca-liveness-ledger-wrap-')
  const database = join(dir, 'dispatch.db')
  await registerRow(REAL_TOOLS, database, {
    id: 'd-wrap',
    actor: 'spv',
    target: 'worker',
    project: 'tools/demo',
    thread: 'main',
    ask: 'wrapped',
  })
  const env = { WCA_TOOLS_BIN: REAL_TOOLS, WHEELCHAIR_AGENT_HOME: dir }
  const present = await listDispatches({ env })
  assert.equal(present.ok, true, JSON.stringify(present))
  assert.equal(present.present, true)
  assert.equal(present.dispatches.length, 1)
  assert.equal(present.dispatches[0].id, 'd-wrap')

  const missingRoot = await tempDir('wca-liveness-ledger-wrap-empty-')
  const none = await listDispatches({ env: { WCA_TOOLS_BIN: REAL_TOOLS, WHEELCHAIR_AGENT_HOME: missingRoot } })
  assert.deepEqual(none, { ok: true, present: false, dispatches: [] })

  // An old wca-tools binary that does not know `list` is a degrade, not a crash: the patrol falls
  // back to the ticket-scope heuristic.
  const oldBinary = join(dir, 'old-tools')
  await writeFile(
    oldBinary,
    '#!/bin/sh\ncat >/dev/null\nprintf \'%s\\n\' \'{"ok":false,"code":"usage","message":"unknown subcommand: list"}\'\nexit 2\n',
    { mode: 0o755 },
  )
  const degraded = await listDispatches({ env: { WCA_TOOLS_BIN: oldBinary, WHEELCHAIR_AGENT_HOME: dir } })
  assert.equal(degraded.ok, false)
  assert.equal(degraded.code, 'usage')

  ok('listDispatches: the ledger query wrapper degrades on missing database and old binaries')
}

async function testLedgerFirstOwnerInStaleAssignments() {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const old = new Date(now - 45 * MIN).toISOString()
  const ticket = {
    id: 't1',
    title: 'Ledger owned',
    updatedAt: old,
    // The heuristic would say subspv (source mentions subspv), but the ledger row is actor spv +
    // target worker, so the ledger makes the orchestrator the owner.
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'q-1', source: 'subspv_tools' } } },
    assignments: [{ id: 'a1', state: 'running', startedAt: old }],
  }
  const planes = { orchestrator: { state: 'stale', reason: 'pid dead' }, subspv: { state: 'stale', reason: 'host stopped' } }
  const withoutLedger = staleAssignments({ tickets: [ticket], planes, now, staleMs: 30 * MIN })
  assert.equal(withoutLedger.length, 1)
  assert.equal(withoutLedger[0].queue, 'subspv', 'without a ledger row the old ticket heuristic applies')

  const ledger = [{
    id: 'q-1',
    parent_id: null,
    actor: 'spv',
    target: 'worker',
    project: 'tools/ledger',
    thread: 'ops',
    state: 'running',
    ticket_id: 't1',
    created_at: old,
    updated_at: old,
  }]
  const withLedger = staleAssignments({ tickets: [ticket], planes, now, staleMs: 30 * MIN, ledger })
  assert.equal(withLedger.length, 1)
  assert.equal(withLedger[0].queue, 'orchestrator', 'the ledger actor/target decides the owner')
  assert.equal(withLedger[0].queueId, 'q-1')
  assert.equal(withLedger[0].project, 'tools/ledger', 'project follows the ledger row')
  assert.equal(withLedger[0].thread, 'ops', 'thread follows the ledger row')

  // A subspv actor row is owned by the subspv plane even when the ticket scope has no subspv hint.
  const plainTicket = {
    id: 't2',
    title: 'Plain',
    updatedAt: old,
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'q-2' } } },
    assignments: [{ id: 'a2', state: 'running', startedAt: old }],
  }
  const subspvRow = [{ ...ledger[0], id: 'q-2', actor: 'subspv:tools/demo', target: 'worker', ticket_id: null }]
  const ownedBySubspv = staleAssignments({
    tickets: [plainTicket],
    planes: { orchestration: { state: 'running' }, subspv: { state: 'stale', reason: 'host stopped' } },
    now,
    staleMs: 30 * MIN,
    ledger: subspvRow,
  })
  assert.equal(ownedBySubspv.length, 1)
  assert.equal(ownedBySubspv[0].queue, 'subspv')
  assert.equal(ownedBySubspv[0].plane, 'stale')

  // A row linked only by ticket_id is still matched.
  const byTicketId = staleAssignments({
    tickets: [plainTicket],
    planes: { orchestrator: { state: 'stale', reason: 'down' } },
    now,
    staleMs: 30 * MIN,
    ledger: [{ ...ledger[0], id: 'unrelated-id', ticket_id: 't2' }],
  })
  assert.equal(byTicketId[0].queueId, 'unrelated-id', 'a ticket_id match takes the ledger id as queueId')

  ok('staleAssignments: ledger rows are authoritative for owner, project, thread and queueId')
}

async function testPatrolReadsLedgerFirst() {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const old = new Date(now - 45 * MIN).toISOString()
  const root = await tempDir('wca-liveness-ledger-patrol-')
  const dataRoot = join(root, 'data')
  const inboxRoot = join(root, 'inbox')
  const stateDir = join(root, 'state')
  const dshHome = join(root, 'dsh')
  await mkdir(dataRoot, { recursive: true })
  await mkdir(inboxRoot, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await mkdir(join(dshHome, '.artifacts'), { recursive: true })
  await writeFile(join(dshHome, '.artifacts', 'superagent.log'), 'tick\n')

  const ledgerDb = join(dataRoot, 'dispatch.db')
  await registerRow(REAL_TOOLS, ledgerDb, {
    id: 'q-1',
    actor: 'spv',
    target: 'worker',
    project: 'tools/ledger',
    thread: 'ops',
    ask: 'work',
  })

  const ticket = {
    id: 't1',
    title: 'Alpha',
    updatedAt: old,
    mandate: { basis: { scope: { queueId: 'q-1', source: 'spv_tools' } } },
    assignments: [{ id: 'a1', state: 'running', startedAt: old }],
  }
  const deps = {
    ledgerBinary: REAL_TOOLS,
    listenerPid: () => null,
    alive: () => true,
    reachable: () => true,
    orchestrator: { probeImpl: async () => ({ alive: true }), listenerPid: () => null, alive: () => true },
    subspv: { readHost: async () => ({ kind: 'absent' }), hostState: async () => ({}), lifecycle: () => ({ state: 'stopped', reason: '未启动' }) },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ tickets: [ticket] }) }),
  }
  const entry = { project: 'tools/ledger', port: 41100, stateDir, queueDir: join(stateDir, 'spv') }
  const config = { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }
  const first = await scanLiveness({
    entry,
    dataRoot,
    inboxRoot,
    now: new Date(now).toISOString(),
    config,
    deps,
  })
  assert.equal(first.ledger.state, 'ok', JSON.stringify(first.ledger))
  assert.equal(first.ledger.present, true)
  assert.equal(first.ledger.dispatches, 1)
  assert.equal(first.stale.length, 1)
  assert.equal(first.stale[0].queue, 'orchestrator', 'ledger owner overrides the ticket heuristic')
  assert.equal(first.stale[0].project, 'tools/ledger')
  assert.equal(first.stale[0].thread, 'ops')
  assert.equal(first.recorded, 1)
  assert.equal(first.injected, 1)
  const boxes = await listEntries(dataRoot, { now: new Date(now).toISOString() })
  assert.equal(boxes.entries.length, 1)
  assert.match(boxes.entries[0].detail, /tools\/ledger/)
  const cursor = JSON.parse(await readFile(join(dataRoot, 'records', 'liveness.json'), 'utf8'))
  assert.equal(cursor.lastPatrol.ledger.state, 'ok')
  assert.equal(cursor.lastPatrol.ledger.dispatches, 1)

  // No ledger at all: the same scenario still reports via the old ticket heuristic.
  const root2 = await tempDir('wca-liveness-ledger-patrol2-')
  const data2 = join(root2, 'data')
  const inbox2 = join(root2, 'inbox')
  await mkdir(data2, { recursive: true })
  await mkdir(inbox2, { recursive: true })
  await mkdir(join(root2, 'dsh', '.artifacts'), { recursive: true })
  await writeFile(join(root2, 'dsh', '.artifacts', 'superagent.log'), 'tick\n')
  const fallback = await scanLiveness({
    entry: { ...entry, port: 41100 },
    dataRoot: data2,
    inboxRoot: inbox2,
    now: new Date(now).toISOString(),
    config,
    deps: { ...deps, dshHome: join(root2, 'dsh') },
    tickets: [{ ...ticket, mandate: { basis: { scope: { queueId: 'q-1', source: 'subspv_tools' } } } }],
  })
  assert.equal(fallback.ledger.state, 'absent')
  assert.equal(fallback.ledger.present, false)
  assert.equal(fallback.stale.length, 1)
  assert.equal(fallback.stale[0].queue, 'subspv', 'absent ledger falls back to the ticket scope heuristic')

  // An unreadable/old ledger degrades to the fallback and says so in the result, without throwing.
  const unavailableEnvRoot = await tempDir('wca-liveness-ledger-patrol3-')
  const data3 = join(unavailableEnvRoot, 'data')
  const inbox3 = join(unavailableEnvRoot, 'inbox')
  await mkdir(data3, { recursive: true })
  await mkdir(inbox3, { recursive: true })
  const unavailable = await scanLiveness({
    entry: { ...entry, port: 41100 },
    dataRoot: data3,
    inboxRoot: inbox3,
    tickets: [ticket],
    now: new Date(now).toISOString(),
    config,
    deps: {
      ...deps,
      dshHome: join(root, 'dsh'),
      ledgerBinary: undefined,
      ledgerEnv: { ...process.env, WCA_TOOLS_BIN: join(root, 'missing-tools') },
    },
  })
  assert.equal(unavailable.ledger.state, 'unavailable')
  assert.equal(unavailable.ledger.present, false)
  assert.equal(unavailable.stale.length, 1, 'fallback still detects the stale assignment')

  ok('patrol: dispatch.db is read first with the state summary, and missing/unreadable ledgers fall back')
}

function testCoreCauseAndRetryDecisions() {
  const cases = [
    ['Error: insufficient credits for this workspace', 'provider-credit'],
    ['429 Too Many Requests: rate limit exceeded', 'provider-rate'],
    ['connect ECONNREFUSED 127.0.0.1:443', 'provider-network'],
    ['the worker was killed by the host during restart', 'interrupt'],
    ['some other failure', 'other'],
    ['HTTP 401 invalid api key', 'auth'],
    ['403 forbidden: the token is not allowed', 'auth'],
    ['HTTP 401 body says: insufficient credits', 'auth'],
    ['insufficient credits', 'provider-credit'],
    ['402 payment required', 'provider-credit'],
    ['', 'other'],
    ['   ', 'other'],
  ]
  for (const [text, expected] of cases) {
    assert.equal(classifyCause(text), expected, `classify ${JSON.stringify(text)}`)
    assert.equal(livenessOp({ op: 'classify', text }).cause, expected, `core classify ${JSON.stringify(text)}`)
  }
  assert.equal(retryableCause('auth'), false)
  assert.equal(retryableCause('other'), false)
  assert.equal(retryableCause('provider-credit'), true)
  assert.equal(retryableCause('provider-rate'), true)
  assert.equal(retryableCause('provider-network'), true)
  assert.equal(retryableCause('interrupt'), true)

  assert.equal(causeOfAssignment({
    report: { state: 'failed', summary: 'HTTP 401 invalid api key' },
    endedReason: '',
  }), 'auth')
  assert.equal(causeOfAssignment({ report: { state: 'failed', summary: 'some other failure' }, endedReason: 'insufficient credits' }), 'provider-credit')
  assert.equal(causeOfAssignment({ report: null, endedReason: 'the host restarted' }), 'interrupt')
  assert.equal(causeOfAssignment({ endedReason: '429 Too Many Requests' }), 'provider-rate')
  assert.equal(causeOfAssignment({ report: { state: 'ready', summary: '' }, endedReason: 'connection refused' }), 'provider-network')

  assert.equal(causeOfStale({ logText: 'provider failed: insufficient credits' }), 'provider-credit')
  assert.equal(causeOfStale({ logText: 'the worker was killed by host' }), 'interrupt')
  assert.equal(causeOfStale({ logText: '' }), 'interrupt')
  assert.equal(causeOfStale({}), 'interrupt')

  // Duration parsing parity.
  assert.equal(parseDuration('15m'), 15 * MIN)
  assert.equal(parseDuration('90s'), 90 * 1000)
  assert.equal(parseDuration('2h'), 2 * 60 * MIN)
  assert.equal(parseDuration('15'), 15 * MIN)
  assert.equal(parseDuration('nope'), null)
  assert.equal(parseDuration(2), 2 * MIN)
  assert.equal(parseDuration('1.5h'), 90 * MIN)
  assert.equal(parseDuration(' 7M '), 7 * MIN)
  assert.equal(parseDuration('15 m'), 15 * MIN)
  assert.equal(parseDuration('1.5ms'), 2)
  assert.equal(parseDuration(0), null)
  assert.equal(parseDuration(-5), null)
  assert.equal(parseDuration('0m'), null)

  const config = { ladder: [MIN, 5 * MIN, 15 * MIN], tail: 15 * MIN }
  assert.equal(rungFor(1, config), MIN)
  assert.equal(rungFor(3, config), 15 * MIN)
  assert.equal(rungFor(4, config), 15 * MIN)
  assert.equal(rungFor(99, config), 15 * MIN)
  assert.equal(rungFor(2, { ladder: [], tail: 3 * MIN }), 3 * MIN)
  assert.equal(rungFor(1), MIN, 'missing config falls back to the default ladder')

  assert.deepEqual(retryConfig({ env: { SPV_RETRY_LADDER: '2m, 1m', SPV_RETRY_TAIL: '30s' } }), { ladder: [2 * MIN, MIN], tail: 30 * 1000 })
  assert.deepEqual(retryConfig({ env: {}, values: { 'retry.ladder': ['1m'], 'retry.tail': '7m' } }), { ladder: [MIN], tail: 7 * MIN })
  assert.deepEqual(retryConfig({ env: {} }), { ladder: [MIN, 5 * MIN, 15 * MIN], tail: 15 * MIN })
  assert.deepEqual(retryConfig({ env: { SPV_RETRY_LADDER: 'bogus' } }), { ladder: [MIN, 5 * MIN, 15 * MIN], tail: 15 * MIN })

  assert.equal(retryBlocker(null), '工单不存在')
  assert.equal(retryBlocker(undefined), '工单不存在')
  assert.equal(retryBlocker({ id: 't', ended: { outcome: 'done' }, assignments: [{ id: 'a', state: 'ended' }] }),
    '工单已结束（done）：只有 open 工单能重试')
  assert.equal(retryBlocker({ id: 't', ended: {}, assignments: [] }),
    '工单已结束（ended）：只有 open 工单能重试')
  assert.equal(retryBlocker({ id: 't', assignments: [] }), '工单没有 assignment，无法重试')
  assert.equal(retryBlocker({ id: 't', delivery: { at: '2026-01-01T00:00:00Z' }, assignments: [{ id: 'a', state: 'running' }] }), null)
  assert.equal(retryBlocker({ id: 't', assignments: [{ id: 'a', state: 'ended', report: { state: 'failed', at: '2026-01-01T00:00:00Z' } }] }), null)
  assert.equal(retryBlocker({
    id: 't',
    inputs: [{ kind: 'trigger', human: true, context: false, at: '2026-01-01T00:01:00Z' }],
    assignments: [{ id: 'a', state: 'ended', report: { state: 'failed', at: '2026-01-01T00:00:00Z' } }],
  }), '失败后已有 operator 的新消息（waitsForPerson=false），重试会抢在人的回复前')
  assert.equal(retryBlocker({ id: 't', assignments: [{ id: 'a', state: 'running' }] }),
    '最新 assignment 仍在 running：没有 failed/blocked 的 report，也没有失败的投递')
  assert.equal(retryBlocker({ id: 't', assignments: [{ id: 'a', state: 'pending' }] }),
    '最新 assignment 状态为 pending：只有 failed/blocked 的 report（或失败的投递）才能重试')

  ok('wca-core liveness: cause classification, retry rungs/config, retry blockers match the JS contract')
}

async function testHttpProbe() {
  // Closed port: no listener -> unreachable with a reason, never a throw.
  const closedPort = 49151
  const closed = await livenessOp({ op: 'probe', host: '127.0.0.1', port: closedPort, path: '/', timeoutMs: 400 })
  assert.equal(closed.reachable, false)
  assert.equal(closed.status, null)
  assert.match(closed.reason, /nothing is listening|ECONNREFUSED|refused/i)

  // The probe is a synchronous core call, so the HTTP server runs in its own tracked child process;
  // an in-process server could not answer while spawnSync blocks the event loop.
  const root = await tempDir('wca-liveness-ledger-probe-')
  const logFile = join(root, 'requests.log')
  const script = `
    const { createServer } = await import('node:http')
    const { appendFileSync } = await import('node:fs')
    const log = ${JSON.stringify(logFile)}
    const server = createServer((request, response) => {
      appendFileSync(log, request.url + '|' + (request.headers.host ?? '') + '|' + (request.headers['x-orchestrator-request'] ?? '') + '\\n')
      if (request.url === '/state') {
        response.statusCode = 200
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ ok: true, setup: { problem: null } }))
      } else if (request.url === '/orchestrator/api/state') {
        response.statusCode = 200
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ ok: true }))
      } else {
        response.statusCode = 404
        response.end('nope')
      }
    })
    server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'))
  `
  const server = spawnTracked(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }, 'liveness probe server')
  try {
    let out = ''
    server.stdout.on('data', chunk => {
      out += chunk
    })
    const port = await waitFor(() => {
      const line = out.split('\n')[0].trim()
      return /^\d+$/.test(line) ? Number(line) : null
    }, { label: 'the probe server port', describe: () => ({ out, exitCode: server.exitCode }) })
    const reachable = await livenessOp({
      op: 'probe',
      host: '127.0.0.1',
      port,
      path: '/state',
      timeoutMs: 1500,
      headers: { 'x-orchestrator-request': '1', host: `127.0.0.1:${port}` },
    })
    assert.equal(reachable.reachable, true, JSON.stringify(reachable))
    assert.equal(reachable.status, 200)
    assert.deepEqual(JSON.parse(reachable.body), { ok: true, setup: { problem: null } })

    const missing = await livenessOp({ op: 'probe', host: '127.0.0.1', port, path: '/other', timeoutMs: 1500 })
    assert.equal(missing.reachable, true)
    assert.equal(missing.status, 404)
    assert.equal(missing.body, 'nope')

    const lines = (await readFile(logFile, 'utf8')).trim().split('\n')
    assert.ok(lines.includes(`/state|127.0.0.1:${port}|1`), `the probe sent host and marker headers: ${lines.join('; ')}`)

    // The planes keep their async node:http probes (the injected seams), and the core `probe` op is
    // proven on its own above.
    const service = servicePlane({ port }, { listenerPid: () => process.pid, alive: () => true, reachable: () => true })
    assert.equal(service.state, 'running', JSON.stringify(service))
    assert.equal(service.facts.http, true)

    const orch = await orchestratorPlane(
      { port },
      { probeImpl: async () => ({ alive: true, statusCode: 200, state: { ok: true } }), listenerPid: () => process.pid, alive: () => true },
    )
    assert.equal(orch.state, 'running', JSON.stringify(orch))
  } finally {
    server.kill('SIGTERM')
    await new Promise(resolve => server.once('exit', resolve))
  }
  ok('wca-core liveness probe: loopback GET works, headers are sent, closed ports degrade cleanly')
}

async function testSessionPlaneStillDecidedByCore() {
  const root = await tempDir('wca-liveness-ledger-session-')
  const dsh = join(root, 'dsh')
  await mkdir(join(dsh, '.artifacts'), { recursive: true })
  const log = join(dsh, '.artifacts', 'superagent.log')
  await writeFile(log, 'tick\n')
  const now = Date.now()
  const running = sessionPlane({ dshHome: dsh, now })
  assert.equal(running.state, 'running')
  assert.equal(running.facts.path, log)
  assert.equal(sessionPlane({ dshHome: join(root, 'missing'), now }).state, 'unknown')
  await writeFile(log, '')
  assert.equal(sessionPlane({ dshHome: dsh, now }).state, 'stale')
  await writeFile(log, 'old\n')
  const { utimes } = await import('node:fs/promises')
  await utimes(log, new Date(now - 2 * 24 * 60 * MIN), new Date(now - 2 * 24 * 60 * MIN))
  assert.equal(sessionPlane({ dshHome: dsh, now, idleMs: 24 * 60 * MIN }).state, 'stale')
  ok('session plane: the log choice stays JS, the stale judgment comes from wca-core')
}

async function main() {
  const sandbox = await tempDir('wca-liveness-ledger-home-')
  const saved = {
    home: process.env.WHEELCHAIR_AGENT_HOME,
    inbox: process.env.SPV_INBOX_DIR,
    queue: process.env.SPV_QUEUE_DIR,
    state: process.env.DSH_SUPERAGENT_STATE_DIR,
    db: process.env.WCA_DISPATCH_DB,
  }
  process.env.WHEELCHAIR_AGENT_HOME = join(sandbox, 'home')
  process.env.SPV_INBOX_DIR = join(sandbox, 'inbox')
  process.env.SPV_QUEUE_DIR = join(sandbox, 'spv')
  process.env.DSH_SUPERAGENT_STATE_DIR = join(sandbox, 'state')
  delete process.env.WCA_DISPATCH_DB
  try {
    await testReadOnlyList()
    await testListDispatchesWrapper()
    await testLedgerFirstOwnerInStaleAssignments()
    await testPatrolReadsLedgerFirst()
    testCoreCauseAndRetryDecisions()
    await testHttpProbe()
    await testSessionPlaneStillDecidedByCore()
  } finally {
    for (const [key, value] of [
      ['WHEELCHAIR_AGENT_HOME', saved.home],
      ['SPV_INBOX_DIR', saved.inbox],
      ['SPV_QUEUE_DIR', saved.queue],
      ['DSH_SUPERAGENT_STATE_DIR', saved.state],
      ['WCA_DISPATCH_DB', saved.db],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await Promise.all(TEMPS.map(dir => rm(dir, { recursive: true, force: true })))
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

main().catch(error => {
  process.stderr.write(`not ok: ${error?.stack ?? error}\n`)
  process.exitCode = 1
})
