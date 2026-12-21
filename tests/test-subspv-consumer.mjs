#!/usr/bin/env node
/**
 * tests/test-subspv-consumer.mjs — 批次 3b：宿主消费 subspv 队列。
 *
 * 覆盖的契约（对着派活单逐条来）：
 *   - claim 幂等：同一个任务只会被喂一次，第二次扫描时它已经在 `done/`；
 *   - 只接本项目：别的项目的 `pending/` 任务不被喂，留在原处；
 *   - `waiting-slot` 不喂；被 `promoteWaitingTasks` 提升后才喂（promotion 由本轮结束触发）；
 *   - 上一个宿主崩在 claim 之后：`processing` 任务超过 `timeoutMs` 才重喂，且只重喂一次；
 *   - `question` 到期只催一次（`nudgedAt` 落盘）；
 *   - `prompt` 抛错：任务进 `done/` 且带 `error`，失败通知以 `kind: 'reply'` 写进 SPV 队列的
 *     `outbox/`（SPV 会话真正读的通道），下一单照常被提升；解析不到队列目录时退回用户收件箱并 warn；
 *   - 喂进去的文本含目标、验收和"必须发 report"。
 *
 * 全部用假的 `watch`（不碰模型、不碰网络）；唯一一次真模型调用在 `tests/test-subspv-e2e.mjs`。
 *
 * 用法：node tests/test-subspv-consumer.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { QUESTION_TIMEOUT_MS, subspvMessageSpv, subspvStatus } from '../src/shared/subspv/messages.js'
import { renderQuestionPrompt, renderSyntheticReportNotice, renderTaskPrompt } from '../src/shared/subspv/prompt.js'
import { parseTask } from '../src/shared/subspv/schema.js'
import { readState, statePathOf } from '../src/shared/subspv/state.js'
import { readHeartbeat, writeHeartbeat } from '../src/shared/subspv/heartbeat.js'
import { waitFor } from './lib/wait.mjs'
import { PENDING_STALE_MS, PENDING_WAITING_STALE_MS, PENDING_SOURCE, reportStalePending, stalePendingMsOf } from '../src/shared/subspv/pending-stale.js'
import {
  TASK_STATES,
  claimSubspvTask,
  dispatchSubspvTask,
  readOutboxMessages,
  readPendingTasks,
  writeTaskFile,
} from '../src/shared/subspv/tasks.js'
import { livenessRound } from '../src/spv/liveness/round.js'
import { releaseHeldTask } from '../src/spv/liveness/release.js'
import { pollOnce, pollMsOf, queueRootOf, runTask } from '../src/spv/subspv-consumer.js'
import { addEntry, listEntries, resolveEntry } from '../src/shared/box.js'

// 这个 checkout 是票目录里的克隆：`home.js` 会拒绝把它解析成操作者的真实数据根。子进程一启动就把
// 四个根指到一个临时目录，`resolveInboxRoot()` 在默认路径上就不会碰真实收件箱（每个测试再用
// `SPV_INBOX_DIR` 精确指到自己的盒子）。
const BOOTSTRAP = await mkdtemp(join(tmpdir(), 'wheelchair-subspv-consumer-boot-'))
process.env.WHEELCHAIR_AGENT_HOME = join(BOOTSTRAP, 'data')
process.env.SPV_INBOX_DIR = join(BOOTSTRAP, 'inbox')
process.env.SPV_QUEUE_DIR = join(BOOTSTRAP, 'spv')
process.env.DSH_SUPERAGENT_STATE_DIR = join(BOOTSTRAP, 'state')

const SANDBOXES = []
const quiet = { info: () => {}, warn: () => {} }

async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-subspv-consumer-'))
  SANDBOXES.push(base)
  const box = { base, home: join(base, 'home'), dsh: join(base, 'dsh'), data: join(base, 'data'), state: join(base, 'state') }
  for (const dir of [box.home, box.dsh, box.data, box.state]) await mkdir(dir, { recursive: true })
  // Each sandbox gets its own dispatch ledger; several cases deliberately reuse task-0001.
  process.env.WCA_DISPATCH_DB = join(box.data, 'dispatch.db')
  box.root = join(box.state, 'subspv')
  return box
}

/** 假的 watch：记录 `ask`/`prompt` 的文本，按需让它们抛错或返回超时结果。 */
function fakeWatch({ failAsk = null, failMax = Infinity, lastText = '我把活干完了，最后一句。', timedOut = false } = {}) {
  const calls = { ask: [], prompt: [] }
  let failures = 0
  return {
    calls,
    async ask(text, options) {
      calls.ask.push({ text, options })
      if (failAsk !== null && failures < failMax) {
        failures += 1
        throw new Error(failAsk)
      }
      return { sessionId: 'session-1', texts: lastText === '' ? [] : [lastText], frames: 1, ok: !timedOut, timedOut, lastText }
    },
    async prompt(text) {
      calls.prompt.push({ text })
      return { sessionId: 'session-1', texts: ['ok'], frames: 1, ok: true, timedOut: false, lastText: 'ok' }
    },
  }
}

function makeTask(index, project = 'tools/alpha', extra = {}) {
  return parseTask({
    id: `task-${String(index).padStart(4, '0')}`,
    project,
    thread: 'main',
    goal: `把第 ${index} 件事做完`,
    acceptance: `第 ${index} 件事的验收标准`,
    allowMerge: false,
    timeoutMs: 3_600_000,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    requestedBy: 'spv',
    ...extra,
  })
}

async function pendingNames(root) {
  try {
    return (await readdir(join(root, 'pending'))).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function doneNames(root) {
  try {
    return (await readdir(join(root, 'done'))).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function inboxBodies(dir) {
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const bodies = []
  for (const name of names.filter(item => item.endsWith('.json')).sort()) {
    const item = JSON.parse(await readFile(join(dir, name), 'utf8'))
    bodies.push(String(item.body ?? ''))
  }
  return bodies
}

/** 每轮测试都临时把用户收件箱根与 SPV 队列根指到沙箱，避免写进真实的 ~/.wheelchair-agent。 */
async function withInbox(box, work) {
  const saved = { inbox: process.env.SPV_INBOX_DIR, queue: process.env.SPV_QUEUE_DIR }
  process.env.SPV_INBOX_DIR = join(box.data, 'inbox')
  process.env.SPV_QUEUE_DIR = join(box.state, 'spv')
  try {
    return await work()
  } finally {
    if (saved.inbox === undefined) delete process.env.SPV_INBOX_DIR
    else process.env.SPV_INBOX_DIR = saved.inbox
    if (saved.queue === undefined) delete process.env.SPV_QUEUE_DIR
    else process.env.SPV_QUEUE_DIR = saved.queue
  }
}

/** 读一个队列 `outbox/` 里的消息（SPV 注入器真正消费的那一侧）；不存在就是空。 */
async function outboxMessages(dir) {
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const messages = []
  for (const name of names.filter(item => item.endsWith('.json')).sort()) {
    messages.push({ file: name, ...JSON.parse(await readFile(join(dir, name), 'utf8')) })
  }
  return messages
}

/** 本沙箱的 SPV 队列 outbox 目录：`<stateDir>/spv/outbox`（`withInbox` 把 `SPV_QUEUE_DIR` 指到这里）。 */
function spvOutbox(box) {
  return join(box.state, 'spv', 'outbox')
}

// ---------------------------------------------------------------- prompt text

async function testPromptText() {
  const task = makeTask(1)
  const text = renderTaskPrompt(task)
  assert.match(text, /task-0001/, 'names the task id')
  assert.match(text, /tools\/alpha/, 'names the project')
  assert.match(text, /thread `main`/, 'names the thread')
  assert.match(text, /把第 1 件事做完/, 'carries the goal')
  assert.match(text, /第 1 件事的验收标准/, 'carries the acceptance')
  assert.match(text, /message_spv/, 'tells subspv the report tool')
  assert.match(text, /一次任务只发一条 report/, 'says report is once per task')
  assert.doesNotMatch(renderTaskPrompt(task), /重新交给你/, 'a fresh task is not described as a re-feed')
  assert.match(renderTaskPrompt(task, { reopen: true }), /重新交给你/, 'a re-fed task says so')
  const question = { id: 'q1', askedAt: '2026-01-01T00:00:00.000Z', deadlineAt: '2026-01-01T01:00:00.000Z' }
  const nudge = renderQuestionPrompt(question, { now: '2026-01-01T01:00:01.000Z' })
  assert.match(nudge, /q1/, 'names the question')
  assert.match(nudge, /wca_box_add/, 'asks for a durable decision')
  assert.throws(() => renderTaskPrompt({ id: '', project: 'tools/x', goal: 'g' }), /task id/)
  assert.equal(
    renderSyntheticReportNotice({}),
    'spv: 这一轮结束了，没有收到 report。',
    'without last words the synthetic body is a pure placeholder',
  )
  assert.match(renderSyntheticReportNotice({ timedOut: true }), /超时/, 'a timeout is distinguishable from a normal end')
  assert.match(renderSyntheticReportNotice({ lastText: '最后一句' }), /最后一句话：最后一句$/, 'the last words are quoted')
  assert.equal(
    renderSyntheticReportNotice({ lastText: 'a'.repeat(5000) }).length < 2100,
    true,
    'a very long last message is tail-truncated',
  )
}

async function testQueueRoot() {
  assert.equal(queueRootOf({ stateDir: '/tmp/x' }), join('/tmp/x', 'subspv'))
  assert.equal(queueRootOf({ project: '/data/tools/alpha' }), join('/data/tools', 'subspv'))
  assert.equal(pollMsOf({}), 2000)
  assert.equal(pollMsOf({ WHEELCHAIR_SUBSPV_POLL_MS: '250' }), 250)
  assert.equal(pollMsOf({ WHEELCHAIR_SUBSPV_POLL_MS: 'nope' }), 2000)
}

// ---------------------------------------------------------------- consumption

async function testConsumesOwnTaskOnce() {
  const box = await sandbox()
  const task = makeTask(1, 'tools/alpha', { thread: 'report-back' })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task, now: '2026-01-01T00:30:00.000Z' })
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const first = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 1) })
    assert.deepEqual(first.tasks.map(result => result.status), ['missing-report'])
    assert.equal(watch.calls.ask.length, 1, 'the task is fed exactly once')
    assert.deepEqual(await pendingNames(box.root), [], 'claim moved it out of pending/')
    assert.deepEqual(await doneNames(box.root), ['task-0001.json'])
    const second = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 2) })
    assert.deepEqual(second.tasks, [], 'nothing to feed on the second poll')
    assert.equal(watch.calls.ask.length, 1, 'claim is idempotent across polls')

    // The fallback goes to the outbox SPV actually watches, not the user inbox.
    assert.deepEqual(await inboxBodies(process.env.SPV_INBOX_DIR), [], 'no user-inbox reminder for a silent turn')
    const reports = (await readOutboxMessages(box.root)).filter(message => message.kind === 'report')
    assert.equal(reports.length, 1, 'exactly one synthetic report is written')
    assert.equal(reports[0].taskId, 'task-0001', 'the report names the task')
    assert.equal(reports[0].thread, 'report-back', 'the report keeps the task thread, not a hard-coded main')
    assert.equal(reports[0].synthetic, true, 'the report says it is synthetic')
    assert.match(reports[0].body, /^spv: 这一轮结束了，没有收到 report。/, 'it says the turn ended without a report')
    assert.match(reports[0].body, /最后一句话：我把活干完了，最后一句。/, 'it carries the last thing subspv said')

    // status: synthetic is not a real report; it gets its own timestamp.
    const status = await subspvStatus(box.root)
    assert.equal(status.lastReportAt, null, 'a synthetic close is not counted as a report')
    assert.equal(status.lastSyntheticReportAt, reports[0].at, 'the synthetic close has its own timestamp')

    // The ledger must not claim a report happened; it records the synthetic close instead.
    const ledger = await readState(statePathOf(box.root), { logger: quiet })
    assert.equal(ledger.tasks['task-0001'].reportAt, undefined, 'a synthetic close does not set reportAt')
    assert.equal(typeof ledger.tasks['task-0001'].endedAt, 'string', 'the synthetic close records endedAt')
    assert.equal(ledger.tasks['task-0001'].synthetic, true, 'and marks the record synthetic')
    const record = JSON.parse(await readFile(join(box.root, 'done', 'task-0001.json'), 'utf8'))
    assert.equal(record.synthetic, true, 'the task file carries the same evidence')
    assert.equal(typeof record.endedAt, 'string')

    // The injector consumes messages out of outbox/. The ledger still has to expose the synthetic
    // close after that, otherwise `lastSyntheticReportAt` quietly drops to null.
    await rm(reports[0].file)
    const afterConsume = await subspvStatus(box.root)
    assert.equal(afterConsume.lastSyntheticReportAt, reports[0].at, 'the synthetic close survives outbox consumption')
    assert.equal(afterConsume.lastReportAt, null, 'and still is not counted as a real report')
  })
}

