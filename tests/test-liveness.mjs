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
import { causeAction, classifyCause, retryableCause } from '../src/spv/liveness/cause.js'
import { displayClock } from '../src/spv/liveness/interrupt.js'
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
  // HTTP answers but nothing owns the port: an old socket/backlog, not a live service.
  const holderless = servicePlane({ port: 41001 }, { listenerPid: () => null, alive: () => true, reachable: () => true })
  assert.equal(holderless.state, 'stale')
  assert.match(holderless.reason, /找不到持有端口 41001 的进程/)
  ok('service plane: no answer is stale, HTTP with a dead or missing listener pid is stale, live pid is running')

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

  // The plane must feed the real lifecycle the consumer's heartbeat, or every healthy host reads as
  // crippled here and its live assignments are handed to the retry path (12-05 again, inverted).
  const hostWorld = {
    dshHome: dsh,
    readHost: async () => ({ kind: 'record', record: { pid: 5, port: 3110, pidStart: 41 } }),
    hostState: async () => ({ state: 'occupied', configured: true, port: 3110, pid: 5, check: 200, mine: true }),
    alive: () => true,
    startTime: () => 41,
  }
  const freshHost = await subspvPlane({ project: 'tools/demo', stateDir: join(root, 'state') }, {
    ...hostWorld,
    heartbeatOf: async () => ({ kind: 'ok', record: { pid: 5, project: 'tools/demo', at: new Date().toISOString() }, ageMs: 1000 }),
  })
  assert.equal(freshHost.state, 'running', JSON.stringify(freshHost))
  const crippled = await subspvPlane({ project: 'tools/demo', stateDir: join(root, 'state') }, {
    ...hostWorld,
    heartbeatOf: async () => ({ kind: 'absent', record: null, ageMs: null, reason: 'no heartbeat at /x/heartbeat.json' }),
  })
  assert.equal(crippled.state, 'stale', JSON.stringify(crippled))
  assert.match(crippled.reason, /never mounted/, crippled.reason)
  const rootSeen = []
  await subspvPlane({ project: 'tools/demo', stateDir: join(root, 'state') }, {
    ...hostWorld,
    heartbeatOf: async root => {
      rootSeen.push(root)
      return { kind: 'ok', record: null, ageMs: 0 }
    },
  })
  assert.equal(rootSeen[0], join(root, 'state', 'subspv'), 'the beat is read from the deployment subspv root')
  ok('subspv plane: a fresh heartbeat is running, a missing one is stale/crippled, read from the subspv root')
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
  const outboxOf = async dir => {
    try {
      return (await readdir(join(dir, 'outbox'))).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort()
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
  }
  const first = await scanLiveness({ entry, dataRoot, inboxRoot, now: new Date(now).toISOString(), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps: deps(null) })
  assert.equal(first.stale.length, 1)
  assert.equal(first.recorded, 1)
  assert.equal(first.injected, 1)
  assert.equal(first.planes.orchestrator.state, 'stale')

  const boxes = await listEntries(dataRoot, { now: new Date(now).toISOString() })
  assert.equal(boxes.entries.length, 1)
  const anomaly = boxes.entries[0]
  assert.equal(anomaly.title, 'worker 掉了（interrupt）：Alpha / a1')
  assert.equal(anomaly.kind, 'anomaly')
  assert.equal(anomaly.ticket, 't1')
  assert.equal(anomaly.assignment, 'a1')
  assert.match(anomaly.detail, /仍是 running/)
  assert.match(anomaly.detail, /原因分类：interrupt/)
  assert.match(anomaly.detail, /已记入 wca-box/)

  // 派单方通知写进 SPV 队列 outbox（注入器照常交给会话），不再写用户收件箱的 failure 信。
  const outbox = await outboxOf(entry.queueDir)
  assert.equal(outbox.length, 1)
  const notice = JSON.parse(await readFile(join(entry.queueDir, 'outbox', outbox[0]), 'utf8'))
  assert.equal(notice.kind, 'reply')
  assert.equal(notice.source, 'spv')
  assert.equal(notice.ticketId, 't1')
  assert.equal(notice.id, 'liveness-t1-a1')
  assert.match(notice.text, /worker 掉了（interrupt）：Alpha \/ a1/)
  assert.equal((await readdir(inboxRoot).catch(() => [])).filter(name => name.endsWith('.json')).length, 0, 'the user inbox stays untouched')

  const second = await scanLiveness({ entry, dataRoot, inboxRoot, now: new Date(now).toISOString(), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps: deps(null) })
  assert.equal(second.recorded, 0)
  assert.equal(second.duplicates, 1)
  assert.equal((await listEntries(dataRoot, { now: new Date(now).toISOString() })).entries.length, 1)
  assert.equal((await outboxOf(entry.queueDir)).length, 1)

  tickets = [{ ...ticket, updatedAt: new Date(now).toISOString(), assignments: [{ id: 'a1', state: 'running', startedAt: new Date(now).toISOString() }] }]
  const recovered = await scanLiveness({ entry, dataRoot, inboxRoot, now: new Date(now).toISOString(), config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }, deps: deps(99) })
  assert.equal(recovered.stale.length, 0)
  assert.equal(recovered.recorded, 0)
  assert.equal((await listEntries(dataRoot, { now: new Date(now).toISOString() })).entries.length, 1)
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
  assert.equal((await listEntries(data2, { now: new Date(now).toISOString() })).entries[0].title, 'worker 掉了（provider-credit）：Beta / b1')

  // M4: with the default 24h session window the session plane is `running`; a fresh log that names a
  // provider cause must still classify the stale assignment (read the tail whenever it is readable).
  const root3 = await tempDir('wca-liveness-freshlog-')
  const data3 = join(root3, 'data')
  const inbox3 = join(root3, 'inbox')
  const state3 = join(root3, 'state')
  const dsh3 = join(root3, 'dsh')
  await mkdir(data3, { recursive: true })
  await mkdir(inbox3, { recursive: true })
  await mkdir(state3, { recursive: true })
  await mkdir(join(dsh3, '.artifacts'), { recursive: true })
  await writeFile(join(dsh3, '.artifacts', 'superagent.log'), 'request failed: insufficient credits\n')
  const freshTicket = {
    id: 't4',
    title: 'Fresh log',
    updatedAt: old,
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'spv:t4' } } },
    assignments: [{ id: 'c1', state: 'running', startedAt: old }],
  }
  const fresh = await scanLiveness({
    entry: { project: 'tools/demo', port: 41100, stateDir: state3, queueDir: join(state3, 'spv') },
    dataRoot: data3,
    inboxRoot: inbox3,
    tickets: [freshTicket],
    now: new Date(now).toISOString(),
    config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN },
    deps: { ...deps(null), dshHome: dsh3 },
  })
  assert.equal(fresh.planes.session.state, 'running')
  assert.equal(fresh.stale.length, 1)
  assert.equal(fresh.stale[0].cause, 'provider-credit')
  assert.equal((await listEntries(data3, { now: new Date(now).toISOString() })).entries[0].title, 'worker 掉了（provider-credit）：Fresh log / c1')

  // A Chinese session-log tail used to panic in classify and make scanLiveness throw (the watcher's
  // catch then skipped the whole round). It must classify as interrupt and still report.
  const root4 = await tempDir('wca-liveness-chinese-log-')
  const data4 = join(root4, 'data')
  const inbox4 = join(root4, 'inbox')
  const state4 = join(root4, 'state')
  const dsh4 = join(root4, 'dsh')
  await mkdir(data4, { recursive: true })
  await mkdir(inbox4, { recursive: true })
  await mkdir(state4, { recursive: true })
  await mkdir(join(dsh4, '.artifacts'), { recursive: true })
  const chineseLog = join(dsh4, '.artifacts', 'superagent.log')
  await writeFile(chineseLog, '任务失败：工单无法继续；时间 timeout\n')
  await utimes(chineseLog, new Date(now - 2 * MIN), new Date(now - 2 * MIN))
  const chineseTicket = {
    id: 't5',
    title: '中文标题',
    updatedAt: old,
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'spv:t5' } } },
    assignments: [{ id: 'd1', state: 'running', startedAt: old }],
  }
  const chinese = await scanLiveness({
    entry: { project: 'tools/demo', port: 41100, stateDir: state4, queueDir: join(state4, 'spv') },
    dataRoot: data4,
    inboxRoot: inbox4,
    tickets: [chineseTicket],
    now: new Date(now).toISOString(),
    config: { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN },
    deps: { ...deps(null), dshHome: dsh4 },
  })
  assert.equal(chinese.stale.length, 1, 'a Chinese log tail must not abort the patrol round')
  assert.equal(chinese.stale[0].cause, 'provider-network')
  assert.match((await listEntries(data4, { now: new Date(now).toISOString() })).entries[0].title, /中文标题/)
  ok('patrol: reports once, stays quiet on the next poll, does not re-report after recovery, and handles Chinese log tails')
}

