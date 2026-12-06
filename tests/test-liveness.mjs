#!/usr/bin/env node
/**
 * tests/test-liveness.mjs — the four-plane patrol and stale-assignment detection.
 *
 * No socket, no orchestrator: every plane takes its probe from the caller, the ticket list comes from
 * an injected `fetch`, and the mailbox runs on a temp data root through the real core.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listEntries } from '../src/shared/box.js'
import { causeAction, classifyCause } from '../src/spv/liveness/cause.js'
import {
  livenessConfig,
  orchestratorPlane,
  servicePlane,
  sessionPlane,
  staleAssignments,
  subspvPlane,
} from '../src/spv/liveness/planes.js'
import { scanLiveness } from '../src/spv/liveness/patrol.js'

const MIN = 60 * 1000
const TEMPS = []

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  TEMPS.push(dir)
  return dir
}
let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

async function planeChecks() {
  const service = servicePlane({ port: 41001 }, { listenerPid: () => 111, alive: () => false, reachable: () => true })
  assert.equal(service.state, 'stale')
  assert.match(service.reason, /进程 111 已退出/)
  assert.equal(servicePlane({ port: 0 }, {}).state, 'unknown')
  assert.equal(servicePlane({ port: 41001 }, { listenerPid: () => 1, alive: () => true, reachable: () => true }).state, 'running')
  assert.equal(servicePlane({ port: 41001 }, { listenerPid: () => 1, alive: () => true, reachable: () => false }).state, 'stale')
  ok('service plane: no answer is stale, HTTP with a dead listener pid is stale, live pid is running')

  const dead = await orchestratorPlane({ port: 41002 }, {
    probeImpl: async () => ({ alive: true, statusCode: 200 }),
    listenerPid: () => 4242,
    alive: () => false,
  })
  assert.equal(dead.state, 'stale')
  assert.match(dead.reason, /HTTP 说 running，但 pid 4242 已死/)
  assert.equal(dead.facts.http, true)
  assert.equal(dead.facts.pidAlive, false)

  const pidless = await orchestratorPlane({ port: 41002 }, {
    probeImpl: async () => ({ alive: true }),
    listenerPid: () => null,
    alive: () => true,
  })
  assert.equal(pidless.state, 'stale')
  assert.match(pidless.reason, /找不到持有端口/)

  const unsure = await orchestratorPlane({ port: 41002 }, {
    probeImpl: async () => ({ alive: true }),
    listenerPid: () => 7,
    alive: () => null,
  })
  assert.equal(unsure.state, 'unknown')

  const healthy = await orchestratorPlane({ port: 41002 }, {
    probeImpl: async () => ({ alive: true }),
    listenerPid: () => 7,
    alive: () => true,
  })
  assert.equal(healthy.state, 'running')
  assert.equal((await orchestratorPlane({ port: 41002 }, { probeImpl: async () => ({ alive: false, reason: 'ECONNREFUSED' }) })).state, 'stale')
  ok('orchestrator plane: HTTP-running-but-pid-dead is stale, unknown pid state is unknown')

  const root = await tempDir('wca-liveness-session-')
  const dsh = join(root, 'dsh')
  await mkdir(join(dsh, '.artifacts'), { recursive: true })
  const log = join(dsh, '.artifacts', 'superagent.log')
  await writeFile(log, 'tick\n')
  const now = Date.now()
  await utimes(log, new Date(now), new Date(now))
  assert.equal(sessionPlane({ dshHome: dsh, now }).state, 'running')
  assert.equal(sessionPlane({ dshHome: join(root, 'missing'), now }).state, 'unknown')
  await writeFile(log, '')
  assert.equal(sessionPlane({ dshHome: dsh, now }).state, 'stale')
  await writeFile(log, 'old\n')
  await utimes(log, new Date(now - 2 * 24 * 60 * MIN), new Date(now - 2 * 24 * 60 * MIN))
  assert.equal(sessionPlane({ dshHome: dsh, now, idleMs: 24 * 60 * MIN }).state, 'stale')
  ok('session plane: fresh log running, missing log unknown, empty/idle log stale')

  const running = await subspvPlane({ project: 'tools/demo', stateDir: join(root, 'state') }, {
    dshHome: dsh,
    readHost: async () => ({ kind: 'record', record: { pid: 5, port: 3110 } }),
    hostState: async () => ({ state: 'running' }),
    lifecycle: () => ({ state: 'running', pid: 5, port: 3110, reason: 'ok' }),
  })
  assert.equal(running.state, 'running')
  const stopped = await subspvPlane({ project: 'tools/demo', stateDir: join(root, 'state') }, {
    dshHome: dsh,
    readHost: async () => ({ kind: 'absent' }),
    hostState: async () => ({}),
    lifecycle: () => ({ state: 'stopped', reason: '没有 host.json' }),
  })
  assert.equal(stopped.state, 'stale')
  const unknown = await subspvPlane({}, {})
  assert.equal(unknown.state, 'unknown')
  ok('subspv plane: lifecycle running stays running, stopped becomes stale, missing project unknown')
}

async function staleChecks() {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const old = new Date(now - 45 * MIN).toISOString()
  const fresh = new Date(now - 5 * MIN).toISOString()
  const ticket = (overrides = {}) => ({
    id: 't1',
    title: 'Alpha',
    updatedAt: old,
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'spv:t1' } } },
    assignments: [{ id: 'a1', state: 'running', startedAt: old }],
    ...overrides,
  })
  const stale = staleAssignments({
    tickets: [ticket()],
    planes: { orchestrator: { state: 'stale', reason: 'pid dead' }, subspv: { state: 'unknown', reason: 'absent' } },
    now,
    staleMs: 30 * MIN,
  })
  assert.equal(stale.length, 1)
  assert.equal(stale[0].ticketId, 't1')
  assert.equal(stale[0].assignmentId, 'a1')
  assert.equal(stale[0].queue, 'orchestrator')
  assert.equal(stale[0].plane, 'stale')
  assert.equal(stale[0].cause, 'interrupt')
  assert.match(stale[0].lastAt, /^\d{4}-\d{2}-\d{2}T/)

  assert.equal(staleAssignments({ tickets: [ticket({ updatedAt: fresh, assignments: [{ id: 'a1', state: 'running', startedAt: fresh }] })], planes: { orchestrator: { state: 'stale' } }, now, staleMs: 30 * MIN }).length, 0)
  assert.equal(staleAssignments({ tickets: [ticket()], planes: { orchestrator: { state: 'running' } }, now, staleMs: 30 * MIN }).length, 0)
  assert.equal(staleAssignments({ tickets: [{ ...ticket(), ended: { outcome: 'done' } }], planes: { orchestrator: { state: 'stale' } }, now, staleMs: 30 * MIN }).length, 0)
  assert.equal(staleAssignments({ tickets: [ticket({ assignments: [{ id: 'a1', state: 'ended' }] })], planes: { orchestrator: { state: 'stale' } }, now, staleMs: 30 * MIN }).length, 0)

  const subspvTicket = ticket({ mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'subspv:demo' } } } })
  const subspvStale = staleAssignments({ tickets: [subspvTicket], planes: { subspv: { state: 'stale', reason: 'host stopped' } }, now, staleMs: 30 * MIN })
  assert.equal(subspvStale.length, 1)
  assert.equal(subspvStale[0].queue, 'subspv')
  assert.equal(staleAssignments({ tickets: [subspvTicket], planes: { subspv: { state: 'running' } }, now, staleMs: 30 * MIN }).length, 0)
  ok('stale assignments: old running with a dead owner is stale; fresh, running owner, ended, recent are not')

  const env = { SPV_LIVENESS_STALE_MS: '1234', SPV_LIVENESS_SESSION_IDLE_MS: 'nope', SPV_LIVENESS_LOG: ' /tmp/x.log ' }
  const config = livenessConfig({ env })
  assert.equal(config.staleMs, 1234)
  assert.equal(config.sessionIdleMs, 24 * 60 * MIN)
  assert.equal(config.sessionLog, '/tmp/x.log')
  ok('config: env overrides the threshold, malformed numbers fall back')
}

async function patrolChecks() {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const old = new Date(now - 45 * MIN).toISOString()
  const root = await tempDir('wca-liveness-patrol-')
  const dataRoot = join(root, 'data')
  const inboxRoot = join(root, 'inbox')
  const stateDir = join(root, 'state')
  const dshHome = join(root, 'dsh')
  await mkdir(dataRoot, { recursive: true })
  await mkdir(inboxRoot, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await mkdir(join(dshHome, '.artifacts'), { recursive: true })
  await writeFile(join(dshHome, '.artifacts', 'superagent.log'), 'tick\n')

  const ticket = {
    id: 't1',
    title: 'Alpha',
    updatedAt: old,
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'spv:t1' } } },
    assignments: [{ id: 'a1', state: 'running', startedAt: old }],
  }
  let tickets = [ticket]
  const fetchImpl = async url => ({
    ok: true,
    status: 200,
    url,
    text: async () => JSON.stringify({ tickets }),
  })
  const deps = (orchestratorPid) => ({
    listenerPid: () => orchestratorPid,
    alive: () => true,
    reachable: () => true,
    orchestrator: { probeImpl: async () => ({ alive: true }), listenerPid: () => orchestratorPid, alive: () => true },
    subspv: { readHost: async () => ({ kind: 'absent' }), hostState: async () => ({}), lifecycle: () => ({ state: 'stopped', reason: '未启动' }) },
    fetchImpl,
  })
  const entry = { project: 'tools/demo', port: 41100, stateDir, queueDir: join(stateDir, 'spv') }
  const first = await scanLiveness({ entry, dataRoot, inboxRoot, now: new Date(now).toISOString(), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps: deps(null) })
  assert.equal(first.stale.length, 1)
  assert.equal(first.recorded, 1)
  assert.equal(first.injected, 1)
  assert.equal(first.planes.orchestrator.state, 'stale')

  const boxes = await listEntries(dataRoot)
  assert.equal(boxes.entries.length, 1)
  const anomaly = boxes.entries[0]
  assert.equal(anomaly.title, 'worker 掉了（interrupt）：Alpha / a1')
  assert.equal(anomaly.kind, 'anomaly')
  assert.equal(anomaly.ticket, 't1')
  assert.equal(anomaly.assignment, 'a1')
  assert.match(anomaly.detail, /仍是 running/)
  assert.match(anomaly.detail, /原因分类：interrupt/)
  assert.match(anomaly.detail, /已记入 wca-box/)

  const notices = (await readdir(inboxRoot)).filter(name => name.endsWith('.json'))
  assert.equal(notices.length, 1)
  const notice = JSON.parse(await readFile(join(inboxRoot, notices[0]), 'utf8'))
  assert.equal(notice.title, 'worker 掉了（interrupt）：Alpha / a1')
  assert.equal(notice.kind, 'failure')

  const second = await scanLiveness({ entry, dataRoot, inboxRoot, now: new Date(now).toISOString(), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps: deps(null) })
  assert.equal(second.recorded, 0)
  assert.equal(second.duplicates, 1)
  assert.equal((await listEntries(dataRoot)).entries.length, 1)
  assert.equal((await readdir(inboxRoot)).filter(name => name.endsWith('.json')).length, 1)

  tickets = [{ ...ticket, updatedAt: new Date(now).toISOString(), assignments: [{ id: 'a1', state: 'running', startedAt: new Date(now).toISOString() }] }]
  const recovered = await scanLiveness({ entry, dataRoot, inboxRoot, now: new Date(now).toISOString(), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps: deps(99) })
  assert.equal(recovered.stale.length, 0)
  assert.equal(recovered.recorded, 0)
  assert.equal((await listEntries(dataRoot)).entries.length, 1)
  // A credit failure named in the session log puts the class in the anomaly title, next to the
  // safeSummary-truncated ticket title (acceptance: cause class + raw summary).
  const root2 = await tempDir('wca-liveness-credit-')
  const data2 = join(root2, 'data')
  const inbox2 = join(root2, 'inbox')
  const state2 = join(root2, 'state')
  const dsh2 = join(root2, 'dsh')
  await mkdir(data2, { recursive: true })
  await mkdir(inbox2, { recursive: true })
  await mkdir(state2, { recursive: true })
  await mkdir(join(dsh2, '.artifacts'), { recursive: true })
  const creditLog = join(dsh2, '.artifacts', 'superagent.log')
  await writeFile(creditLog, 'provider failed: insufficient credits\n')
  await utimes(creditLog, new Date(now - 2 * 60 * MIN), new Date(now - 2 * 60 * MIN))
  const creditTicket = {
    id: 't2',
    title: 'Beta',
    updatedAt: old,
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'spv:t2' } } },
    assignments: [{ id: 'b1', state: 'running', startedAt: old }],
  }
  const credit = await scanLiveness({
    entry: { project: 'tools/demo', port: 41100, stateDir: state2, queueDir: join(state2, 'spv') },
    dataRoot: data2,
    inboxRoot: inbox2,
    tickets: [creditTicket],
    now: new Date(now).toISOString(),
    config: { staleMs: 30 * MIN, sessionIdleMs: 60 * MIN },
    deps: { ...deps(null), dshHome: dsh2 },
  })
  assert.equal(credit.stale.length, 1)
  assert.equal(credit.stale[0].cause, 'provider-credit')
  assert.equal((await listEntries(data2)).entries[0].title, 'worker 掉了（provider-credit）：Beta / b1')
  ok('patrol: reports once, stays quiet on the next poll, and does not re-report after recovery')
}

async function main() {
  const sandbox = await tempDir('wheelchair-agent-liveness-env-')
  process.env.WHEELCHAIR_AGENT_HOME = join(sandbox, 'home')
  process.env.SPV_INBOX_DIR = join(sandbox, 'inbox')
  process.env.SPV_QUEUE_DIR = join(sandbox, 'spv')
  process.env.DSH_SUPERAGENT_STATE_DIR = join(sandbox, 'state')

  assert.equal(classifyCause('Error: insufficient credits for this workspace'), 'provider-credit')
  assert.equal(classifyCause('429 Too Many Requests: rate limit exceeded'), 'provider-rate')
  assert.equal(classifyCause('connect ECONNREFUSED 127.0.0.1:443'), 'provider-network')
  assert.equal(classifyCause('the worker was killed by the host during restart'), 'interrupt')
  assert.equal(classifyCause('some other failure'), 'other')
  assert.match(causeAction('provider-credit', 't9'), /COMMANDCODE_API_KEY_2/)
  assert.match(causeAction('provider-credit', 't9'), /wheelchair-agent retry t9/)
  ok('cause classification: credit, rate, network, interrupt, other + actionable text')

  await planeChecks()
  await staleChecks()
  await patrolChecks()

  for (const dir of TEMPS) await rm(dir, { recursive: true, force: true })
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
