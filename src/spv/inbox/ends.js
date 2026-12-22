/**
 * 结束不许静默：每一次**结束的** assignment 都要通知派它的人，恰好一次（`#113`）。
 *
 * 失败的结束已经由 `#107`（`failures.js`）处理：failed report 与「无 report 的中断」先入 `wca-box`
 * 的 anomaly，再投递派单方。但一个干净的 `ready` / `dropped` / `blocked` report 也会结束 assignment：
 * worker 写了证据、没写回信，SPV 就以为这活没有下文。之前只有「worker 自己记得 reply」才会有一条
 * `kind: reply`；这条路径补上剩下的。
 *
 * 契约（一句话，别让它退回）：**每一次结束的 assignment 通知它的派单方，恰好一次。**
 *
 *   1. worker 自己回过信 → 那条回信就是通知，这里什么都不写（不重复）；
 *   2. 没回过信 → 系统替它写一条普通的 `kind: reply` 结果信，读起来像一次正常的结束，而不是新分类；
 *      SPV 派的写进 SPV 队列 outbox（注入器照常注入会话），subspv 派的写进 subspv 队列的
 *      `inbox/`（`spv_subspv_message` 的同一个文件/目录，`subspv-consumer` 交给 subspv 会话）；
 *   3. `failed` 与「无 report 的中断」走 `#107`，这里不重复（一条事件一封信）；
 *   4. 幂等键 `ticketId + assignmentId`：`records/end-notices.json` 游标 + 确定性消息 id
 *      `end-<ticketId>-<assignmentId>` 的第二道检索（游标丢失/半写也不会发第二封）。
 *
 * 不写 `wca-box`：anomaly 只收意外中断和失败（「小事不要入」），一次干净的结束不是异常。第二道检索因此
 * 查派单方的消息目录，而不是信箱条目。
 *
 * 首次升级：第一次扫描（游标文件里还没有 `seededAt`）只把此刻看得见的结束记成 handled，不投递；从下一次
 * 扫描起，新出现的结束才通知。可选的 `endsSince`（安装时刻）是同一道门槛的显式形式。这保证升级不会给历史
 * 工单补信。回信的种子由注入器从 `outbox/read/` 建立（`src/spv/replies.js`），所以「以前回过信」的工单
 * 不会被当成「从未回过」。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { dirsOf, subspvQueueOp, writeMessage } from '../../shared/queue.js'
import { readSpvMessages } from '../../shared/subspv/messages.js'
import { ticketDirectory } from '../../shared/tickets.js'
import { END_NOTICE_PREFIX, readReplies, replyReached } from '../replies.js'
import { queueKind, safeSummary } from './failures.js'

/** 结束通知的游标；与失败通知的游标分开，两种事件各自的 `handled` 键空间互不干扰。 */
export const END_CURSOR = 'end-notices.json'
/** 合成结束通知的线程兜底；工单自己的 thread 已经由 `inboxThread()` 规整过。 */
const DEFAULT_THREAD = 'main'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** assignment 的结束时刻：`endedAt` 优先，其次 report 的时间，最后工单自己的 ended.at。 */
function endedAtOf(assignment, ticket) {
  for (const value of [assignment?.endedAt, assignment?.report?.at, ticket?.ended?.at]) {
    const at = text(value)
    if (Number.isFinite(Date.parse(at))) return new Date(at).toISOString()
  }
  return ''
}

/** 线程名：沿用 `failuresOf()` 的规整规则（`spv:` 前缀只取后半段，不合法退回 main）。 */
function threadOf(scope, ticket) {
  const raw = text(scope?.thread) || text(ticket?.threads?.[0]?.key)
  if (raw === '') return DEFAULT_THREAD
  const tail = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(tail) ? tail : DEFAULT_THREAD
}

/** 一条 assignment 的结果种类；没有 report 时返回空串。 */
function stateOf(report) {
  return report !== null && typeof report === 'object' ? text(report.state) : ''
}

/**
 * 一张工单里所有「结束了、但没有 worker 回信、也不该由 `#107` 负责」的 assignment。
 *
 * `replies` 是 `readReplies()` 的记录，`endsSince` 是安装时刻（更早结束的历史不补发）。纯函数，测试直接
 * 对着它写；派单方由 `queueKind()` 判定（`#107` 的同一套规则），返回的 notice 带 `dispatcher` 与 thread。
 */
