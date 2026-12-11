/**
 * Per-ticket status for the SPV-side status views.
 *
 * The SPV already knows how many queue files are waiting; it did not know what the tickets behind them
 * are doing. A queue count cannot tell "working" from "report is back and waiting for the SPV to merge"
 * or "stuck waiting for a trigger", which is exactly what an operator needs when a deployment reports
 * `0 running` while six tickets are open.
 *
 * This module is a **read-only** view of a deployment's `orchestrator.sqlite` (`<stateDir>/ticket`):
 * the only statement it runs is `SELECT`, the database is opened with `readOnly: true`, and a missing
 * or unreadable database degrades to `available: false` plus a reason. It never creates, migrates or
 * writes the database: a stale deployment (older superagent with no ticket table) must not look like
 * "zero tickets", and a status read must not be able to damage it either.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** One day, the default window for `includeEnded`. */
export const DAY_MS = 24 * 60 * 60 * 1000

/** The statuses a ticket can land in. `idle` is the honest remainder: no worker is holding it. */
export const TICKET_STATUS = Object.freeze({
  running: 'running',
  waiting: 'waiting-for-trigger',
  blocked: 'blocked',
  failed: 'failed',
  idle: 'idle',
  ended: 'ended',
})

/** Render order: the things a person can act on first, ended tickets last. */
const ORDER = Object.freeze({
  [TICKET_STATUS.waiting]: 0,
  [TICKET_STATUS.blocked]: 1,
  [TICKET_STATUS.failed]: 2,
  [TICKET_STATUS.running]: 3,
  [TICKET_STATUS.idle]: 4,
  [TICKET_STATUS.ended]: 5,
})

/** `<stateDir>/orchestrator.sqlite`, the superagent store that carries `ticket(id, value)`. */
export function ticketDatabasePath(stateDir) {
  const dir = String(stateDir ?? '').trim()
  if (dir === '') throw new Error('ticketDatabasePath needs a deployment state dir')
  return join(dir, 'orchestrator.sqlite')
}

