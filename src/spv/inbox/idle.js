/**
 * 挂起不许静默：一个 **running** 的 assignment 报了 `waiting`，就说明 worker 这一轮答完了，但派单方
 * 还不知道它在等下一句。`silent.js` 只覆盖「空回复」这个更窄的子集；这里把「挂起」本身告诉派单方，
 * 之后要不要补一条触发、试试重试还是结束，交给 agent 判断。
 *
 * 与 `silent.js` 的分工：
 *
 *   - `silent.js` 仍然负责空回复（没有产出、摘要为空或 `No response requested.`）的即时告警；
 *   - 这里负责**所有** running + waiting 的 assignment，但必须先在 waiting 里静置 `IDLE_DEBOUNCE_MS`
 *     才投递。一轮刚结束的瞬间 worker 很可能马上被 orchestrator 补话继续，太早报就是噪音。
 *
 * 一个「挂起回合」（episode）从 assignment 进入 waiting 开始，到出现新的 `report.at`（新报告）为止。
 * **投递不算新回合**：`deliveredAt >= report.at` 表示 waiting 报告之后又给 worker 送了输入，它正在干活，
 * 不是挂起，`idleEpisodeOf()` 直接返回 null；等它下一次报 waiting（新报告）才重新计时。assignment 或
 * 工单结束归 `ends.js` / 失败通知，这里只清理游标。
 *
 * 同一个 episode 只投递一次；新报告才允许再报。`records/idle-notices.json` 用
 * `ticketId:assignmentId -> {episodeKey, reportedAt, …}` 记住已经报过的回合。
 *
 * **首轮只播种**：游标里没有 `seededAt` 时把此刻所有 waiting 回合记成已报、不投递——升级不该给历史上
 * 已经停住的工单补一屏通知；从下一次扫描起才通知新出现的回合。
 *
 * 投递方式与 `silent.js` / `ends.js` 完全一致：先 `addEntry(KIND_ANOMALY)`，再写一封普通 `kind: reply`
 * 给 spv 派单方（outbox），或写 subspv 队列的 `inbox/`（数字文件名，`subspv-consumer.js` 的
 * `deliverSpvInbox()` 负责交给 subspv 会话）。因此 subspv 侧的通道是现成的，不需要新开一条。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { addEntry, KIND_ANOMALY, searchEntries } from '../../shared/box.js'
import { updateEntry } from '../liveness/box-update.js'
import { dirsOf, subspvQueueOp, writeMessage } from '../../shared/queue.js'
import { readSpvMessages } from '../../shared/subspv/messages.js'
import { ticketDirectory } from '../../shared/tickets.js'
import { FETCH_TIMEOUT_MS, OPEN_LIMIT, orchestratorBase, ticketById } from '../liveness/tickets.js'
import { queueKind, safeSummary } from './failures.js'
import { readSilentCursor } from './silent.js'

/** 挂起通知的游标；与失败、结束、空回复三种事件的键空间分开。 */
export const IDLE_CURSOR = 'idle-notices.json'
/** 合成挂起通知的 id 前缀；episode 摘要跟在后面，让新回合有自己的文件、旧回合的信不被覆盖。 */
export const IDLE_ID_PREFIX = 'idle-'
/** 挂起 anomaly 的 `source`，也是条目去重的标记。 */
export const IDLE_SOURCE = 'idle-waiting'
/**
 * 进入 waiting 后至少静置多久才通知。
 *
 * 选 3 分钟（180000 ms）：收件箱轮询默认 60 秒，orchestrator 的「补一条触发继续」通常在两三轮内完成；
 * 3 分钟足够躲开这个窗口，又短到 operator 不用等太久。它必须是常量而不是配置，免得不同部署看到
 * 完全不同的「挂起」判据；真要调，改这里并同步测试。
 */
export const IDLE_DEBOUNCE_MS = 180_000
/** 线程兜底：工单自己的 thread 已由 `threadOf()` 规整过。 */
const DEFAULT_THREAD = 'main'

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

function isoOf(value) {
  const raw = text(value)
  if (raw === '') return ''
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : ''
}

function latestOf(...values) {
  let latest = null
  for (const value of values) {
    const at = isoOf(value)
    if (at === '') continue
    const parsed = Date.parse(at)
    if (latest === null || parsed > latest.ms) latest = { at, ms: parsed }
  }
  return latest
}

