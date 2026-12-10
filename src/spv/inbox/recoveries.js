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
 */
import { autoResolveTicket } from '../../shared/box.js'

/**
 * 一次成功收尾的 report 状态；`blocked` 与 `failed` 都不算。
 *
 * `dropped` 算成功：它表示请求已经在别处/由更合适的执行者满足，任务不是失败，也不是被无限期挂起；
 * 所以同一工单更早的失败记录可以结算成 `auto`。
 */
export const SUCCESS_REPORT_STATES = new Set(['ready', 'dropped'])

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
      const normalized = at
      if (successAt === '' || Date.parse(normalized) > Date.parse(successAt)) successAt = normalized
    }
    if (successAt !== '') found.push({ ticketId, at: successAt })
  }
  return found
}

/**
 * 结算这一轮成功工单的异常。每张工单一次核心调用；单个工单失败只记日志，不拖垮收件箱轮询。
 *
 * `now` 是这批结算的写入时间；`before` 才是成功时刻，所以同轮刚入库、但失败更早的异常也会被结算。
 */
export async function recordRecoveries({ tickets = [], dataRoot, now = new Date().toISOString(), log = () => {} } = {}) {
  const counts = { tickets: 0, settled: 0, ids: [] }
  if (typeof dataRoot !== 'string' || dataRoot === '') return counts
  for (const { ticketId, at } of succeededTickets(tickets)) {
    try {
      const result = await autoResolveTicket(dataRoot, {
        ticket: ticketId,
        before: at,
        reason: 'ticket-succeeded',
        now,
      })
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
  return counts
}