/**
 * The fallback write itself can fail (unwritable/missing outbox). That must not be silent: the task is
 * still closed as missing-report, and the failure notice goes to the SPV session's own channel (the SPV
 * queue outbox as a `kind: 'reply'` message), NOT to the user inbox the SPV session never reads.
 */
async function testSyntheticWriteFailureIsVisible() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T00:30:00.000Z' })
  // Make `outbox/` impossible to write into: a regular file occupies the directory path.
  await rm(join(box.root, 'outbox'), { recursive: true, force: true })
  await writeFile(join(box.root, 'outbox'), 'not a directory')
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 1) })
    assert.deepEqual(result.tasks.map(entry => entry.status), ['missing-report'], 'the task is still closed')
    const notices = await outboxMessages(spvOutbox(box))
    assert.equal(notices.length, 1, 'the failed fallback leaves one SPV notice in the SPV queue outbox')
    assert.equal(notices[0].file, 'subspv-fallback-failure-task-0001.json', 'the notice id is deterministic')
    assert.equal(notices[0].kind, 'reply', 'kind reply is what the SPV injector delivers')
    assert.equal(notices[0].thread, 'main', 'the notice lands on the task thread')
    assert.match(notices[0].text, /无法写入兜底 report/, 'the notice names the failed fallback write')
    assert.deepEqual(await inboxBodies(process.env.SPV_INBOX_DIR), [], 'the user inbox is not used for host notices')
    const ledger = await readState(statePathOf(box.root), { logger: quiet })
    assert.equal(ledger.tasks['task-0001'].reportAt, undefined, 'a failed fallback never fakes reportAt')
    assert.equal(ledger.tasks['task-0001'].synthetic, undefined, 'and never claims a synthetic report exists')
  })
}

async function testIgnoresOtherProjects() {
  const box = await sandbox()
  await writeTaskFile(box.root, makeTask(1, 'tools/beta'))
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 1) })
    assert.deepEqual(result.tasks, [])
    assert.equal(watch.calls.ask.length, 0, 'another project\'s task is never fed')
    assert.deepEqual(await pendingNames(box.root), ['task-0001.json'], 'and stays pending for its own host')
  })
}

async function testWaitingTaskIsNotFedUntilPromoted() {
  const box = await sandbox()
  const now = '2026-01-01T10:00:00.000Z'
  // Two wakeable slots are the SPV-project budget, so the third task is the one that waits.
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(2), now })
  const sent = await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(3), now })
  assert.equal(sent.slot, TASK_STATES.waiting, 'the third task waits for a free slot')
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 11) })
    assert.deepEqual(result.tasks.map(entry => entry.id), ['task-0001', 'task-0002'], 'only the wakeable tasks are fed')
    assert.equal(watch.calls.ask.length, 2)
    assert.deepEqual(await pendingNames(box.root), ['task-0003.json'], 'the waiting task is still pending')
  })
}

async function testPromotionFeedsNextOnRoundEnd() {
  const box = await sandbox()
  const now = '2026-01-01T10:00:00.000Z'
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(2), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(3), now })
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const first = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 11) })
    assert.deepEqual(first.tasks.map(entry => entry.id), ['task-0001', 'task-0002'])
    // Both rounds ended and freed both slots; task 3 is promoted, so the next poll feeds it.
    const second = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 12) })
    assert.deepEqual(second.tasks.map(entry => entry.id), ['task-0003'], 'the promoted task is fed next')
    assert.deepEqual(await pendingNames(box.root), [])
  })
}

/**
 * The third review's bug, in the consumer: a promotion read the ledger from the QUEUE root.
 *
 * A `deployment add`-style registration keeps its queue at `<entry.stateDir>/subspv`, while the SPV
 * ledger is `<SPV stateDir>/subspv/state.json`. `promoteNext` used the queue root as the ledger, so it
 * read an empty state, promoted nothing, and quietly wrote a second `state.json` under the queue. The
 * fixture here is exactly that layout: four tasks (two running, two waiting), both rounds end, and the
 * NEXT waiting task must be fed — not just the first promoted one.
 */
async function testPromotionUsesTheSharedLedgerNotTheQueueRoot() {
  const box = await sandbox()
  const ledgerDir = join(box.data, 'spv', 'subspv')
  const ledgerFile = statePathOf(ledgerDir)
  const now = '2026-01-01T10:00:00.000Z'
  for (const index of [1, 2, 3]) {
    await dispatchSubspvTask({
      root: box.root,
      spvProject: 'tools/alpha',
      task: makeTask(index),
      now,
      stateFile: ledgerFile,
    })
  }
  assert.equal((await readPendingTasks(box.root)).length, 3, 'three task files live in the deployment queue')
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const first = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 11) })
    assert.deepEqual(first.tasks.map(entry => entry.id), ['task-0001', 'task-0002'], 'the two wakeable tasks are fed')
    const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
    assert.deepEqual(ledger.running, ['task-0003'], 'the shared ledger holds the promoted task, not the finished ones')
    assert.deepEqual(ledger.waiting, [], 'the single freed slot was filled')
    assert.equal(ledger.tasks['task-0001'].spvStateFile, ledgerFile, 'the ledger entry remembers the shared ledger path')
    assert.equal(existsSync(join(box.root, 'state.json')), false, 'promotion must not write a second ledger under the queue')

    const second = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 12) })
    assert.deepEqual(second.tasks.map(entry => entry.id), ['task-0003'], 'the promoted task is fed next')
    assert.deepEqual(await pendingNames(box.root), [], 'the queue is drained')
  })
}

async function testCrashedClaimIsReFedOnceAfterTimeout() {
  const box = await sandbox()
  const task = makeTask(1, 'tools/alpha', { timeoutMs: 60_000 })
  await writeTaskFile(box.root, task)
  // A previous host claimed it and died: the file sits in done/ as processing, and the ledger says so.
  await claimSubspvTask(box.root, task.id, { now: '2026-01-01T00:00:00.000Z' })
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const early = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.parse('2026-01-01T00:00:30.000Z') })
    assert.deepEqual(early.tasks, [], 'not before its own timeout')
    assert.equal(watch.calls.ask.length, 0)
    const late = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.parse('2026-01-01T00:02:00.000Z') })
    assert.equal(watch.calls.ask.length, 1, 'past the timeout it is re-fed once')
    assert.match(watch.calls.ask[0].text, /重新交给你/, 'and the prompt says it is a re-feed')
    const record = JSON.parse(await readFile(join(box.root, 'done', `${task.id}.json`), 'utf8'))
    assert.equal(typeof record.refedAt, 'string', 'the re-feed is recorded on the task file')
    const again = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.parse('2026-01-01T04:00:00.000Z') })
    assert.deepEqual(again.tasks, [], 'never more than one re-feed')
    assert.equal(watch.calls.ask.length, 1)
  })
}