/** 毫秒数变人话；天/小时/分/秒只保留两级，免得通知正文变成一串数字。 */
export function formatWait(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const seconds = total % 60
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`
  if (minutes > 0) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
  return `${seconds} 秒`
}

/**
 * 一个 running + waiting 的 assignment 的回合信息；不满足条件返回 `null`。
 *
 * `deliveredAt >= waitingReportAt` 表示 worker 已经拿到新输入、正在跑一个长回合（`deliveredAt` 是
 * 「忙」标记，不是「等」标记），这时返回 `null`，不能把它误报成挂起。`episodeKey` 只由新报告
 * （`report.at`）组成，所以同一回合重扫稳定；`episodeStart` 用于去抖：取 waiting 报告、deliveredAt、
 * idleAt、turnEndedAt 里最晚的一个。
 */
export function idleEpisodeOf(assignment, ticket, now = new Date().toISOString()) {
  const ticketId = text(ticket?.id)
  if (ticketId === '') return null
  if (text(ticket?.state) === 'ended') return null
  if (ticket?.ended !== undefined && ticket?.ended !== null) return null
  const assignmentId = text(assignment?.id)
  if (assignmentId === '') return null
  if (text(assignment?.state) !== 'running') return null
  const report = assignment?.report
  if (report === null || typeof report !== 'object') return null
  if (text(report.state) !== 'waiting') return null
  const waitingReportAt = isoOf(report.at)
  if (waitingReportAt === '') return null
  const deliveredAt = isoOf(assignment?.deliveredAt)
  // `deliveredAt` 是「忙」标记：waiting 报告之后又投过输入，说明它在跑新回合；哪怕已经跑了 3 分钟，
  // 也是「还没答」，不是「挂起」。等新报告（report.at 更新）再重新计时。
  if (deliveredAt !== '' && Date.parse(deliveredAt) >= Date.parse(waitingReportAt)) return null
  const episodeStart = latestOf(waitingReportAt, deliveredAt, assignment?.idleAt, assignment?.turnEndedAt)
  if (episodeStart === null) return null
  const nowMs = Date.parse(isoOf(now) || '')
  if (!Number.isFinite(nowMs)) return null
  return {
    ticketId,
    assignmentId,
    waitingReportAt,
    deliveredAt,
    episodeStart: episodeStart.at,
    episodeStartMs: episodeStart.ms,
    episodeKey: waitingReportAt,
    waitedMs: Math.max(0, nowMs - episodeStart.ms),
  }
}

function noticeTitle(ticketTitle, assignmentId) {
  return `worker 挂起：${ticketTitle} (${assignmentId.slice(0, 8)})`
}

function noticeDetail(notice) {
  return [
    `ticketId: ${notice.ticketId}`,
    `assignmentId: ${notice.assignmentId}`,
    `episode: ${notice.episodeKey}`,
    `waiting since: ${notice.episodeStart}`,
    `waited: ${notice.waitedText}`,
    `last report: waiting @ ${notice.waitingReportAt}`,
    `summary: ${notice.summary === '' ? '(空)' : notice.summary}`,
    'worker 报了 waiting，之后没有新的投递或报告；下一步由你判断。',
    `dispatcher: ${notice.dispatcher}`,
  ].join('\n')
}

function noticeText(notice) {
  return [
    `ticket ${notice.ticketId.slice(0, 8)} on thread "${notice.thread}" 挂起了：assignment ` +
      `${notice.assignmentId.slice(0, 8)} 的 worker 报了 waiting（等待新的触发），已经静置 ${notice.waitedText}。`,
    `最后一条报告摘要：${notice.summary === '' ? '（空）' : notice.summary}`,
    '这只是挂起通知，不是失败；接下来是否补一条触发、重试或结束，由你判断。',
    `来源：${notice.dispatcher}`,
  ].join('\n')
}

/**
 * 一张工单里所有「running + waiting + 已静置 `debounceMs`」的 assignment。纯函数，测试直接写。
 *
 * 不再要求「从未投递过」：挂起本身就是需要让派单方知道的事实；也不看 `attention`/`follows`，
 * 因为 worker 提问后仍可能停在 waiting，而「它停住了」和「它在问什么」是两件事。空回复由
 * `silent.js` 立即处理，这里只做通用挂起；两个通道的交叉去重在 `recordIdleNotices()` 里。
 */
export function idleNoticesOf(
  ticket,
  { now = new Date().toISOString(), debounceMs = IDLE_DEBOUNCE_MS, spvQueueDir, subspvQueueDir } = {},
) {
  const ticketId = text(ticket?.id)
  if (ticketId === '') return []
  if (text(ticket?.state) === 'ended') return []
  if (ticket?.ended !== undefined && ticket?.ended !== null) return []
  const scope = ticket?.mandate?.basis?.scope ?? {}
  const ticketTitle = text(ticket?.title) || ticketId
  const project = text(scope.project) || ticketDirectory(ticket)
  const thread = threadOf(scope, ticket)
  // 派单方判定与 silent/ends 完全一致；`queueKind` 需要队列目录，测试传 '/nonexistent' 即可。
  const dispatcher = queueKind({ scope, spvQueueDir, subspvQueueDir })
  const notices = []
  for (const assignment of Array.isArray(ticket?.assignments) ? ticket.assignments : []) {
    const episode = idleEpisodeOf(assignment, ticket, now)
    if (episode === null) continue
    if (episode.waitedMs < debounceMs) continue
    const summary = safeSummary(typeof assignment.report.summary === 'string' ? assignment.report.summary : '', { lines: 3 })
    const digest = createHash('sha256').update(episode.episodeKey).digest('hex').slice(0, 8)
    const notice = {
      key: `${ticketId}:${episode.assignmentId}`,
      // 定 id 里带 episode 摘要：同回合重试/丢游标不会发第二封，新回合也不会撞上旧文件。
      id: `${IDLE_ID_PREFIX}${ticketId}-${episode.assignmentId}-${digest}`,
      ticketId,
      ticketTitle,
      assignmentId: episode.assignmentId,
      thread,
      project,
      dispatcher,
      queueId: text(scope.queueId),
      episodeKey: episode.episodeKey,
      episodeStart: episode.episodeStart,
      episodeStartMs: episode.episodeStartMs,
      waitingReportAt: episode.waitingReportAt,
      deliveredAt: episode.deliveredAt,
      waitedMs: episode.waitedMs,
      waitedText: formatWait(episode.waitedMs),
      summary,
    }
    notice.title = noticeTitle(ticketTitle, episode.assignmentId)
    notice.detail = noticeDetail(notice)
    notice.text = noticeText(notice)
    notices.push(notice)
  }
  return notices
}

// ---------------------------------------------------------------------------
// 全量 open 工单：列表便宜，详情只在 updatedAt/计数变化时拉一次。
// ---------------------------------------------------------------------------

function emptyCursor() {
  return { version: 1, seededAt: '', snapshot: {}, notices: {} }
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
    if (parsed !== null && typeof parsed === 'object') {
      const snapshot = parsed.snapshot !== null && typeof parsed.snapshot === 'object' ? parsed.snapshot : {}
      const notices = parsed.notices !== null && typeof parsed.notices === 'object' ? parsed.notices : {}
      return { version: 1, seededAt: text(parsed.seededAt), snapshot, notices }
    }
  } catch {
    // 落到下面的告警。
  }
  log(`warning: ${path} is not an idle-notice cursor; treating it as empty (a suspension may be notified twice)`)
  return emptyCursor()
}

async function writeCursor(path, cursor) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(
    temporary,
    `${JSON.stringify({ version: 1, seededAt: text(cursor.seededAt), snapshot: cursor.snapshot, notices: cursor.notices }, null, 2)}\n`,
    {
      encoding: 'utf8',
      mode: 0o644,
    },
  )
  await rename(temporary, path)
}

/** 列表行的缓存指纹：任一变化都意味着 assignment/报告/投递可能变了，需要重拉详情。 */
function fingerprintOf(row) {
  return [row?.updatedAt, row?.inputs, row?.assignments, row?.stage, row?.summary].map(value => String(value ?? '')).join('|')
}

async function listOpenRows({ port, fetchImpl, timeoutMs }) {
  const numeric = Number(port)
  if (!Number.isInteger(numeric) || numeric <= 0) throw new Error(`invalid orchestrator port ${JSON.stringify(port)}`)
  const response = await fetchImpl(`${orchestratorBase(numeric)}/orchestrator/api/tickets?state=open&limit=${OPEN_LIMIT}`, {
    method: 'GET',
    headers: { accept: 'application/json', 'x-orchestrator-request': '1', host: `127.0.0.1:${numeric}` },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const raw = await response.text()
  const body = raw.trim() === '' ? {} : JSON.parse(raw)
  const rows = Array.isArray(body?.items) ? body.items : Array.isArray(body?.tickets) ? body.tickets : []
  return rows
}

function hintById(hints) {
  const map = new Map()
  for (const hint of Array.isArray(hints) ? hints : []) {
    const id = text(hint?.id)
    if (id !== '' && text(hint?.state) !== 'ended') map.set(id, hint)
  }
  return map
}

/**
 * 全量 open 工单，详情带缓存。
 *
 * `silent.js` 的种子缺口就是「只把 updatedAt 变过的工单喂给它」：一份 12 月 6 日停在 waiting 的工单
 * 没有新事件，就永远不会出现。这里每轮都先拿完整列表；详情按 `updatedAt`/inputs/assignments 指纹缓存，
 * 历史工单只在新部署后的第一轮付出一次详情请求，之后与失败扫描的稳态成本相同。
 *
 * 列表失败时退回 `failures.tickets`（本轮变过的工单），`complete: false`；调用方至少还能处理这些。
 */
export async function collectOpenTickets({
  entry,
  dataRoot,
  hints = [],
  fetchImpl = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
  log = () => {},
} = {}) {
  const fallback = [...hintById(hints).values()]
  if (entry === undefined || entry === null) {
    return { tickets: fallback, complete: false, reason: 'no deployment entry' }
  }
  const cursorPath = typeof dataRoot === 'string' && dataRoot !== '' ? join(dataRoot, 'records', IDLE_CURSOR) : ''
  const cursor = cursorPath === '' ? emptyCursor() : await readCursor(cursorPath, log)
  let rows
  try {
    rows = await listOpenRows({ port: entry.port, fetchImpl, timeoutMs })
  } catch (error) {
    log(`warning: idle scan: cannot list open tickets (${error?.message ?? error}); using this poll's changed tickets only`)
    return { tickets: fallback, complete: false, reason: 'list failed' }
  }
  const tickets = []
  let complete = true
  const seen = new Set()
  for (const row of rows) {
    const id = text(row?.id)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    // 列表已经带 assignments 时直接用；否则按指纹复用快照，变了的才拉详情。
    if (Array.isArray(row?.assignments)) {
      tickets.push(row)
      continue
    }
    const cached = cursor.snapshot[id]
    if (cached !== undefined && cached.fingerprint === fingerprintOf(row)) {
      tickets.push(cached.ticket)
      continue
    }
    try {
      const detail = await ticketById({ port: entry.port, id, fetchImpl, timeoutMs })
      if (detail === null) {
        complete = false
        continue
      }
      tickets.push(detail)
      cursor.snapshot[id] = { fingerprint: fingerprintOf(row), ticket: detail }
    } catch (error) {
      complete = false
      log(`warning: idle scan: cannot read ticket ${id} (${error?.message ?? error}); retried next poll`)
      // 详情拉失败时用旧快照（如果有），至少不让已经看得到的 waiting 从视野里消失。
      if (cached !== undefined) tickets.push(cached.ticket)
    }
  }
  // 只保留仍在 open 里的快照；结束的工单不再占地方。
  const openIds = new Set(tickets.map(ticket => text(ticket?.id)).filter(id => id !== ''))
  for (const id of Object.keys(cursor.snapshot)) {
    if (!openIds.has(id)) delete cursor.snapshot[id]
  }
  // 列表偶发漏项时，本轮失败的详情里若有刚变过的 open 工单，补进来（不重复）。
  for (const hint of hintById(hints).values()) {
    if (!seen.has(text(hint.id))) tickets.push(hint)
  }
  if (cursorPath !== '') await writeCursor(cursorPath, cursor)
  return { tickets, complete, reason: complete ? '' : 'some details failed' }
}

