/**
 * Per-ticket status for the SPV-side status views.
 *
 * The SPV already knows how many queue files are waiting; it did not know what the tickets behind them
 * are doing. A queue count cannot tell "working" from "report is back and waiting for the SPV to merge"
 * or "stuck waiting for a trigger", which is exactly what an operator needs when a deployment reports
 * `0 running` while six tickets are open.
 *
 * This module is a **read-only** view of a deployment's `orchestrator.sqlite` (`<stateDir>/ticket`):
 * the only statement it runs is `SELECT`, a copy of the database is opened with `readOnly: true`, and a
 * missing or unreadable database degrades to `available: false` plus a reason. It never creates,
 * migrates or writes the deployment's database: a stale deployment (older superagent with no ticket
 * table) must not look like "zero tickets", and a status read must not leave `-wal`/`-shm` files in a
 * deployment directory (a WAL database opened from a read-only directory can also fail with
 * `attempt to write a readonly database`).
 */
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The clone directory recorded on a ticket, in whichever shape exposed it: dsh-superagent's domain record
 * nests it under `execution.directory`, while the management API's ticket detail puts the same path at the
 * top level (`directory`). Both are accepted everywhere; the nested field wins when both are present.
 *
 * Returns the field as found so a caller can tell "no directory recorded" (`undefined`/`null`) from
 * "something unusable is recorded" (a non-string, or an empty string), which must fail closed.
 */
export function ticketDirectoryField(ticket) {
  return ticket?.execution?.directory ?? ticket?.directory
}

/** `ticketDirectoryField()` as trimmed text; '' when the ticket records no usable clone directory. */
export function ticketDirectory(ticket) {
  const value = ticketDirectoryField(ticket)
  return typeof value === 'string' ? value.trim() : ''
}

/** One day, the default window for `includeEnded`. */
export const DAY_MS = 24 * 60 * 60 * 1000

/** The statuses a ticket can land in. `idle` is the honest remainder: no worker is holding it. */
export const TICKET_STATUS = Object.freeze({
  working: 'working',
  waiting: 'waiting-for-trigger',
  ready: 'ready-for-review',
  needsPerson: 'needs-person',
  failed: 'failed',
  queued: 'queued',
  idle: 'idle',
  ended: 'ended',
})