export function endNoticesOf(ticket, { replies, spvQueueDir, subspvQueueDir, endsSince = '', log = () => {} } = {}) {
  const ticketId = text(ticket?.id)
  if (ticketId === '') return []
  const scope = ticket?.mandate?.basis?.scope ?? {}
  const ticketTitle = text(ticket?.title) || ticketId
  const project = text(scope.project) || ticketDirectory(ticket)
  const thread = threadOf(scope, ticket)
  const dispatcher = queueKind({ scope, spvQueueDir, subspvQueueDir })
  const since = text(endsSince)
  const notices = []
  for (const assignment of Array.isArray(ticket?.assignments) ? ticket.assignments : []) {
    const assignmentId = text(assignment?.id)
    if (assignmentId === '') continue
    if (text(assignment?.state) !== 'ended') continue
    const report = assignment?.report
    const state = stateOf(report)
    const endedReason = text(assignment?.endedReason)
    if (report === undefined || report === null) {
      // 无 report 的结束：中断由 #107 认领；空 endedReason 是历史残留，`failuresOf()` 已经打过 warning。
      if (endedReason !== '') continue
      continue
    }
    if (state === 'failed') continue
    const endedAt = endedAtOf(assignment, ticket)
    if (since !== '' && Number.isFinite(Date.parse(since)) && endedAt !== '' && Date.parse(endedAt) < Date.parse(since)) {
      log(`end notice: ${ticketId}/${assignmentId} ended before ${since}; not notified (upgrade seeding)`)
      continue
    }
    if (replyReached(replies, { ticketId, startedAt: assignment?.startedAt })) continue
    const summary = safeSummary(report?.summary, { lines: 2 })
    const kind = state === '' ? 'no report state' : state
    const first = `ticket ${ticketId.slice(0, 8)} on thread "${thread}" ended without a reply from the worker` +
      ` (report: ${kind})` + (summary === '' ? '' : ` — ${summary}`)
    notices.push({
      key: `${ticketId}:${assignmentId}`,
      id: `${END_NOTICE_PREFIX}${ticketId}-${assignmentId}`,
      ticketId,
      ticketTitle,
      assignmentId,
      thread,
      project,
      dispatcher,
      queueId: text(scope.queueId),
      reportState: kind,
      endedAt,
      summary,
      text: first,
    })
  }
  return notices
}

function emptyCursor() {
  return { handled: {}, seededAt: '' }
}

async function readCursor(path, log) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return emptyCursor()
    throw error
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && parsed.handled !== null && typeof parsed.handled === 'object') {
      return { handled: parsed.handled, seededAt: text(parsed.seededAt) }
    }
  } catch {
    // 落到下面的告警。
  }
  log(`warning: ${path} is not an end-notice cursor; treating it as empty (an end may be notified twice)`)
  return emptyCursor()
}

async function writeCursor(path, { handled, seededAt }) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify({ version: 1, seededAt, handled }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, path)
}