// ---------------------------------------------------------------------------
// 投递
// ---------------------------------------------------------------------------

async function fileExists(path) {
  try {
    await readFile(path, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 本回合的确定性 id 是否已经在派单方目录里。
 *
 * 和 `ends.js` 的 `alreadyDelivered()` 同思路，但**只按 id** 查 subspace：subspv 的 `inbox/` 文件在
 * 投递后不删除，按 `assignmentId` 查会把同一 assignment 的下一个回合永久压住。id 里带 episode 摘要，
 * 所以同回合重试命中、新回合不会命中。
 */
export async function idleAlreadyDelivered(notice, { spvQueueDir, subspvQueueDir } = {}) {
  if (notice.dispatcher === 'subspv') {
    if (text(subspvQueueDir) === '') return false
    const messages = await readSpvMessages(subspvQueueDir).catch(() => [])
    return messages.some(message => message.id === notice.id)
  }
  if (text(spvQueueDir) === '') return false
  const layout = dirsOf(spvQueueDir)
  return (
    (await fileExists(join(layout.outbox, `${notice.id}.json`))) ||
    (await fileExists(join(layout.read, `${notice.id}.json`)))
  )
}

/** anomaly 只按 ticket + assignment + source 去重：同一回合重试不长第二张卡；新回合复用旧卡。 */
async function anomalyFor(dataRoot, notice, now) {
  const found = await searchEntries(dataRoot, { query: notice.assignmentId, status: 'all', now }).catch(() => ({ entries: [] }))
  if (found?.stale === true) return { stale: true, entry: undefined }
  return {
    stale: false,
    entry: (found.entries ?? []).find(
      entry => entry.source === IDLE_SOURCE && entry.ticket === notice.ticketId && entry.assignment === notice.assignmentId,
    ),
  }
}

async function deliverIdleNotice(notice, { spvQueueDir, subspvQueueDir, now, log }) {
  const existing = await anomalyFor(notice.dataRoot, notice, now)
  // 旧快照不能证明没有卡：本轮不投递也不记游标，下一轮重试。
  if (existing.stale) throw new Error('wca-box is busy: retry the idle notice next poll')
  if (existing.entry === undefined) {
    await addEntry(notice.dataRoot, {
      kind: KIND_ANOMALY,
      title: notice.title,
      detail: notice.detail,
      thread: notice.thread,
      ticket: notice.ticketId,
      assignment: notice.assignmentId,
      source: IDLE_SOURCE,
      now,
    })
  } else {
    // 同一 assignment 的新 episode 复用旧卡，但 detail 必须换成本回合的「等了多久 / 最后报告」；
    // `status: 'open'` 走 `box-update.js` 既有的重开语义（卡片被读/解决过也能重新亮起来），不新开一条。
    const updated = await updateEntry(notice.dataRoot, {
      id: existing.entry.id,
      title: notice.title,
      detail: notice.detail,
      status: 'open',
      by: IDLE_SOURCE,
      note: `episode ${notice.episodeKey}`,
      now,
    })
    // search 与 update 之间卡片被删/清掉：补建，别把这个 episode 丢掉。
    if (!updated) {
      await addEntry(notice.dataRoot, {
        kind: KIND_ANOMALY,
        title: notice.title,
        detail: notice.detail,
        thread: notice.thread,
        ticket: notice.ticketId,
        assignment: notice.assignmentId,
        source: IDLE_SOURCE,
        now,
      })
    }
  }
  if (notice.dispatcher === 'subspv') {
    if (text(subspvQueueDir) === '') throw new Error('no subspv queue directory for a subspv-dispatched suspension')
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
        episodeKey: notice.episodeKey,
        source: `${IDLE_SOURCE}:subspv`,
        dispatcher: 'subspv',
      },
    })
    log(`idle notice: ${notice.ticketId}/${notice.assignmentId}: wrote subspv inbox ${file} (episode ${notice.episodeKey})`)
    return { channel: 'subspv', file: join(layout.inbox, file) }
  }
  if (text(spvQueueDir) === '') throw new Error('no spv queue directory for an spv-dispatched suspension')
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
    episodeKey: notice.episodeKey,
  })
  log(`idle notice: ${notice.ticketId}/${notice.assignmentId}: injected to spv (${notice.thread}, episode ${notice.episodeKey})`)
  return { channel: 'spv', id: notice.id }
}

