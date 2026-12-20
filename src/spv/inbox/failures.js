/**
 * 失败不许静默：worker/工单失败 → 先入 `wca-box` 的 anomaly，再立即注入派单方。
 *
 * 失败只发生在 dsh-superagent 一侧，所以这里读的是本部署自己的 loopback API（不是一个新进程，也不是新
 * 的配置开关）：在收件箱轮询的同一轮里，从 `/orchestrator/api/tickets` 找「有 failed report」或「
 * ended 但没有 report 且是中断」的任务，按 `ticketId + assignmentId` 幂等入库并投递。
 *
 * 顺序与语义（INSTRUCTIONS `## worker失败保护`）：
 *   1. 先 `wca-box add`（`kind: anomaly`，status `open`）：入库失败就整条跳过、下一轮重试，绝不出现
 *      "只通知、没记录"；
 *   2. 再按 `mandate.basis.scope.queueId` 认派单方，**写进派单方自己的队列通道**（`inbox/notify.js`：SPV
 *      走 outbox 的 `kind: reply`，subspv 走它的 `inbox/` 数字文件），不再写操作者收件箱（旧通道已停）；
 *   3. 投递失败只记一行并保留 anomaly 的 `open`：`wca_box_list` 的 `remind` 会再次把它报给操作者。
 *
 * 幂等键是 `ticketId + assignmentId`，游标在 `<数据根>/records/failure-notices.json`。除了游标，写库
 * 前还会按 assignment 查一次已有条目（`status: all`），所以游标丢失/半写也不会把同一失败记两遍。
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { KIND_ANOMALY, addEntry, searchEntries } from '../../shared/box.js'
import { ticketDirectory } from '../../shared/tickets.js'
import { messageOf } from './items.js'
import { deliverNotice, failureNoticeId, queueDirs } from './notify.js'

/** 游标文件名；与审查通知的 `records/` 同级，便于备份和排查。 */
export const FAILURE_CURSOR = 'failure-notices.json'
/** 本部署 API 的单次请求上限；loopback 卡住时不能拖慢整轮收件箱轮询。 */
const FETCH_TIMEOUT_MS = 2000
/** 还活着的工单全部检查；已结束的只看最近一周，避免第一次接线时把历史失败全部翻出来。 */
const OPEN_LIMIT = 200
const ENDED_LIMIT = 100
const ENDED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** 摘要只留前几行、几百字：面板和通知都够读，也不把 provider 的长报错整段搬进信箱。 */
const SUMMARY_LINES = 3
const SUMMARY_CHARS = 400
/** 任务「中断」而不是「失败」的特征：宿主重启/进程被杀，assignment 没来得及写 report。 */
const INTERRUPTED = /restart|interrupt|shutdown|crash|host|killed|abort/i
/**
 * 400 `invalid_request_error`（请求本身被上游拒绝，重试也不会好）的特征。带 report 的 `blocked`/
 * `waiting` 结束也由这里认领：worker 把它写进了 report，但工单停在等人，派单方仍要收到一次通知。
 */
const REQUEST_REJECTED = /invalid_request_error|PROVIDER_HTTP_ERROR, status 400\b/i
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 摘要先截断再脱敏：provider 的报错里可能带 token/URL fragment。 */
export function safeSummary(value, { lines = SUMMARY_LINES, limit = SUMMARY_CHARS } = {}) {
  const redacted = String(value ?? '')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password)=)[^\s&]+/gi, '$1***')
  const kept = redacted
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
    .slice(0, lines)
    .join('\n')
  return kept.length > limit ? `${kept.slice(0, limit)}…` : kept
}

/** 线程名要能当 item 文件名；`spv:error-injection` 这类带来源前缀的键只取后半段。 */
function inboxThread(value) {
  const raw = text(value)
  if (raw === '') return 'main'
  const tail = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  return SAFE_ID.test(tail) ? tail : 'main'
}

/**
 * 派单方认领：`scope.source` 是 subspv 派单（`subspv_tools` 或旧工具名）→ subspv；否则 `scope.queueId`
 * 落在我方 subspv 队列 → subspv；再落到 SPV 队列 → spv；都不命中按 spv。
 *
 * 为什么 source 在 queueId 之前：superagent 把 trigger.meta 原样记进 `mandate.basis.scope`，subspv 的
 * `dispatch_worker` 把 `source: 'subspv_tools'` 留在了 worker 任务记录里；它的 `queueId` 是**部署 SPV 队列**
 * 里的 worker 任务 id，不是 subspv 的任务 id，按 queueId 查 subspv 队列永远查不到。
 */