async function crashChecks() {
  const baseDeps = {
    listenerPid: () => null,
    alive: () => true,
    reachable: () => true,
    orchestrator: { probeImpl: async () => ({ alive: true }), listenerPid: () => null, alive: () => true },
    subspv: { readHost: async () => ({ kind: 'absent' }), hostState: async () => ({}), lifecycle: () => ({ state: 'stopped', reason: '未启动' }) },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ tickets: [] }),
    }),
  }
  const scenario = async prefix => {
    const root = await tempDir(prefix)
    const data = join(root, 'data')
    const inbox = join(root, 'inbox')
    const state = join(root, 'state')
    await mkdir(data, { recursive: true })
    await mkdir(inbox, { recursive: true })
    await mkdir(state, { recursive: true })
    const now = Date.parse('2026-03-01T00:00:00Z')
    const old = new Date(now - 60 * MIN).toISOString()
    const ticket = {
      id: 't9',
      title: 'Crash',
      updatedAt: old,
      mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'spv:t9' } } },
      assignments: [{ id: 'z1', state: 'running', startedAt: old }],
    }
    const entry = { project: 'tools/demo', port: 41100, stateDir: state, queueDir: join(state, 'spv') }
    const config = { staleMs: 30 * MIN, sessionIdleMs: 24 * 60 * MIN }
    return { data, inbox, entry, ticket, config, now }
  }
  const noticesOf = async entry => {
    try {
      return (await readdir(join(entry.queueDir, 'outbox'))).filter(name => name.endsWith('.json') && !name.startsWith('.')).length
    } catch (error) {
      if (error?.code === 'ENOENT') return 0
      throw error
    }
  }

  // Crash between the box entry and the injection: the cursor remembers `{id, injected:false}`, so a
  // fresh poll injects that same card and never adds a second anomaly.
  const one = await scenario('wca-liveness-crash-box-')
  const crashed = await scanLiveness({
    entry: one.entry,
    dataRoot: one.data,
    inboxRoot: one.inbox,
    tickets: [one.ticket],
    now: new Date(one.now).toISOString(),
    config: one.config,
    deps: { ...baseDeps, afterBox: async () => { throw new Error('crash after the box write') } },
  })
  assert.equal((await listEntries(one.data, { now: new Date(one.now).toISOString() })).entries.length, 1)
  assert.equal(await noticesOf(one.entry), 0)
  assert.equal((await readFile(join(one.data, 'records', 'liveness.json'), 'utf8')).includes('"injected": false'), true)
  const resumed = await scanLiveness({
    entry: one.entry,
    dataRoot: one.data,
    inboxRoot: one.inbox,
    tickets: [one.ticket],
    now: new Date(one.now + MIN).toISOString(),
    config: one.config,
    deps: baseDeps,
  })
  assert.equal((await listEntries(one.data, { now: new Date(one.now).toISOString() })).entries.length, 1)
  assert.equal(await noticesOf(one.entry), 1)
  assert.ok(resumed.injected >= 1)
  ok('cursor: a crash after the box write leaves one card and the next poll injects it once')

  // Crash after the injection but before `injected:true` is persisted: the notice is at-least-once,
  // the anomaly is still exactly one.
  const two = await scenario('wca-liveness-crash-inject-')
  const injected = await scanLiveness({
    entry: two.entry,
    dataRoot: two.data,
    inboxRoot: two.inbox,
    tickets: [two.ticket],
    now: new Date(two.now).toISOString(),
    config: two.config,
    deps: { ...baseDeps, afterInject: async () => { throw new Error('crash after the injection') } },
  })
  assert.equal(injected.injectionFailed, 1)
  assert.equal((await listEntries(two.data, { now: new Date(two.now).toISOString() })).entries.length, 1)
  assert.equal(await noticesOf(two.entry), 1)
  const again = await scanLiveness({
    entry: two.entry,
    dataRoot: two.data,
    inboxRoot: two.inbox,
    tickets: [two.ticket],
    now: new Date(two.now + MIN).toISOString(),
    config: two.config,
    deps: baseDeps,
  })
  assert.equal((await listEntries(two.data, { now: new Date(two.now).toISOString() })).entries.length, 1)
  // The deterministic message id makes the replay idempotent: the notice exists once, so the retry
  // writes nothing new and the cursor is advanced to `injected:true`.
  assert.equal(await noticesOf(two.entry), 1)
  assert.equal((await readFile(join(two.data, 'records', 'liveness.json'), 'utf8')).includes('"injected": true'), true)
  ok('cursor: a crash after the injection replays idempotently (one notice, one box entry)')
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
  // Non-ASCII text must never panic (or abort the patrol round): the classifier scans UTF-8 safely
  // and glued tokens like `rate中limit` / `时间 timeout` still match their ASCII substrings.
  assert.equal(classifyCause('任务失败：工单无法继续'), 'other')
  assert.equal(classifyCause('会话被中断，任务失败'), 'other')
  assert.equal(classifyCause('host 重启导致中断'), 'interrupt')
  assert.equal(classifyCause('rate中limit'), 'provider-rate')
  assert.equal(classifyCause('时间 timeout'), 'provider-network')
  assert.equal(classifyCause('request timed out'), 'provider-network')
  assert.match(causeAction('provider-credit', 't9'), /COMMANDCODE_API_KEY_2/)
  assert.match(causeAction('provider-credit', 't9'), /wheelchair-agent retry t9/)

  // Parity edges of the Rust rules: 402 is a bare substring in JS (`x402` is credit), while `rate`
  // followed by a newline is NOT `rate.?limit` (`.` does not match a line terminator).
  assert.equal(classifyCause('x402'), 'provider-credit')
  assert.equal(classifyCause('rate\nlimit'), 'other')
  assert.equal(classifyCause('rate limit'), 'provider-rate')

  // A dead key is the 100%-fail class: it must be classified before the credit words a 401 body
  // often carries, and it must never be retryable.
  assert.equal(classifyCause('HTTP 401 invalid api key'), 'auth')
  assert.equal(classifyCause('403 forbidden: the token is not allowed'), 'auth')
  assert.equal(classifyCause('insufficient credits'), 'provider-credit')
  assert.equal(classifyCause('402 payment required'), 'provider-credit')
  assert.equal(retryableCause('auth'), false)
  assert.equal(retryableCause('provider-credit'), true)
  assert.match(causeAction('auth', 't9'), /COMMANDCODE_API_KEY_2/)
  assert.match(causeAction('auth', 't9'), /不会自动重试/)

  // The next-retry time is shown to the operator in local time, not silently in UTC.
  const savedTz = process.env.TZ
  try {
    process.env.TZ = 'Asia/Shanghai'
    assert.equal(displayClock(Date.parse('2026-01-01T00:00:00Z')), '08:00')
    process.env.TZ = 'UTC'
    assert.equal(displayClock(Date.parse('2026-01-01T00:00:00Z')), '00:00')
  } finally {
    if (savedTz === undefined) delete process.env.TZ
    else process.env.TZ = savedTz
  }
  ok('cause classification: credit, rate, network, interrupt, auth, other + local clock')

  await planeChecks()
  await staleChecks()
  await patrolChecks()
  await crashChecks()

  for (const dir of TEMPS) await rm(dir, { recursive: true, force: true })
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
