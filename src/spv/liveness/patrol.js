/**
 * One liveness patrol round: read the four planes, find `running` assignments whose owner is not
 * running, and report each one exactly once.
 *
 * Report-once is a cursor (`<dataRoot>/records/liveness.json`) keyed by
 * `ticketId:assignmentId:liveness`, so a still-stale ticket is not re-reported on the next poll, and a
 * recovered ticket never re-enters the report set. The report itself is the same path as a worker
 * failure: one `anomaly` in `wca-box` plus one notice to the dispatcher's inbox.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { safeSummary } from '../inbox/failures.js'
import { createFailureMessage } from '../inbox/messages.js'
import { addEntry, KIND_ANOMALY } from '../../shared/box.js'
import { listDispatches } from '../../shared/dispatch-ledger.js'
import { causeAction, CAUSE_LABELS } from './cause.js'
import { findCard } from './interrupt.js'
import { deploymentPlanes, livenessConfig, staleAssignments } from './planes.js'
import { openTickets } from './tickets.js'

/** The cursor file, next to the failure/end cursors. */
export const LIVENESS_CURSOR = 'liveness.json'

/** Read the cursor; a corrupt file is treated as empty (no reports were lost that a re-report helps). */
export async function readLivenessCursor(file, log = () => {}) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`warning: liveness cursor ${file} is unreadable (${messageOf(error)}); starting empty`)
    return {}
  }
}

