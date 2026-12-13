/**
 * waiting 不许静默：一个 **running** 的 assignment 报了 `waiting`，摘要却是空的（或恰好是
 * "No response requested."），而且工单上没有任何产出（没有分支/PR、没有问人），就要像失败一样通知派单方。
 *
 * 为什么单开一类而不是放宽 `ends.js`：`ends.js` 的契约是「每一次**结束的** assignment 通知派单方」，
 * 这里的 assignment 根本没结束（`state === 'running'`），把它塞进结束通道会让「结束」这个词失真，也会让
 * 两套游标/幂等键纠缠。所以：新模块、新游标 `records/silent-notices.json`、新 id 前缀 `silent-`。
 *
 * 契约：同一 assignment 一条 anomaly + 一封信，恰好一次。
 *
 *   1. 判据只看 running（ended 归 `ends.js`，failed 归 `#107`）；`report.state` 必须是 `waiting`；
 *   2. 摘要「空」或恰好匹配 `no response requested`（忽略大小写/首尾空白/结尾句点），且
 *      **不是实质问题**——带 `?`/`？` 或长于 120 字的摘要算实质内容，不进这里（问句会走原有的
 *      `ticket.attention` 路径，不碰）；
 *   3. 没有产出：`ticket.attention` 不存在，`ticket.follows` 为空；
 *   4. 已经有回信（`records/spv-replies.json` 里 at >= report.at）就不发——worker 其实说过话；
 *   5. 先 `addEntry(KIND_ANOMALY)`，再投递一条普通 `kind: reply`；SPV 派走 outbox，subspv 派写
 *      subspv `inbox/`（数字文件名，编号靠 `write-numbered`）；
 *   6. 幂等：#116 的两道——游标 `handled[ticketId:assignmentId]` + 确定性 id
 *      `silent-<ticketId>-<assignmentId>` 在派单方目录里的第二道检索（复用 `ends.js` 的
 *      `alreadyDelivered()`）。异常条目自己也按 `ticket` + `assignment` + `source` 去重，投递失败
 *      重试时不会长第二条 anomaly。
 *
 * 首轮只播种（与 #116 相同）：游标里还没有 `seededAt` 时，把此刻看得见的 waiting 记成 handled、不投递；
 * 升级不给历史工单补信。从下一次扫描起才真的通知。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { addEntry, KIND_ANOMALY, searchEntries } from '../../shared/box.js'
import { dirsOf, subspvQueueOp, writeMessage } from '../../shared/queue.js'
import { readSpvMessages } from '../../shared/subspv/messages.js'
import { ticketDirectory } from '../../shared/tickets.js'
import { replyReached } from '../replies.js'
import { alreadyDelivered } from './ends.js'
import { queueKind, safeSummary } from './failures.js'

/** waiting 通知的游标；与失败、结束两种事件的键空间分开。 */
export const SILENT_CURSOR = 'silent-notices.json'
/** 合成通知的 id 前缀；第二道幂等按这个 id 在派单方目录里找。 */
export const SILENT_ID_PREFIX = 'silent-'
/** 空回复 anomaly 的 `source`，也是条目去重的标记。 */
export const SILENT_SOURCE = 'silent-waiting'
/** 摘要超过这个长度就算「实质内容」，不进空回复通道。 */
export const SUBSTANTIVE_SUMMARY_CHARS = 120
/** 线程兜底：工单自己的 thread 已由 `threadOf()` 规整过。 */
const DEFAULT_THREAD = 'main'
/** 恰好是「没要求回复」的摘要；空串由调用方单独判。 */
const NO_RESPONSE = /^\s*no response requested\s*\.?\s*$/i
/** 问句标记：带问号说明 worker 在问人，走 `ticket.attention`，不是空回复。 */
const QUESTION = /[?？]/

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 线程名：沿用 `failuresOf()` 的规整规则（`spv:` 前缀只取后半段，不合法退回 main）。 */
function threadOf(scope, ticket) {
  const raw = text(scope?.thread) || text(ticket?.threads?.[0]?.key)
  if (raw === '') return DEFAULT_THREAD
  const tail = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(tail) ? tail : DEFAULT_THREAD
}

/**
 * 摘要是否「什么都没说」：空字符串，或恰好是 `No response requested.`。
 * 带问号、或长于 120 字符的一律算实质内容（问句有 attention 路径，长摘要通常有信息）。
 */