export function queueKind({ scope, spvQueueDir, subspvQueueDir } = {}) {
  const source = text(scope?.source)
  // A superagent started before the rename can still report the old tool name.
  if (source === 'spv_dispatch_subspv' || source === 'dispatch_subspv' || source === 'subspv_tools') return 'subspv' // legacy-name-ok
  const queueId = text(scope?.queueId)
  if (queueId !== '' && SAFE_ID.test(queueId)) {
    if (subspvQueueDir !== undefined) {
      for (const dir of ['pending', 'done', 'outbox']) {
        if (existsSync(join(subspvQueueDir, dir, `${queueId}.json`))) return 'subspv'
      }
    }
    if (spvQueueDir !== undefined) {
      for (const dir of ['pending', 'done', 'outbox', 'read']) {
        if (existsSync(join(spvQueueDir, dir, `${queueId}.json`))) return 'spv'
      }
    }
  }
  return 'spv'
}

/** 失败事件本身的时刻：`endedAt` 优先，其次 report 的时间，最后工单的结束时间。 */
function eventAtOf(assignment, ticket) {
  for (const value of [assignment?.endedAt, assignment?.report?.at, ticket?.ended?.at]) {
    const at = text(value)
    if (Number.isFinite(Date.parse(at))) return new Date(at).toISOString()
  }
  return ''
}

/** 一张工单里所有需要通知的失败任务；纯函数，测试直接对着它写。 */
export function failuresOf(ticket, { spvQueueDir, subspvQueueDir, log = () => {} } = {}) {
  const ticketId = text(ticket?.id)
  const ticketTitle = text(ticket?.title) || ticketId
  if (ticketId === '') return []
  const scope = ticket?.mandate?.basis?.scope ?? {}
  const project = text(scope.project) || ticketDirectory(ticket)
  const thread = inboxThread(scope.thread || ticket?.threads?.[0]?.key)
  const queue = queueKind({ scope, spvQueueDir, subspvQueueDir })
  const notices = []
  for (const assignment of Array.isArray(ticket?.assignments) ? ticket.assignments : []) {
    const assignmentId = text(assignment?.id)
    if (assignmentId === '') continue
    const report = assignment?.report
    const failed = report?.state === 'failed'
    const ended = text(assignment?.state) === 'ended'
    const endedReason = text(assignment?.endedReason)
    const withoutReport = report === undefined || report === null
    if (ended && withoutReport && endedReason === '') {
      // dsh-superagent 的 endAssignment() 恒写 reason；历史残留不该静默，也不该按「中断」误报。
      log(`warning: failure scan: ${ticketId}/${assignmentId} ended without report and without endedReason; not reported`)
      continue
    }
    const interrupted = ended && withoutReport && INTERRUPTED.test(endedReason)
    // 带 report 的 blocked/waiting 本不走失败扫描；只有报告正文是 400 请求被拒时才算一次不可恢复的
    // 中断，让派单方知道这张票停在等人而不会自动恢复。
    const rejectedReport = ended && !failed && !withoutReport &&
      (report?.state === 'blocked' || report?.state === 'waiting') &&
      REQUEST_REJECTED.test(`${text(report?.summary)}\n${endedReason}`)
    if (!failed && !interrupted && !rejectedReport) continue
    const summary = safeSummary(failed || rejectedReport ? report?.summary : '')
    const short = assignmentId.slice(0, 8)
    const title = rejectedReport
      ? `worker 请求被拒（400）：${ticketTitle.slice(0, 400)} (${short})`
      : `worker 失败：${ticketTitle.slice(0, 400)} (${short})`
    const state = failed ? 'failed' : interrupted ? 'ended without report' : `report ${report?.state} (400 request rejected)`
    const why = endedReason === '' ? state : `${state}（${endedReason}）`
    const detail = [
      `工单：${ticketId} ${ticketTitle}`,
      `任务：${assignmentId} —— ${why}`,
      `项目：${project === '' ? '(未记录)' : project}`,
      `线程：${thread}`,
      `来源：${queue}${text(scope.queueId) === '' ? '' : ` / ${text(scope.queueId)}`}`,
      `摘要：${summary === '' ? '(没有可读的 report.summary)' : summary}`,
    ].join('\n')
    notices.push({
      key: `${ticketId}:${assignmentId}`,
      ticketId,
      ticketTitle,
      assignmentId,
      state,
      endedReason,
      project,
      thread,
      queue,
      queueId: text(scope.queueId),
      eventAt: eventAtOf(assignment, ticket),
      id: failureNoticeId(ticketId, assignmentId),
      title,
      detail,
      summary,
    })
  }
  return notices
}