async function writeCursor(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

/** The body the operator sees; it names the fact that disagrees, not just the word "stale". */
export function staleBody(stale, entryId) {
  const cause = stale.cause ?? 'interrupt'
  return [
    `工单 ${stale.ticketTitle === '' ? stale.ticketId : `${stale.ticketTitle}（${stale.ticketId}）`} 的 assignment ${stale.assignmentId} 仍是 running，但没有活动。`,
    `最后活动：${stale.lastAt}（${Math.round(stale.ageMs / 60000)} 分钟前）。`,
    `派单方：${stale.queue}${stale.queueId === '' ? '' : `（${stale.queueId}）`}；判定：${stale.plane}（${stale.planeReason}）。`,
    ...(stale.project === '' ? [] : [`项目：${stale.project}`]),
    `原因分类：${cause}（${CAUSE_LABELS[cause] ?? cause}）。`,
    `处置：${causeAction(cause, stale.ticketId)}`,
    `已记入 wca-box：${entryId}（anomaly 保持 open，直到被 resolve）。`,
  ].join('\n')
}

function noticeTitle(stale) {
  const title = safeSummary(stale.ticketTitle) || '(无标题)'
  const short = stale.assignmentId.slice(0, 8)
  // The acceptance contract: the classification name and the raw (safeSummary-truncated) summary
  // both live in the title, so the operator sees "why" without opening the detail.
  return `worker 掉了（${stale.cause ?? 'interrupt'}）：${title} / ${short}`
}

/**
 * The patrol. `deps` carries the plane/fetch seams the tests inject; `now` is a Date or ISO string.
 * Returns counts plus the plane snapshot and the stale list (the retry ladder consumes the latter).
 */
export async function scanLiveness({
  entry,
  dataRoot,
  inboxRoot,
  tickets,
  now = new Date().toISOString(),
  config = livenessConfig(),
  deps = {},
  log = () => {},
} = {}) {
  const counts = { recorded: 0, injected: 0, injectionFailed: 0, duplicates: 0, stale: [] }
  const at = typeof now === 'string' ? now : new Date(now).toISOString()
  if (entry === null || entry === undefined) {
    return { ...counts, planes: null, tickets: [] }
  }
  const planes = await deploymentPlanes(entry, { now: Date.parse(at), dshHome: deps.dshHome, config, deps })
  // The dispatch ledger is the authoritative index for a dispatch's identity, owner, project,
  // thread and state. Reading it is best-effort: a missing ledger, an old wca-tools binary or an
  // unreadable database degrades to the ticket-scope heuristic, never to a failed patrol.
  const ledger = await readLedger({ dataRoot, deps })
  // Read the log hint whenever the log is readable, not only when the session plane is stale: a fresh
  // log can already contain the provider error that killed the worker, and stale assignments fire at
  // 30m while a healthy session log may idle for a day.
  const logText = await readTail(planes.session.facts?.path, deps.readFile)
  const cursorPath = typeof dataRoot === 'string' && dataRoot !== '' ? join(dataRoot, 'records', LIVENESS_CURSOR) : null
  const cursor = cursorPath === null ? {} : await readLivenessCursor(cursorPath, log)
  const known = cursor.tickets ?? {}
  // The watcher already fetched the open tickets for the failure/end scans this round, so `tickets` is
  // authoritative when it is an array (possibly empty). Assignment details of unchanged tickets are
  // cached in the cursor: the scans only refetch a ticket whose `updatedAt` moved, but staleness is a
  // function of time, so every poll re-evaluates the known assignments without a second request.
  //
  // Exception: a cold patrol (fresh `liveness.json`) behind a warm failure cursor gets `tickets: []`
  // from `failedTickets()` — it only returns changed tickets. Treating that empty array as
  // authoritative would never see the stale assignments the patrol exists for, so fetch once when both
  // the argument and the cache are empty. Steady state keeps the no-extra-request property.
  const fromScan = Array.isArray(tickets)
  const authoritative = fromScan && !(tickets.length === 0 && Object.keys(known).length === 0)
  const fetched = authoritative ? { tickets } : await openTickets({ port: entry.port, fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs })
  if (fetched.error !== undefined) log(`warning: liveness patrol: cannot read tickets (${fetched.error})`)
  const merged = new Map()
  for (const [id, value] of Object.entries(known)) {
    if (value === null || typeof value !== 'object') continue
    const seen = Date.parse(value.seenAt ?? '')
    if (Number.isFinite(seen) && Date.parse(at) - seen > 7 * 24 * 60 * 60 * 1000) continue
    merged.set(id, value)
  }
  for (const ticket of fetched.tickets ?? []) {
    if (ticket === null || typeof ticket !== 'object') continue
    merged.set(String(ticket.id ?? ''), {
      id: String(ticket.id ?? ''),
      title: String(ticket.title ?? ''),
      ended: ticket.ended ?? null,
      updatedAt: ticket.updatedAt ?? null,
      mandate: ticket.mandate ?? null,
      assignments: Array.isArray(ticket.assignments) ? ticket.assignments : [],
      seenAt: at,
    })
  }
  const evaluated = [...merged.values()]
  const stale = staleAssignments({
    tickets: evaluated,
    planes,
    ledger: ledger.rows,
    now: Date.parse(at),
    staleMs: config.staleMs,
    logText,
  })
  counts.stale = stale
  if (cursorPath === null) return { ...counts, planes, ledger, tickets: evaluated }
  const reported = cursor.reported ?? {}
  const persist = async () => {
    cursor.reported = reported
    cursor.tickets = Object.fromEntries(merged)
    cursor.lastPatrol = {
      at,
      ledger: { state: ledger.state, present: ledger.present, dispatches: ledger.dispatches },
      planes: Object.fromEntries(Object.entries(planes).map(([name, value]) => [name, { state: value.state, reason: value.reason }])),
    }
    await writeCursor(cursorPath, cursor)
  }
  for (const item of stale) {
    const key = `${item.ticketId}:${item.assignmentId}:liveness`
    const previous = reported[key]
    if (previous !== undefined && previous.injected === true) {
      counts.duplicates += 1
      continue
    }
    let boxId = previous?.boxId ?? null
    try {
      if (boxId === null) {
        // Adopt the anomaly already on record for this assignment (the failure notice or an earlier
        // patrol) instead of adding a second one; create it only when there is none.
        const existing = await findCard({ dataRoot, ticketId: item.ticketId, assignmentId: item.assignmentId, now: at, log })
        // A stale snapshot cannot prove the card is absent; retry this item next round instead of
        // creating a duplicate.
        if (existing?.stale === true) continue
        let created = false
        if (existing?.id !== undefined && existing.id !== null) {
          boxId = existing.id
        } else {
          const boxEntry = await addEntry(dataRoot, {
            kind: KIND_ANOMALY,
            title: noticeTitle(item),
            detail: staleBody(item, '本条目'),
            ...(item.project === '' ? {} : { project: item.project }),
            thread: item.thread,
            ticket: item.ticketId,
            assignment: item.assignmentId,
            source: 'liveness',
            now: at,
          })
          boxId = boxEntry?.id ?? null
          created = true
        }
        if (boxId === null) throw new Error('wca-box returned no entry id')
        reported[key] = { at, ticket: item.ticketId, assignment: item.assignmentId, cause: item.cause, plane: item.plane, boxId, injected: false }
        if (created) counts.recorded += 1
        // Persist `{id, injected:false}` *before* injecting: a crash here leaves one card that the next
        // poll injects, never a second anomaly.
        await persist()
        if (typeof deps.afterBox === 'function') await deps.afterBox({ key, boxId })
      }
    } catch (error) {
      log(`warning: liveness patrol: ${item.ticketId}/${item.assignmentId}: could not enter wca-box (${messageOf(error)}); retried next poll`)
      continue
    }
    try {
      await createFailureMessage(inboxRoot, { title: noticeTitle(item), body: staleBody(item, boxId), thread: item.thread })
      counts.injected += 1
      log(`liveness ${item.ticketId}/${item.assignmentId}: recorded ${boxId} and injected to ${item.queue}`)
      if (typeof deps.afterInject === 'function') await deps.afterInject({ key, boxId })
      reported[key].injected = true
      await persist()
    } catch (error) {
      // The card stays recorded with `injected:false`, so the next poll retries the notice instead of
      // adding another anomaly. Notices are at-least-once; the box entry is exactly-once.
      counts.injectionFailed += 1
      log(`warning: liveness patrol: ${item.ticketId}/${item.assignmentId}: anomaly ${boxId} stays open, injection failed (${messageOf(error)})`)
    }
  }
  try {
    await persist()
  } catch (error) {
    log(`warning: liveness patrol: could not write ${cursorPath} (${messageOf(error)})`)
  }
  return { ...counts, planes, ledger, tickets: evaluated }
}

/**
 * Read the ledger index for the patrol: `ok` (a present ledger), `absent` (no ledger/table yet),
 * `unavailable` (old binary, unreadable/corrupt database) or `skipped` (no data root to anchor the
 * default database). The patrol never throws from this read; the ticket-scope heuristic is the
 * fallback.
 */
async function readLedger({ dataRoot, deps }) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return { state: 'skipped', present: false, dispatches: 0, rows: [] }
  const env = deps.ledgerEnv ?? process.env
  const options = { dataRoot, env }
  if (typeof deps.ledgerBinary === 'string' && deps.ledgerBinary !== '') options.binary = deps.ledgerBinary
  try {
    const result = await listDispatches(options)
    if (result.ok !== true) {
      return { state: 'unavailable', present: false, dispatches: 0, rows: [], reason: result.message ?? result.code ?? 'ledger query failed' }
    }
    const rows = Array.isArray(result.dispatches) ? result.dispatches : []
    return { state: result.present === true ? 'ok' : 'absent', present: result.present === true, dispatches: rows.length, rows }
  } catch (error) {
    return { state: 'unavailable', present: false, dispatches: 0, rows: [], reason: messageOf(error) }
  }
}

/** Last few KB of a log, for a cause hint; a missing log is simply no hint. */
async function readTail(path, readFileImpl) {
  if (typeof path !== 'string' || path === '') return ''
  const reader = readFileImpl ?? readFile
  try {
    const text = await reader(path, 'utf8')
    return String(text).slice(-4000)
  } catch {
    return ''
  }
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
