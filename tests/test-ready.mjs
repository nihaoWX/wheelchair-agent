#!/usr/bin/env node
/**
 * 等待审查不许静默（ready）：open 工单的 latest assignment 仍 running、report.state 为 ready
 * （web UI 显示 awaiting review）→ 一条「review is due」通知，恰好一次；不写 anomaly。
 *
 * 覆盖的判据（每条一个用例）：
 *   - 纯选择器 `readyNoticesOf()`：定 id `ready-t1-a1-<8hex>`，正文带标题/摘要/report.at/assignmentId/ticketId；
 *     assignment ended、waiting/failed/progress/空 report、ticket ended/delivery/attention、旧 assignment 的
 *     ready 都不发；report.at 之后已有回信不发；
 *   - 首轮只播种；open 列表不完整时不播种；播种后新报告才通知；同一 assignment 的新 report.at 是新 id；
 *   - 第二次扫描不重复；游标丢了但 outbox 的定 id 文件还在时不重写；不写 wca-box anomaly；
 *   - 跨通道不越界：silent/idle/ends 对 open running ready 工单 0 条；ready 对 waiting/failed 工单 0 条；
 *   - 真正的注入器（Rust `inject`）：ready 通知注入后**不**进 `spv-replies.json`；随后 ended 的工单仍由
 *     ends.js 通知一次（end-…），ready 再扫 0 条；
 *   - ended/归档的 ready 工单：ready 0 条、ends 1 条（文档化的边界）；
 *   - subspv 派：只写 subspv inbox；`subspv-consumer` 投递一次；同 assignmentId 的 ready 通知不再压住
 *     end/failure 通知（§4 回归）；
 *   - watcher 接线：pollOnce 暴露 counts.ready 并真的写 outbox。
 *
 * 用法：node tests/test-ready.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

import { listEntries } from '../src/shared/box.js'
import { dirsOf, ensureDirs, writeMessage } from '../src/shared/queue.js'
import { readSpvMessages } from '../src/shared/subspv/messages.js'
import { pollOnce as pollInbox } from '../src/spv/inbox.js'
import { recordEndNotices } from '../src/spv/inbox/ends.js'
import { recordIdleNotices } from '../src/spv/inbox/idle.js'
import { deliverNotice, alreadyDelivered as notifyAlreadyDelivered } from '../src/spv/inbox/notify.js'
import {
  readReadyCursor,
  readyNoticeId,
  readyNoticeKey,
  readyNoticesOf,
  READY_CURSOR,
  recordReadyNotices,
} from '../src/spv/inbox/ready.js'
import { recordSilentNotices } from '../src/spv/inbox/silent.js'
import { pollOnce as pollSubspv } from '../src/spv/subspv-consumer.js'
import { startResultInjector } from '../src/spv/injector.js'
import { readReplies } from '../src/spv/replies.js'

const PASS = []
function ok(name) {
  PASS.push(name)
  console.log(`PASS ${name}`)
}

const T0 = '2026-12-11T10:00:00.000Z'
const at = ms => new Date(Date.parse(T0) + ms).toISOString()

function makeBox() {
  const base = mkdtempSync(join(tmpdir(), 'wca-ready-'))
  return {
    base,
    data: join(base, 'data'),
    state: join(base, 'state'),
    queue: join(base, 'state', 'spv'),
    subspv: join(base, 'state', 'subspv'),
    home: join(base, 'home'),
    inbox: join(base, 'inbox'),
    projects: join(base, 'projects'),
  }
}

function withEnv(box) {
  const saved = {}
  const values = {
    HOME: box.home,
    WHEELCHAIR_AGENT_HOME: box.data,
    SPV_QUEUE_DIR: box.queue,
    SPV_INBOX_DIR: box.inbox,
    DSH_SUPERAGENT_STATE_DIR: box.state,
  }
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function seedFile(box, name, value) {
  mkdirSync(join(box.data, 'records'), { recursive: true })
  writeFileSync(join(box.data, 'records', name), `${JSON.stringify(value, null, 2)}\n`)
}

function seedReady(box, seededAt = T0) {
  seedFile(box, READY_CURSOR, { version: 1, seededAt, handled: {} })
}

function ticket({
  id = 't1',
  state = 'open',
  ended,
  delivery,
  attention,
  assignments = [],
  queueId = 'q-alpha',
  thread = 'alpha',
  title = 'Alpha 工单',
  source = 'spv_tools',
} = {}) {
  return {
    id,
    title,
    state,
    ...(ended === undefined ? {} : { ended }),
    ...(delivery === undefined ? {} : { delivery }),
    ...(attention === undefined ? {} : { attention }),
    mandate: { basis: { scope: { queueId, project: 'tools/alpha', thread, source } } },
    assignments,
  }
}

function ready(id, { at: reportAt = T0, summary = `Worker finished and awaits review.\n${'sk-abcdefgh1234'}\nthird line`, state = 'running', startedAt } = {}) {
  return {
    id,
    state,
    ...(startedAt === undefined ? {} : { startedAt }),
    report: { state: 'ready', summary, at: reportAt },
  }
}

function outboxNames(box) {
  const dir = join(box.queue, 'outbox')
  try {
    return readdirSync(dir).filter(name => name.endsWith('.json'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function outboxReady(box) {
  return outboxNames(box).filter(name => name.startsWith('ready-'))
}

function letter(box, name) {
  return JSON.parse(readFileSync(join(box.queue, 'outbox', name), 'utf8'))
}

const PURE = { spvQueueDir: '/nonexistent', subspvQueueDir: '/nonexistent' }

function testPureSelector() {
  const args = { ...PURE, replies: { replies: {} } }
  const base = ticket({ assignments: [ready('a1')] })
  const notices = readyNoticesOf(base, args)
  assert.equal(notices.length, 1, 'a running + ready latest assignment yields one notice')
  assert.equal(notices[0].key, readyNoticeKey('t1', 'a1', T0))
  assert.equal(notices[0].key, `t1:a1:${T0}`)
  assert.equal(notices[0].id, readyNoticeId('t1', 'a1', T0))
  assert.match(notices[0].id, /^ready-t1-a1-[0-9a-f]{8}$/)
  assert.equal(notices[0].reportAt, T0)
  assert.equal(notices[0].dispatcher, 'spv')
  assert.equal(notices[0].thread, 'alpha')
  assert.equal(notices[0].title, 'worker 等待审查：Alpha 工单 (a1)')
  assert.match(notices[0].text, /ticket t1 on thread "alpha"/)
  assert.match(notices[0].text, /Worker finished and awaits review\./)
  assert.ok(notices[0].text.includes(T0), 'the report time is in the text')
  assert.ok(notices[0].text.includes('a1'), 'the assignment id is in the text')
  assert.ok(notices[0].text.includes('t1'), 'the ticket id is in the text')
  assert.ok(notices[0].text.includes('review is due'), 'the text says review is due')
  assert.ok(!notices[0].text.includes('sk-abcdefgh1234'), 'the summary is redacted')
  assert.match(notices[0].detail, /report: ready @ 2026-12-11T10:00:00\.000Z/)
  assert.match(notices[0].detail, /dispatcher: spv/)

  // 同一报告的键/ID 稳定；新 report.at 是新键、新 id。
  const later = ready('a1', { at: at(60_000) })
  const laterNotice = readyNoticesOf(ticket({ assignments: [later] }), args)[0]
  assert.notEqual(laterNotice.key, notices[0].key)
  assert.notEqual(laterNotice.id, notices[0].id)
  assert.match(laterNotice.id, /^ready-t1-a1-[0-9a-f]{8}$/)

  // 负例：assignment ended（归 ends.js）、report 不是 ready、ticket ended/ended 字段、delivery、attention。
  assert.deepEqual(readyNoticesOf(ticket({ assignments: [ready('b1', { state: 'ended' })] }), args), [], 'ended assignment belongs to ends.js')
  for (const state of ['waiting', 'failed', 'progress', '', undefined]) {
    const assignment = { id: 'b2', state: 'running', report: { state, summary: 'x', at: T0 } }
    assert.deepEqual(readyNoticesOf(ticket({ assignments: [assignment] }), args), [], `report.state ${JSON.stringify(state)} is not ready`)
  }
  assert.deepEqual(readyNoticesOf(ticket({ assignments: [{ id: 'b3', state: 'running' }] }), args), [], 'no report is not ready')
  assert.deepEqual(readyNoticesOf(ticket({ assignments: [{ id: 'b4', state: 'running', report: { state: 'ready', summary: 'x', at: '' } }] }), args), [], 'empty report.at is not accepted')
  assert.deepEqual(readyNoticesOf(ticket({ assignments: [{ id: 'b5', state: 'running', report: { state: 'ready', summary: 'x', at: 'not-a-date' } }] }), args), [], 'unparseable report.at is not accepted')
  assert.deepEqual(readyNoticesOf(ticket({ state: 'ended', assignments: [ready('b6')] }), args), [], 'a ticket state ended is not open')
  assert.deepEqual(readyNoticesOf(ticket({ ended: { outcome: 'done', at: T0 }, assignments: [ready('b7')] }), args), [], 'a ticket with ended is not open')
  assert.deepEqual(readyNoticesOf(ticket({ delivery: { state: 'needs-person' }, assignments: [ready('b8')] }), args), [], 'needs-person delivery has its own stage')
  assert.deepEqual(readyNoticesOf(ticket({ attention: { kind: 'answer' }, assignments: [ready('b9')] }), args), [], 'answer attention has its own stage')
  assert.deepEqual(readyNoticesOf(ticket({ assignments: [ready('b10'), { id: 'b11', state: 'running', report: { state: 'waiting', summary: 'x', at: T0 } }] }), args), [], 'an earlier ready assignment does not fire when the latest is not ready')
  assert.deepEqual(readyNoticesOf(ticket({ assignments: [{ id: 'b12', state: 'running', report: { state: 'waiting', summary: 'x', at: T0 } }, ready('b13')] }), args).map(notice => notice.assignmentId), ['b13'], 'only the latest assignment is considered')

  // report.at 之后已有回信：worker 说过话，不发；更早的回信不影响。
  const replied = { replies: { t1: { at: at(1), kind: 'reply' } } }
  assert.deepEqual(readyNoticesOf(base, { ...args, replies: replied }), [], 'a reply at or after report.at suppresses the notice')
  assert.equal(readyNoticesOf(base, { ...args, replies: { replies: { t1: { at: at(-1) } } } }).length, 1, 'an older reply does not suppress it')
  ok('ready selector yields a deterministic notice and rejects ended/waiting/failed/delivery/attention/old-assignment/answered states')
}

async function testNotifyOnceThenIdempotent() {
  const box = makeBox()
  try {
    seedReady(box)
    const args = { dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, replies: { replies: {} }, log: () => {} }
    const tickets = [ticket({ assignments: [ready('a1')] })]
    const first = await recordReadyNotices({ ...args, tickets, now: at(200_000) })
    assert.deepEqual(first, { notified: 1, duplicates: 0, failed: 0, seeded: 0 }, `the first seeded scan notifies once: ${JSON.stringify(first)}`)
    assert.equal(outboxReady(box).length, 1, 'one ready notice reaches the outbox')
    const sent = letter(box, outboxReady(box)[0])
    assert.equal(sent.id, readyNoticeId('t1', 'a1', T0))
    assert.equal(sent.kind, 'reply', 'the notice reuses the normal result kind')
    assert.equal(sent.ticketId, 't1')
    assert.equal(sent.assignmentId, 'a1')
    assert.equal(sent.thread, 'alpha')
    assert.equal(sent.source, 'spv')
    assert.equal(sent.reportAt, T0)
    assert.match(sent.text, /review is due/)
    const entries = await listEntries(box.data, { status: 'all', limit: 100, now: at(2_000_000) })
    assert.equal(entries.entries.filter(entry => entry.source === 'ready-review').length, 0, 'no wca-box anomaly for a clean ready')
    const cursor = await readReadyCursor(box.data)
    assert.ok(cursor.handled[`t1:a1:${T0}`] !== undefined, 'the cursor records the handled ready report')
    assert.equal(cursor.handled[`t1:a1:${T0}`].reportAt, T0)

    const replay = await recordReadyNotices({ ...args, tickets, now: at(260_000) })
    assert.deepEqual(replay, { notified: 0, duplicates: 1, failed: 0, seeded: 0 }, 'the same report is a duplicate')
    assert.equal(outboxReady(box).length, 1, 'no second file is written')

    // 游标丢了但 outbox 里的定 id 文件还在：第二道幂等命中，不重写文件。
    const file = join(box.queue, 'outbox', `${readyNoticeId('t1', 'a1', T0)}.json`)
    const before = readFileSync(file, 'utf8')
    seedReady(box)
    const fallback = await recordReadyNotices({ ...args, tickets, now: at(300_000) })
    assert.deepEqual(fallback, { notified: 0, duplicates: 1, failed: 0, seeded: 0 }, `the deterministic id suppresses a rewrite: ${JSON.stringify(fallback)}`)
    assert.equal(readFileSync(file, 'utf8'), before, 'the outbox file is not rewritten')
    assert.equal(outboxReady(box).length, 1)

    const fresh = await recordReadyNotices({ ...args, tickets: [ticket({ assignments: [ready('a1', { at: at(400_000) })] })], now: at(500_000) })
    assert.equal(fresh.notified, 1, 'a later ready report on the same assignment is a new notice')
    assert.equal(outboxReady(box).length, 2)
    assert.ok(outboxReady(box).some(name => name === `${readyNoticeId('t1', 'a1', at(400_000))}.json`))
    ok('one ready notice per report: sent once, replayed as duplicate, deterministic id blocks a lost-cursor rewrite, new report gets a new id')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testCrossChannel() {
  const box = makeBox()
  try {
    seedReady(box)
    seedFile(box, 'end-notices.json', { version: 1, seededAt: T0, handled: {} })
    seedFile(box, 'silent-notices.json', { version: 1, seededAt: T0, handled: {} })
    seedFile(box, 'idle-notices.json', { version: 1, seededAt: T0, snapshot: {}, notices: {} })
    const runningReady = ticket({ assignments: [ready('a1', { startedAt: T0 })] })
    const common = { dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, replies: { replies: {} }, log: () => {} }
    const ends = await recordEndNotices({ ...common, tickets: [runningReady] })
    assert.equal(ends.notified, 0, 'ends.js does not claim a running assignment')
    const silent = await recordSilentNotices({ ...common, tickets: [runningReady] })
    assert.equal(silent.notified, 0, 'silent.js does not claim a ready report')
    const idle = await recordIdleNotices({ ...common, tickets: [runningReady], silent: { handled: {} }, now: at(900_000) })
    assert.equal(idle.notified, 0, 'idle.js does not claim a ready report')
    assert.equal(outboxNames(box).length, 0, 'no channel wrote anything')

    const waiting = ticket({ id: 'w1', assignments: [{ id: 'w-a1', state: 'running', report: { state: 'waiting', summary: 'waiting', at: T0 } }] })
    const failed = ticket({ id: 'f1', assignments: [{ id: 'f-a1', state: 'running', report: { state: 'failed', summary: 'boom', at: T0 } }] })
    const readyCounts = await recordReadyNotices({ ...common, tickets: [waiting, failed] })
    assert.equal(readyCounts.notified, 0, 'ready.js does not claim waiting or failed reports')
    assert.equal(outboxReady(box).length, 0)

    // 反过来：ready 自己真的会通知（种子之后）。
    const notified = await recordReadyNotices({ ...common, tickets: [runningReady] })
    assert.equal(notified.notified, 1, 'the running + ready state is claimed by ready.js')
    ok('the ready channel is disjoint from ends/silent/idle/failures')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testInjectorDoesNotRecordReadyAsReply() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(box.data, { recursive: true })
  const dirs = dirsOf(box.queue)
  await ensureDirs(dirs)
  const injected = []
  let ticks = 0
  const stop = startResultInjector({
    dirs,
    dataRoot: box.data,
    getAgent: () => {
      ticks += 1
      return { id: 'agent' }
    },
    inject: (agent, text, message) => injected.push({ text, message }),
    logger: { warn: () => {} },
    intervalMs: 20,
  })
  try {
    await waitFor(() => ticks >= 1, 'the injector to take its baseline')
    seedReady(box)
    seedFile(box, 'end-notices.json', { version: 1, seededAt: T0, handled: {} })
    const readyTicket = ticket({ assignments: [ready('a1', { startedAt: T0 })] })
    const counts = await recordReadyNotices({
      tickets: [readyTicket],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      now: at(10_000),
      log: () => {},
    })
    assert.equal(counts.notified, 1)
    await waitFor(() => injected.length >= 1, 'the ready notice to be injected')
    // 一条普通回信随后注入并被记账：等它出现，证明记账确实已经跑过，再断言 ready 工单没被记。
    await writeMessage(dirs, {
      id: 'real-reply',
      source: 'spv',
      thread: 'alpha',
      kind: 'reply',
      text: 'a worker reply',
      at: at(20_000),
      address: { thread: 'alpha' },
      ticketId: 'tk-real',
    })
    await waitFor(async () => (await readReplies(box.data)).replies['tk-real'] !== undefined, 'the real reply to be recorded')
    const record = await readReplies(box.data)
    assert.equal(record.replies['t1'], undefined, 'the ready notice is NOT recorded as a worker reply')
    assert.equal(record.replies['tk-real'].at, at(20_000), 'a real injection is still recorded')

    // 随后工单 ended：ends.js 仍通知一次，ready 再扫 0 条；end 通知不自相矛盾。
    const endedTicket = ticket({ assignments: [ready('a1', { state: 'ended', startedAt: T0 })] })
    const ended = await recordEndNotices({
      tickets: [endedTicket],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(ended.notified, 1, 'the later ended notice is still delivered once')
    assert.ok(outboxNames(box).includes('end-t1-a1.json'), 'the ended notice has the end- id')
    const again = await recordReadyNotices({
      tickets: [endedTicket],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(again.notified, 0, 'an ended ticket yields no further ready notice')
    ok('a real ready injection stays out of spv-replies.json and the later ended notice still fires')
  } finally {
    stop()
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testEndedBeforeReadyScan() {
  const box = makeBox()
  try {
    seedReady(box)
    seedFile(box, 'end-notices.json', { version: 1, seededAt: T0, handled: {} })
    const ended = ticket({ assignments: [ready('a1', { state: 'ended', startedAt: T0 })] })
    const readyCounts = await recordReadyNotices({
      tickets: [ended],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(readyCounts.notified, 0, 'an ended ready ticket is not claimed by ready.js')
    const ends = await recordEndNotices({
      tickets: [ended],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(ends.notified, 1, 'ends.js still informs the dispatcher about the ended ready ticket')
    assert.ok(outboxNames(box).includes('end-t1-a1.json'))
    assert.match(letter(box, 'end-t1-a1.json').text, /ended without a reply from the worker \(report: ready\)/)
    assert.deepEqual(outboxReady(box), [], 'no ready notice is duplicated for the ended ticket')
    ok('a ready ticket ended before the ready scan is covered by ends.js exactly once')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testSubspvChannelAndIdOnlyDedup() {
  const box = makeBox()
  try {
    seedReady(box)
    seedFile(box, 'end-notices.json', { version: 1, seededAt: T0, handled: {} })
    mkdirSync(join(box.subspv, 'pending'), { recursive: true })
    writeFileSync(join(box.subspv, 'pending', 'q-beta.json'), '{}')
    const readyTicket = ticket({ id: 't3', queueId: 'q-beta', thread: 'beta', assignments: [ready('a3', { startedAt: T0 })] })
    const injected = await recordReadyNotices({
      tickets: [readyTicket],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      now: at(30_000),
      log: () => {},
    })
    assert.equal(injected.notified, 1, 'a subspv-dispatched ready is notified too')
    assert.deepEqual(outboxNames(box), [], 'it does not go to the SPV outbox')
    const buffered = await readSpvMessages(box.subspv)
    assert.equal(buffered.length, 1, 'it is buffered on the channel spv_subspv_message uses')
    const readyMessage = buffered[0]
    assert.match(readyMessage.id, /^ready-t3-a3-[0-9a-f]{8}$/)
    assert.equal(readyMessage.source, 'ready-review:subspv')
    assert.equal(readyMessage.dispatcher, 'subspv')
    assert.equal(readyMessage.ticketId, 't3')
    assert.equal(readyMessage.assignmentId, 'a3')
    assert.equal(readyMessage.reportAt, T0)
    assert.match(readyMessage.body, /review is due/)

    // subspv-consumer 投递一次；第二次不再重复。
    const prompts = []
    const watch = { prompt: async text => { prompts.push(text) }, ask: async () => {} }
    const first = await pollSubspv({ root: box.subspv, project: 'tools/alpha', watch, logger: { warn: () => {}, info: () => {} } })
    assert.deepEqual(first.inbox, [readyMessage.id], 'the ready notice is delivered to the subspv session')
    const second = await pollSubspv({ root: box.subspv, project: 'tools/alpha', watch, logger: { warn: () => {}, info: () => {} } })
    assert.deepEqual(second.inbox, [], 'the deliveredAt flag prevents a second delivery')
    assert.equal(prompts.length, 1, 'the subspv session saw it once')

    // §4 回归：同 assignmentId 的 subspv ready 消息不能压住随后 ended 的 end 通知。
    const ended = await recordEndNotices({
      tickets: [ticket({ id: 't3', queueId: 'q-beta', thread: 'beta', assignments: [ready('a3', { state: 'ended', startedAt: T0 })] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(ended.notified, 1, `the ended notice is not suppressed by the same-assignment ready notice: ${JSON.stringify(ended)}`)
    assert.equal(ended.duplicates, 0)
    const all = await readSpvMessages(box.subspv)
    assert.ok(all.some(message => message.id === 'end-t3-a3'), 'the end-t3-a3 notice was written')
    assert.ok(all.some(message => message.id === readyMessage.id), 'the ready notice is still there')

    // 失败通知同 assignmentId 也不互相压住（notify.js 只按 id）。
    const failureBox = { spvQueueDir: box.queue, subspvQueueDir: box.subspv, at: at(40_000) }
    const failure = await deliverNotice({
      dispatcher: 'subspv',
      id: 'failure-t4-a4',
      ticketId: 't4',
      assignmentId: 'a4',
      thread: 'beta',
      text: 'failure',
      source: 'failure-notice',
      ...failureBox,
    })
    assert.equal(failure.delivered, true)
    assert.equal(await notifyAlreadyDelivered({ dispatcher: 'subspv', id: 'ready-t4-a4-12345678', assignmentId: 'a4', subspvQueueDir: box.subspv }), false, 'the failure notice does not suppress a ready notice with the same assignmentId')
    const readyLike = await deliverNotice({
      dispatcher: 'subspv',
      id: 'ready-t4-a4-12345678',
      ticketId: 't4',
      assignmentId: 'a4',
      thread: 'beta',
      text: 'review is due',
      source: 'ready-review:subspv',
      ...failureBox,
    })
    assert.equal(readyLike.delivered, true, 'a ready notice with the same assignmentId is still delivered after a failure notice')
    assert.equal(await notifyAlreadyDelivered({ dispatcher: 'subspv', id: 'failure-t4-a4', assignmentId: 'a4', subspvQueueDir: box.subspv }), true, 'and the original id remains delivered')
    ok('a subspv ready lands on the subspv inbox, is delivered once, and same-assignment notices no longer suppress each other')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testFirstRunSeeding() {
  const box = makeBox()
  try {
    const args = { dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, replies: { replies: {} }, log: () => {} }
    const readyTicket = ticket({ assignments: [ready('a1')] })
    const first = await recordReadyNotices({ ...args, tickets: [readyTicket], now: at(100_000) })
    assert.deepEqual(first, { notified: 0, duplicates: 0, failed: 0, seeded: 1 }, `the first scan only seeds: ${JSON.stringify(first)}`)
    assert.equal(outboxNames(box).length, 0, 'the first scan sends nothing')
    const cursor = await readReadyCursor(box.data)
    assert.ok(cursor.seededAt !== '', 'the cursor records seededAt')
    assert.equal(cursor.handled[`t1:a1:${T0}`].seeded, true, 'the visible ready is marked seeded')

    const second = await recordReadyNotices({ ...args, tickets: [readyTicket], now: at(200_000) })
    assert.equal(second.notified, 0, 'a seeded report is not notified later')
    const fresh = await recordReadyNotices({ ...args, tickets: [ticket({ assignments: [ready('a1', { at: at(300_000) })] })], now: at(400_000) })
    assert.equal(fresh.notified, 1, 'a new report after seeding is notified')
    assert.equal(outboxReady(box).length, 1)

    // open 列表不完整：首轮不播种；完整的一轮才播种。
    const box2 = makeBox()
    try {
      const args2 = { dataRoot: box2.data, spvQueueDir: box2.queue, subspvQueueDir: box2.subspv, openComplete: false, replies: { replies: {} }, log: () => {} }
      const incomplete = await recordReadyNotices({ ...args2, tickets: [readyTicket], now: at(100_000) })
      assert.deepEqual(incomplete, { notified: 0, duplicates: 0, failed: 0, seeded: 0 }, 'an incomplete first list does not seed')
      const untouched = await readReadyCursor(box2.data)
      assert.equal(untouched.seededAt, '', 'seededAt stays empty after an incomplete first poll')
      assert.equal(outboxReady(box2).length, 0)
      const complete = await recordReadyNotices({ ...args2, tickets: [readyTicket], openComplete: true, now: at(200_000) })
      assert.deepEqual(complete, { notified: 0, duplicates: 0, failed: 0, seeded: 1 }, 'the next complete poll seeds')
      assert.ok((await readReadyCursor(box2.data)).seededAt !== '')
    } finally {
      rmSync(box2.base, { recursive: true, force: true })
    }
    ok('first run seeds only, openComplete=false defers seeding, and new reports after seeding notify')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

// ---- watcher 接线：一次真正的 pollOnce() 必须把 ready 计数和 outbox 带出来 ----

async function fakeWatcherApi(box, { open, details }) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    let body
    if (url.pathname === '/orchestrator/api/tickets') body = { offset: 0, limit: 200, items: open }
    else if (url.pathname.startsWith('/orchestrator/api/tickets/')) {
      const id = decodeURIComponent(url.pathname.slice('/orchestrator/api/tickets/'.length))
      body = details[id] ?? null
    } else body = {}
    response.statusCode = body === null ? 404 : 200
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  mkdirSync(box.data, { recursive: true })
  writeFileSync(
    join(box.data, 'deployments.json'),
    `${JSON.stringify(
      {
        version: 1,
        deployments: [
          { project: 'tools/alpha', profile: 'superagent', stateDir: box.state, queueDir: box.queue, port: server.address().port, installedSha: null },
        ],
      },
      null,
      2,
    )}\n`,
  )
  return { close: () => new Promise(resolve => server.close(resolve)) }
}

async function testWatcherWiring() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(box.projects, { recursive: true })
  mkdirSync(box.inbox, { recursive: true })
  seedReady(box)
  seedFile(box, 'silent-notices.json', { version: 1, seededAt: T0, handled: {} })
  seedFile(box, 'idle-notices.json', { version: 1, seededAt: T0, snapshot: {}, notices: {} })
  seedFile(box, 'end-notices.json', { version: 1, seededAt: T0, handled: {} })
  seedFile(box, 'failure-notices.json', { version: 1, seededAt: T0, handled: {}, seen: {} })
  const startedAt = new Date().toISOString()
  const readyTicket = ticket({
    id: 'w1',
    title: 'Watcher 工单',
    assignments: [{ ...ready('wa1', { at: T0 }), startedAt }],
  })
  const api = await fakeWatcherApi(box, {
    open: [{ id: 'w1', title: 'Watcher 工单', state: 'open', updatedAt: T0, inputs: 1, assignments: 1 }],
    details: { w1: readyTicket },
  })
  try {
    const counts = await pollInbox({ root: box.inbox, projectsRoot: box.projects, gh: 'gh', dataRoot: box.data, log: () => {} })
    assert.equal(counts.ready, 1, `the watcher exposes the ready count: ${JSON.stringify(counts)}`)
    assert.equal(outboxReady(box).length, 1, 'the watcher really writes one ready notice to the outbox')
    assert.match(outboxReady(box)[0], /^ready-w1-wa1-[0-9a-f]{8}\.json$/)
    const sent = letter(box, outboxReady(box)[0])
    assert.equal(sent.ticketId, 'w1')
    assert.equal(sent.assignmentId, 'wa1')
    assert.equal(sent.reportAt, T0)
    ok('the watcher wiring exposes counts.ready and writes the notice through a real poll')
  } finally {
    await api.close()
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function waitFor(predicate, what, timeoutMs = 3000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const poll = async () => {
      let value
      try {
        value = await predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (value === true) {
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out waiting for ${what}`))
        return
      }
      setTimeout(poll, 10)
    }
    poll()
  })
}

testPureSelector()
await testNotifyOnceThenIdempotent()
await testCrossChannel()
await testInjectorDoesNotRecordReadyAsReply()
await testEndedBeforeReadyScan()
await testSubspvChannelAndIdOnlyDedup()
await testFirstRunSeeding()
await testWatcherWiring()
console.log(`\n${PASS.length} checks passed`)