async function getJson(fetchImpl, port, path, timeoutMs) {
  const url = `http://127.0.0.1:${port}${path}`
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      'x-orchestrator-request': '1',
      Host: `127.0.0.1:${port}`,
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`GET ${path} -> HTTP ${response.status}`)
  return await response.json()
}

function recent(value, now) {
  const at = Date.parse(text(value))
  if (!Number.isFinite(at)) return true
  return now - at <= ENDED_WINDOW_MS
}

/** 从本部署的 loopback API 取「可能有失败」的工单详情；列表接口只有计数，详情才有 assignments。 */
export async function failedTickets({
  port,
  fetchImpl = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
  now = Date.now(),
  seen = {},
  log = () => {},
} = {}) {
  if (!Number.isInteger(port) || port <= 0) return []
  const rows = new Map()
  for (const [state, limit] of [['open', OPEN_LIMIT], ['ended', ENDED_LIMIT]]) {
    try {
      const page = await getJson(fetchImpl, port, `/orchestrator/api/tickets?state=${state}&limit=${limit}`, timeoutMs)
      for (const row of Array.isArray(page?.items) ? page.items : []) {
        const id = text(row?.id)
        if (id === '') continue
        if (state === 'ended' && !recent(row?.ended?.at, now)) continue
        rows.set(id, { state, updatedAt: text(row?.updatedAt) })
      }
    } catch (error) {
      // 一轮读不到就下一轮再试；收件箱的 PR 轮询不能被它拖垮。
      log(`warning: failure scan: ${state} tickets: ${messageOf(error)}`)
    }
  }
  const tickets = []
  for (const [id, row] of rows) {
    // 游标里记着上次处理时的 `updatedAt`：没变就不必再拉详情（稳态下一轮 0 次详情请求）。
    const last = seen[id]
    if (last !== undefined && last !== '' && last === row.updatedAt) continue
    try {
      const ticket = await getJson(fetchImpl, port, `/orchestrator/api/tickets/${encodeURIComponent(id)}`, timeoutMs)
      if (ticket !== null && typeof ticket === 'object') tickets.push(ticket)
    } catch (error) {
      log(`warning: failure scan: ticket ${id}: ${messageOf(error)}`)
    }
  }
  return tickets
}

function emptyCursor() {
  return { handled: {}, seen: {} }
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
      return { handled: parsed.handled, seen: parsed.seen !== null && typeof parsed.seen === 'object' ? parsed.seen : {} }
    }
  } catch {
    // 落到下面的告警。
  }
  log(`warning: ${path} is not a failure cursor; treating it as empty (a failure may be notified twice)`)
  return emptyCursor()
}

async function writeCursor(path, { handled, seen }) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify({ version: 1, handled, seen }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, path)
}

/**
 * 合并键包含 project：两边都非空且不同，就不是同一张卡；一边为空时按历史行保守处理、仍然命中。
 */
function entryMatchesProject(entry, project) {
  const wanted = typeof project === 'string' ? project.trim() : ''
  const actual = typeof entry?.project === 'string' ? entry.project.trim() : ''
  // An empty side is the historical/conservative case; only two different non-empty projects
  // prove the card belongs to another project.
  return wanted === '' || actual === '' || wanted === actual
}

/**
 * 一个合并过的 anomaly 代表多个 assignment：首次失败在 `assignment`（保持规范），之后并入的
 * 都在 `assignments`；`lastAssignment` 是最近一次。三者任一命中就算「这张卡记过这个 assignment」。
 */
function entryHasAssignment(entry, assignmentId) {
  const wanted = typeof assignmentId === 'string' ? assignmentId.trim() : ''
  if (wanted === '' || entry === null || typeof entry !== 'object') return false
  if (entry.assignment === wanted || entry.lastAssignment === wanted) return true
  return Array.isArray(entry.assignments) && entry.assignments.includes(wanted)
}