/**
 * 一轮挂起扫描。返回 `{notified, duplicates, failed, seeded}`。
 *
 * `tickets` 是 `collectOpenTickets()` 的全量 open 列表；`silent` 可传入已读的空回复游标（watcher
 * 同一轮已经读过就直接复用），不传就自己读。同一个回合如果 `silent.js` 已经投过空回复信，这里跳过
 * 该回合（空回复通道先说话，避免同一事件两封信）；silent 播种未投递的条目（`seeded: true`）不算。
 *
 * 游标里没有 `seededAt` 时是首次扫描：只把当前所有 waiting 回合写成已报，不投递。`openComplete === false`
 * （列表失败、只看得到本轮变过的工单）时不播种，等下一轮完整列表再播，避免把历史工单留给下一轮补报。
 */
export async function recordIdleNotices({
  tickets = [],
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  silent,
  log = () => {},
  now = new Date().toISOString(),
  debounceMs = IDLE_DEBOUNCE_MS,
  openComplete = true,
} = {}) {
  const counts = { notified: 0, duplicates: 0, failed: 0, seeded: 0 }
  if (typeof dataRoot !== 'string' || dataRoot === '' || typeof spvQueueDir !== 'string' || spvQueueDir === '') {
    return counts
  }
  const cursorPath = join(dataRoot, 'records', IDLE_CURSOR)
  const cursor = await readCursor(cursorPath, log)
  const silentCursor = silent ?? (await readSilentCursor(dataRoot, log))
  // 首轮只播种：升级时历史上还停着的 waiting 不该被一次性报出来。`seededAt` 而不是文件存在性做判据，
  // 因为同一轮前面的 `collectOpenTickets()` 已经会为 snapshot 缓存创建这个文件。
  if (text(cursor.seededAt) === '') {
    if (openComplete === false) {
      log('idle scan: first run saw an incomplete open-ticket list; seeding deferred to the next complete poll')
      return counts
    }
    const seeded = tickets.flatMap(ticket => idleNoticesOf(ticket, { now, debounceMs: 0, spvQueueDir, subspvQueueDir }))
    for (const notice of seeded) {
      if (cursor.notices[notice.key] !== undefined) continue
      cursor.notices[notice.key] = entryOf(notice, now, true)
      counts.seeded += 1
    }
    cursor.seededAt = now
    await writeCursor(cursorPath, cursor)
    if (counts.seeded > 0) log(`idle scan: first run seeds ${counts.seeded} waiting episode(s); no notices`)
    return counts
  }
  const notices = tickets.flatMap(ticket =>
    idleNoticesOf(ticket, { now, debounceMs, spvQueueDir, subspvQueueDir }).map(notice => ({
      ...notice,
      dataRoot,
    })),
  )
  const current = new Map(notices.map(notice => [notice.key, notice]))
  let dirty = false
  // 工单结束 / 不再 waiting / 回合变了：清掉旧回合的记录，新回合才允许再报。
  for (const key of Object.keys(cursor.notices)) {
    const notice = current.get(key)
    if (notice === undefined || cursor.notices[key].episodeKey !== notice.episodeKey) {
      delete cursor.notices[key]
      dirty = true
    }
  }
  for (const notice of notices) {
    if (silentAlreadySpoke(silentCursor, notice)) {
      counts.duplicates += 1
      continue
    }
    const prior = cursor.notices[notice.key]
    if (prior !== undefined && prior.episodeKey === notice.episodeKey) {
      counts.duplicates += 1
      continue
    }
    if (await idleAlreadyDelivered(notice, { spvQueueDir, subspvQueueDir })) {
      cursor.notices[notice.key] = entryOf(notice, now)
      dirty = true
      counts.duplicates += 1
      continue
    }
    try {
      await deliverIdleNotice(notice, { spvQueueDir, subspvQueueDir, now, log })
      cursor.notices[notice.key] = entryOf(notice, now)
      dirty = true
      counts.notified += 1
    } catch (error) {
      // 投递失败不记：下一轮重试。确定性 id 让重试只覆盖同一个文件；anomaly 也按 assignment 去重。
      counts.failed += 1
      log(`warning: idle notice: ${notice.key}: could not deliver to ${notice.dispatcher}: ${error.message}; retried next poll`)
    }
  }
  if (dirty) await writeCursor(cursorPath, cursor)
  return counts
}

