/**
 * 等待审查不许静默：一个 **running** 的 assignment 报了 `ready`，web UI 显示 "awaiting review"，但工单还没结束——
 * 现有四条通道都不覆盖这个状态（`ends.js` 只认 `ended`，`silent.js`/`idle.js` 只认 `waiting`，`failures.js`
 * 只认 failed），SPV 收不到通知，事故见 `#179`。这里补一条「审查该做了（review is due）」的通知。
 *
 * 与 `ends.js` / `silent.js` / `idle.js` 的分工（判据互不相交）：
 *
 *   - `ends.js` 拥有 `assignment.state === 'ended'` 的 assignment（包括 ended 且 report 为 ready 的）；
 *   - `silent.js` / `idle.js` 拥有 running + waiting；
 *   - `failures.js` 拥有 failed / 中断 / 400 请求被拒；
 *   - 这里只拥有一条窄状态：工单未结束、无 delivery/attention、**最新** assignment 仍 `running` 且
 *     `report.state === 'ready'`。只看最新 assignment：UI 的 `ticketStage` 也只看最新一条；旧 assignment
 *     的 ready 已经由后面那条 assignment 的进展覆盖（或结束归 ends.js）。
 *
 * 契约：一次 ready（同一 ticket+assignment+report.at）一封信，恰好一次。
 *
 *   1. `report.at` 之后已有回信（`records/spv-replies.json`）就不发——worker 其实说过话；
 *   2. 投递是普通的 `kind: reply`：SPV 派写进 outbox（注入器照常注入会话），subspv 派写进 subspv 队列
 *      `inbox/` 的数字文件（`subspv-consumer` 交给 subspv 会话）。不写 `wca-box`：一次干净的 ready 不是
 *      anomaly（与 `ends.js` 相同），只有失败/中断才是；
 *   3. 幂等：游标 `<数据根>/records/ready-notices.json` 的 `handled[ticketId:assignmentId:reportAt]`
 *      + 确定性消息 id `ready-<ticket>-<assignment>-<sha256(report.at)[0..8]>`（`alreadyDelivered()` 查派单方
 *      目录）。带 `report.at` 摘要而不是只用 ticket+assignment：同一 assignment 被 blocked 后再 ready 的
 *      新报告也要有自己的通知；
 *   4. **ready 通知不是 worker 回信**：id 前缀 `ready-` 由 Rust 注入器（`record_reply`/`seed_replies`）与 JS
 *      `replies.js` 的 `READY_NOTICE_PREFIX` 共同声明，绝不写进 `spv-replies.json`。否则它会反过来压住
 *      `ends.js`/`silent.js` 的回信判据（`replyReached`）；
 *   5. 首轮只播种（没有 `seededAt` 时把当前可见的 ready 记成 handled、不投递）；open 列表不完整
 *      （`openComplete === false`）时不播种，等下一轮完整列表再播，避免升级把历史工单补出来。
 *
 * 归档边界：本通道只看仍然 open 的工单（「还在等待审查」）。工单若在首次 ready 扫描前就 ended/归档，
 * 由 `ends.js` 的结束通知（`ended without a reply from the worker (report: ready)`）告知派单方，这里不补发。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { dirsOf, subspvQueueOp, writeMessage } from '../../shared/queue.js'
import { ticketDirectory } from '../../shared/tickets.js'
import { READY_NOTICE_PREFIX, readReplies, replyReached } from '../replies.js'
import { alreadyDelivered } from './ends.js'
import { queueKind, safeSummary } from './failures.js'

/** 等待审查通知的游标；与失败/结束/空回复/挂起四种事件的键空间分开。 */
export const READY_CURSOR = 'ready-notices.json'
/** 合成等待审查通知的 id 前缀；第二道幂等按这个 id 在派单方目录里找，且绝不会被记成 worker 回信。 */
export const READY_ID_PREFIX = READY_NOTICE_PREFIX
/** 等待审查通知的 `source` 标记（subspv 通道写作 `ready-review:subspv`）。 */
export const READY_SOURCE = 'ready-review'
/** 线程兜底；工单自己的 thread 已由 `threadOf()` 规整过。 */
const DEFAULT_THREAD = 'main'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** `report.at` 规整成 ISO（同一条报告无论格式都得到同一个键和 id）；解析不了返回空串。 */
function isoOf(value) {
  const raw = text(value)
  if (raw === '') return ''
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : ''
}

/** 线程名：沿用 `failuresOf()` 的规整规则（`spv:` 前缀只取后半段，不合法退回 main）。 */
function threadOf(scope, ticket) {
  const raw = text(scope?.thread) || text(ticket?.threads?.[0]?.key)
  if (raw === '') return DEFAULT_THREAD
  const tail = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(tail) ? tail : DEFAULT_THREAD
}

