/**
 * `wheelchair-agent outbox prune` 的分类与归档：只处理「工单已结束 / 线程已死」的陈旧结果。
 *
 * `outbox/` 里的结果只有注入器会搬走；一条结果如果属于早已结束的工单，重启后会被当成基线永远跳过，
 * 于是永远留在磁盘上、把 `undelivered` 撑成一个假的待投递数。本模块给操作者一个显式出口：按 `--older-than`
 * 选出陈旧条目，确认没有仍然 open 的工单在用这个线程，再交给 `archiveSuperseded()` 搬进
 * `outbox/read/superseded/`（保留原文件名和标记）。
 *
 * 安全边界：
 *   - 默认只分类，不写盘；调用方必须显式 `--apply` 才归档。
 *   - 工单库读不到（`unknown`）时不猜：全部保留并写明原因，绝不把「无法判断」当成「可以删」。
 *   - 同一线程只要还有非 ended 的工单，哪怕消息带着别的 ticketId，也不动它；线程归谁用比单条 ticketId 更强。
 *   - 只处理 `unreadMessages()` 看得到的结果类消息；`acknowledgement` 有另一条归档路径，不在清理入口里。
 */
import { basename, dirname, join } from 'node:path'

import { dirsOf } from '../shared/queue.js'
import { readTicketStatus } from '../shared/tickets.js'
import { archiveSuperseded, threadOf, unreadMessages } from './outbox.js'

/** `--older-than` 的默认值：7 天。 */
export const PRUNE_DEFAULT_OLDER_THAN_MS = 7 * 86_400_000

/** 消息时间；读不出时间戳时返回 `NaN`，由调用方按「无法判断」保留。 */
function messageAt(message) {
  const parsed = Date.parse(String(message?.at ?? ''))
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

/**
 * 把 `--older-than` 解析成**截止时间戳**：`7d` 表示「now - 7 天以前的」，ISO 时间表示「早于这个时刻的」。
 *
 * 只认 `s/m/h/d/w` 五种相对单位和 `Date.parse` 能读的绝对时间；非法值直接抛错，让 CLI 以用法错误退出，
 * 绝不悄悄退回默认值把不该动的文件列出来。
 */
export function olderThanCutoff(value, now = Date.now()) {
  const raw = String(value ?? '').trim()
  if (raw === '') return now - PRUNE_DEFAULT_OLDER_THAN_MS
  const relative = /^(\d+)\s*([smhdw])$/.exec(raw)
  if (relative !== null) {
    const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[relative[2]]
    return now - Number(relative[1]) * unit
  }
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) {
    throw new Error(`cannot read --older-than ${JSON.stringify(raw)}: use 7d / 24h / 30m or an ISO timestamp`)
  }
  return at
}

/**
 * 列出每个队列根的候选分类。返回 `{ cutoff, entries }`；条目字段：
 * `{ project, queueDir, file, name, id, kind, thread, ticketId, at, action: 'archive'|'keep', reason }`。
 *
 * 不写盘；`--apply` 由 `applyOutboxPrune()` 单独完成，测试可以先断言分类再断言归档结果。
 */