async function testFailureKeepsEvidenceAndPromotes() {
  const box = await sandbox()
  const now = '2026-01-01T10:00:00.000Z'
  // A non-main thread proves the notice lands on the task's own thread, not a hard-coded `main`.
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1, 'tools/alpha', { thread: 'ready-channel' }), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(2), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(3), now })
  const watch = fakeWatch({ failAsk: 'the session exploded', failMax: 1 })
  await withInbox(box, async () => {
    const first = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 11) })
    assert.deepEqual(first.tasks.map(entry => entry.status), ['failed', 'missing-report'], 'one failure does not stop the next round')
    const record = JSON.parse(await readFile(join(box.root, 'done', 'task-0001.json'), 'utf8'))
    assert.equal(record.state, TASK_STATES.done, 'the failed task is still closed, not left processing')
    assert.match(record.error, /the session exploded/, 'the error is kept as evidence')
    assert.equal(record.synthetic, undefined, 'a failed turn is not a synthetic report')
    const notices = await outboxMessages(spvOutbox(box))
    assert.equal(notices.length, 1, 'exactly one SPV notice in the SPV queue outbox')
    assert.equal(notices[0].file, 'subspv-failure-task-0001.json', 'the notice carries a deterministic id')
    assert.equal(notices[0].kind, 'reply', 'a reply is what the SPV injector delivers to the session')
    assert.equal(notices[0].thread, 'ready-channel', 'the notice lands on the task thread, not a hard-coded main')
    assert.match(notices[0].text, /执行失败/, 'the failure notice is there')
    assert.deepEqual(await inboxBodies(process.env.SPV_INBOX_DIR), [], 'the failure notice never goes to the user inbox')
    const reports = (await readOutboxMessages(box.root)).filter(message => message.kind === 'report')
    assert.deepEqual(reports.map(message => message.taskId), ['task-0002'], 'the silently finished task leaves a synthetic report, the failed one does not')
    const ledger = await readState(statePathOf(box.root), { logger: quiet })
    assert.equal(ledger.tasks['task-0001'].reportAt, undefined, 'a failed task never gets reportAt')
    assert.equal(ledger.tasks['task-0002'].reportAt, undefined, 'a synthetic close never gets reportAt')
    const second = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 12) })
    assert.deepEqual(second.tasks.map(entry => entry.id), ['task-0003'], 'a failure still promotes the next task')
    const after = await outboxMessages(spvOutbox(box))
    assert.deepEqual(after.map(message => message.file), notices.map(message => message.file), 'a second poll never duplicates the notice')
  })
}

/** Same failure, same id, never a second copy — even if a copy with that id is already sitting in outbox. */
async function testFailureNoticeIsDeterministicAndDeduped() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  const watch = fakeWatch({ failAsk: 'boom', failMax: 1 })
  await withInbox(box, async () => {
    const outbox = spvOutbox(box)
    await mkdir(outbox, { recursive: true })
    await writeFile(join(outbox, 'subspv-failure-task-0001.json'), `${JSON.stringify({ id: 'subspv-failure-task-0001', kind: 'reply', thread: 'main', text: 'already delivered' })}\n`)
    const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 11) })
    assert.deepEqual(result.tasks.map(entry => entry.status), ['failed'])
    const notices = await outboxMessages(outbox)
    assert.equal(notices.length, 1, 'the deterministic id prevents a duplicate notice')
    assert.equal(notices[0].text, 'already delivered', 'the existing notice is not overwritten')
  })
}

/** 解析不到 SPV 队列目录时退回用户收件箱，但必须 warn——不许静默。 */
async function testFailureNoticeFallsBackToInboxWithWarning() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  const watch = fakeWatch({ failAsk: 'no queue resolvable', failMax: 1 })
  const warnings = []
  const logger = { info() {}, warn: message => warnings.push(String(message)) }
  const saved = { queue: process.env.SPV_QUEUE_DIR, state: process.env.WHEELCHAIR_SUBSPV_STATE_DIR }
  await withInbox(box, async () => {
    delete process.env.SPV_QUEUE_DIR
    delete process.env.WHEELCHAIR_SUBSPV_STATE_DIR
    try {
      const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger, now: Date.UTC(2026, 0, 1, 11) })
      assert.deepEqual(result.tasks.map(entry => entry.status), ['failed'], 'the task still fails and closes')
      const bodies = await inboxBodies(process.env.SPV_INBOX_DIR)
      assert.equal(bodies.length, 1, 'the notice falls back to the user inbox')
      assert.match(bodies[0], /执行失败/, 'and carries the failure text')
      assert.ok(warnings.some(line => /no SPV queue directory resolved/.test(line)), `the fallback is announced: ${JSON.stringify(warnings)}`)
      assert.equal(warnings.some(line => /SPV_QUEUE_DIR/.test(line)), true, 'the warning names the env knobs')
    } finally {
      if (saved.queue === undefined) delete process.env.SPV_QUEUE_DIR
      else process.env.SPV_QUEUE_DIR = saved.queue
      if (saved.state === undefined) delete process.env.WHEELCHAIR_SUBSPV_STATE_DIR
      else process.env.WHEELCHAIR_SUBSPV_STATE_DIR = saved.state
    }
  })
}

/** An explicit `spvQueueDir` option wins over the environment (plumbing for `apply()`). */
async function testFailureNoticeHonoursExplicitSpvQueueDir() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T10:00:00.000Z' })
  const watch = fakeWatch({ failAsk: 'explicit dir', failMax: 1 })
  const explicit = join(box.state, 'spv-explicit')
  await withInbox(box, async () => {
    const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 11), spvQueueDir: explicit })
    assert.deepEqual(result.tasks.map(entry => entry.status), ['failed'])
    const notices = await outboxMessages(join(explicit, 'outbox'))
    assert.equal(notices.length, 1, 'the notice lands in the explicit SPV queue outbox')
    assert.deepEqual(await outboxMessages(spvOutbox(box)), [], 'and not in the env-resolved outbox')
  })
}

async function testReportArrivesSilencesTheNotice() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T00:30:00.000Z' })
  const watch = fakeWatch()
  await withInbox(box, async () => {
    // Simulate subspv answering before the round ends: write the report from inside `ask`.
    const original = watch.ask
    watch.ask = async (text, options) => {
      const result = await original(text, options)
      await subspvMessageSpv(box.root, { kind: 'report', body: '干完了：改了两行并跑了测试。', taskId: 'task-0001' })
      return result
    }
    const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 1) })
    assert.deepEqual(result.tasks.map(entry => entry.status), ['done'])
    assert.deepEqual(await inboxBodies(process.env.SPV_INBOX_DIR), [], 'no missing-report notice when the report exists')
    assert.deepEqual(await outboxMessages(spvOutbox(box)), [], 'no SPV failure notice when the report exists')
    const reports = (await readOutboxMessages(box.root)).filter(message => message.kind === 'report')
    assert.equal(reports.length, 1, 'a real report is the only report written')
    assert.equal(reports[0].synthetic, undefined, 'the real report is not marked synthetic')
    assert.match(reports[0].body, /改了两行/, 'the real body survives')
    const ledger = await readState(statePathOf(box.root), { logger: quiet })
    assert.equal(typeof ledger.tasks['task-0001'].reportAt, 'string', 'a real report records reportAt')
    assert.equal(ledger.tasks['task-0001'].synthetic, undefined, 'a real report has no synthetic mark')
  })
}

async function testSyntheticReportDoesNotBlockTheRealOne() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T00:30:00.000Z' })
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const first = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 1) })
    assert.deepEqual(first.tasks.map(entry => entry.status), ['missing-report'])
    // The dispatch was already closed by the synthetic report; a later real report is still accepted.
    const sent = await subspvMessageSpv(box.root, {
      kind: 'report',
      body: '补发：其实干完了。',
      taskId: 'task-0001',
      now: '2026-01-01T00:02:00.000Z',
    })
    assert.equal(sent.released, true, 'the real report is accepted after the synthetic one')
    const reports = (await readOutboxMessages(box.root)).filter(message => message.kind === 'report')
    assert.equal(reports.length, 2, 'both messages stay on disk as evidence')
    assert.ok(reports.some(message => message.synthetic === true), 'the synthetic placeholder is still there')
    assert.ok(reports.some(message => message.synthetic !== true && /补发/.test(message.body)), 'the real report is there')
    const ledger = await readState(statePathOf(box.root), { logger: quiet })
    assert.equal(ledger.tasks['task-0001'].reportAt, '2026-01-01T00:02:00.000Z', 'the real report sets reportAt')
    // The one-report rule still holds for a second real report.
    await assert.rejects(
      () => subspvMessageSpv(box.root, { kind: 'report', body: 'again', taskId: 'task-0001' }),
      /already reported/,
    )
  })
}

async function testSyntheticReportSaysTimeout() {
  const box = await sandbox()
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now: '2026-01-01T00:30:00.000Z' })
  const watch = fakeWatch({ timedOut: true, lastText: '还在改最后一处。' })
  await withInbox(box, async () => {
    const result = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: Date.UTC(2026, 0, 1, 1) })
    assert.deepEqual(result.tasks.map(entry => entry.status), ['missing-report'])
    const [report] = (await readOutboxMessages(box.root)).filter(message => message.kind === 'report')
    assert.match(report.body, /超时/, 'the body says the turn timed out')
    assert.match(report.body, /还在改最后一处/, 'and still carries the last words')
  })
}

// ---------------------------------------------------------------- stale pending tasks

async function testStalePendingThreshold() {
  assert.equal(PENDING_STALE_MS, 30 * 60 * 1000, 'the default threshold is 30 minutes')
  assert.equal(stalePendingMsOf({}), PENDING_STALE_MS, 'an absent knob is the default')
  assert.equal(stalePendingMsOf({ WHEELCHAIR_SUBSPV_PENDING_STALE_MS: '1' }), 1, 'a tiny value is honoured')
  assert.equal(stalePendingMsOf({ WHEELCHAIR_SUBSPV_PENDING_STALE_MS: 'nope' }), PENDING_STALE_MS, 'malformed text falls back')
  assert.equal(stalePendingMsOf({ WHEELCHAIR_SUBSPV_PENDING_STALE_MS: '-5' }), PENDING_STALE_MS, 'a negative value falls back')
  assert.equal(stalePendingMsOf({ WHEELCHAIR_SUBSPV_PENDING_STALE_MS: '0' }), PENDING_STALE_MS, 'zero falls back')
  assert.equal(stalePendingMsOf({ WHEELCHAIR_SUBSPV_PENDING_STALE_MS: 'Infinity' }), PENDING_STALE_MS, 'a non-finite value falls back')
  // `now`/`staleMs` are injected everywhere below: no test ever sleeps or reads a real clock.
  const box = await sandbox()
  const quietResult = await reportStalePending({ root: box.root, project: 'tools/alpha', dataRoot: box.data, logger: quiet })
  assert.deepEqual(quietResult.reported, [], 'a missing queue has nothing stale')
  assert.equal(quietResult.thresholdMs, PENDING_STALE_MS, 'the reported threshold is the default')
}

async function testFreshPendingIsNotReported() {
  const box = await sandbox()
  await writeTaskFile(box.root, makeTask(1))
  const created = Date.parse(makeTask(1).createdAt)
  const result = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: created + 60_000,
    staleMs: PENDING_STALE_MS,
    logger: quiet,
  })
  assert.deepEqual(result.reported, [], 'one minute old is not stale')
  assert.deepEqual((await listEntries(box.data)).entries, [], 'and nothing is written to the box')
}