/**
 * 游标之外的第二道幂等：同一个 assignment 已经在信箱里（任何状态）就不再追加。
 *
 * 同一工单的重复异常会合并成一条：第二次失败的 assignment 不在规范的 `assignment` 上，只能靠
 * `assignments` 找到自己那张卡。`searchEntries` 也按这两个字段匹配，所以这里的查询能命中合并条目。
 * 导出给测试直接钉住「同一工单两个 assignment 都返回真」。
 */
export async function alreadyInBox(root, notice, now) {
  try {
    const found = await searchEntries(root, { query: notice.assignmentId, status: 'all', now })
    if (found?.stale === true) return { stale: true, present: false }
    return {
      stale: false,
      present: (Array.isArray(found?.entries) ? found.entries : []).some(
        entry =>
          entry?.ticket === notice.ticketId &&
          entryMatchesProject(entry, notice.project) &&
          entryHasAssignment(entry, notice.assignmentId),
      ),
    }
  } catch {
    return { stale: false, present: false }
  }
}

/** 通知正文：操作者先看到结论和派单方，再看到异常 id；摘要已经在 `failuresOf()` 里截断脱敏。 */
function bodyOf(notice, entryId) {
  const dispatch = `${notice.queue}${notice.queueId === '' ? '' : `（${notice.queueId}）`}`
  return [
    `工单 ${notice.ticketTitle ? `${notice.ticketTitle}（${notice.ticketId}）` : notice.ticketId} 的 worker 失败了（任务 ${notice.assignmentId}，${notice.state}）。`,
    `派单方：${dispatch}。`,
    ...(notice.endedReason === '' ? [] : [`结束原因：${notice.endedReason}`]),
    ...(notice.project === '' ? [] : [`项目：${notice.project}`]),
    `摘要：${notice.summary === '' ? '(没有 report.summary)' : notice.summary}`,
    `已先记入 wca-box：${entryId}（anomaly 保持 open，直到被 resolve）。`,
  ].join('\n')
}

/**
 * 入库 + 投递。返回本轮计数；`recorded` 统计入库成功的失败条数（新建一条，或并入同一工单已有的
 * anomaly），`injected` 只统计写进派单方队列通道的通知（SPV outbox 的 reply，或 subspv inbox 的数字消息）。
 *
 * `dataRoot` 是数据根字符串（信箱 `addEntry(root)` 要的就是它）；通知写进派单方自己的队列通道
 * （`entry` 或 `spvQueueDir`/`subspvQueueDir`）。`cursor` 可由 `scanFailures()` 传入（同一轮已经读过
 * 共享的 `seen`）；不传就自己读。
 */