async function fileExists(file) {
  try {
    await readFile(file, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 第二道幂等：确定性消息 id 已经出现在派单方的目录里（合成结束通知的 `end-…` 文件），就不再写第二封。
 *
 * 只在派单方通道查：SPV 看 `outbox/` 与 `outbox/read/`，subspv 看 `inbox/`。合成通知的文件名就是 id，
 * 所以这一步不依赖任何信箱条目。
 */
export async function alreadyDelivered(notice, { spvQueueDir, subspvQueueDir } = {}) {
  if (notice.dispatcher === 'subspv') {
    if (text(subspvQueueDir) === '') return false
    // subspv 的 `inbox/` 是数字文件名的队列（`write-numbered` 保序），所以按消息 id 找，而不是按文件名。
    // 只按 id：合成通知的 id 已经带语义（`end-` / `ready-` / `silent-`），按 assignmentId 会把同一
    // assignment 别的通道的通知（例如先到的 ready 通知）误当成这封结束信已经投过。
    const messages = await readSpvMessages(subspvQueueDir).catch(() => [])
    return messages.some(message => message.id === notice.id)
  }
  if (text(spvQueueDir) === '') return false
  const layout = dirsOf(spvQueueDir)
  for (const file of [join(layout.outbox, `${notice.id}.json`), join(layout.read, `${notice.id}.json`)]) {
    if (await fileExists(file)) return true
  }
  return false
}

/**
 * 把一条结束通知写成普通的结果信。SPV 派：写进 SPV 队列 outbox，注入器下一轮把它当作 `reply` 注入会话，
 * `ticketId` 字段让它和别的结果一样带上工单号；subspv 派：写进 subspv 队列 `inbox/`（`spv_subspv_message`
 * 的同一通道），`subspv-consumer` 负责交给会话。
 */
export async function deliverEndNotice(notice, { spvQueueDir, subspvQueueDir, now = new Date().toISOString(), log = () => {} } = {}) {
  if (notice.dispatcher === 'subspv') {
    if (text(subspvQueueDir) === '') throw new Error('no subspv queue directory for a subspv-dispatched end')
    const layout = dirsOf(subspvQueueDir)
    await subspvQueueOp({ op: 'ensure-subspv-dirs', dirs: layout })
    // 与 `writeSpvMessage()` 同一个通道、同一种数字文件名（保序，`readSpvMessages()` 读得到）；id 固定，
    // 第二道幂等按消息 id 找（见 `alreadyDelivered()`）。
    const file = await subspvQueueOp({
      op: 'write-numbered',
      dir: layout.inbox,
      message: {
        id: notice.id,
        at: now,
        thread: notice.thread,
        body: notice.text,
        ticketId: notice.ticketId,
        assignmentId: notice.assignmentId,
        source: 'end-notice',
      },
    })
    log(`end notice: ${notice.ticketId}/${notice.assignmentId}: wrote subspv inbox ${file}`)
    return { channel: 'subspv', file: join(layout.inbox, file) }
  }
  if (text(spvQueueDir) === '') throw new Error('no spv queue directory for an spv-dispatched end')
  await writeMessage(dirsOf(spvQueueDir), {
    id: notice.id,
    source: 'spv',
    thread: notice.thread,
    kind: 'reply',
    text: notice.text,
    at: now,
    address: { thread: notice.thread },
    ticketId: notice.ticketId,
  })
  log(`end notice: ${notice.ticketId}/${notice.assignmentId}: injected to spv (${notice.thread})`)
  return { channel: 'spv', id: notice.id }
}

/**
 * 一轮结束扫描。返回 `{notified, duplicates, failed}`；`spvQueueDir` 是本部署的队列（SPV 派的通知写这里），
 * `subspvQueueDir` 是本部署的 subspv 队列（subspv 派的通知写这里），`endsSince` 来自游标（安装时刻）。
 *
 * `replies` 可由调用方传入（同一轮已经读过记录）；不传就自己读。`tickets` 是 `failedTickets()` 已经取回的
 * 详情，失败扫描与结束扫描共用一份，不多打请求。
 */
export async function recordEndNotices({
  tickets = [],
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  endsSince,
  replies,
  log = () => {},
  now = new Date().toISOString(),
} = {}) {
  const counts = { notified: 0, duplicates: 0, failed: 0, seeded: 0 }
  if (typeof dataRoot !== 'string' || dataRoot === '' || typeof spvQueueDir !== 'string' || spvQueueDir === '') {
    return counts
  }
  const cursorPath = join(dataRoot, 'records', END_CURSOR)
  const cursor = await readCursor(cursorPath, log)
  const handled = cursor.handled
  const record = replies ?? (await readReplies(dataRoot, log))
  const notices = tickets.flatMap(ticket => endNoticesOf(ticket, {
    replies: record,
    spvQueueDir,
    subspvQueueDir,
    endsSince: text(endsSince),
    log,
  }))
  // 首次接线（游标还不存在）：把此刻看得见的已结束 assignment 直接记成 handled，**不**投递。升级不该给
  // 历史工单补信——那些结束在功能存在之前就已经发生了，补发只是噪音。从下一次扫描起，新出现的结束才
  // 通知。这也是「第一轮只播种」在数据上的实现：没有 `seededAt` 的游标就是「还没播种」。
  if (text(cursor.seededAt) === '') {
    for (const notice of notices) {
      if (handled[notice.key] !== undefined) continue
      handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, dispatcher: notice.dispatcher, seeded: true }
      counts.seeded += 1
    }
    cursor.seededAt = now
    await writeCursor(cursorPath, { handled, seededAt: cursor.seededAt })
    return counts
  }
  let dirty = false
  for (const notice of notices) {
    if (handled[notice.key] !== undefined) {
      counts.duplicates += 1
      continue
    }
    if (await alreadyDelivered(notice, { spvQueueDir, subspvQueueDir })) {
      handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, dispatcher: notice.dispatcher }
      dirty = true
      counts.duplicates += 1
      continue
    }
    try {
      await deliverEndNotice(notice, { spvQueueDir, subspvQueueDir, now, log })
      handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, dispatcher: notice.dispatcher }
      dirty = true
      counts.notified += 1
    } catch (error) {
      // 投递失败不记：下一轮重试。确定性 id 让重试只覆盖同一个文件，不会出现第二封。
      counts.failed += 1
      log(`warning: end notice: ${notice.key}: could not deliver to ${notice.dispatcher}: ${error.message}; retried next poll`)
    }
  }
  if (dirty) await writeCursor(cursorPath, { handled, seededAt: cursor.seededAt })
  return counts
}

/** 测试缝：游标是否已经记过一条结束（不读文件时给集成测试用）。 */
export function endNoticeKey(ticketId, assignmentId) {
  return `${text(ticketId)}:${text(assignmentId)}`
}

/** 读取结束游标（只读）；不存在按空处理。 */
export async function readEndCursor(dataRoot, log = () => {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return emptyCursor()
  return readCursor(join(dataRoot, 'records', END_CURSOR), log)
}