async function testStalePendingReportedOnceAndResolved() {
  const box = await sandbox()
  const task = makeTask(1)
  await writeTaskFile(box.root, task)
  const created = Date.parse(task.createdAt)
  const now = created + PENDING_STALE_MS + 60_000
  const first = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now,
    staleMs: PENDING_STALE_MS,
    triggeredBy: 'subspv-status',
    logger: quiet,
  })
  assert.deepEqual(first.reported, ['task-0001'], 'a task older than the threshold is reported')
  const open = await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(now).toISOString() })
  assert.equal(open.entries.length, 1, 'exactly one anomaly')
  const entry = open.entries[0]
  assert.equal(entry.source, PENDING_SOURCE, 'the anomaly names its source')
  assert.equal(entry.project, 'tools/alpha', 'the anomaly names the project')
  assert.equal(entry.ticket, 'task-0001', 'the anomaly names the task')
  assert.match(entry.title, /task-0001/, 'the title names the task')
  assert.match(entry.title, /tools\/alpha/, 'the title names the project')
  assert.match(entry.title, /has waited 31m/, 'the title says how long it waited')
  assert.match(entry.detail, /triggered-by: subspv-status/, 'the detail names the trigger')
  assert.match(entry.detail, /WHEELCHAIR_SUBSPV_PENDING_STALE_MS/, 'the detail names the knob')
  assert.match(entry.detail, /waited: 31m \(1860000 ms\)/, 'the detail carries the measured wait')
  assert.match(entry.detail, /file: .*\/pending\/task-0001\.json/, 'the detail names the pending file to open')

  for (let round = 0; round < 3; round += 1) {
    const again = await reportStalePending({
      root: box.root,
      project: 'tools/alpha',
      dataRoot: box.data,
      now: now + (round + 1) * 1000,
      staleMs: PENDING_STALE_MS,
      logger: quiet,
    })
    assert.deepEqual(again.reported, [], `round ${round + 1} adds nothing`)
  }
  const stillOne = await listEntries(box.data, { kind: 'anomaly', status: 'all', now: new Date(now).toISOString() })
  assert.equal(stillOne.entries.length, 1, 'four checks still leave exactly one anomaly')

  // The task reaches a consumer and is claimed: it is no longer pending, so the anomaly is resolved.
  const { claimSubspvTask } = await import('../src/shared/subspv/tasks.js')
  await claimSubspvTask(box.root, task.id, { now: new Date(now).toISOString() })
  const cleared = await reportStalePending({ root: box.root, project: 'tools/alpha', dataRoot: box.data, now: now + 5000, logger: quiet })
  assert.deepEqual(cleared.resolved, ['task-0001'], 'the finished task resolves its anomaly')
  const after = await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(now).toISOString() })
  assert.equal(after.entries.length, 0, 'no open anomaly is left behind')
}

async function testStalePendingSurvivesExpirySweep() {
  const box = await sandbox()
  const task = makeTask(1)
  await writeTaskFile(box.root, task)
  const created = Date.parse(task.createdAt)
  const firstAt = created + PENDING_STALE_MS + 60_000
  const first = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: firstAt,
    staleMs: PENDING_STALE_MS,
    logger: quiet,
  })
  assert.deepEqual(first.reported, ['task-0001'], 'the stuck task is reported first')
  const late = firstAt + 8 * 24 * 60 * 60 * 1000
  const second = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: late,
    staleMs: PENDING_STALE_MS,
    logger: quiet,
  })
  assert.deepEqual(second.reported, [], 'the expired anomaly is reopened, not reported a second time')
  assert.deepEqual(second.reopened, ['task-0001'], 'the sweep-then-reopen pass is visible once')
  const entry = (await listEntries(box.data, { status: 'all', now: new Date(late).toISOString() })).entries.find(item => item.ticket === 'task-0001')
  assert.equal(entry?.status, 'open', 'the reopened anomaly stays open after the next read')
  assert.equal(entry?.reopenedAt, new Date(late).toISOString(), 'the reopen is what expiry now measures from')
  const third = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: late + 1000,
    staleMs: PENDING_STALE_MS,
    logger: quiet,
  })
  assert.deepEqual(third.reopened, [], 'the next round does not reopen again')
  assert.deepEqual(third.reported, [], 'and does not report again')
  const still = (await listEntries(box.data, { status: 'all', now: new Date(late + 1000).toISOString() })).entries.find(item => item.ticket === 'task-0001')
  assert.equal(still?.status, 'open', 'the entry is still open')
}

async function testStalePendingReopensRead() {
  const box = await sandbox()
  const task = makeTask(1)
  await writeTaskFile(box.root, task)
  const at = Date.parse(task.createdAt) + PENDING_STALE_MS + 60_000
  await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: at,
    staleMs: PENDING_STALE_MS,
    logger: quiet,
  })
  const entry = (await listEntries(box.data, { status: 'all', now: new Date(at).toISOString() })).entries.find(item => item.ticket === 'task-0001')
  assert.ok(entry, 'the first pass records the anomaly')
  await resolveEntry(box.data, { id: entry.id, status: 'read', by: 'operator', now: new Date(at + 1000).toISOString() })
  const second = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: at + 2000,
    staleMs: PENDING_STALE_MS,
    logger: quiet,
  })
  assert.deepEqual(second.reopened, ['task-0001'], 'a read entry is reopened: the stuck task is still the signal')
  const reopened = (await listEntries(box.data, { status: 'all', now: new Date(at + 3000).toISOString() })).entries.find(item => item.ticket === 'task-0001')
  assert.equal(reopened?.status, 'open', 'the reopened read entry is open again')
  assert.equal(reopened?.reopenedBy, PENDING_SOURCE, 'the reopen is attributed to pending-stale')
}

async function testMalformedThresholdFallsBackWhenCalledDirectly() {
  const box = await sandbox()
  const task = makeTask(2)
  await writeTaskFile(box.root, task)
  const created = Date.parse(task.createdAt)
  // The environment knob is read by the caller (`pollOnce`/CLI); `reportStalePending` treats anything but a
  // positive number as "use the default", so a malformed `staleMs` can never make everything look stale.
  for (const broken of ['nope', -1, 0, Number.NaN]) {
    const result = await reportStalePending({
      root: box.root,
      project: 'tools/alpha',
      dataRoot: box.data,
      now: created + 60_000,
      staleMs: broken,
      logger: quiet,
    })
    assert.deepEqual(result.reported, [], `staleMs ${String(broken)} falls back to 30m, not to 0`)
    assert.equal(result.thresholdMs, PENDING_STALE_MS)
  }
}

async function testPollReportsStalePending() {
  const box = await sandbox()
  const now = '2026-01-01T10:00:00.000Z'
  // Two wakeable slots are the SPV-project budget, so task 3 is parked at `waiting-slot` in `pending/`.
  // Nothing consumes it while the slots stay taken, which is exactly the 12-05 silent wait.
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(2), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(3), now })
  const parked = makeTask(3)
  const parkedAt = Date.parse(parked.createdAt)
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const result = await pollOnce({
      root: box.root,
      project: 'tools/alpha',
      watch,
      logger: quiet,
      now: parkedAt + PENDING_STALE_MS + 60_000,
      dataRoot: box.data,
    })
    assert.deepEqual(result.tasks.map(entry => entry.id), ['task-0001', 'task-0002'], 'the parked task is still not fed')
    assert.deepEqual(result.stale.reported, ['task-0003'], 'but the poll reports it as stuck')
    const open = await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(parkedAt + PENDING_STALE_MS + 60_000).toISOString() })
    assert.equal(open.entries.length, 1, 'exactly one anomaly for the stuck task')
    assert.equal(open.entries[0].ticket, 'task-0003')
    assert.match(open.entries[0].detail, /triggered-by: consumer-poll/, 'the consumer poll names itself')
    assert.match(open.entries[0].detail, /state: /, 'the detail keeps the task state as evidence')
    const second = await pollOnce({
      root: box.root,
      project: 'tools/alpha',
      watch,
      logger: quiet,
      now: parkedAt + PENDING_STALE_MS + 3000,
      dataRoot: box.data,
    })
    assert.deepEqual(second.stale.reported, [], 'the next poll finds the open anomaly and adds nothing')
    // That first poll also fed the two wakeable tasks and, on their round end, promoted task-0003 out of
    // `pending/`: the wait is over, so resolving the anomaly is the other half of the same contract.
    assert.deepEqual(second.stale.resolved, ['task-0003'], 'the promoted task closes its anomaly')
    const after = new Date(parkedAt + PENDING_STALE_MS + 3000).toISOString()
    assert.equal((await listEntries(box.data, { kind: 'anomaly', status: 'open', now: after })).entries.length, 0)
    assert.equal((await listEntries(box.data, { kind: 'anomaly', status: 'all', now: after })).entries.length, 1)
  })
  // A task of another project is that project's host's business (its own poll or `subspv status`);
  // this host's box must not fill with another project's queue.
  const box2 = await sandbox()
  await writeTaskFile(box2.root, makeTask(4, 'tools/beta'))
  const foreign = await reportStalePending({
    root: box2.root,
    project: 'tools/alpha',
    dataRoot: box2.data,
    now: Date.parse(makeTask(4).createdAt) + PENDING_STALE_MS + 60_000,
    logger: quiet,
  })
  assert.deepEqual(foreign.reported, [], "another project's stuck task is left to its own host")
  assert.deepEqual((await listEntries(box2.data)).entries, [])
}

async function testResolvedStalePendingReopens() {
  const box = await sandbox()
  const task = makeTask(5)
  await writeTaskFile(box.root, task)
  const created = Date.parse(task.createdAt)
  const now = created + PENDING_STALE_MS + 60_000
  const first = await reportStalePending({ root: box.root, project: 'tools/alpha', dataRoot: box.data, now, logger: quiet })
  assert.deepEqual(first.reported, ['task-0005'])
  // An operator resolved it by hand while the task is still stuck: a later check reopens the same entry
  // instead of recording a second anomaly for the same task.
  const { entries } = await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(now).toISOString() })
  await resolveEntry(box.data, { id: entries[0].id, by: 'test', note: 'looked at it' })
  const again = await reportStalePending({ root: box.root, project: 'tools/alpha', dataRoot: box.data, now: now + 1000, logger: quiet })
  assert.deepEqual(again.reported, [], 'a resolved-but-still-stuck task is not a new anomaly')
  assert.deepEqual(again.reopened, ['task-0005'], 'the existing entry is reopened')
  const all = await listEntries(box.data, { kind: 'anomaly', status: 'all', now: new Date(now + 1000).toISOString() })
  assert.equal(all.entries.length, 1, 'still exactly one entry')
  assert.equal(all.entries[0].status, 'open', 'and it is open again')
}

