/**
 * 成功即收尾：同一工单先失败、后来成功时，把失败留下的 open anomaly 标成 `auto`。
 *
 * 这是 `wca-box` 状态模型里 `auto` 的第二个系统入口（第一个是 7 天过期清扫）。入口只能有一个：收件箱
 * 每轮已经拿到的工单详情里，`ended` + `ready`/`dropped` report 就是一次成功收尾；失败扫描与结束通知共用
 * 这份详情，所以这里不再发请求，也不在 subspv 的 `markSubspvTaskDone` 里重复做——subspv task 根本没有
 * ticket 字段，拿不到要结算的 anomaly。
 *
 * 只结算**更早**的异常：`before` 是成功报告的时间，核心用异常的 `eventAt`（失败发生时刻）比较，之后同一
 * 工单新出现的失败仍然保持 open 并提醒。`blocked`/`failed` 不是成功，不触发结算。
 *
 * 游标 `records/recoveries.json` 记每张工单**已处理到**的成功时间：同一张工单的同一个成功回合不再调核心
 * `auto-ticket`（避免每轮重扫、重写）。同一工单后来又有更晚的成功报告时，时间大于游标，仍会再结算一次。
 * 游标丢失或损坏时退化为全量扫并打一条 warn（核心的 `auto-ticket` 本身幂等，重扫不会把 open 改错）。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { autoResolveTicket } from '../../shared/box.js'

/**
 * 一次成功收尾的 report 状态；`blocked` 与 `failed` 都不算。
 *
 * `dropped` 算成功：它表示请求已经在别处/由更合适的执行者满足，任务不是失败，也不是被无限期挂起；
 * 所以同一工单更早的失败记录可以结算成 `auto`。
 */
export const SUCCESS_REPORT_STATES = new Set(['ready', 'dropped'])

/** 游标文件名，放在 `<dataRoot>/records/` 下，与失败/结束/空回复的游标同源。 */
const RECOVERY_CURSOR = 'recoveries.json'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 纯函数：从一轮工单详情里挑出成功收尾的工单，每张工单取最晚的成功时间。
 *
 * 返回 `[{ ticketId, at }]`；`at` 是 `report.at`（退回 `assignment.endedAt`）的 ISO 形式。
 */
export function succeededTickets(tickets = []) {
  const found = []
  for (const ticket of Array.isArray(tickets) ? tickets : []) {
    const ticketId = text(ticket?.id)
    if (ticketId === '') continue
    let successAt = ''
    for (const assignment of Array.isArray(ticket?.assignments) ? ticket.assignments : []) {
      if (text(assignment?.state) !== 'ended') continue
      const report = assignment?.report
      if (!SUCCESS_REPORT_STATES.has(text(report?.state))) continue
      // Same order as `failures.js`/`ends.js`: the assignment's end, then the report, then the
      // ticket's own end. The first valid one is the success time used as `before`.
      let at = ''
      for (const value of [assignment?.endedAt, report?.at, ticket?.ended?.at]) {
        const candidate = text(value)
        if (Number.isFinite(Date.parse(candidate))) {
          at = new Date(candidate).toISOString()
          break
        }
      }
      if (at === '') continue
      if (successAt === '' || Date.parse(at) > Date.parse(successAt)) successAt = at
    }
    if (successAt !== '') found.push({ ticketId, at: successAt })
  }
  return found
}

function emptyCursor() {
  // `needsWrite` makes the first read repair (or create) the file, so a missing cursor warns once
  // instead of on every poll; the same goes for a damaged one.
  return { settled: {}, needsWrite: true }
}

/**
 * 读游标；文件不存在或内容不合形状都退化为空游标，并让调用方看到一条 warn。
 *
 * 空游标意味着"这轮从头扫"；`auto-ticket` 幂等，所以重复结算不是写坏数据，只是多一次核心调用。
 */
async function readCursor(path, log) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    log(`warning: ${path} is missing; scanning every successful ticket this round (the settle call is idempotent)`)
    return emptyCursor()
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object'
        && parsed.settled !== null && typeof parsed.settled === 'object' && !Array.isArray(parsed.settled)) {
      return { settled: parsed.settled }
    }
  } catch {
    // 落到下面的告警。
  }
  log(`warning: ${path} is not a recovery cursor; treating it as empty and scanning every successful ticket this round`)
  return emptyCursor()
}

/** 先写临时文件再 rename，读者不会看到半个 JSON。 */
async function writeCursor(path, settled) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify({ version: 1, settled }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, path)
}

/**
 * 结算这一轮成功工单的异常。每张工单一次核心调用；单个工单失败只记日志，不拖垮收件箱轮询。
 *
 * `now` 是这批结算的写入时间；`before` 才是成功时刻，所以同轮刚入库、但失败更早的异常也会被结算。
 * 游标按工单记成功时间；同一张工单同一个成功回合不会再次调用核心。核心调用成功后才推进该工单，
 * 失败的工单留给下一轮。
 */
export async function recordRecoveries({ tickets = [], dataRoot, now = new Date().toISOString(), log = () => {} } = {}) {
  const counts = { tickets: 0, settled: 0, skipped: 0, ids: [] }
  if (typeof dataRoot !== 'string' || dataRoot === '') return counts
  const cursorPath = join(dataRoot, 'records', RECOVERY_CURSOR)
  const cursor = await readCursor(cursorPath, log)
  let dirty = cursor.needsWrite === true
  for (const { ticketId, at } of succeededTickets(tickets)) {
    const previous = text(cursor.settled[ticketId])
    if (previous !== '' && Number.isFinite(Date.parse(previous)) && Date.parse(at) <= Date.parse(previous)) {
      counts.skipped += 1
      continue
    }
    try {
      const result = await autoResolveTicket(dataRoot, {
        ticket: ticketId,
        before: at,
        reason: 'ticket-succeeded',
        now,
      })
      // The cursor advances even when nothing was open: this success turn was processed and must not
      // be replayed every poll. A later success has a later `at` and therefore still runs.
      cursor.settled[ticketId] = at
      dirty = true
      const updated = Number(result?.updated) || 0
      if (updated === 0) continue
      counts.tickets += 1
      counts.settled += updated
      counts.ids.push(...(Array.isArray(result?.ids) ? result.ids : []))
      log(`ticket ${ticketId} succeeded after a failure; settled ${updated} anomaly(ies) as auto`)
    } catch (error) {
      log(`warning: recovery: ticket ${ticketId}: ${error.message}; retried next poll`)
    }
  }
  if (dirty) await writeCursor(cursorPath, cursor.settled)
  return counts
}