export async function recordFailures({
  tickets = [],
  dataRoot,
  entry = null,
  spvQueueDir,
  subspvQueueDir,
  cursor,
  log = () => {},
  now = new Date().toISOString(),
} = {}) {
  const counts = { recorded: 0, injected: 0, injectionFailed: 0, duplicates: 0 }
  if (typeof dataRoot !== 'string' || dataRoot === '') return counts
  const dirs = queueDirs({ entry, spvQueueDir, subspvQueueDir })
  const cursorPath = join(dataRoot, 'records', FAILURE_CURSOR)
  const state = cursor ?? (await readCursor(cursorPath, log))
  const handled = state.handled ?? {}
  const seen = state.seen ?? {}
  const retry = new Set()
  let dirty = false
  const notices = tickets.flatMap(ticket => failuresOf(ticket, { spvQueueDir: dirs.spvQueueDir, subspvQueueDir: dirs.subspvQueueDir, log }))
  for (const notice of notices) {
    if (handled[notice.key] !== undefined) {
      counts.duplicates += 1
      continue
    }
    const boxed = await alreadyInBox(dataRoot, notice, now)
    // A stale snapshot cannot prove absence: leave this notice unhandled so the next poll retries,
    // instead of creating a duplicate.
    if (boxed.stale) continue
    if (boxed.present) {
      handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, source: notice.queue }
      dirty = true
      counts.duplicates += 1
      continue
    }
    let entry
    try {
      entry = await addEntry(dataRoot, {
        kind: KIND_ANOMALY,
        title: notice.title,
        detail: notice.detail,
        ...(notice.project === '' ? {} : { project: notice.project }),
        thread: notice.thread,
        ticket: notice.ticketId,
        assignment: notice.assignmentId,
        source: `${notice.queue}${notice.queueId === '' ? '' : `:${notice.queueId}`}`,
        ...(notice.eventAt === '' ? {} : { eventAt: notice.eventAt }),
        now,
      })
    } catch (error) {
      // 入库失败：这条失败仍未被记录，下一轮从列表再取一次，不能只投递。
      retry.add(notice.ticketId)
      log(`warning: failure scan: ${notice.key}: could not enter wca-box (${messageOf(error)}); retried next poll`)
      continue
    }
    // 先记游标再投递：投递失败时下一轮不会重复入库，而是靠 wca_box_list remind 提醒。
    handled[notice.key] = { at: now, ticket: notice.ticketId, assignment: notice.assignmentId, source: notice.queue }
    dirty = true
    counts.recorded += 1
    try {
      const body = `${notice.title}\n\n${bodyOf(notice, entry?.id ?? '(wca-box)')}`
      const delivered = await deliverNotice({
        dispatcher: notice.queue === 'subspv' ? 'subspv' : 'spv',
        id: notice.id,
        ticketId: notice.ticketId,
        assignmentId: notice.assignmentId,
        thread: notice.thread,
        text: body,
        source: `${notice.queue}${notice.queueId === '' ? '' : `:${notice.queueId}`}`,
        spvQueueDir: dirs.spvQueueDir,
        subspvQueueDir: dirs.subspvQueueDir,
        at: now,
      })
      if (delivered.delivered) counts.injected += 1
      log(`failure ${notice.ticketId}/${notice.assignmentId}: recorded ${entry?.id ?? '?'} and injected to ${notice.queue}${delivered.already ? ' (already delivered)' : ''}`)
    } catch (error) {
      // 投递失败不 resolve、不推进任何东西：anomaly 仍是 open，`wca_box_list` 的 remind 会再次报出来。
      counts.injectionFailed += 1
      log(`warning: failure scan: ${notice.key}: wca-box ${entry?.id ?? '?'} stays open, injection to ${notice.queue} failed (${messageOf(error)})`)
    }
  }
  // `seen` 是详情请求的游标，不是投递游标：只有整张工单的失败都入库成功才推进它，否则下一轮必须重拉。
  for (const ticket of tickets) {
    const id = text(ticket?.id)
    if (id === '' || retry.has(id)) continue
    const updatedAt = text(ticket?.updatedAt)
    if (updatedAt === '') continue
    if (seen[id] !== updatedAt) {
      seen[id] = updatedAt
      dirty = true
    }
  }
  if (dirty) await writeCursor(cursorPath, { handled, seen })
  return counts
}

/** 一轮完整的失败扫描；`entry` 是本部署的 registry 条目（端口来自那里）。 */
export async function scanFailures({
  entry,
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  fetchImpl,
  timeoutMs = FETCH_TIMEOUT_MS,
  log = () => {},
  now = new Date().toISOString(),
} = {}) {
  const counts = { recorded: 0, injected: 0, injectionFailed: 0, duplicates: 0, tickets: [] }
  if (typeof dataRoot !== 'string' || dataRoot === '') return counts
  if (entry === null || entry === undefined) return counts
  const port = Number(entry.port)
  if (!Number.isInteger(port) || port <= 0) {
    log(`warning: failure scan: deployment ${entry.project ?? '?'} has no port in the registry; its failures cannot be read`)
    return counts
  }
  const cursorPath = join(dataRoot, 'records', FAILURE_CURSOR)
  let cursor
  try {
    cursor = await readCursor(cursorPath, log)
  } catch (error) {
    log(`warning: failure scan: ${messageOf(error)}; retried next poll`)
    return counts
  }
  const tickets = await failedTickets({ port, fetchImpl, timeoutMs, now: Date.parse(now), seen: cursor.seen, log })
  if (tickets.length === 0) return counts
  let recorded
  try {
    recorded = await recordFailures({ tickets, dataRoot, entry, spvQueueDir, subspvQueueDir, cursor, log, now })
  } catch (error) {
    // 游标读不了/写不了也不能让收件箱轮询失败；下一轮再试。
    log(`warning: failure scan: ${messageOf(error)}; retried next poll`)
    return counts
  }
  // 失败与结束共用这一份详情：结束扫描（`ends.js`）不再自己请求一次工单 API。
  return { ...counts, ...recorded, tickets }
}