export async function planOutboxPrune({ targets, cutoff, readTickets = readTicketStatus }) {
  const statuses = new Map()
  const entries = []
  for (const target of targets) {
    let messages
    try {
      messages = await unreadMessages(dirsOf(target.queueDir))
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    let status
    if (target.stateDir === undefined || target.stateDir === '') {
      status = { available: false, reason: 'no deployment state directory to read tickets from' }
    } else {
      if (!statuses.has(target.stateDir)) {
        statuses.set(
          target.stateDir,
          readTickets(target.stateDir, { includeEnded: true, endedWindowMs: Number.POSITIVE_INFINITY }),
        )
      }
      status = await statuses.get(target.stateDir)
    }
    const tickets = status.available ? status.tickets : []
    const byId = new Map(tickets.map(ticket => [ticket.id, ticket]))
    // 只要还有非 ended 的工单在用这个线程，线程就没死；这条比消息上的 ticketId 更保守。
    const openThreads = new Set(tickets.filter(ticket => ticket.status !== 'ended').map(ticket => ticket.thread))
    for (const message of messages) {
      const at = messageAt(message)
      const ticketId = message.ticketId === undefined || message.ticketId === null
        ? undefined
        : String(message.ticketId)
      const thread = threadOf(message)
      const entry = {
        project: target.project ?? null,
        queueDir: target.queueDir,
        file: message.file,
        name: basename(String(message.file ?? '')),
        id: String(message.id ?? ''),
        kind: String(message.kind ?? ''),
        thread,
        ticketId,
        at: Number.isFinite(at) ? new Date(at).toISOString() : null,
        action: 'keep',
        reason: '',
      }
      if (!Number.isFinite(at)) {
        entry.reason = 'no readable timestamp'
        entries.push(entry)
        continue
      }
      if (at > cutoff) {
        entry.reason = 'younger than the cutoff'
        entries.push(entry)
        continue
      }
      if (!status.available) {
        entry.reason = `ticket state unavailable (${status.reason})`
        entries.push(entry)
        continue
      }
      if (ticketId !== undefined && ticketId !== '') {
        const ticket = byId.get(ticketId)
        if (ticket === undefined) {
          if (openThreads.has(thread)) {
            entry.reason = `ticket ${ticketId} not found; thread ${thread} still belongs to an open ticket`
          } else {
            entry.action = 'archive'
            entry.reason = `prune: ticket ${ticketId} not found and thread ${thread} has no open ticket`
          }
        } else if (ticket.status === 'ended') {
          entry.action = 'archive'
          entry.reason = `prune: ticket ${ticketId} ended`
        } else {
          entry.reason = `ticket ${ticketId} is ${ticket.status}`
        }
      } else if (openThreads.has(thread)) {
        entry.reason = `thread ${thread} has an open ticket`
      } else {
        entry.action = 'archive'
        entry.reason = `prune: thread ${thread} has no open ticket`
      }
      entries.push(entry)
    }
  }
  entries.sort((left, right) =>
    String(left.at ?? '').localeCompare(String(right.at ?? '')) ||
    String(left.queueDir).localeCompare(String(right.queueDir)) ||
    String(left.name).localeCompare(String(right.name)))
  return { cutoff, entries }
}

/**
 * 执行分类结果里标为 `archive` 的条目：逐条搬进对应队列的 `outbox/read/superseded/`，每条标记写清
 * 「谁 / 何时 / 为什么」。返回本次真正搬走的条数；分类里没有可归档的条目时不会创建任何目录。
 */
export async function applyOutboxPrune(entries, { by = 'wheelchair-agent outbox prune', at, logger } = {}) {
  const dirsByQueue = new Map()
  let archived = 0
  for (const entry of entries) {
    if (entry.action !== 'archive') continue
    let dirs = dirsByQueue.get(entry.queueDir)
    if (dirs === undefined) {
      dirs = dirsOf(entry.queueDir)
      dirsByQueue.set(entry.queueDir, dirs)
    }
    archived += await archiveSuperseded(dirs, [{ file: entry.file }], { by, at, reason: entry.reason, logger })
  }
  return archived
}

/** 主队列与同一 stateDir 下的 subspv outbox：注入器监听的两根，清理入口也必须覆盖。 */
export function pruneTargets({ roots, deployments }) {
  const byProject = new Map(deployments.map(entry => [entry.project, entry]))
  const targets = []
  for (const { project, root } of roots) {
    const entry = project === null
      ? deployments.find(item => item.queueDir === root)
      : byProject.get(project)
    const stateDir = typeof entry?.stateDir === 'string' ? entry.stateDir : undefined
    targets.push({ project, queueDir: root, stateDir })
    if (project !== null) targets.push({ project, queueDir: join(dirname(root), 'subspv'), stateDir })
  }
  return targets
}