async function testAnotherProjectsStaleTaskIsNotTouched() {
  const box = await sandbox()
  await writeTaskFile(box.root, makeTask(1, 'tools/beta'))
  await writeTaskFile(box.root, makeTask(2, 'tools/alpha'))
  const created = Date.parse(makeTask(1).createdAt)
  const result = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: created + PENDING_STALE_MS + 60_000,
    logger: quiet,
  })
  assert.deepEqual(result.reported, ['task-0002'], 'only this project\'s task is reported')
  assert.equal((await listEntries(box.data, { kind: 'anomaly', now: new Date(created + PENDING_STALE_MS + 60_000).toISOString() })).entries.length, 1)
}

// A `waiting-slot` task is a legal backlog, not a stuck one: it uses the long fuse, its title says so,
// and the short threshold never reports it. Only a queue that has genuinely not moved trips the long one.
async function testWaitingSlotUsesItsOwnWordingAndFuse() {
  const box = await sandbox()
  // `parseTask` owns the dispatch contract and drops runtime fields, so the slot state is stamped here.
  await writeTaskFile(box.root, { ...makeTask(1), state: 'waiting-slot' })
  const created = Date.parse(makeTask(1).createdAt)
  const short = await reportStalePending({
    root: box.root,
    project: 'tools/alpha',
    dataRoot: box.data,
    now: created + PENDING_STALE_MS + 60_000,
    logger: quiet,
  })
  assert.deepEqual(short.reported, [], 'a waiting-slot task is not "stuck" on the short fuse')
  assert.equal(short.thresholdMs, PENDING_STALE_MS, 'the reported threshold is still the configured base')

  const long = created + PENDING_WAITING_STALE_MS + 60_000
  const reported = await reportStalePending({ root: box.root, project: 'tools/alpha', dataRoot: box.data, now: long, logger: quiet })
  assert.deepEqual(reported.reported, ['task-0001'], 'a queue that has not moved for six hours is reported')
  const open = await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(long).toISOString() })
  assert.equal(open.entries.length, 1)
  assert.match(open.entries[0].title, /has waited its slot for 6h/, 'the title says it is waiting its slot, not unaware')
  assert.doesNotMatch(open.entries[0].title, /unconsumed/, 'a waiting-slot task is never called unconsumed')
  assert.match(open.entries[0].detail, /state: waiting-slot/, 'the detail keeps the state')
  assert.match(open.entries[0].detail, /threshold: 6h 00m/, 'the detail records the longer fuse it was measured against')
}

// "Cannot read the queue" is not "the queue is empty": a permission blip must neither report nor — the
// dangerous half — resolve the open anomaly of a task that is still stuck.
async function testUnreadableQueueResolvesNothing() {
  const box = await sandbox()
  const task = makeTask(1)
  await writeTaskFile(box.root, task)
  const created = Date.parse(task.createdAt)
  const first = await reportStalePending({ root: box.root, project: 'tools/alpha', dataRoot: box.data, now: created + PENDING_STALE_MS + 60_000, logger: quiet })
  assert.deepEqual(first.reported, ['task-0001'])
  assert.equal((await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(created + PENDING_STALE_MS + 60_000).toISOString() })).entries.length, 1)

  const pendingDir = join(box.root, 'pending')
  await chmod(pendingDir, 0o000)
  try {
    const warned = []
    const blind = await reportStalePending({
      root: box.root,
      project: 'tools/alpha',
      dataRoot: box.data,
      now: created + 2 * PENDING_STALE_MS,
      logger: { info: () => {}, warn: line => warned.push(String(line)) },
    })
    assert.equal(blind.unreadable, true, 'the pass says the queue could not be read')
    assert.deepEqual(blind.reported, [], 'nothing is reported from a queue it could not read')
    assert.deepEqual(blind.resolved, [], 'and nothing is resolved: that would be a false "fixed"')
    assert.equal((await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(created + 2 * PENDING_STALE_MS).toISOString() })).entries.length, 1, 'the anomaly stays open')
    assert.ok(warned.some(line => /cannot read the pending queue/.test(line)), `the warning names the queue: ${warned.join(' | ')}`)
  } finally {
    await chmod(pendingDir, 0o755)
  }
  // Once the queue is readable again, the ordinary resolution path still works.
  const { claimSubspvTask } = await import('../src/shared/subspv/tasks.js')
  await claimSubspvTask(box.root, task.id, { now: new Date(created + 3 * PENDING_STALE_MS).toISOString() })
  const cleared = await reportStalePending({ root: box.root, project: 'tools/alpha', dataRoot: box.data, now: created + 3 * PENDING_STALE_MS, logger: quiet })
  assert.deepEqual(cleared.resolved, ['task-0001'], 'a readable queue resolves the finished task as before')
}

/**
 * The third review's other half: a released held task must take its slot in the SPV ledger.
 *
 * `releaseHeldTask` used to stamp the task with `statePathOf(join(entry.stateDir,'subspv'))` — the
 * queue's own `state.json`, which is the pre-#125 location. The dispatch therefore filled a ledger
 * that nothing enforced and that `subspv stop` never released: `MAX_RUNNING` was bypassed and the task
 * was invisible to the release path. The layout below is the `deployment add` one: queue under the
 * entry's state dir, ledger under the SPV state dir.
 */
async function testLivenessReleaseStampsTheSharedLedger() {
  const box = await sandbox()
  const stateDir = join(box.data, 'state', 'deployments', 'alpha')
  const entry = { project: 'tools/alpha', port: 41200, stateDir, queueDir: join(stateDir, 'spv') }
  const ledgerDir = join(box.state, 'subspv')
  const ledgerFile = statePathOf(ledgerDir)
  const dispatched = []
  const before = process.env.DSH_SUPERAGENT_STATE_DIR
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  try {
    const result = await releaseHeldTask(
      { project: 'tools/alpha', kind: 'subspv', thread: 'main', payload: { goal: 'g', acceptance: 'a' } },
      {
        resolveEntry: () => entry,
        startHost: async () => {},
        dispatchSubspv: async args => {
          dispatched.push(args)
          return { slot: TASK_STATES.queued }
        },
        now: '2026-01-01T00:00:00.000Z',
      },
    )
    assert.equal(result.ok, true)
    assert.equal(dispatched.length, 1, 'the release dispatches exactly one task')
    assert.equal(dispatched[0].root, join(stateDir, 'subspv'), 'the task file goes to the deployment queue')
    assert.equal(dispatched[0].stateFile, ledgerFile, 'the slot goes to the SPV ledger, not the queue-local one')
    assert.notEqual(dispatched[0].stateFile, join(stateDir, 'subspv', 'state.json'), 'not the pre-#125 queue-local ledger')
  } finally {
    if (before === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
    else process.env.DSH_SUPERAGENT_STATE_DIR = before
  }
}

// The 12-05 hole: with the subspv HOST down, no consumer polls, so the inbox liveness round is the only
// periodic path left. It must notice the task nobody consumed, and name itself as the trigger.
async function testLivenessRoundReportsWhenTheHostIsDown() {
  const box = await sandbox()
  const now = '2026-01-01T10:00:00.000Z'
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(2), now })
  await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(3), now })
  const parkedAt = Date.parse(makeTask(3).createdAt)
  // The deployment entry the round sees: the same stateDir the dispatch wrote, and a host record that
  // says the host is gone (nothing was ever started), which is the 12-05 situation.
  const entry = { project: 'tools/alpha', port: 41200, stateDir: box.state, queueDir: join(box.state, 'spv') }
  const deps = {
    subspv: {
      readHost: async () => ({ kind: 'absent', record: null }),
      hostState: async () => ({}),
      lifecycle: () => ({ state: 'stopped', reason: '未启动' }),
    },
  }
  // The whole queue is old by now (nothing consumed any of it), and a round reports every stuck task —
  // including the two the dead host never fed, which is exactly the 12-05 evidence that was missing.
  const first = await livenessRound({
    entry,
    dataRoot: box.data,
    inboxRoot: join(box.base, 'inbox'),
    tickets: [],
    now: new Date(parkedAt + PENDING_STALE_MS + 60_000).toISOString(),
    deps,
    log: () => {},
  })
  // The two wakeable tasks are genuinely unconsumed; task-0003 is a legal `waiting-slot` backlog and keeps
  // its long fuse, so the round must not call it stuck either.
  assert.deepEqual(first.stalePending.reported.sort(), ['task-0001', 'task-0002'], 'the round reports the tasks nothing consumed')
  const open = await listEntries(box.data, { kind: 'anomaly', status: 'open', now: new Date(parkedAt + PENDING_STALE_MS + 60_000).toISOString() })
  assert.equal(open.entries.length, 2, 'one anomaly per stuck task, opened by the round')
  assert.deepEqual(open.entries.map(entry => entry.ticket).sort(), ['task-0001', 'task-0002'])
  for (const entry of open.entries) {
    assert.match(entry.detail, /triggered-by: liveness-round/, 'every anomaly names the liveness round')
  }
  // Idempotent: the next round adds nothing (the consumer poll and `subspv status` share the same key).
  const second = await livenessRound({
    entry,
    dataRoot: box.data,
    inboxRoot: join(box.base, 'inbox'),
    tickets: [],
    now: new Date(parkedAt + PENDING_STALE_MS + 3000).toISOString(),
    deps,
    log: () => {},
  })
  assert.deepEqual(second.stalePending.reported, [], 'a second round adds no second anomaly')
  assert.equal((await listEntries(box.data, { kind: 'anomaly', status: 'all', now: new Date(parkedAt + PENDING_STALE_MS + 3000).toISOString() })).entries.length, 2)
}

// ---------------------------------------------------------------- questions

