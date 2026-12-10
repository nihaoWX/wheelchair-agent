#!/usr/bin/env node
/**
 * waiting 不许静默：running + waiting + 空摘要 + 无产出 → 一条 anomaly + 一封回信，恰好一次。
 *
 * 假数据根 + 真 mailbox/queue 核心（不建面板、不开端口），覆盖：
 *   - 纯判据 `isSilentSummary()`：空、空白、`No response requested.` 为真；带问号、超过 120 字、别的内容为假；
 *   - 纯选择器 `silentNoticesOf()`：ready/ended/attention/follows/waiting-有问句 → 不发；回信在 report.at 之后 → 不发；
 *   - 首轮只播种：不写 anomaly、不发信，`seededAt` 与 handled 落盘；
 *   - 三个正例（空摘要 / `No response requested.` / 纯空白）各得 1 条 anomaly + 1 封 `kind: reply`；
 *   - 重放 0 新增；游标丢了但确定性 id 的信还在 outbox → 不发第二封；
 *   - subspv 派出的写 subspv `inbox/`（数字文件名，`source: silent-waiting`）；
 *   - report.at 之后已有回信 → 0 anomaly / 0 信。
 *
 * 用法：node tests/test-silent.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addEntry, listEntries } from '../src/shared/box.js'
import { readSpvMessages } from '../src/shared/subspv/messages.js'
import {
  isSilentSummary,
  readSilentCursor,
  recordSilentNotices,
  silentNoticeKey,
  silentNoticesOf,
} from '../src/spv/inbox/silent.js'

const PASS = []
function ok(name) {
  PASS.push(name)
  console.log(`PASS ${name}`)
}

function makeBox() {
  const base = mkdtempSync(join(tmpdir(), 'wca-silent-'))
  return {
    base,
    home: join(base, 'home'),
    data: join(base, 'data'),
    state: join(base, 'state'),
    queue: join(base, 'state', 'spv'),
    subspv: join(base, 'state', 'subspv'),
  }
}

function withEnv(box) {
  const saved = {}
  const values = {
    HOME: box.home,
    WHEELCHAIR_AGENT_HOME: box.data,
    SPV_QUEUE_DIR: box.queue,
    SPV_INBOX_DIR: join(box.base, 'inbox'),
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

function ticket({ id = 't1', assignments = [], queueId = 'q-alpha', thread = 'alpha', attention, follows } = {}) {
  return {
    id,
    title: 'Alpha 工单',
    state: 'open',
    mandate: { basis: { scope: { queueId, project: 'tools/alpha', thread, source: 'spv_tools' } } },
    ...(attention === undefined ? {} : { attention }),
    ...(follows === undefined ? {} : { follows }),
    assignments,
  }
}

function waiting(id, { summary = '', at = '2026-12-05T06:00:00.000Z', state = 'running' } = {}) {
  return { id, state, report: { state: 'waiting', summary, at } }
}

function seedCursor(box) {
  mkdirSync(join(box.data, 'records'), { recursive: true })
  writeFileSync(
    join(box.data, 'records', 'silent-notices.json'),
    `${JSON.stringify({ version: 1, seededAt: '2026-12-01T00:00:00.000Z', handled: {} }, null, 2)}\n`,
  )
}

function anomalies(box) {
  return listEntries(box.data, { kind: 'anomaly', status: 'all', limit: 100 }).then(listed => listed.entries)
}

function spvReplies(box) {
  let names
  try {
    names = readdirSync(join(box.queue, 'outbox')).filter(name => name.startsWith('silent-'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return names.map(name => JSON.parse(readFileSync(join(box.queue, 'outbox', name), 'utf8')))
}

function testPredicate() {
  assert.equal(isSilentSummary(''), true, 'an empty summary is silent')
  assert.equal(isSilentSummary('   '), true, 'a whitespace-only summary is silent')
  assert.equal(isSilentSummary('No response requested.'), true, 'the canonical sentinel is silent')
  assert.equal(isSilentSummary(' no response requested '), true, 'the sentinel ignores case/space')
  assert.equal(isSilentSummary('Is the branch ready?'), false, 'a question is substantive content, not a silent wait')
  assert.equal(isSilentSummary('这个 PR 可以合了吗？'), false, 'a Chinese question mark is substantive content')
  assert.equal(isSilentSummary('No response requested. Any update?'), false, 'a question appended to the sentinel is substantive')
  assert.equal(isSilentSummary('x'.repeat(121)), false, 'a summary longer than 120 chars is substantive')
  assert.equal(isSilentSummary('Waiting for the merge window.'), false, 'other prose is substantive')

  const args = { spvQueueDir: '/nonexistent', subspvQueueDir: '/nonexistent' }
  const empty = ticket({ assignments: [waiting('a1')] })
  const notices = silentNoticesOf(empty, args)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].id, 'silent-t1-a1')
  assert.equal(notices[0].key, 't1:a1')
  assert.equal(notices[0].dispatcher, 'spv')
  assert.equal(notices[0].thread, 'alpha')
  assert.equal(notices[0].title, 'worker 空回复：Alpha 工单 (a1)'.replace('(a1)', '(a1)'))
  assert.match(notices[0].title, /^worker 空回复：Alpha 工单 \(a1\)$/)
  assert.match(notices[0].detail, /ticketId: t1/)
  assert.match(notices[0].detail, /assignmentId: a1/)
  assert.match(notices[0].detail, /report: waiting @ 2026-12-05T06:00:00\.000Z/)
  assert.match(notices[0].detail, /summary: \(空\)/)
  assert.match(notices[0].detail, /worker 没有交付任何东西（没有分支、没有 PR、没有询问）/)

  assert.equal(silentNoticesOf(ticket({ assignments: [waiting('a2', { summary: 'No response requested.' })] }), args).length, 1)
  assert.equal(silentNoticesOf(ticket({ assignments: [waiting('a3', { summary: '   ' })] }), args).length, 1)

  // 不属于这里：结束归 ends.js，ready 不是 waiting，问句走 attention，有产出/有跟进就不算空回复。
  assert.deepEqual(silentNoticesOf(ticket({ assignments: [waiting('b1', { state: 'ended' })] }), args), [])
  assert.deepEqual(silentNoticesOf(ticket({ assignments: [waiting('b2', { summary: 'done', state: 'running' })] }), args).length, 0)
  assert.deepEqual(silentNoticesOf(ticket({ assignments: [waiting('b3', { summary: 'Can you confirm?' })] }), args), [])
  assert.deepEqual(silentNoticesOf(ticket({ assignments: [waiting('b4')], attention: { reason: 'needs a person' } }), args), [])
  assert.deepEqual(silentNoticesOf(ticket({ assignments: [waiting('b5')], follows: [{ ticket: 't9' }] }), args), [])
  const ready = ticket({ assignments: [{ id: 'b6', state: 'running', report: { state: 'ready', summary: '', at: '2026-12-05T06:00:00.000Z' } }] })
  assert.deepEqual(silentNoticesOf(ready, args), [], 'a ready report is not a silent waiting')

  // 回信在 waiting 之后 → 不发；在 waiting 之前 → 照发（那时还没说话）。
  const after = { replies: { t1: { at: '2026-12-05T06:10:00.000Z' } } }
  assert.deepEqual(silentNoticesOf(empty, { ...args, replies: after }), [], 'a reply after the waiting report suppresses it')
  const before = { replies: { t1: { at: '2026-12-05T05:00:00.000Z' } } }
  assert.equal(silentNoticesOf(empty, { ...args, replies: before }).length, 1, 'a reply before the waiting report does not')
  ok('isSilentSummary/silentNoticesOf: empty sentinel positives, question/long/ready/ended/attention/follows/reply negatives')
}

async function testSeedingThenPositives() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    // 播种时看得见的是历史 assignment；下面三个正例是新出现的，才应该通知。
    const tickets = [
      ticket({ id: 't1', assignments: [waiting('old1')] }),
      ticket({ id: 't2', assignments: [waiting('old2', { summary: 'No response requested.' })] }),
      ticket({ id: 't3', assignments: [waiting('old3', { summary: '   ' })] }),
    ]
    const first = await recordSilentNotices({ tickets, dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, replies: { replies: {} }, log: () => {} })
    assert.deepEqual(first, { notified: 0, duplicates: 0, failed: 0, seeded: 3 }, 'the first scan only seeds')
    assert.equal((await anomalies(box)).length, 0, 'seeding writes no anomaly')
    assert.deepEqual(spvReplies(box), [], 'seeding sends no letter')
    const cursor = await readSilentCursor(box.data)
    assert.ok(cursor.seededAt !== '', 'the cursor records when it was seeded')
    assert.deepEqual(Object.keys(cursor.handled).sort(), ['t1:old1', 't2:old2', 't3:old3'])
    assert.equal(silentNoticeKey('t1', 'a1'), 't1:a1')

    // 稳态：三个正例各一条 anomaly + 一封信。
    const fresh = [
      ticket({ id: 't1', assignments: [waiting('a1')] }),
      ticket({ id: 't2', assignments: [waiting('a2', { summary: 'No response requested.' })] }),
      ticket({ id: 't3', assignments: [waiting('a3', { summary: '   ' })] }),
    ]
    const second = await recordSilentNotices({ tickets: fresh, dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, replies: { replies: {} }, log: () => {} })
    assert.equal(second.notified, 3, `each silent waiting is notified: ${JSON.stringify(second)}`)
    const boxed = (await anomalies(box)).sort((left, right) => left.assignment.localeCompare(right.assignment))
    assert.equal(boxed.length, 3, 'one anomaly per assignment')
    assert.equal(boxed[0].title, 'worker 空回复：Alpha 工单 (a1)')
    assert.equal(boxed[0].ticket, 't1')
    assert.equal(boxed[0].assignment, 'a1')
    assert.equal(boxed[0].source, 'silent-waiting')
    assert.match(boxed[0].detail, /worker 没有交付任何东西（没有分支、没有 PR、没有询问）/)
    const replies = spvReplies(box)
    assert.equal(replies.length, 3, 'one reply per assignment')
    assert.deepEqual(replies.map(item => item.id).sort(), ['silent-t1-a1', 'silent-t2-a2', 'silent-t3-a3'])
    const firstReply = replies.find(item => item.id === 'silent-t1-a1')
    assert.equal(firstReply.kind, 'reply')
    assert.equal(firstReply.ticketId, 't1')
    assert.equal(firstReply.thread, 'alpha')
    assert.match(firstReply.text, /worker 没有交付任何东西（没有分支、没有 PR、没有询问）/)
    assert.ok(replies.some(item => item.id === 'silent-t3-a3'), 'the whitespace-only sentinel is included')

    const replay = await recordSilentNotices({ tickets: fresh, dataRoot: box.data, spvQueueDir: box.queue, subspvQueueDir: box.subspv, replies: { replies: {} }, log: () => {} })
    assert.equal(replay.notified, 0, 'a replay sends nothing')
    assert.equal(replay.duplicates, 3)
    assert.equal((await anomalies(box)).length, 3, 'a replay adds no anomaly')
    assert.equal(spvReplies(box).length, 3, 'the outbox still holds three letters')
    ok('the first scan seeds, then empty / sentinel / whitespace waitings each get one anomaly and one reply')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testNegativesAndReplySuppression() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    seedCursor(box)
    const tickets = [
      ticket({ id: 't1', assignments: [waiting('q1', { summary: 'Can you confirm the scope?' })] }),
      ticket({ id: 't2', assignments: [waiting('q2', { summary: 'x'.repeat(150) })] }),
      ticket({ id: 't3', assignments: [{ id: 'q3', state: 'running', report: { state: 'ready', summary: '', at: '2026-12-05T06:00:00.000Z' } }] }),
      ticket({ id: 't4', assignments: [waiting('q4')], attention: { reason: 'needs a person' } }),
      ticket({ id: 't5', assignments: [waiting('q5')], follows: [{ ticket: 't9' }] }),
      ticket({ id: 't6', assignments: [waiting('q6')] }),
    ]
    const counts = await recordSilentNotices({
      tickets,
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: { t6: { at: '2026-12-05T06:05:00.000Z' } } },
      log: () => {},
    })
    assert.equal(counts.notified, 0, `substantive/ready/attention/follows/replied waitings are not notified: ${JSON.stringify(counts)}`)
    assert.equal((await anomalies(box)).length, 0, 'no anomaly for the negatives')
    assert.deepEqual(spvReplies(box), [], 'no letter for the negatives')
    ok('question / over-120-char / ready / attention / follows / replied waitings produce zero communications')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testSubspvDirection() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    seedCursor(box)
    mkdirSync(join(box.subspv, 'pending'), { recursive: true })
    writeFileSync(join(box.subspv, 'pending', 'q-beta.json'), '{}')
    const counts = await recordSilentNotices({
      tickets: [ticket({ id: 't3', queueId: 'q-beta', thread: 'beta', assignments: [waiting('b3')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(counts.notified, 1)
    assert.deepEqual(spvReplies(box), [], 'a subspv-dispatched waiting does not go to the SPV outbox')
    assert.equal((await anomalies(box)).length, 1, 'the anomaly is still recorded once')
    const buffered = await readSpvMessages(box.subspv)
    assert.equal(buffered.length, 1)
    assert.equal(buffered[0].id, 'silent-t3-b3')
    assert.equal(buffered[0].source, 'silent-waiting:subspv')
    assert.equal(buffered[0].dispatcher, 'subspv')
    assert.equal(buffered[0].ticketId, 't3')
    assert.equal(buffered[0].assignmentId, 'b3')
    assert.match(buffered[0].body, /来源：subspv/)
    ok('a subspv-dispatched silent waiting lands on the subspv inbox channel with its source')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testSecondIdempotency() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    seedCursor(box)
    mkdirSync(join(box.queue, 'outbox'), { recursive: true })
    writeFileSync(
      join(box.queue, 'outbox', 'silent-t1-a1.json'),
      `${JSON.stringify({ id: 'silent-t1-a1', kind: 'reply', thread: 'alpha', text: 'old letter', at: '2026-12-05T06:00:00.000Z', ticketId: 't1' }, null, 2)}\n`,
    )
    const counts = await recordSilentNotices({
      tickets: [ticket({ id: 't1', assignments: [waiting('a1')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(counts.notified, 0, 'a deterministic id already delivered prevents a second letter')
    assert.equal(counts.duplicates, 1)
    assert.equal(spvReplies(box).length, 1, 'the outbox still holds one letter')
    assert.equal((await anomalies(box)).length, 0, 'and no anomaly is invented for it')
    ok('the deterministic silent-<ticket>-<assignment> id prevents a second letter after a lost cursor')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}


async function testStaleBoxDoesNotCreateOrDeliver() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    await recordSilentNotices({
      tickets: [ticket({ id: 't0', assignments: [waiting('old')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    await addEntry(box.data, { kind: 'anomaly', title: 'unrelated expired candidate', now: '2026-01-01T00:00:00.000Z' })
    mkdirSync(join(box.data, 'wca-box'), { recursive: true })
    writeFileSync(join(box.data, 'wca-box', 'box.lock'), `${process.pid}\n`)
    const started = Date.now()
    const busy = await recordSilentNotices({
      tickets: [ticket({ id: 't1', assignments: [waiting('a1')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.ok(Date.now() - started < 1000, 'a stale snapshot returns without waiting for the writer lock')
    assert.equal(busy.notified, 0, 'a stale snapshot does not deliver')
    assert.equal(busy.failed, 1, 'it is retried next poll, not marked handled')
    assert.equal((await anomalies(box)).length, 1, 'it creates no anomaly from the stale snapshot')
    assert.equal(spvReplies(box).length, 0, 'it sends no letter')
    rmSync(join(box.data, 'wca-box', 'box.lock'))
    const retry = await recordSilentNotices({
      tickets: [ticket({ id: 't1', assignments: [waiting('a1')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      replies: { replies: {} },
      log: () => {},
    })
    assert.equal(retry.notified, 1, 'the next poll after the lock is released delivers')
    assert.equal((await anomalies(box)).length, 2, 'and creates exactly one anomaly')
    assert.equal(spvReplies(box).length, 1, 'and exactly one letter')
    ok('a stale box snapshot makes the silent notice retry instead of duplicating it')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function main() {
  testPredicate()
  await testSeedingThenPositives()
  await testNegativesAndReplySuppression()
  await testSubspvDirection()
  await testSecondIdempotency()
  await testStaleBoxDoesNotCreateOrDeliver()
  console.log(`\n${PASS.length} checks passed`)
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
