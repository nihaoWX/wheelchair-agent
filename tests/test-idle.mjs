#!/usr/bin/env node
/**
 * 挂起不许静默（idle）：running + waiting 静置 N 秒 → 一条 anomaly + 一封回信，一个 episode 恰好一次。
 *
 * 覆盖的判据（每条一个用例）：
 *   - 刚进 waiting（不足 `IDLE_DEBOUNCE_MS`）不报；到边界才报；
 *   - waiting 报告之后又投递（`deliveredAt >= report.at`）是长回合，不算挂起；新报告才开启新 episode；
 *   - 静置后报一次；同一 episode 重扫不重复，且游标里的 `reportedAt` 不被重写；
 *   - 首次扫描只播种历史 waiting（0 通知、游标 5 条），之后新 episode 才通知；
 *   - 新 episode 复用 anomaly 卡时更新 detail，解决过的卡会重开；
 *   - ended 工单这里不报，仍由 `ends.js` 的原有路径投递；
 *   - 空回复的即时通道（`silent.js`）已经说过话的回合，这里不补第二封；seeded 条目不算；
 *   - subspv 派出的写 subspv `inbox/`，第二个 episode 不会被第一个的同 assignment 消息压住；
 *   - 全量 open 工单收集：历史 frozen 工单也会进入扫描（silent 的种子缺口）；
 *   - 游标 notices 丢失时确定性 id 阻止第二封信；
 *   - watcher 真正接线：跑一轮后 `counts.idle` 有计数且 outbox 多一条。
 *
 * 用法：node tests/test-idle.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createServer } from 'node:http'
import { getEntry, listEntries, resolveEntry } from '../src/shared/box.js'
import { pollOnce } from '../src/spv/inbox.js'
import { readSpvMessages } from '../src/shared/subspv/messages.js'
import { recordEndNotices } from '../src/spv/inbox/ends.js'
import {
  collectOpenTickets,
  formatWait,
  IDLE_CURSOR,
  IDLE_DEBOUNCE_MS,
  idleEpisodeOf,
  idleNoticeKey,
  idleNoticesOf,
  readIdleCursor,
  recordIdleNotices,
} from '../src/spv/inbox/idle.js'
import { recordSilentNotices } from '../src/spv/inbox/silent.js'

const PASS = []
function ok(name) {
  PASS.push(name)
  console.log(`PASS ${name}`)
}

const T0 = '2026-12-11T10:00:00.000Z'
const at = ms => new Date(Date.parse(T0) + ms).toISOString()

function makeBox() {
  const base = mkdtempSync(join(tmpdir(), 'wca-idle-'))
  return {
    base,
    data: join(base, 'data'),
    queue: join(base, 'state', 'spv'),
    subspv: join(base, 'state', 'subspv'),
    home: join(base, 'home'),
    inbox: join(base, 'inbox'),
    projects: join(base, 'projects'),
  }
}

function seedIdle(box, seededAt = T0) {
  seedFile(box, IDLE_CURSOR, { version: 1, seededAt, snapshot: {}, notices: {} })
}

function seedFile(box, name, value) {
  mkdirSync(join(box.data, 'records'), { recursive: true })
  writeFileSync(join(box.data, 'records', name), `${JSON.stringify(value, null, 2)}\n`)
}

function ticket({ id = 't1', state = 'open', ended, assignments = [], queueId = 'q-alpha', thread = 'alpha', title = 'Alpha 工单' } = {}) {
  return {
    id,
    title,
    state,
    ...(ended === undefined ? {} : { ended }),
    mandate: { basis: { scope: { queueId, project: 'tools/alpha', thread, source: 'spv_tools' } } },
    assignments,
  }
}

function waiting(id, { at: reportAt = T0, deliveredAt, idleAt, turnEndedAt, summary = 'Worker is waiting for the next trigger.', state = 'running' } = {}) {
  return {
    id,
    state,
    ...(deliveredAt === undefined ? {} : { deliveredAt }),
    ...(idleAt === undefined ? {} : { idleAt }),
    ...(turnEndedAt === undefined ? {} : { turnEndedAt }),
    report: { state: 'waiting', summary, at: reportAt },
  }
}

function ids(box) {
  const dir = join(box.queue, 'outbox')
  try {
    return readdirSync(dir).filter(name => name.endsWith('.json'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function letter(box, name) {
  return JSON.parse(readFileSync(join(box.queue, 'outbox', name), 'utf8'))
}

// The fixtures run at the simulated T0 (2026-12-11), so every box read passes a simulated `now`
// after the scenario's last operation. Without it the Rust mailbox sweeps entries against the real
// wall clock, and a scenario older than the 7-day auto-expire window reads its own open card as `auto`.
function anomalies(box, now = at(2_000_000)) {
  return listEntries(box.data, { kind: 'anomaly', status: 'all', limit: 100, now }).then(listed => listed.entries)
}

const PURE = { spvQueueDir: '/nonexistent', subspvQueueDir: '/nonexistent' }

function testPureCriteria() {
  assert.equal(formatWait(0), '0 秒')
  assert.equal(formatWait(180_000), '3 分')
  assert.equal(formatWait(90_000), '1 分 30 秒')
  assert.equal(formatWait(2 * 3_600_000), '2 小时')

  const base = ticket({ assignments: [waiting('a1')] })
  assert.equal(idleNoticesOf(base, { now: at(IDLE_DEBOUNCE_MS - 1), ...PURE }).length, 0, 'a fresh waiting is not reported')
  const noticed = idleNoticesOf(base, { now: at(IDLE_DEBOUNCE_MS), ...PURE })
  assert.equal(noticed.length, 1, 'the debounce boundary reports')
  assert.equal(noticed[0].key, 't1:a1')
  assert.equal(idleNoticeKey('t1', 'a1'), 't1:a1')
  assert.match(noticed[0].id, /^idle-t1-a1-[0-9a-f]{8}$/)
  assert.equal(noticed[0].episodeKey, T0)
  assert.equal(noticed[0].waitedText, '3 分')
  assert.equal(noticed[0].dispatcher, 'spv')
  assert.equal(noticed[0].thread, 'alpha')
  assert.match(noticed[0].title, /^worker 挂起：Alpha 工单 \(a1\)$/)
  assert.match(noticed[0].text, /ticket t1 on thread "alpha" 挂起了/)
  assert.match(noticed[0].text, /静置 3 分/)
  assert.match(noticed[0].text, /Worker is waiting for the next trigger\./)
  assert.match(noticed[0].text, /来源：spv/)
  assert.match(noticed[0].detail, /episode: 2026-12-11T10:00:00\.000Z/)
  assert.match(noticed[0].detail, /waited: 3 分/)

  // waiting 报告之后又投递：worker 正在跑一个长回合（deliveredAt 是「忙」标记），不是挂起。
  const busy = ticket({ assignments: [waiting('a2', { deliveredAt: at(120_000) })] })
  assert.deepEqual(idleNoticesOf(busy, { now: at(5 * 60_000), ...PURE }), [], 'a long turn after the waiting report is not a suspension')
  assert.equal(idleEpisodeOf(busy.assignments[0], busy, at(5 * 60_000)), null)

  // idleAt/turnEndedAt 比报告更晚时，去抖从最晚的那个算。
  const endedTurn = ticket({ assignments: [waiting('a3', { idleAt: at(60_000), turnEndedAt: at(90_000) })] })
  assert.equal(idleNoticesOf(endedTurn, { now: at(90_000 + IDLE_DEBOUNCE_MS - 1), ...PURE }).length, 0)
  assert.equal(idleNoticesOf(endedTurn, { now: at(90_000 + IDLE_DEBOUNCE_MS), ...PURE })[0].episodeStart, at(90_000))

  // 不归这里：ready / assignment ended / 无 report / 工单 ended。
  const ready = ticket({ assignments: [{ id: 'b1', state: 'running', report: { state: 'ready', summary: 'done', at: T0 } }] })
  assert.deepEqual(idleNoticesOf(ready, { now: at(IDLE_DEBOUNCE_MS * 2), ...PURE }), [])
  assert.deepEqual(idleNoticesOf(ticket({ assignments: [waiting('b2', { state: 'ended' })] }), { now: at(IDLE_DEBOUNCE_MS * 2), ...PURE }), [])
  assert.deepEqual(idleNoticesOf(ticket({ ended: { outcome: 'done', at: T0 }, assignments: [waiting('b3')] }), { now: at(IDLE_DEBOUNCE_MS * 2), ...PURE }), [])
  assert.deepEqual(idleNoticesOf(ticket({ state: 'ended', assignments: [waiting('b4')] }), { now: at(IDLE_DEBOUNCE_MS * 2), ...PURE }), [])

  const episode = idleEpisodeOf(base.assignments[0], base, at(IDLE_DEBOUNCE_MS))
  assert.equal(episode.episodeStartMs, Date.parse(T0))
  assert.equal(episode.episodeKey, T0)
  assert.equal(episode.waitedMs, IDLE_DEBOUNCE_MS)
  ok('debounce boundary, busy long-turn negative, new report episode key, ready/ended negatives')
}

async function testNotifyOnceThenStateChange() {
  const box = makeBox()
  try {
    seedIdle(box)
    const args = {
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      silent: { handled: {} },
      log: () => {},
    }
    const tickets = [ticket({ assignments: [waiting('a1')] })]
    const first = await recordIdleNotices({ ...args, tickets, now: at(200_000) })
    assert.deepEqual(first, { notified: 1, duplicates: 0, failed: 0, seeded: 0 }, `first scan notifies: ${JSON.stringify(first)}`)
    assert.equal((await anomalies(box)).length, 1)
    assert.equal(ids(box).length, 1)
    const firstLetter = letter(box, ids(box)[0])
    assert.equal(firstLetter.kind, 'reply')
    assert.equal(firstLetter.ticketId, 't1')
    assert.equal(firstLetter.assignmentId, 'a1')
    assert.equal(firstLetter.episodeKey, T0)
    const cursor = await readIdleCursor(box.data)
    assert.equal(cursor.notices['t1:a1'].episodeKey, T0)
    assert.equal(cursor.notices['t1:a1'].reportedAt, at(200_000))

    const replay = await recordIdleNotices({ ...args, tickets, now: at(260_000) })
    assert.deepEqual(replay, { notified: 0, duplicates: 1, failed: 0, seeded: 0 }, 'the same episode is not reported again')
    assert.equal(ids(box).length, 1)
    // 游标级去重必须真的拦住：不能只靠确定性 msg id 兜底（文件仍在，重复投递只是被 id 挡住而已）。
    assert.equal((await readIdleCursor(box.data)).notices['t1:a1'].reportedAt, at(200_000), 'a duplicate episode does not rewrite reportedAt')

    // 新报告 = 新回合，可以再报；anomaly 仍按 assignment 复用，但 detail 必须更新；解决过的卡会重开。
    const originalId = (await anomalies(box))[0].id
    await resolveEntry(box.data, { id: originalId, now: at(1_100_000) })
    assert.equal((await getEntry(box.data, originalId, { now: at(1_100_000) })).status, 'resolved')
    const T1 = at(1_000_000)
    const changed = [ticket({ assignments: [waiting('a1', { at: T1, summary: 'Still waiting for the merge window.' })] })]
    const second = await recordIdleNotices({ ...args, tickets: changed, now: at(1_000_000 + 200_000) })
    assert.equal(second.notified, 1, `a new report opens a new episode: ${JSON.stringify(second)}`)
    assert.equal(ids(box).length, 2)
    const reused = await anomalies(box)
    assert.equal(reused.length, 1, 'the anomaly is reused for the new episode')
    assert.equal(reused[0].status, 'open', 'a resolved anomaly is reopened for the new episode')
    assert.ok(reused[0].reopenedAt !== undefined, 'the reopen is recorded')
    assert.match(reused[0].detail, new RegExp(`last report: waiting @ ${T1.replaceAll('.', '\\.')}`))
    assert.match(reused[0].detail, /Still waiting for the merge window\./)
    assert.notEqual(ids(box)[0], ids(box)[1], 'each episode has its own deterministic id')

    // ended：这里不报，并清掉本工单的游标条目。
    await recordIdleNotices({
      ...args,
      tickets: [ticket({ state: 'ended', ended: { outcome: 'done', at: T1 }, assignments: [waiting('a1', { state: 'ended' })] })],
      now: at(1_400_000),
    })
    assert.deepEqual((await readIdleCursor(box.data)).notices, {})
    const afterEnd = await anomalies(box)
    assert.equal(afterEnd.length, 1, 'no new anomaly for the ended ticket')
    ok('one notice per episode, new report re-notifies with a fresh id, ended prunes the cursor')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testSilentCrossCheck() {
  const box = makeBox()
  try {
    seedIdle(box)
    const args = { dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, log: () => {} }
    const tickets = [ticket({ assignments: [waiting('a1', { summary: '' })] })]
    const spoke = await recordIdleNotices({ ...args, tickets, now: at(200_000), silent: { handled: { 't1:a1': { at: at(200_000), seeded: false } } } })
    assert.equal(spoke.notified, 0, 'silent already spoke for this episode')
    assert.equal(spoke.duplicates, 1)
    assert.equal(ids(box).length, 0)

    const seeded = await recordIdleNotices({ ...args, tickets, now: at(200_000), silent: { handled: { 't1:a1': { at: at(200_000), seeded: true } } } })
    assert.equal(seeded.notified, 1, 'a seeded silent entry did not deliver, so idle reports')

    // 上一个回合的 silent 记录早于本回合开始 → 新回合照报。
    const box2 = makeBox()
    try {
      seedIdle(box2)
      const later = [ticket({ assignments: [waiting('a1', { idleAt: at(120_000), summary: '' })] })]
      const counts = await recordIdleNotices({
        dataRoot: box2.data,
        spvQueueDir: box2.queue,
        subspvQueueDir: box2.subspv,
        silent: { handled: { 't1:a1': { at: at(60_000), seeded: false } } },
        tickets: later,
        now: at(120_000 + IDLE_DEBOUNCE_MS),
        log: () => {},
      })
      assert.equal(counts.notified, 1, 'a silent record from before this episode does not suppress it')
    } finally {
      rmSync(box2.base, { recursive: true, force: true })
    }
    ok('silent cross-check: same episode skipped, seeded entry ignored, older episode does not suppress')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testSubspvChannelAndSecondEpisode() {
  const box = makeBox()
  try {
    seedIdle(box)
    mkdirSync(join(box.subspv, 'pending'), { recursive: true })
    writeFileSync(join(box.subspv, 'pending', 'q-beta.json'), '{}')
    const args = {
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      silent: { handled: {} },
      log: () => {},
    }
    const tickets = [ticket({ queueId: 'q-beta', thread: 'beta', assignments: [waiting('b1')] })]
    const first = await recordIdleNotices({ ...args, tickets, now: at(200_000) })
    assert.equal(first.notified, 1)
    assert.equal(ids(box).length, 0, 'a subspv dispatch does not write the SPV outbox')
    let buffered = await readSpvMessages(box.subspv)
    assert.equal(buffered.length, 1)
    assert.equal(buffered[0].source, 'idle-waiting:subspv')
    assert.equal(buffered[0].dispatcher, 'subspv')
    assert.equal(buffered[0].ticketId, 't1')
    assert.equal(buffered[0].assignmentId, 'b1')
    assert.match(buffered[0].body, /来源：subspv/)
    assert.equal(buffered[0].episodeKey, T0)

    const T1 = at(500_000)
    const second = await recordIdleNotices({
      ...args,
      tickets: [ticket({ queueId: 'q-beta', thread: 'beta', assignments: [waiting('b1', { at: T1 })] })],
      now: at(500_000 + 200_000),
    })
    assert.equal(second.notified, 1, 'a second episode is not suppressed by the first message on the same assignment')
    buffered = await readSpvMessages(box.subspv)
    assert.equal(buffered.length, 2)
    assert.notEqual(buffered[0].id, buffered[1].id)
    assert.equal(buffered[1].assignmentId, 'b1')
    ok('subspv inbox carries the notice and each episode gets its own message')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testDeterministicIdAfterLostNotices() {
  const box = makeBox()
  try {
    seedIdle(box)
    const args = {
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      silent: { handled: {} },
      log: () => {},
    }
    const tickets = [ticket({ assignments: [waiting('a1')] })]
    await recordIdleNotices({ ...args, tickets, now: at(200_000) })
    assert.equal(ids(box).length, 1)
    // 模拟「信已投递、游标 notices 还没落盘」：文件还在（不是首扫），但 notices 是空的。
    seedIdle(box)
    const replay = await recordIdleNotices({ ...args, tickets, now: at(260_000) })
    assert.deepEqual(replay, { notified: 0, duplicates: 1, failed: 0, seeded: 0 }, 'the deterministic id prevents a second letter after lost notices')
    assert.equal(ids(box).length, 1)
    assert.equal((await anomalies(box)).length, 1, 'and no second anomaly is created')
    ok('the deterministic idle-<ticket>-<assignment>-<episode> id survives lost notices')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

function response(body) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) }
}

function fetchOf({ rows, details, onDetail, failList = false }) {
  return async url => {
    if (url.includes('/tickets?state=open')) {
      if (failList) throw new Error('orchestrator down')
      return response({ items: rows })
    }
    const id = decodeURIComponent(url.split('/tickets/')[1])
    if (onDetail !== undefined) onDetail(id)
    if (details[id] === undefined) return { ok: false, status: 500, text: async () => '{}' }
    return response({ ticket: details[id] })
  }
}

async function testCollectOpenTicketsAndSilentSeedGap() {
  const box = makeBox()
  try {
    const frozen = ticket({ id: 'frozen', assignments: [waiting('old', { summary: '', at: '2026-12-01T00:00:00.000Z' })] })
    const rows = [
      { id: 'frozen', updatedAt: '2026-12-01T00:00:00.000Z', inputs: 1, assignments: 1 },
      { id: 't2', updatedAt: '2026-12-02T00:00:00.000Z', inputs: 1, assignments: 1 },
    ]
    const details = { frozen, t2: ticket({ id: 't2', assignments: [waiting('a2')] }) }
    const fetched = []
    const fetchImpl = fetchOf({ rows, details, onDetail: id => fetched.push(id) })
    const entry = { port: 3082 }

    const first = await collectOpenTickets({ entry, dataRoot: box.data, hints: [], fetchImpl })
    assert.equal(first.complete, true)
    assert.deepEqual(first.tickets.map(item => item.id).sort(), ['frozen', 't2'])
    assert.deepEqual(fetched, ['frozen', 't2'], 'the first poll fetches details once')

    const second = await collectOpenTickets({ entry, dataRoot: box.data, hints: [], fetchImpl })
    assert.deepEqual(second.tickets.map(item => item.id).sort(), ['frozen', 't2'])
    assert.deepEqual(fetched, ['frozen', 't2'], 'unchanged tickets reuse the cached detail (the frozen one too)')

    // 历史工单即使 updatedAt 不再变，也会一直在全量列表里；silent 的稳态扫描因此能补上它。
    seedFile(box, 'silent-notices.json', { version: 1, seededAt: '2026-12-06T00:00:00.000Z', handled: {} })
    const history = await recordSilentNotices({
      tickets: second.tickets,
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(history.notified, 1, 'a historical waiting no longer needs an updatedAt bump to be covered')

    rows[0] = { ...rows[0], updatedAt: '2026-12-11T00:00:00.000Z' }
    const third = await collectOpenTickets({ entry, dataRoot: box.data, hints: [], fetchImpl })
    assert.deepEqual(fetched, ['frozen', 't2', 'frozen'], 'a changed updatedAt refetches that ticket only')
    assert.equal(third.tickets.find(item => item.id === 'frozen').id, 'frozen')

    const down = await collectOpenTickets({
      entry,
      dataRoot: box.data,
      hints: [frozen],
      fetchImpl: fetchOf({ rows: [], details: {}, failList: true }),
    })
    assert.equal(down.complete, false)
    assert.deepEqual(down.tickets.map(item => item.id), ['frozen'], 'a list failure falls back to this poll\'s changed tickets')

    const pruned = await collectOpenTickets({ entry, dataRoot: box.data, hints: [], fetchImpl: fetchOf({ rows: [rows[1]], details }) })
    assert.deepEqual(pruned.tickets.map(item => item.id), ['t2'])
    assert.deepEqual(Object.keys((await readIdleCursor(box.data)).snapshot), ['t2'], 'snapshots of tickets no longer open are pruned')
    ok('open-ticket collection covers frozen history, caches details, refetches changes and falls back on failure')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testEndedStillUsesEnds() {
  const box = makeBox()
  try {
    seedIdle(box)
    seedFile(box, 'end-notices.json', { version: 1, seededAt: at(1), handled: {} })
    const ended = ticket({
      id: 't9',
      ended: { at: at(500_000), outcome: 'done' },
      assignments: [{ id: 'e9', state: 'ended', startedAt: T0, endedAt: at(500_000), report: { state: 'ready', summary: 'done', at: at(500_000) } }],
    })
    const counts = await recordEndNotices({
      tickets: [ended],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(counts.notified, 1, 'the ended assignment keeps its existing end-notice path')
    assert.equal(ids(box).length, 1)
    assert.match(ids(box)[0], /^end-/)
    const idle = await recordIdleNotices({
      tickets: [ended],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      silent: { handled: {} },
      now: at(800_000),
      log: () => {},
    })
    assert.equal(idle.notified, 0, 'the idle detector leaves ended tickets to ends.js')
    ok('ended tickets are still injected by ends.js and never by the idle detector')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}


async function testFirstScanSeedsOnly() {
  const box = makeBox()
  try {
    const args = { dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, silent: { handled: {} }, log: () => {} }
    const history = Array.from({ length: 5 }, (_, index) =>
      ticket({ id: `h${index}`, assignments: [waiting(`a${index}`, { at: at(index * 1_000), summary: 'historic waiting' })] }),
    )
    const first = await recordIdleNotices({ ...args, tickets: history, now: at(600_000) })
    assert.deepEqual(first, { notified: 0, duplicates: 0, failed: 0, seeded: 5 }, `the first scan seeds only: ${JSON.stringify(first)}`)
    assert.equal(ids(box).length, 0, 'the first scan sends nothing')
    assert.equal((await anomalies(box)).length, 0, 'the first scan creates no cards')
    const cursor = await readIdleCursor(box.data)
    assert.equal(Object.keys(cursor.notices).length, 5, 'every historical waiting is in the cursor')
    assert.ok(cursor.seededAt !== '', 'the first scan records seededAt')
    assert.ok(Object.values(cursor.notices).every(entry => entry.seeded === true), 'seeded entries are marked')

    const fresh = ticket({ id: 'new', assignments: [waiting('n1', { at: at(500_000) })] })
    const second = await recordIdleNotices({ ...args, tickets: [...history, fresh], now: at(800_000) })
    assert.equal(second.notified, 1, 'only the episode that appears after seeding is notified')
    assert.equal(ids(box).length, 1)
    assert.match(ids(box)[0], /^idle-new-n1-/)
    ok('the first scan seeds historical waiting without notifying; a later new episode notifies once')
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
}

// ---- watcher 接线：一次真正的 pollOnce() 必须把挂起计数和 outbox 都带出来 ----

function withWatcherEnv(box) {
  const saved = {}
  const values = {
    HOME: box.home,
    WHEELCHAIR_AGENT_HOME: box.data,
    SPV_QUEUE_DIR: box.queue,
    SPV_INBOX_DIR: box.inbox,
    SPV_PROJECTS_ROOT: box.projects,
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
          { project: 'tools/alpha', profile: 'superagent', stateDir: join(box.base, 'state'), queueDir: box.queue, port: server.address().port, installedSha: null },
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
  const restore = withWatcherEnv(box)
  mkdirSync(box.projects, { recursive: true })
  mkdirSync(box.inbox, { recursive: true })
  mkdirSync(join(box.queue, 'done'), { recursive: true })
  writeFileSync(join(box.queue, 'done', 'q-alpha.json'), '{}')
  seedIdle(box)
  const startedAt = new Date().toISOString()
  const waitingTicket = ticket({
    id: 'w1',
    title: 'Watcher 工单',
    assignments: [{ ...waiting('wa1', { at: T0, summary: 'Waiting for the next trigger.' }), startedAt }],
  })
  const api = await fakeWatcherApi(box, {
    open: [{ id: 'w1', title: 'Watcher 工单', state: 'open', updatedAt: T0, inputs: 1, assignments: 1 }],
    details: { w1: waitingTicket },
  })
  try {
    const counts = await pollOnce({
      root: box.inbox,
      projectsRoot: box.projects,
      gh: 'gh',
      dataRoot: box.data,
      log: () => {},
    })
    assert.equal(counts.idle, 1, `the watcher exposes the idle count: ${JSON.stringify(counts)}`)
    const letters = ids(box)
    assert.equal(letters.length, 1, 'the watcher really writes one idle notice to the outbox')
    const sent = letter(box, letters[0])
    assert.match(letters[0], /^idle-w1-wa1-[0-9a-f]{8}\.json$/)
    assert.equal(sent.ticketId, 'w1')
    assert.equal(sent.assignmentId, 'wa1')
    assert.equal(sent.episodeKey, T0)
    ok('the watcher wiring exposes counts.idle and writes the notice through a real poll')
  } finally {
    await api.close()
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function main() {
  // `updateEntry()` 会解析数据根并拒绝 ticket clone 的默认 legacy state root；给整个测试一个沙箱，
  // 结束时删掉，别让 `test-hygiene` 看到 run 目录里遗留的临时状态根。
  const sandboxState = mkdtempSync(join(tmpdir(), 'wca-idle-state-'))
  const savedStateDir = process.env.DSH_SUPERAGENT_STATE_DIR
  process.env.DSH_SUPERAGENT_STATE_DIR = sandboxState
  try {
    testPureCriteria()
    await testNotifyOnceThenStateChange()
    await testSilentCrossCheck()
    await testSubspvChannelAndSecondEpisode()
    await testDeterministicIdAfterLostNotices()
    await testCollectOpenTicketsAndSilentSeedGap()
    await testEndedStillUsesEnds()
    await testFirstScanSeedsOnly()
    await testWatcherWiring()
  } finally {
    if (savedStateDir === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
    else process.env.DSH_SUPERAGENT_STATE_DIR = savedStateDir
    rmSync(sandboxState, { recursive: true, force: true })
  }
  console.log(`\n${PASS.length} checks passed`)
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