async function testQuestionNudgedOnce() {
  const box = await sandbox()
  await writeTaskFile(box.root, makeTask(1))
  const askedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, 0))
  const message = await subspvMessageSpv(box.root, {
    kind: 'question',
    body: '这条要不要合并？',
    taskId: 'task-0001',
    questionTimeoutMs: QUESTION_TIMEOUT_MS,
    now: askedAt.toISOString(),
  })
  assert.ok(message.id)
  const watch = fakeWatch()
  await withInbox(box, async () => {
    const before = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: askedAt.getTime() + 60_000 })
    assert.deepEqual(before.nudged, [], 'not before the deadline')
    const after = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: askedAt.getTime() + QUESTION_TIMEOUT_MS + 60_000 })
    assert.deepEqual(after.nudged, [message.id], 'nudged once past the deadline')
    assert.equal(watch.calls.prompt.length, 1)
    assert.match(watch.calls.prompt[0].text, /超时了/, 'the nudge explains the timeout')
    const again = await pollOnce({ root: box.root, project: 'tools/alpha', watch, logger: quiet, now: askedAt.getTime() + 6 * QUESTION_TIMEOUT_MS })
    assert.deepEqual(again.nudged, [], 'the same question is never nudged twice')
    assert.equal(watch.calls.prompt.length, 1)
    const file = JSON.parse(await readFile(join(box.root, 'questions', `${message.id}.json`), 'utf8'))
    assert.equal(typeof file.nudgedAt, 'string', 'the nudge is recorded on the question file')
  })
}

// ---------------------------------------------------------------- plugin wiring

async function testApplyWiring() {
  const box = await sandbox()
  const watch = fakeWatch()
  const effects = []
  const ctx = {
    subspvWatch: watch,
    logger: quiet,
    effect(work, label) {
      effects.push({ label, dispose: work() })
    },
  }
  const saved = { project: process.env.WHEELCHAIR_SUBSPV_PROJECT, state: process.env.WHEELCHAIR_SUBSPV_STATE_DIR, poll: process.env.WHEELCHAIR_SUBSPV_POLL_MS }
  process.env.WHEELCHAIR_SUBSPV_PROJECT = 'tools/alpha'
  process.env.WHEELCHAIR_SUBSPV_STATE_DIR = box.state
  process.env.WHEELCHAIR_SUBSPV_POLL_MS = '100'
  try {
    const { apply } = await import('../src/spv/subspv-consumer.js')
    const wired = apply(ctx, {})
    assert.equal(wired.project, 'tools/alpha')
    assert.equal(wired.root, join(box.state, 'subspv'))
    assert.equal(wired.interval, 100, 'the poll interval comes from the env')
    // Two effects: the poll loop and the heartbeat's own timer. The heartbeat must NOT be driven by
    // `pollOnce` (which awaits a whole task), so it is a separate interval with its own fuse.
    assert.equal(effects.length, 2)
    assert.deepEqual(effects.map(effect => effect.label), ['subspv-consumer interval', 'subspv-consumer heartbeat'])
    assert.equal(wired.heartbeatMs, 200, 'the heartbeat runs at min(interval*2, 5s)')
    for (const effect of effects) assert.equal(typeof effect.dispose, 'function')
    const beat = await waitFor(
      async () => {
        const value = await readHeartbeat(join(box.state, 'subspv'))
        return value.kind === 'ok' ? value : null
      },
      { label: 'the consumer heartbeat', describe: value => JSON.stringify(value) },
    )
    assert.equal(beat.record.pid, process.pid, 'the heartbeat names the host process')
    assert.equal(beat.record.project, 'tools/alpha')
    assert.equal(beat.record.stateDir, box.state)
    for (const effect of effects) effect.dispose()
    assert.throws(() => apply({ subspvWatch: undefined, logger: quiet, effect: () => {} }, {}), /subspv-watch/)
    assert.throws(() => apply({ logger: quiet, effect: () => {} }, { project: '', stateDir: box.state }), /needs a project/)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key === 'project' ? 'WHEELCHAIR_SUBSPV_PROJECT' : key === 'state' ? 'WHEELCHAIR_SUBSPV_STATE_DIR' : 'WHEELCHAIR_SUBSPV_POLL_MS']
      else process.env[key === 'project' ? 'WHEELCHAIR_SUBSPV_PROJECT' : key === 'state' ? 'WHEELCHAIR_SUBSPV_STATE_DIR' : 'WHEELCHAIR_SUBSPV_POLL_MS'] = value
    }
  }
}

/**
 * The heartbeat must not be driven by `pollOnce`: `pollOnce` awaits a whole task (`ask`), so a heartbeat
 * published from there would stop during any long task and `status` would call a healthy host crippled.
 * Proof: with `ask` blocked forever, delete the mount heartbeat and watch it come back on its own timer.
 */