function entryOf(notice, now, seeded = false) {
  return {
    ...(seeded ? { seeded: true } : {}),
    episodeKey: notice.episodeKey,
    reportedAt: now,
    waitingReportAt: notice.waitingReportAt,
    deliveredAt: notice.deliveredAt,
    waitedMs: notice.waitedMs,
    ticket: notice.ticketId,
    assignment: notice.assignmentId,
    dispatcher: notice.dispatcher,
  }
}

/** `silent.js` 是否已在**本回合**替这张工单说过话（空回复即时通道优先，避免同一事件两封信）。 */
function silentAlreadySpoke(silentCursor, notice) {
  const handled = silentCursor?.handled?.[notice.key]
  if (handled === undefined || handled === null) return false
  if (handled.seeded === true) return false
  const at = Date.parse(text(handled.at))
  return Number.isFinite(at) && at >= notice.episodeStartMs
}

/** 测试缝：游标键。 */
export function idleNoticeKey(ticketId, assignmentId) {
  return `${text(ticketId)}:${text(assignmentId)}`
}

/** 读取挂起游标（只读）；不存在按空处理。 */
export async function readIdleCursor(dataRoot, log = () => {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return emptyCursor()
  return readCursor(join(dataRoot, 'records', IDLE_CURSOR), log)
}