function noticeTitle(ticketTitle, assignmentId) {
  return `worker 等待审查：${ticketTitle} (${assignmentId.slice(0, 8)})`
}

function noticeDetail(notice) {
  return [
    `ticketId: ${notice.ticketId}`,
    `assignmentId: ${notice.assignmentId}`,
    `report: ready @ ${notice.reportAt}`,
    `summary: ${notice.summary === '' ? '(空)' : notice.summary}`,
    'worker 报了 ready，工单仍未结束——审查该做了（review is due）。',
    `dispatcher: ${notice.dispatcher}`,
  ].join('\n')
}

function noticeText(notice) {
  const summary = notice.summary === '' ? '（空）' : notice.summary
  return [
    `ticket ${notice.ticketId.slice(0, 8)} on thread "${notice.thread}"：工单 ${notice.ticketTitle}（${notice.ticketId}）的 ` +
      `assignment ${notice.assignmentId} 报了 ready（${notice.reportAt}），工单仍未结束——审查该做了（review is due）。`,
    `摘要：${summary}`,
    `来源：${notice.dispatcher}`,
  ].join('\n')
}

/**
 * 一张工单里所有「latest assignment 仍 running + report ready + 未投递/未关注」的 assignment。纯函数，测试直接写。
 *
 * `replies` 是 `readReplies()` 的记录：report.at 之后已有回信的不发。按 UI `ticketStage` 的优先级跳过：
 * 工单 ended、needs-person delivery、answer attention 不归这里（那些有自己的通道）。
 */
export function readyNoticesOf(ticket, { replies, spvQueueDir, subspvQueueDir, log = () => {} } = {}) {
  const ticketId = text(ticket?.id)
  if (ticketId === '') return []
  if (text(ticket?.state) === 'ended') return []
  if (ticket?.ended !== undefined && ticket?.ended !== null) return []
  if (ticket?.delivery !== undefined && ticket?.delivery !== null) return []
  if (ticket?.attention !== undefined && ticket?.attention !== null) return []
  const assignment = Array.isArray(ticket?.assignments) ? ticket.assignments.at(-1) : undefined
  const assignmentId = text(assignment?.id)
  if (assignmentId === '') return []
  if (text(assignment?.state) !== 'running') return []
  const report = assignment?.report
  if (report === null || typeof report !== 'object') return []
  if (text(report.state) !== 'ready') return []
  const reportAt = isoOf(report.at)
  if (reportAt === '') return []
  if (replyReached(replies, { ticketId, startedAt: reportAt })) {
    log(`ready notice: ${ticketId}/${assignmentId}: already replied after ${reportAt}; not notified`)
    return []
  }
  const scope = ticket?.mandate?.basis?.scope ?? {}
  const ticketTitle = text(ticket?.title) || ticketId
  const project = text(scope.project) || ticketDirectory(ticket)
  const thread = threadOf(scope, ticket)
  const dispatcher = queueKind({ scope, spvQueueDir, subspvQueueDir })
  const summary = safeSummary(typeof report.summary === 'string' ? report.summary : '', { lines: 3 })
  const digest = createHash('sha256').update(reportAt).digest('hex').slice(0, 8)
  const notice = {
    key: readyNoticeKey(ticketId, assignmentId, reportAt),
    id: readyNoticeId(ticketId, assignmentId, reportAt),
    ticketId,
    ticketTitle,
    assignmentId,
    thread,
    project,
    dispatcher,
    queueId: text(scope.queueId),
    reportAt,
    summary,
  }
  notice.title = noticeTitle(ticketTitle, assignmentId)
  notice.detail = noticeDetail(notice)
  notice.text = noticeText(notice)
  return [notice]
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
  log(`warning: ${path} is not a ready-notice cursor; treating it as empty (a ready report may be notified twice)`)
  return emptyCursor()
}

async function writeCursor(path, { handled, seededAt }) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify({ version: 1, seededAt, handled }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, path)
}

/**
 * 把一条等待审查通知写成普通的结果信。SPV 派：写进 SPV 队列 outbox，注入器下一轮当作 `reply` 注入会话；
 * subspv 派：写进 subspv 队列 `inbox/`（数字文件名，`subspv-consumer` 交给会话）。
 */