function atOf(value) {
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

function threadOf(ticket) {
  const channel = Array.isArray(ticket?.channels) ? ticket.channels[0] : undefined
  return String(channel?.address?.thread ?? channel?.thread ?? ticket?.thread ?? 'main')
}

function latestReport(ticket) {
  const assignments = Array.isArray(ticket?.assignments) ? ticket.assignments : []
  const withReport = assignments.findLast(assignment => assignment?.report !== undefined && assignment?.report !== null)
  return withReport?.report ?? null
}

function runningAssignment(ticket) {
  const assignments = Array.isArray(ticket?.assignments) ? ticket.assignments : []
  return assignments.findLast(assignment => assignment?.state === 'running') ??
    assignments.at(-1) ??
    null
}

/**
 * A delivered-after-report assignment means the worker was woken again after it reported: the report is
 * a stale "waiting" marker, not a stuck ticket (the same rule `src/spv/inbox/idle.js` uses).
 */
function isBusy(assignment, report) {
  if (assignment?.state !== 'running' || report === null) return false
  const reportAt = atOf(report.at)
  const deliveredAt = atOf(assignment.deliveredAt)
  return Number.isFinite(reportAt) && Number.isFinite(deliveredAt) && deliveredAt >= reportAt
}

/**
 * Classify one stored ticket. Returns `null` when the ticket ended outside the requested window (or
 * ended at all, without `includeEnded`), so ended tickets are omitted rather than counted as running.
 *
 * Precedence is deliberate: a waiting/blocked/failed report describes the ticket better than its
 * assignment still being `running` (the worker holds the assignment until the ticket is merged), and
 * a busy re-delivery overrides a stale `waiting` report so a working worker is not shown as stuck.
 */
export function ticketStatusOf(ticket, { now = Date.now(), includeEnded = false, endedWindowMs = DAY_MS } = {}) {
  const report = latestReport(ticket)
  const assignment = runningAssignment(ticket)
  const ended = ticket?.ended

  if (ended !== undefined && ended !== null) {
    if (!includeEnded) return null
    const endedAt = atOf(ended.at)
    if (Number.isFinite(endedAt) && now - endedAt > endedWindowMs) return null
    return {
      id: String(ticket.id ?? ''),
      title: typeof ticket.title === 'string' ? ticket.title : null,
      thread: threadOf(ticket),
      status: TICKET_STATUS.ended,
      assignmentState: 'ended',
      reportState: typeof report?.state === 'string' ? report.state : null,
      since: Number.isFinite(endedAt) ? new Date(endedAt).toISOString() : (ticket.updatedAt ?? null),
    }
  }

  const reportState = typeof report?.state === 'string' ? report.state : null
  const assignmentState = typeof assignment?.state === 'string' ? assignment.state : null
  const busy = isBusy(assignment, report)
  let status
  if (reportState === 'waiting' && !busy) status = TICKET_STATUS.waiting
  else if (reportState === 'blocked') status = TICKET_STATUS.blocked
  else if (reportState === 'failed') status = TICKET_STATUS.failed
  else if (assignmentState === 'running') status = TICKET_STATUS.running
  else status = TICKET_STATUS.idle

  const since =
    status === TICKET_STATUS.waiting || status === TICKET_STATUS.blocked || status === TICKET_STATUS.failed
      ? report?.at
      : assignment?.startedAt ?? assignment?.createdAt ?? ticket?.updatedAt ?? ticket?.createdAt ?? null

  return {
    id: String(ticket.id ?? ''),
    title: typeof ticket.title === 'string' ? ticket.title : null,
    thread: threadOf(ticket),
    status,
    assignmentState,
    reportState,
    since: typeof since === 'string' ? since : null,
  }
}

/** Counts over an already-filtered ticket list. `running` includes waiting/blocked/failed assignments. */
export function ticketCounts(tickets) {
  const count = predicate => tickets.filter(predicate).length
  return {
    running: count(ticket => ticket.assignmentState === 'running'),
    waitingForTrigger: count(ticket => ticket.status === TICKET_STATUS.waiting),
    blocked: count(ticket => ticket.status === TICKET_STATUS.blocked),
    failed: count(ticket => ticket.status === TICKET_STATUS.failed),
    idle: count(ticket => ticket.status === TICKET_STATUS.idle),
    ended: count(ticket => ticket.status === TICKET_STATUS.ended),
  }
}

function unavailable(database, reason) {
  return { available: false, database, reason, tickets: [], counts: null }
}

/**
 * Read one deployment's tickets. Never throws for a missing/broken database: the caller must be able
 * to print `unknown`, not crash a status tool or invent a zero.
 */
export function readTicketStatus(stateDir, { now = Date.now(), includeEnded = false, endedWindowMs = DAY_MS } = {}) {
  const database = ticketDatabasePath(stateDir)
  if (!existsSync(database)) return unavailable(database, `no ticket database at ${database}`)

  let handle
  try {
    handle = new DatabaseSync(database, { readOnly: true })
    // The only database work in this module: one read-only SELECT. Do not add PRAGMA/journal setup
    // here; opening a read-only database must not create or migrate anything.
    const rows = handle.prepare('SELECT id, value FROM ticket').all()
    const tickets = []
    let invalid = 0
    for (const row of rows) {
      let ticket
      try {
        ticket = JSON.parse(String(row?.value ?? ''))
      } catch {
        invalid += 1
        continue
      }
      if (ticket === null || typeof ticket !== 'object' || Array.isArray(ticket)) {
        invalid += 1
        continue
      }
      const id = String(row?.id ?? ticket.id ?? '')
      if (id === '') {
        invalid += 1
        continue
      }
      const status = ticketStatusOf({ ...ticket, id }, { now, includeEnded, endedWindowMs })
      if (status !== null) tickets.push(status)
    }
    tickets.sort((left, right) =>
      (ORDER[left.status] ?? 99) - (ORDER[right.status] ?? 99) ||
      String(left.since ?? '').localeCompare(String(right.since ?? '')) ||
      left.id.localeCompare(right.id))
    return {
      available: true,
      database,
      tickets,
      counts: ticketCounts(tickets),
      ...(invalid > 0 ? { invalid } : {}),
    }
  } catch (error) {
    return unavailable(database, `cannot read tickets from ${database}: ${error?.message ?? error}`)
  } finally {
    try {
      handle?.close()
    } catch {
      // Closing a read-only handle cannot fail in a way worth masking the report.
    }
  }
}

/** `5d` / `1d6h` / `3h` / `12m`: a compact age for a status line. */
export function ageOf(at, now = Date.now()) {
  const parsed = atOf(at)
  if (!Number.isFinite(parsed)) return '0m'
  const ms = Math.max(0, now - parsed)
  if (ms < 60_000) return '0m'
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
  if (ms < DAY_MS) return `${Math.floor(ms / 3_600_000)}h`
  const days = Math.floor(ms / DAY_MS)
  const hours = Math.floor((ms % DAY_MS) / 3_600_000)
  return hours === 0 ? `${days}d` : `${days}d${hours}h`
}

/** One ticket as a status line, including the report state when a worker has reported. */
export function ticketLine(ticket) {
  const report = ticket.reportState ? `, report ${ticket.reportState}` : ''
  return `${ticket.id} [${ticket.status}] ${ticket.thread} (${ageOf(ticket.since)}${report})`
}