/** Render order: the things a person can act on first, ended tickets last. */
const ORDER = Object.freeze({
  [TICKET_STATUS.needsPerson]: 0,
  [TICKET_STATUS.waiting]: 1,
  [TICKET_STATUS.ready]: 2,
  [TICKET_STATUS.failed]: 3,
  [TICKET_STATUS.working]: 4,
  [TICKET_STATUS.queued]: 5,
  [TICKET_STATUS.idle]: 6,
  [TICKET_STATUS.ended]: 7,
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

function latestAssignment(ticket) {
  const assignments = Array.isArray(ticket?.assignments) ? ticket.assignments : []
  return assignments.at(-1) ?? null
}

function latestReport(ticket) {
  return latestAssignment(ticket)?.report ?? null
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

/** Mirrors superagent's `waitsForPerson`: a blocked/failed report only holds the ticket until a person replies. */
function waitsForPerson(ticket, report) {
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  const reportAt = atOf(report.at)
  if (!Number.isFinite(reportAt)) return true
  return !(Array.isArray(ticket?.inputs) ? ticket.inputs : []).some(input =>
    input?.kind === 'trigger' && input?.human === true && input?.context !== true &&
    typeof input?.at === 'string' && input.at > report.at)
}

/**
 * Classify one stored ticket, following dsh-superagent's `ticketStage()` order: ended, failed delivery,
 * attention, ready report, a blocked/failed report that still waits for a person, pending, then working
 * or idle. `waiting-for-trigger` is the one local refinement: a waiting report whose assignment was
 * re-delivered after the report is a working ticket, not a stuck one.
 *
 * Returns `null` when the ticket ended outside the requested window (or ended at all, without
 * `includeEnded`), so ended tickets are omitted rather than counted as running.
 */
export function ticketStatusOf(ticket, { now = Date.now(), includeEnded = false, endedWindowMs = DAY_MS } = {}) {
  const report = latestReport(ticket)
  const assignment = latestAssignment(ticket)
  const ended = ticket?.ended
  const reportState = typeof report?.state === 'string' ? report.state : null
  const assignmentState = typeof assignment?.state === 'string' ? assignment.state : null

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
      reportState,
      since: Number.isFinite(endedAt) ? new Date(endedAt).toISOString() : (ticket.updatedAt ?? null),
    }
  }

  const deliveryFailed = ticket?.delivery !== undefined && ticket?.delivery !== null
  const attention = ticket?.attention !== undefined && ticket?.attention !== null
  const busy = isBusy(assignment, report)
  let status
  if (deliveryFailed) status = TICKET_STATUS.needsPerson
  else if (attention) status = TICKET_STATUS.needsPerson
  else if (reportState === 'ready') status = TICKET_STATUS.ready
  else if ((reportState === 'blocked' || reportState === 'failed') && waitsForPerson(ticket, report)) {
    status = reportState === 'blocked' ? TICKET_STATUS.needsPerson : TICKET_STATUS.failed
  } else if (assignment === null || assignmentState === 'pending') status = TICKET_STATUS.queued
  else if (reportState === 'waiting' && assignmentState !== 'ended') {
    status = busy ? TICKET_STATUS.working : TICKET_STATUS.waiting
  } else if (assignmentState === 'ended') status = TICKET_STATUS.idle
  else status = TICKET_STATUS.working

  let since
  if (status === TICKET_STATUS.waiting || status === TICKET_STATUS.ready || status === TICKET_STATUS.failed) {
    since = report?.at
  } else if (status === TICKET_STATUS.needsPerson) {
    since = attention ? ticket.attention?.at : deliveryFailed ? ticket.delivery?.at : report?.at
  } else if (status === TICKET_STATUS.queued) {
    since = assignment?.createdAt ?? ticket?.createdAt
  } else if (status === TICKET_STATUS.idle) {
    since = assignment?.endedAt ?? ticket?.updatedAt
  } else {
    since = assignment?.startedAt ?? assignment?.createdAt ?? ticket?.updatedAt ?? ticket?.createdAt
  }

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

/** Counts over an already-filtered ticket list. */
export function ticketCounts(tickets) {
  const count = status => tickets.filter(ticket => ticket.status === status).length
  const working = count(TICKET_STATUS.working)
  return {
    working,
    running: working,
    waitingForTrigger: count(TICKET_STATUS.waiting),
    readyForReview: count(TICKET_STATUS.ready),
    needsPerson: count(TICKET_STATUS.needsPerson),
    failed: count(TICKET_STATUS.failed),
    queued: count(TICKET_STATUS.queued),
    idle: count(TICKET_STATUS.idle),
    ended: count(TICKET_STATUS.ended),
  }
}

function unavailable(database, reason) {
  return { available: false, database, reason, tickets: [], counts: null }
}

/**
 * Copy the database (and its WAL sidecars) into a private temp directory, then open the copy read-only.
 * Copying is a read of the deployment directory, so a 0555 directory works; opening the copy in a
 * writable temp directory lets SQLite read a WAL database without writing `-shm`/`-wal` next to it.
 */
async function copyDatabase(database) {
  const tempDir = await mkdtemp(join(tmpdir(), 'wca-tickets-'))
  const copy = join(tempDir, 'orchestrator.sqlite')
  try {
    await copyFile(database, copy)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(database + suffix)) await copyFile(database + suffix, copy + suffix)
    }
    return { tempDir, copy }
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true })
    throw error
  }
}

/**
 * Read one deployment's tickets. Never throws for a missing/broken database: the caller must be able
 * to print `unknown`, not crash a status tool or invent a zero.
 */
export async function readTicketStatus(stateDir, { now = Date.now(), includeEnded = false, endedWindowMs = DAY_MS } = {}) {
  const database = ticketDatabasePath(stateDir)
  if (!existsSync(database)) return unavailable(database, `no ticket database at ${database}`)

  let sqlite
  try {
    // Lazy: a build without `node:sqlite` must still load the SPV tools and report `unknown`.
    sqlite = await import('node:sqlite')
  } catch (error) {
    return unavailable(database, `node:sqlite is unavailable: ${error?.message ?? error}`)
  }

  let tempDir
  let handle
  try {
    const copied = await copyDatabase(database)
    tempDir = copied.tempDir
    handle = new sqlite.DatabaseSync(copied.copy, { readOnly: true })
    // The only database work in this module: one read-only SELECT. Do not add PRAGMA/journal setup
    // here; opening a read-only copy must not create or migrate anything.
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
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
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