export async function deliverReadyNotice(notice, { spvQueueDir, subspvQueueDir, now = new Date().toISOString(), log = () => {} } = {}) {
  if (notice.dispatcher === 'subspv') {
    if (text(subspvQueueDir) === '') throw new Error('no subspv queue directory for a subspv-dispatched ready report')
    const layout = dirsOf(subspvQueueDir)
    await subspvQueueOp({ op: 'ensure-subspv-dirs', dirs: layout })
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
        reportAt: notice.reportAt,
        source: `${READY_SOURCE}:subspv`,
        dispatcher: 'subspv',
      },
    })
    log(`ready notice: ${notice.ticketId}/${notice.assignmentId}: wrote subspv inbox ${file}`)
    return { channel: 'subspv', file: join(layout.inbox, file) }
  }
  if (text(spvQueueDir) === '') throw new Error('no spv queue directory for an spv-dispatched ready report')
  await writeMessage(dirsOf(spvQueueDir), {
    id: notice.id,
    source: 'spv',
    thread: notice.thread,
    kind: 'reply',
    text: notice.text,
    at: now,
    address: { thread: notice.thread },
    ticketId: notice.ticketId,
    assignmentId: notice.assignmentId,
    reportAt: notice.reportAt,
  })
  log(`ready notice: ${notice.ticketId}/${notice.assignmentId}: injected to spv (${notice.thread})`)
  return { channel: 'spv', id: notice.id }
}

/**
 * 一轮等待审查扫描。返回 `{notified, duplicates, failed, seeded}`。
 *
 * `tickets` 是 `collectOpenTickets()` 的全量 open 列表（只有 open 工单才有「等待审查」语义；ended 的 ready
 * 归 `ends.js`）。`replies` 可由调用方传入（同一轮已读过记录）；不传就自己读。`openComplete === false`
 * （全量列表不完整）时首轮不播种，等下一轮完整列表再播。
 */
export async function recordReadyNotices({
  tickets = [],
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  replies,
  openComplete = true,
  log = () => {},
  now = new Date().toISOString(),
} = {}) {
  const counts = { notified: 0, duplicates: 0, failed: 0, seeded: 0 }
  if (typeof dataRoot !== 'string' || dataRoot === '' || typeof spvQueueDir !== 'string' || spvQueueDir === '') {
    return counts
  }
  const cursorPath = join(dataRoot, 'records', READY_CURSOR)
  const cursor = await readCursor(cursorPath, log)
  const handled = cursor.handled
  const record = replies ?? (await readReplies(dataRoot, log))
  const notices = tickets.flatMap(ticket => readyNoticesOf(ticket, {
    replies: record,
    spvQueueDir,
    subspvQueueDir,
    log,
  }))
  // 首轮只播种：升级不该给功能上线前就已经在等审查的工单补信。列表不完整时不播种（同 idle.js）。
  if (text(cursor.seededAt) === '') {
    if (openComplete === false) {
      log('ready scan: first run saw an incomplete open-ticket list; seeding deferred to the next complete poll')
      return counts
    }
    for (const notice of notices) {
      if (handled[notice.key] !== undefined) continue
      handled[notice.key] = {
        at: now,
        ticket: notice.ticketId,
        assignment: notice.assignmentId,
        reportAt: notice.reportAt,
        dispatcher: notice.dispatcher,
        seeded: true,
      }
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
      handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, reportAt: notice.reportAt, dispatcher: notice.dispatcher }
      dirty = true
      counts.duplicates += 1
      continue
    }
    try {
      await deliverReadyNotice(notice, { spvQueueDir, subspvQueueDir, now, log })
      handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, reportAt: notice.reportAt, dispatcher: notice.dispatcher }
      dirty = true
      counts.notified += 1
    } catch (error) {
      // 投递失败不记：下一轮重试。确定性 id 让重试只覆盖同一个文件，不会出现第二封。
      counts.failed += 1
      log(`warning: ready notice: ${notice.key}: could not deliver to ${notice.dispatcher}: ${error.message}; retried next poll`)
    }
  }
  if (dirty) await writeCursor(cursorPath, { handled, seededAt: cursor.seededAt })
  return counts
}

/** 测试缝：游标键（带 report.at，同一 assignment 的新 ready 报告有新键）。 */
export function readyNoticeKey(ticketId, assignmentId, reportAt) {
  const at = isoOf(reportAt) || text(reportAt)
  return `${text(ticketId)}:${text(assignmentId)}:${at}`
}

/** 测试缝：确定性消息 id。摘要取 `report.at` 的 sha256 前 8 位，同报告重试命中、新报告不撞旧文件。 */
export function readyNoticeId(ticketId, assignmentId, reportAt) {
  const at = isoOf(reportAt) || text(reportAt)
  const digest = createHash('sha256').update(at).digest('hex').slice(0, 8)
  return `${READY_ID_PREFIX}${text(ticketId)}-${text(assignmentId)}-${digest}`
}

/** 读取等待审查游标（只读）；不存在按空处理。 */
export async function readReadyCursor(dataRoot, log = () => {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return emptyCursor()
  return readCursor(join(dataRoot, 'records', READY_CURSOR), log)
}