export function isSilentSummary(summary) {
  const value = text(summary)
  if (value === '') return true
  if (value.length > SUBSTANTIVE_SUMMARY_CHARS) return false
  if (QUESTION.test(value)) return false
  return NO_RESPONSE.test(value)
}

/** 工单有没有产出/提问：attention 存在，或 follows 非空，都说明 worker 不是「空回复」。 */
function hasOutput(ticket) {
  const attention = ticket?.attention
  if (attention !== undefined && attention !== null) return true
  const follows = ticket?.follows
  if (Array.isArray(follows)) return follows.length > 0
  return follows !== undefined && follows !== null
}

function noticeTitle(ticketTitle, assignmentId) {
  return `worker 空回复：${ticketTitle} (${assignmentId.slice(0, 8)})`
}

function noticeDetail(notice) {
  return [
    `ticketId: ${notice.ticketId}`,
    `assignmentId: ${notice.assignmentId}`,
    `report: waiting @ ${notice.reportedAt || '?'}`,
    `summary: ${notice.summary === '' ? '(空)' : notice.summary}`,
    'worker 没有交付任何东西（没有分支、没有 PR、没有询问）',
    `dispatcher: ${notice.dispatcher}`,
  ].join('\n')
}

function noticeText(notice) {
  const summary = notice.summary === '' ? '（空）' : notice.summary
  return (
    `ticket ${notice.ticketId.slice(0, 8)} on thread "${notice.thread}"：worker 报了 waiting，` +
    `摘要 ${summary}，但没有交付任何东西——worker 没有交付任何东西（没有分支、没有 PR、没有询问）。` +
    `\n来源：${notice.dispatcher}`
  )
}

/**
 * 一张工单里所有「running + waiting + 空摘要 + 无产出」的 assignment。纯函数，测试直接写。
 *
 * `replies` 是 `readReplies()` 的记录：report.at 之后已经有回信的，不发（worker 其实说了话）。
 * 派单方由 `queueKind()` 判定（与 `#107` 同一套规则），notice 带 `dispatcher` 与 thread。
 */
export function silentNoticesOf(ticket, { replies, spvQueueDir, subspvQueueDir, log = () => {} } = {}) {
  const ticketId = text(ticket?.id)
  if (ticketId === '') return []
  if (hasOutput(ticket)) return []
  const scope = ticket?.mandate?.basis?.scope ?? {}
  const ticketTitle = text(ticket?.title) || ticketId
  const project = text(scope.project) || ticketDirectory(ticket)
  const thread = threadOf(scope, ticket)
  const dispatcher = queueKind({ scope, spvQueueDir, subspvQueueDir })
  const notices = []
  for (const assignment of Array.isArray(ticket?.assignments) ? ticket.assignments : []) {
    const assignmentId = text(assignment?.id)
    if (assignmentId === '') continue
    if (text(assignment?.state) !== 'running') continue
    const report = assignment?.report
    if (report === null || typeof report !== 'object') continue
    if (text(report.state) !== 'waiting') continue
    const rawSummary = typeof report.summary === 'string' ? report.summary : ''
    if (!isSilentSummary(rawSummary)) continue
    const reportedAt = text(report.at)
    if (replyReached(replies, { ticketId, startedAt: reportedAt })) {
      log(`silent notice: ${ticketId}/${assignmentId}: already replied after ${reportedAt}; not notified`)
      continue
    }
    const summary = safeSummary(rawSummary, { lines: 3 })
    const notice = {
      key: `${ticketId}:${assignmentId}`,
      id: `${SILENT_ID_PREFIX}${ticketId}-${assignmentId}`,
      ticketId,
      ticketTitle,
      assignmentId,
      thread,
      project,
      dispatcher,
      queueId: text(scope.queueId),
      reportedAt,
      summary,
    }
    notice.title = noticeTitle(ticketTitle, assignmentId)
    notice.detail = noticeDetail(notice)
    notice.text = noticeText(notice)
    notices.push(notice)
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
  log(`warning: ${path} is not a silent-notice cursor; treating it as empty (a silent waiting may be notified twice)`)
  return emptyCursor()
}

async function writeCursor(path, { handled, seededAt }) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify({ version: 1, seededAt, handled }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, path)
}