async function testHeartbeatIsNotDrivenByPollOnce() {
  const box = await sandbox()
  const watch = {
    calls: 0,
    ask() {
      this.calls += 1
      return new Promise(() => {}) // a task that never finishes, like a long implementation run
    },
    async prompt() {},
  }
  const effects = []
  const ctx = { subspvWatch: watch, logger: quiet, effect(work, label) { effects.push({ label, dispose: work() }) } }
  const saved = { project: process.env.WHEELCHAIR_SUBSPV_PROJECT, state: process.env.WHEELCHAIR_SUBSPV_STATE_DIR, poll: process.env.WHEELCHAIR_SUBSPV_POLL_MS }
  process.env.WHEELCHAIR_SUBSPV_PROJECT = 'tools/alpha'
  process.env.WHEELCHAIR_SUBSPV_STATE_DIR = box.state
  process.env.WHEELCHAIR_SUBSPV_POLL_MS = '100'
  try {
    await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1) })
    const { apply } = await import('../src/spv/subspv-consumer.js')
    const wired = apply(ctx, {})
    const beatFile = join(box.state, 'subspv', 'heartbeat.json')
    await waitFor(() => existsSync(beatFile), { label: 'the mount heartbeat' })
    await waitFor(() => watch.calls > 0, { label: 'the blocked task to be picked up' })
    await rm(beatFile, { force: true })
    const again = await waitFor(
      async () => (existsSync(beatFile) ? readHeartbeat(join(box.state, 'subspv')) : null),
      { label: 'a heartbeat while the task is still running', describe: value => JSON.stringify(value) },
    )
    assert.equal(again.kind, 'ok')
    assert.equal(watch.calls, 1, 'the ask is still the same blocked one, not a finished task')
    assert.equal(wired.heartbeatMs, 200)
  } finally {
    for (const effect of effects) effect.dispose()
    for (const [key, name] of [['project', 'WHEELCHAIR_SUBSPV_PROJECT'], ['state', 'WHEELCHAIR_SUBSPV_STATE_DIR'], ['poll', 'WHEELCHAIR_SUBSPV_POLL_MS']]) {
      if (saved[key] === undefined) delete process.env[name]
      else process.env[name] = saved[key]
    }
    await rm(box.base, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------- direct runTask

async function testRunTaskClaimsBeforeAsking() {
  const box = await sandbox()
  await writeTaskFile(box.root, makeTask(7))
  const order = []
  const watch = {
    async ask(text, options) {
      order.push('ask')
      assert.equal(typeof text, 'string')
      assert.equal(options.timeoutMs, 3_600_000, 'the task timeout reaches ask')
      return { texts: ['ok'] }
    },
    async prompt() {
      order.push('prompt')
      return { texts: [] }
    },
  }
  await withInbox(box, async () => {
    const [pending] = await readPendingTasks(box.root)
    const result = await runTask({ task: pending, root: box.root, watch, logger: quiet, now: '2026-01-01T01:00:00.000Z' })
    assert.equal(result.id, 'task-0007')
    assert.deepEqual(order, ['ask'], 'claim happens before ask and nothing else is called')
    const record = JSON.parse(await readFile(join(box.root, 'done', 'task-0007.json'), 'utf8'))
    assert.equal(record.state, TASK_STATES.done)
    // `now` stamps the CLAIM; the close must carry the real time it happened, otherwise every task looks
    // instantaneous in the ledger (the first real end-to-end run produced doneAt === claimedAt).
    assert.equal(record.claimedAt, '2026-01-01T01:00:00.000Z')
    assert.notEqual(record.doneAt, record.claimedAt)
  })
}

// ---------------------------------------------------------------- on-demand host start

async function testEnsureStartsHostWhenAbsent() {
  const { ensureSubspvHostStarted } = await import('../src/spv/subspv-ensure.js')
  const box = await sandbox()
  const starts = []
  let running = false
  // A running host is pid + answer, not a token: the fake start writes the `host` record and makes the
  // panel seams agree, so `subspvLifecycle` can call it running for the right reason.
  const deps = {
    panel: { probePanelHttp: () => null, portListenerPid: () => null, cmdlineOfProcess: () => [] },
    alive: () => true,
  }
  // The overlay has to exist for the probe to consult it; the start step is what would render it in production.
  const saved = { data: process.env.WHEELCHAIR_AGENT_HOME, state: process.env.DSH_SUPERAGENT_STATE_DIR, home: process.env.DSH_HOME, spvProjects: process.env.SPV_PROJECTS_ROOT }
  process.env.WHEELCHAIR_AGENT_HOME = box.data
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  process.env.DSH_HOME = box.dsh
  try {
    const paths = (await import('../src/spv/subspv-host.js')).subspvPaths('tools/alpha', { dshHome: box.dsh })
    await mkdir(join(box.dsh, '.artifacts'), { recursive: true })
    await mkdir(join(box.data, 'deployments'), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3123\n', 'utf8')
    deps.start = async ({ project }) => {
      starts.push(project)
      await writeFile(paths.log, 'wca: http://127.0.0.1:3123/?token=abcdef\n', 'utf8')
      await mkdir(paths.hostPath.replace(/\/[^/]+$/, ''), { recursive: true })
      await writeFile(paths.hostPath, `${JSON.stringify({ state: 'running', pid: 4242, port: 3123, startedAt: null })}\n`, 'utf8')
      // A real host's consumer plugin writes this at mount; without it the host is "alive but crippled".
      await writeHeartbeat(join(box.state, 'subspv'), { pid: 4242, project: 'tools/alpha', stateDir: box.state })
      deps.panel = { probePanelHttp: () => 200, portListenerPid: () => 4242, cmdlineOfProcess: () => `node dsh --profile wca-subspv --patch ${paths.overlay}` }
      running = true
      return { ok: true }
    }
    await writeFile(join(box.data, 'deployments.json'), JSON.stringify({ version: 1, deployments: [
      { project: 'tools/alpha', profile: 'wca', stateDir: box.state, queueDir: join(box.state, 'spv'), port: 3201, installedSha: null, repository: 'nihaoWX/alpha' },
    ] }), 'utf8')
    const first = await ensureSubspvHostStarted('tools/alpha', { dshHome: box.dsh, deps, timeoutMs: 5000, logger: quiet })
    assert.equal(first.started, true, 'an absent host is started')
    assert.deepEqual(starts, ['tools/alpha'])
    assert.match(first.url, /token=abcdef/)
    const second = await ensureSubspvHostStarted('tools/alpha', { dshHome: box.dsh, deps, timeoutMs: 5000, logger: quiet })
    assert.equal(second.started, false, 'a running host is not restarted')
    assert.deepEqual(starts, ['tools/alpha'], 'the start step runs once')
    assert.equal(running, true)
  } finally {
    for (const [key, value] of Object.entries({ WHEELCHAIR_AGENT_HOME: saved.data, DSH_SUPERAGENT_STATE_DIR: saved.state, DSH_HOME: saved.home, SPV_PROJECTS_ROOT: saved.spvProjects })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/**
 * Item 1b, dispatch side: a live-but-crippled host holds its port, so `ensure` must not launch a second
 * one. It refuses with the heartbeat reason and the exact repair command, and the queue file is never
 * written (the caller must not write a task either).
 */
async function testEnsureRefusesCrippledHost() {
  const { ensureSubspvHostStarted } = await import('../src/spv/subspv-ensure.js')
  const box = await sandbox()
  const saved = { data: process.env.WHEELCHAIR_AGENT_HOME, state: process.env.DSH_SUPERAGENT_STATE_DIR, home: process.env.DSH_HOME }
  process.env.WHEELCHAIR_AGENT_HOME = box.data
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  process.env.DSH_HOME = box.dsh
  try {
    const paths = (await import('../src/spv/subspv-host.js')).subspvPaths('tools/alpha', { dshHome: box.dsh })
    await mkdir(join(box.dsh, '.artifacts'), { recursive: true })
    await mkdir(join(box.data, 'deployments'), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3125\n', 'utf8')
    await mkdir(dirname(paths.hostPath), { recursive: true })
    await writeFile(paths.hostPath, `${JSON.stringify({ state: 'running', pid: 4242, port: 3125, startedAt: null })}\n`, 'utf8')
    await writeFile(join(box.data, 'deployments.json'), JSON.stringify({ version: 1, deployments: [
      { project: 'tools/alpha', profile: 'wca', stateDir: box.state, queueDir: join(box.state, 'spv'), port: 3203, installedSha: null, repository: 'nihaoWX/alpha' },
    ] }), 'utf8')
    const starts = []
    const deps = {
      panel: { probePanelHttp: () => 200, portListenerPid: () => 4242, cmdlineOfProcess: () => `node dsh --profile wca-subspv --patch ${paths.overlay}` },
      alive: () => true,
      start: async () => {
        starts.push('start')
        return { ok: true }
      },
    }
    await assert.rejects(
      () => ensureSubspvHostStarted('tools/alpha', { dshHome: box.dsh, deps, timeoutMs: 1000, logger: quiet }),
      error => /is alive but crippled/.test(error.message)
        && /no heartbeat at .*heartbeat\.json/.test(error.message)
        && /subspv stop --project tools\/alpha/.test(error.message)
        && /Nothing was queued/.test(error.message),
      'a live-but-crippled host is refused with the repair command, not started over',
    )
    assert.equal(starts.length, 0, 'no second host was launched')
    // The same host with a fresh heartbeat is simply running: the refusal above was the missing heartbeat.
    await writeHeartbeat(join(box.state, 'subspv'), { pid: 4242, project: 'tools/alpha', stateDir: box.state })
    const healthy = await ensureSubspvHostStarted('tools/alpha', { dshHome: box.dsh, deps, timeoutMs: 1000, logger: quiet })
    assert.equal(healthy.started, false)
    assert.equal(starts.length, 0)
  } finally {
    for (const [key, value] of Object.entries({ WHEELCHAIR_AGENT_HOME: saved.data, DSH_SUPERAGENT_STATE_DIR: saved.state, DSH_HOME: saved.home })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function testEnsureFailsWithoutTaskFile() {
  const { ensureSubspvHostStarted } = await import('../src/spv/subspv-ensure.js')
  const box = await sandbox()
  const saved = { data: process.env.WHEELCHAIR_AGENT_HOME, state: process.env.DSH_SUPERAGENT_STATE_DIR, home: process.env.DSH_HOME }
  process.env.WHEELCHAIR_AGENT_HOME = box.data
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  process.env.DSH_HOME = box.dsh
  try {
    const paths = (await import('../src/spv/subspv-host.js')).subspvPaths('tools/alpha', { dshHome: box.dsh })
    await mkdir(join(box.dsh, '.artifacts'), { recursive: true })
    await mkdir(join(box.data, 'deployments'), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3124\n', 'utf8')
    await writeFile(join(box.data, 'deployments.json'), JSON.stringify({ version: 1, deployments: [
      { project: 'tools/alpha', profile: 'wca', stateDir: box.state, queueDir: join(box.state, 'spv'), port: 3202, installedSha: null, repository: 'nihaoWX/alpha' },
    ] }), 'utf8')
    const deps = {
      panel: { probePanelHttp: () => null, portListenerPid: () => null, cmdlineOfProcess: () => [] },
      start: async () => ({ ok: false, detail: 'profile wca-subspv does not exist' }),
    }
    await assert.rejects(
      () => ensureSubspvHostStarted('tools/alpha', { dshHome: box.dsh, deps, timeoutMs: 1000, logger: quiet }),
      error => /could not start the subspv host for "tools\/alpha"/.test(error.message)
        && /wheelchair-agent subspv start --project tools\/alpha/.test(error.message)
        && /Nothing was queued/.test(error.message),
      'a failed start explains how to fix it',
    )
    await assert.rejects(
      () => ensureSubspvHostStarted('tools/missing', { dshHome: box.dsh, deps, logger: quiet }),
      /no registered deployment/,
      'an unregistered project is refused',
    )
  } finally {
    for (const [key, value] of Object.entries({ WHEELCHAIR_AGENT_HOME: saved.data, DSH_SUPERAGENT_STATE_DIR: saved.state, DSH_HOME: saved.home })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

try {
  await testPromptText()
  await testQueueRoot()
  await testConsumesOwnTaskOnce()
  await testSyntheticWriteFailureIsVisible()
  await testIgnoresOtherProjects()
  await testWaitingTaskIsNotFedUntilPromoted()
  await testPromotionFeedsNextOnRoundEnd()
  await testPromotionUsesTheSharedLedgerNotTheQueueRoot()
  await testCrashedClaimIsReFedOnceAfterTimeout()
  await testFailureKeepsEvidenceAndPromotes()
  await testFailureNoticeIsDeterministicAndDeduped()
  await testFailureNoticeFallsBackToInboxWithWarning()
  await testFailureNoticeHonoursExplicitSpvQueueDir()
  await testReportArrivesSilencesTheNotice()
  await testSyntheticReportDoesNotBlockTheRealOne()
  await testSyntheticReportSaysTimeout()
  await testStalePendingThreshold()
  await testFreshPendingIsNotReported()
  await testStalePendingReportedOnceAndResolved()
  await testStalePendingSurvivesExpirySweep()
  await testStalePendingReopensRead()
  await testMalformedThresholdFallsBackWhenCalledDirectly()
  await testPollReportsStalePending()
  await testResolvedStalePendingReopens()
  await testAnotherProjectsStaleTaskIsNotTouched()
  await testWaitingSlotUsesItsOwnWordingAndFuse()
  await testUnreadableQueueResolvesNothing()
  await testLivenessRoundReportsWhenTheHostIsDown()
  await testLivenessReleaseStampsTheSharedLedger()
  await testQuestionNudgedOnce()
  await testApplyWiring()
  await testHeartbeatIsNotDrivenByPollOnce()
  await testRunTaskClaimsBeforeAsking()
  await testSubspvToolsMountsEightTools()
  await testRuntimeStatusShowsWaitAges()
  await testRuntimeStatusRendersTheFallbackClose()
  await testEnsureStartsHostWhenAbsent()
  await testEnsureRefusesCrippledHost()
  await testEnsureFailsWithoutTaskFile()
  process.stdout.write('ok\n')
} catch (error) {
  process.stderr.write(`not ok: ${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  for (const base of SANDBOXES) await rm(base, { recursive: true, force: true }).catch(() => {})
  await rm(BOOTSTRAP, { recursive: true, force: true }).catch(() => {})
}


/**
 * `runtime_status` 必须让 SPV 看出上一轮是宿主代写的兜底收尾：只打印 `last report` 时，一条 synthetic 收尾
 * 看起来和真回话一样。真答复是最新的时输出与旧版逐字节相同。
 */
async function writeNumberedMessage(root, number, message) {
  await mkdir(join(root, 'outbox'), { recursive: true })
  await writeFile(join(root, 'outbox', `${String(number).padStart(3, '0')}.json`), `${JSON.stringify(message, null, 2)}\n`)
}

/**
 * Item 3 on the subspv side: `runtime_status` must show HOW LONG each queued task has waited, name the
 * over-threshold ones, and print one line per task (capped). The threshold is `waiting.js`'s, i.e.
 * `PENDING_STALE_MS` (30 min) for a wakeable task and its 6 h fuse for one parked at `waiting-slot`.
 */
async function testRuntimeStatusShowsWaitAges() {
  const { defineSubspvTools } = await import('../src/subspv/tools.js')
  const { waitingHintOf, waitingSummaryOf } = await import('../src/shared/subspv/waiting.js')
  const box = await sandbox()
  const NOW = Date.parse('2026-12-05T12:00:00.000Z')
  const age = ms => new Date(NOW - ms).toISOString()
  try {
    // The helper's own contract first: default 30 min, waiting-slot's own fuse, malformed env fallback.
    assert.equal(PENDING_STALE_MS, 30 * 60_000)
    assert.equal(stalePendingMsOf({ WHEELCHAIR_SUBSPV_PENDING_STALE_MS: 'nope' }), PENDING_STALE_MS)
    assert.equal(stalePendingMsOf({ WHEELCHAIR_SUBSPV_PENDING_STALE_MS: '60000' }), 60_000)
    const summary = waitingSummaryOf(
      [
        { id: 'q-old', state: TASK_STATES.queued, createdAt: age(45 * 60_000) },
        { id: 'q-new', state: TASK_STATES.queued, createdAt: age(5 * 60_000) },
        { id: 'parked', state: TASK_STATES.waiting, createdAt: age(60 * 60_000) },
        { id: 'no-date', state: TASK_STATES.queued },
      ],
      { now: NOW },
    )
    assert.deepEqual(summary.overThreshold, ['q-old'], JSON.stringify(summary))
    assert.equal(summary.oldestId, 'parked', 'the oldest task is reported even when it is legally parked')
    assert.equal(summary.oldestText, '1h 00m')
    assert.equal(summary.ages.find(item => item.id === 'parked').waitingTooLong, false, 'a waiting-slot task has the longer fuse')
    assert.equal(summary.ages.find(item => item.id === 'no-date').waitedMs, null, 'an unknown age is null, not zero')
    assert.equal(waitingHintOf(summary), '1 waiting over 30m')
    assert.equal(waitingHintOf(waitingSummaryOf([{ id: 'parked', state: TASK_STATES.waiting, createdAt: age(6 * 60 * 60_000 + 60_000) }], { now: NOW })), '1 waiting over 6h 00m')

    // The tool reads the real clock (there is no injected `now` in its public signature), so the fixture
    // times are relative to now; the ages below keep a minute of slack.
    const realAge = ms => new Date(Date.now() - ms).toISOString()
    // Real dispatches, not hand-written files: only the queue writer stamps `queued-to-subspv` /
    // `waiting-slot` onto the pending file, and the waiting-slot fuse must come from that state.
    await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(1, 'tools/alpha', { id: 'task-old', createdAt: realAge(45 * 60_000) }) })
    await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(2, 'tools/alpha', { id: 'task-new', createdAt: realAge(5 * 60_000) }) })
    const parkedDispatch = await dispatchSubspvTask({ root: box.root, spvProject: 'tools/alpha', task: makeTask(3, 'tools/alpha', { id: 'task-parked', createdAt: realAge(70 * 60_000) }) })
    assert.equal(parkedDispatch.slot, 'waiting-slot')
    const tool = defineSubspvTools({ root: box.root, project: 'tools/alpha' }).find(item => item.name === 'runtime_status')
    const value = await tool.execute({})
    const queue = value.components.find(component => component.name === 'queue')
    assert.equal(queue.state, 'paused', JSON.stringify(queue))
    assert.match(queue.detail, /3 queued, oldest 1h 1\dm/)
    assert.match(queue.detail, /1 waiting over 30m/, queue.detail)
    assert.equal(value.waiting.overThreshold.length, 1)
    const oldAge = value.waiting.ages.find(item => item.id === 'task-old').waitedMs
    assert.ok(oldAge >= 45 * 60_000 && oldAge < 46 * 60_000, String(oldAge))
    assert.equal(value.waiting.ages.find(item => item.id === 'task-old').waitingTooLong, true)
    assert.equal(value.waiting.ages.find(item => item.id === 'task-parked').waitingTooLong, false)

    assert.equal(value.waiting.waitingTooLong, 1)
    const text = tool.output.render({}, value)[0].text
    assert.match(text, /  task task-old queued 45m \(over threshold\)/, text)
    assert.match(text, /  task task-new queued 5m/, text)
    assert.match(text, /  task task-parked queued 1h 1\dm/, text)
    assert.doesNotMatch(text, /task task-new queued 5m \(over threshold\)/, text)

    // An injected tiny threshold moves BOTH readers at once, because they share the source (and the
    // override) rather than keeping a second copy of the number.
    const savedEnv = process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS
    process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS = '1000'
    try {
      const quick = await tool.execute({})
      // The parked task keeps its 6 h fuse even under the tiny override; the two wakeable ones move.
      assert.equal(quick.waiting.waitingTooLong, 2, JSON.stringify(quick.waiting.overThreshold))
      assert.match(quick.components.find(component => component.name === 'queue').detail, /2 waiting over 1m/)
      assert.match(tool.output.render({}, quick)[0].text, /task task-new queued 5m \(over threshold\)/)
    } finally {
      if (savedEnv === undefined) delete process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS
      else process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS = savedEnv
    }
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testRuntimeStatusRendersTheFallbackClose() {
  const { defineSubspvTools } = await import('../src/subspv/tools.js')
  const box = await sandbox()
  try {
    const tool = defineSubspvTools({ root: box.root, project: 'tools/alpha' }).find(item => item.name === 'runtime_status')
    assert.ok(tool !== undefined, 'runtime_status is mounted')
    const queueLine = async () => {
      const { components } = await tool.execute({})
      const queue = components.find(component => component.name === 'queue')
      assert.ok(queue !== undefined, 'the report carries a queue component')
      return queue.detail
    }

    // (a) 只有兜底收尾，一条真报告都没有。
    await writeNumberedMessage(box.root, 1, {
      kind: 'report',
      id: 'synthetic-1',
      at: '2026-12-08T01:00:00.000Z',
      thread: 'main',
      taskId: 'task-0001',
      body: 'spv: 这一轮结束了，没有收到 report。',
      synthetic: true,
    })
    const fallbackOnly = await queueLine()
    assert.equal(
      fallbackOnly,
      '0 queued, idle, no report yet, last close 2026-12-08T01:00:00.000Z (host fallback, no answer)',
      'a round that ended with the host fallback must say so',
    )

    // (b) 真报告更新：输出与旧版逐字节相同，不出现兜底字样。
    await writeNumberedMessage(box.root, 2, {
      kind: 'report',
      id: 'real-1',
      at: '2026-12-08T02:00:00.000Z',
      thread: 'main',
      taskId: 'task-0001',
      body: '补发：真答复',
    })
    const realLatest = await queueLine()
    assert.equal(realLatest, '0 queued, idle, last report 2026-12-08T02:00:00.000Z', 'the real report stays the headline')
    assert.ok(!realLatest.includes('host fallback'), 'a real report carries no fallback wording')

    // (c) 兜底收尾更晚（真报告更旧）：两者都出现，兜底标成最新的一次收尾。
    await writeNumberedMessage(box.root, 3, {
      kind: 'report',
      id: 'synthetic-2',
      at: '2026-12-08T03:00:00.000Z',
      thread: 'main',
      taskId: 'task-0002',
      body: 'spv: 这一轮结束了，没有收到 report。',
      synthetic: true,
    })
    const fallbackLatest = await queueLine()
    assert.equal(
      fallbackLatest,
      '0 queued, idle, last report 2026-12-08T02:00:00.000Z, last close 2026-12-08T03:00:00.000Z (host fallback, no answer)',
      'a newer fallback close is named after the last real report',
    )

    // 什么都不曾发生：与旧版一致。
    const empty = await sandbox()
    try {
      const bare = defineSubspvTools({ root: empty.root, project: 'tools/alpha' }).find(item => item.name === 'runtime_status')
      const detail = (await bare.execute({})).components.find(component => component.name === 'queue').detail
      assert.equal(detail, '0 queued, idle, last report never', 'the empty queue keeps the old wording')
    } finally {
      await rm(empty.base, { recursive: true, force: true })
    }
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------- subspv tools plugin

async function testSubspvToolsMountsEightTools() {
  const { queueRootOf, apply } = await import('../src/spv/subspv-tools.js')
  const box = await sandbox()
  try {
    const root = queueRootOf({ stateDir: box.state })
    assert.equal(root, join(box.state, 'subspv'))
    assert.throws(() => queueRootOf({}), /subspv-tools needs the subspv state dir/)
    const registered = []
    apply({ tools: { register: tool => registered.push(tool) } }, { stateDir: box.state })
    assert.deepEqual(registered.map(tool => tool.name).sort(), ['dispatch_worker', 'message_spv', 'message_worker', 'runtime_status', 'stop_ticket', 'wca_box_add', 'wca_box_list', 'wca_box_resolve'])
    // dsh's registry rejects a tool without an output descriptor; the plugin must supply one.
    for (const tool of registered) {
      assert.equal(typeof tool.output?.render, 'function', `${tool.name} declares output.render`)
      assert.equal(tool.output.schema.type, 'object')
    }
    assert.throws(() => apply({ tools: { register() {} } }, {}), /needs stateDir/)

    // With the host's ctx.effect, the deferred stop-command deliverer is mounted on the plugin fiber
    // and its stop function is returned.
    const effects = []
    const stops = []
    apply({
      tools: { register: () => {} },
      effect: (fn, name) => {
        effects.push(name)
        stops.push(fn())
      },
    }, { stateDir: box.state, stopDeliverIntervalMs: 60_000 })
    assert.ok(effects.includes('subspv stop-command deliverer'), 'the stop-command deliverer is mounted on the plugin fiber')
    for (const stop of stops) if (typeof stop === 'function') stop()

    // Without ctx.effect the same apply still starts the deliverer (no throw, no silent expiry).
    assert.doesNotThrow(
      () => apply({ tools: { register: () => {} } }, { stateDir: box.state, stopDeliverIntervalMs: 60_000 }),
      'a host without ctx.effect still gets the stop-command deliverer',
    )

    // Every new tool must also run, not just appear in the table. `dispatch_worker` uses the same
    // task/file path as the SPV side, so the seam returns the record without spawning anything.
    const { defineSubspvTools } = await import('../src/subspv/tools.js')
    const seenParents = []
    const tools = defineSubspvTools({
      root,
      project: 'tools/demo',
      config: {
        currentTaskId: () => 'task-parent',
        dispatchTask: async args => {
          seenParents.push(args.parentId)
          return { id: 'worker-1', thread: args.thread ?? 'main', project: args.project, task: args.task }
        },
      },
    })
    const byName = name => tools.find(tool => tool.name === name)
    const question = await byName('message_spv').execute({ kind: 'question', body: 'Which branch?', questionTimeoutMs: 60000 })
    assert.equal(question.kind, 'question')
    const status = await byName('runtime_status').execute({})
    assert.equal(status.host.project, 'tools/demo')
    assert.equal(typeof status.busy, 'boolean')
    const dispatched = await byName('dispatch_worker').execute({ task: 'change the title' })
    assert.equal(dispatched.project, 'tools/demo')
    assert.equal(dispatched.thread, 'main')
    assert.equal(dispatched.task, 'change the title')
    assert.equal(seenParents[0], 'task-parent', 'dispatch_worker records the subspv task it ran under as parent_id')
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}