/**
 * 这条 waiting 的 anomaly 是否已经写过（投递失败重试、或游标丢失时用）。
 * 只认 `source: silent-waiting` + 同 ticket + 同 assignment，别的来源的同名工单不管。
 */
async function anomalyFor(dataRoot, notice, now) {
  const found = await searchEntries(dataRoot, { query: notice.assignmentId, status: 'all', now }).catch(() => ({ entries: [] }))
  if (found?.stale === true) return { stale: true, entry: undefined }
  return {
    stale: false,
    entry: (found.entries ?? []).find(
      entry => entry.source === SILENT_SOURCE && entry.ticket === notice.ticketId && entry.assignment === notice.assignmentId,
    ),
  }
}

async function deliverSilentNotice(notice, { spvQueueDir, subspvQueueDir, now, log }) {
  // 先入库再投递：顺序与 #107 一致。入库失败就整条跳过，下一轮重来。
  const existing = await anomalyFor(notice.dataRoot, notice, now)
  // 旧快照不能证明没有卡：本轮不投递也不记游标，下一轮重试，否则会重复建卡。
  if (existing.stale) throw new Error('wca-box is busy: retry the silent notice next poll')
  if (existing.entry === undefined) {
    await addEntry(notice.dataRoot, {
      kind: KIND_ANOMALY,
      title: notice.title,
      detail: notice.detail,
      thread: notice.thread,
      ticket: notice.ticketId,
      assignment: notice.assignmentId,
      source: SILENT_SOURCE,
      now,
    })
  }
  if (notice.dispatcher === 'subspv') {
    if (text(subspvQueueDir) === '') throw new Error('no subspv queue directory for a subspv-dispatched waiting')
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
        source: `${SILENT_SOURCE}:subspv`,
        dispatcher: 'subspv',
      },
    })
    log(`silent notice: ${notice.ticketId}/${notice.assignmentId}: wrote subspv inbox ${file}`)
    return { channel: 'subspv', file: join(layout.inbox, file) }
  }
  if (text(spvQueueDir) === '') throw new Error('no spv queue directory for an spv-dispatched waiting')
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
  log(`silent notice: ${notice.ticketId}/${notice.assignmentId}: injected to spv (${notice.thread})`)
  return { channel: 'spv', id: notice.id }
}

/**
 * 一轮空回复扫描。返回 `{notified, duplicates, failed, seeded}`。
 * `tickets` 是 `failedTickets()` 已经取回的详情，与失败/结束扫描共用；`replies` 由 watcher 传入。
 */
export async function recordSilentNotices({
  tickets = [],
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  replies,
  log = () => {},
  now = new Date().toISOString(),
} = {}) {
  const counts = { notified: 0, duplicates: 0, failed: 0, seeded: 0 }
  if (typeof dataRoot !== 'string' || dataRoot === '' || typeof spvQueueDir !== 'string' || spvQueueDir === '') {
    return counts
  }
  const cursorPath = join(dataRoot, 'records', SILENT_CURSOR)
  const cursor = await readCursor(cursorPath, log)
  const handled = cursor.handled
  const notices = tickets.flatMap(ticket =>
    silentNoticesOf(ticket, { replies, spvQueueDir, subspvQueueDir, log }).map(notice => ({ ...notice, dataRoot })),
  )
  // 首轮只播种（与 #116 相同）：升级不该给功能上线前就停住的 waiting 补信。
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
      await deliverSilentNotice(notice, { spvQueueDir, subspvQueueDir, now, log })
      handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, dispatcher: notice.dispatcher }
      dirty = true
      counts.notified += 1
    } catch (error) {
      // 投递失败不记：下一轮重试。确定性 id 让重试只覆盖同一个文件；anomaly 也按 assignment 去重。
      counts.failed += 1
      log(`warning: silent notice: ${notice.key}: could not deliver to ${notice.dispatcher}: ${error.message}; retried next poll`)
    }
  }
  if (dirty) await writeCursor(cursorPath, { handled, seededAt: cursor.seededAt })
  return counts
}

/** 测试缝：游标键。 */
export function silentNoticeKey(ticketId, assignmentId) {
  return `${text(ticketId)}:${text(assignmentId)}`
}

/** 读取 waiting 游标（只读）；不存在按空处理。 */
export async function readSilentCursor(dataRoot, log = () => {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return emptyCursor()
  return readCursor(join(dataRoot, 'records', SILENT_CURSOR), log)
}
