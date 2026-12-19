/**
 * The supervisor retry ladder.
 *
 * A failed worker (or an interrupt-ended/stale one) becomes a record in
 * `<dataRoot>/records/retries.json`; the record survives restarts and is the only source of truth for
 * "when is the next attempt". Attempts follow `retry.ladder` (default 1m, 5m, 15m) and then
 * `retry.tail` (default 15m) forever — there is no attempt cap and no give-up. A provider preflight
 * gates every attempt: credit/rate verdicts do **not** consume a rung, they wait for the tail and
 * probe again; network verdicts do consume the ladder.
 *
 * Visibility is one mailbox anomaly per ticket+assignment, appended to on every attempt and on one
 * 24h reminder — never a new entry per attempt. Stopping only happens when the retry endpoint says
 * `notRetryable` (the exact unmet condition is recorded) or the operator runs
 * `wheelchair-agent retry --stop`.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { addEntry, KIND_ANOMALY, searchEntries } from '../../shared/box.js'
import { livenessOp } from '../../shared/queue.js'
import { deliverNotice, failureNoticeId, noticeId, queueDirs } from '../inbox/notify.js'
import { queueKind } from '../inbox/failures.js'
import { appendEntryDetail } from './box-update.js'
import { causeOfAssignment, causeTitle, retryableCause, CAUSE_LABELS } from './cause.js'
import {
  announceAttempt,
  ensureCard,
  findCard,
  mustFailCard,
  resolveCard,
  stripRetrySuffix,
} from './interrupt.js'
import { preflight as runPreflight } from './preflight.js'
import { latestAssignment, postRetry, retryBlocker, ticketById } from './tickets.js'

/** The ledger, next to the liveness/failure cursors. */
const RETRY_FILE = 'retries.json'
/** Spec default; a missing tail still runs (the last rung is the fallback). */
const DEFAULT_LADDER = ['1m', '5m', '15m']
const DEFAULT_TAIL = '15m'
/** One reminder line per consecutive 24h, per record. */
const REMIND_MS = 24 * 60 * 60 * 1000

/**
 * `15m`/`90s`/`2h`; a bare number means minutes (the spec writes the ladder as `["1m","5m","15m"]`,
 * but an operator typing `15` should get 15 minutes, not 15 milliseconds).
 */
export function parseDuration(value) {
  return livenessOp({ op: 'duration', value: value ?? null }).ms
}

/** Resolve `retry.ladder` / `retry.tail` from injected settings values, then env, then the defaults. */
export function retryConfig({ env = process.env, values } = {}) {
  return livenessOp({ op: 'retry-config', env, values: values ?? null })
}

/** The wait before the n-th (1-based) attempt; beyond the ladder it is the tail, forever. */
export function rungFor(attempt, { ladder = DEFAULT_LADDER.map(parseDuration), tail = parseDuration(DEFAULT_TAIL) } = {}) {
  return livenessOp({ op: 'rung', attempt, ladder, tail }).ms
}

function emptyLedger() {
  return { version: 1, retries: {}, mustFail: {} }
}

/** Read the ledger; a corrupt file is empty (a fresh record is better than a stuck patrol). */
export async function readRetries(dataRoot, log = () => {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return emptyLedger()
  const file = join(dataRoot, 'records', RETRY_FILE)
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return emptyLedger()
    if (value.retries === null || typeof value.retries !== 'object' || Array.isArray(value.retries)) value.retries = {}
    if (value.mustFail === null || typeof value.mustFail !== 'object' || Array.isArray(value.mustFail)) value.mustFail = {}
    return value
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`warning: retry ledger ${file} is unreadable (${messageOf(error)}); starting empty`)
    return emptyLedger()
  }
}

/** Atomic temp+rename, the same contract the other ledgers use. */
export async function writeRetries(dataRoot, ledger) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return
  const file = join(dataRoot, 'records', RETRY_FILE)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

/** The ledger key: one ladder per (ticket, assignment); a retried ticket gets a new assignment. */
export function retryKey(ticketId, assignmentId) {
  return `${ticketId}:${assignmentId}`
}

/**
 * `mode` decides what the record *does* when it comes due. `retry` (the default) POSTs the retry
 * endpoint. `host-resume` is created by the liveness patrol for a stale assignment: the host is down,
 * and the upstream `canRetry` refuses a `running` assignment, so posting would fake a `notRetryable`
 * stop. A host-resume record watches the ticket until the host comes back (`recovered`), the
 * assignment ends (switches to `mode: 'retry'` and continues in the same tick), or a new assignment
 * takes over.
 */
function newRecord({ ticket, assignment, cause, now, config, title, project, thread, mode = 'retry', dispatcher = 'spv' }) {
  const dueAt = iso(Date.parse(now) + config.ladder[0])
  return {
    ticketId: String(ticket.id ?? ''),
    assignmentId: String(assignment.id ?? ''),
    project,
    thread,
    title,
    mode,
    dispatcher,
    lastCause: cause,
    // `attempts` counts every fired attempt (including a credit/rate probe that waited instead of
    // posting), because it drives the operator-facing title/notes. `rungs` counts only the attempts
    // that consumed a ladder rung; a credit/rate wait must not burn one.
    attempts: 0,
    rungs: 0,
    // The cause belongs in the title from the first line: the operator must see why it is retrying.
    baseTitle: causeTitle(cause, title),
    cardId: null,
    cardInjected: false,
    state: 'waiting',
    createdAt: now,
    updatedAt: now,
    nextAt: dueAt,
    reminderAt: now,
    history: [{ at: now, event: 'scheduled', cause, nextAt: dueAt }],
  }
}

/**
 * Add records for failures and for stale assignments. Idempotent by key, so the same failure scanned
 * on the next poll does not reset its ladder. Only retryable causes enter; `blocked` reports do not
 * (the worker is waiting for a person, not for the provider).
 */
export async function enqueueRetries({
  tickets = [],
  stale = [],
  dataRoot,
  entry = null,
  spvQueueDir,
  subspvQueueDir,
  now = new Date().toISOString(),
  config = retryConfig(),
  log = () => {},
} = {}) {
  const ledger = await readRetries(dataRoot, log)
  let created = 0
  let refused = 0
  const dirs = queueDirs({ entry, spvQueueDir, subspvQueueDir })
  const add = (ticket, assignment, cause) => {
    const key = retryKey(ticket.id, assignment.id)
    if (ledger.retries[key] !== undefined) return
    ledger.retries[key] = newRecord({
      ticket,
      assignment,
      cause,
      now,
      config,
      title: String(ticket.title ?? ''),
      project: String(ticket.mandate?.basis?.scope?.project ?? ''),
      thread: String(ticket.mandate?.basis?.scope?.thread ?? 'main'),
      dispatcher: dispatcherOf(ticket, dirs),
    })
    created += 1
    log(`retry ${key}: scheduled (${cause}) at ${ledger.retries[key].nextAt}`)
  }
  for (const ticket of tickets) {
    const assignment = latestAssignment(ticket)
    if (assignment === undefined) continue
    if (assignment.state !== 'ended') continue
    // A closed ticket is not waiting for the provider any more, and a ticket the retry endpoint would
    // refuse must not enter the ladder: stop conditions are decided when the ticket is known, not
    // discovered as a `notRetryable` refusal later.
    if (ticket.ended !== undefined && ticket.ended !== null && ticket.ended !== false) continue
    if (retryBlocker(ticket) !== null) continue
    const cause = causeOfAssignment(assignment)
    if (!retryableCause(cause)) {
      // The 100%-fail real interruption (dead key, context too long, malformed body): no ladder, no
      // loop. It still gets exactly one card with the reason, and that note is appended once by the
      // `mustFail` map below (the #107 failure anomaly, if any, is adopted; no second entry).
      const key = retryKey(ticket.id, assignment.id)
      if (ledger.mustFail[key] !== undefined) continue
      const reason = `${CAUSE_LABELS[cause] ?? cause}（${cause}）`
      const thread = String(ticket.mandate?.basis?.scope?.thread ?? 'main')
      const dispatcher = dispatcherOf(ticket, dirs)
      const card = await ensureCard({
        dataRoot,
        ticketId: String(ticket.id ?? ''),
        assignmentId: String(assignment.id ?? ''),
        title: causeTitle(cause, ticket.title),
        detail: `工单 ${ticket.id} 的 assignment ${assignment.id} 中断：${reason}。`,
        cause,
        thread,
        project: String(ticket.mandate?.basis?.scope?.project ?? ''),
        source: 'retry',
        now,
        log,
      })
      if (card.id !== null) await mustFailCard({ dataRoot, cardId: card.id, reason, now, log })
      const notice = await notifyTerminal({
        dataRoot,
        dirs,
        ticketId: String(ticket.id ?? ''),
        assignmentId: String(assignment.id ?? ''),
        dispatcher,
        thread,
        cause,
        reason,
        entryId: card.id ?? null,
        at: now,
        log,
      })
      ledger.mustFail[key] = { at: now, cause, cardId: card.id ?? null, notified: notice }
      refused += 1
      log(`retry ${key}: not retryable (${cause}); recorded the must-fail outcome on ${card.id ?? 'no card'}${notice ? ' and notified the dispatcher' : ''}`)
      continue
    }
    add(ticket, assignment, cause)
  }
  for (const item of stale) {
    const key = retryKey(item.ticketId, item.assignmentId)
    if (ledger.retries[key] !== undefined) continue
    ledger.retries[key] = newRecord({
      ticket: { id: item.ticketId, title: item.ticketTitle, mandate: { basis: { scope: { project: item.project, thread: item.thread } } } },
      assignment: { id: item.assignmentId },
      cause: item.cause ?? 'interrupt',
      now,
      config,
      title: item.ticketTitle,
      project: item.project,
      thread: item.thread,
      mode: 'host-resume',
      dispatcher: item.queue === 'subspv' ? 'subspv' : 'spv',
    })
    created += 1
    log(`retry ${key}: watching the stale assignment for host resume (${item.cause ?? 'interrupt'})`)
  }
  if (created > 0 || refused > 0) await writeRetries(dataRoot, ledger)
  return { created, refused, total: Object.keys(ledger.retries).length }
}

/**
 * Tell the operator, in the same anomaly body, what the ladder just did. Uses the stored box id when
 * it still exists, else searches by assignment, else creates the one anomaly for a record that had no
 * failure notice (an interrupt-ended or stale assignment).
 */
async function note({ dataRoot, record, line, now, log }) {
  const boxId = record.boxId
  if (typeof boxId === 'string' && boxId !== '') {
    try {
      if (await appendEntryDetail(dataRoot, { id: boxId, line, now })) return boxId
    } catch (error) {
      log(`warning: retry ${record.ticketId}/${record.assignmentId}: append to ${boxId} failed (${messageOf(error)})`)
    }
  }
  try {
    const found = await searchEntries(dataRoot, { query: record.assignmentId, status: 'all', now })
    const matches = (Array.isArray(found?.entries) ? found.entries : [])
      .filter(entry => entry?.ticket === record.ticketId && entry?.assignment === record.assignmentId)
      .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')))
    const match = matches[matches.length - 1]
    if (match !== undefined) {
      record.boxId = match.id
      await appendEntryDetail(dataRoot, { id: match.id, line, now })
      return match.id
    }
  } catch (error) {
    log(`warning: retry ${record.ticketId}/${record.assignmentId}: box search failed (${messageOf(error)})`)
  }
  try {
    const entry = await addEntry(dataRoot, {
      kind: KIND_ANOMALY,
      title: causeTitle(record.lastCause, record.title),
      detail: line,
      ...(record.project === '' ? {} : { project: record.project }),
      thread: record.thread,
      ticket: record.ticketId,
      assignment: record.assignmentId,
      source: 'retry',
      now,
    })
    record.boxId = entry.id
    return entry.id
  } catch (error) {
    log(`warning: retry ${record.ticketId}/${record.assignmentId}: could not create anomaly (${messageOf(error)})`)
    return null
  }
}

/**
 * The `host-resume` watch. A stale assignment is `running` while its host is down; the upstream
 * `canRetry` refuses a running assignment, so posting would produce a fake `notRetryable` stop. This
 * waits for evidence that the host came back:
 *   - the latest assignment id changed (the host restarted and took over) => `recovered`;
 *   - the assignment's last activity moved past the record's `createdAt` => `recovered`;
 *   - the assignment is no longer running (it ended/failed while we watched) => `retry`, so the
 *     caller falls through to the normal blocker/preflight/postRetry path in the same tick;
 *   - otherwise wait the tail and say so at most once per 24h. Never calls `postRetry`.
 */
async function watchHostResume({ record, current, readError, at, nowMs, config, dataRoot, log, note }) {
  const wait = async line => {
    record.nextAt = iso(nowMs + config.tail)
    record.updatedAt = at
    const due = Date.parse(record.hostNotedAt ?? '') || 0
    if (nowMs - due < REMIND_MS) return { action: 'waiting', dirty: true }
    record.hostNotedAt = at
    record.history.push({ at, event: 'host-wait', nextAt: record.nextAt })
    await note({ dataRoot, record, line, now: at, log })
    return { action: 'waiting', dirty: true }
  }
  if (current === null) {
    const detail = readError === null || readError === undefined ? '工单暂时读不到' : `读工单失败：${messageOf(readError)}`
    return wait(`宿主仍未恢复：${detail}；继续等待，不调用 retry 接口（下次 ${record.nextAt}）。`)
  }
  const assignment = latestAssignment(current)
  if (assignment === undefined) {
    return wait('宿主仍未恢复：工单还没有 assignment；继续等待宿主把它重新挂上（不调用 retry 接口）。')
  }
  if (String(assignment.id) !== String(record.assignmentId)) {
    record.state = 'recovered'
    record.nextAt = null
    record.updatedAt = at
    record.history.push({ at, event: 'recovered', assignmentId: assignment.id })
    await note({ dataRoot, record, line: `宿主已重启并接管（新 assignment ${assignment.id}）；本记录结束。`, now: at, log })
    return { action: 'recovered', dirty: true }
  }
  if (assignment.state !== 'running') {
    record.mode = 'retry'
    record.updatedAt = at
    record.history.push({ at, event: 'host-resume', assignmentState: assignment.state })
    return { action: 'retry', dirty: true }
  }
  const moved = [current.updatedAt, assignment.startedAt, assignment.deliveredAt, assignment.report?.at]
    .map(value => Date.parse(value ?? ''))
    .filter(value => Number.isFinite(value))
    .some(value => value > Date.parse(record.createdAt))
  if (moved) {
    record.state = 'recovered'
    record.nextAt = null
    record.updatedAt = at
    record.history.push({ at, event: 'recovered', activityAt: current.updatedAt ?? assignment.report?.at ?? null })
    await note({ dataRoot, record, line: `宿主已重启并接管（assignment ${assignment.id} 又有活动）；本记录结束。`, now: at, log })
    return { action: 'recovered', dirty: true }
  }
  return wait(
    `宿主仍未恢复：assignment ${assignment.id} 仍是 running，upstream canRetry 不允许对 running assignment ` +
      '发 retry；dsh-superagent 会在宿主恢复时用 executor.resume() 重启它，这里只等待、不 POST（下次探测 ' +
      `${record.nextAt}）。`,
  )
}

/** The single anomaly for this record: adopt the one on record, or create the first one. */
async function cardFor({ dataRoot, record, cause, at, log }) {
  if (typeof record.cardId === 'string' && record.cardId !== '') return record.cardId
  const found = await findCard({ dataRoot, ticketId: record.ticketId, assignmentId: record.assignmentId, now: at, log })
  // Stale snapshot: do not create a second card; the next liveness round retries.
  if (found?.stale === true) return null
  if (found !== null) {
    record.cardId = found.id
    record.baseTitle = stripRetrySuffix(found.title)
    return found.id
  }
  const base = record.baseTitle ?? causeTitle(cause, record.title)
  const ensured = await ensureCard({
    dataRoot,
    ticketId: record.ticketId,
    assignmentId: record.assignmentId,
    title: base,
    detail: `工单 ${record.ticketId} 的 assignment ${record.assignmentId} 中断：${CAUSE_LABELS[cause] ?? cause}。`,
    cause,
    thread: record.thread,
    project: record.project,
    source: 'retry',
    now: at,
    log,
  })
  if (ensured.id !== null) {
    record.cardId = ensured.id
    record.baseTitle = stripRetrySuffix(ensured.entry?.title ?? base)
  }
  return ensured.id ?? null
}

/**
 * Tell the operator through the same card. Attempts 1–3 are silent (the card exists, open); from the
 * fourth the title carries the next time, one line is appended, and the persisted `cardInjected`
 * flag keeps the dispatcher notice to exactly one per card.
 */
async function announceTick({ dataRoot, dirs, record, cause, reason, at, log }) {
  // The card is created on the first fired attempt; `announceAttempt` itself stays silent for the
  // first three, so the operator sees one open entry from the start.
  const cardId = await cardFor({ dataRoot, record, cause, at, log })
  if (cardId === null) return false
  const dispatcher = record.dispatcher === 'subspv' ? 'subspv' : 'spv'
  const result = await announceAttempt({
    dataRoot,
    dispatcher,
    noticeIdOf: () => noticeId('retry', record.ticketId, record.assignmentId),
    ticketId: record.ticketId,
    assignmentId: record.assignmentId,
    spvQueueDir: dirs.spvQueueDir,
    subspvQueueDir: dirs.subspvQueueDir,
    cardId,
    baseTitle: record.baseTitle ?? causeTitle(cause, record.title),
    attempts: record.attempts,
    cause,
    reason,
    nextAt: record.nextAt,
    thread: record.thread,
    body: `工单 ${record.ticketId}（${record.title}）已重试 ${record.attempts} 次：${CAUSE_LABELS[cause] ?? cause}。`,
    now: at,
    injected: record.cardInjected === true,
    log,
  })
  record.cardInjected = result.injected === true
  return true
}

/** Same card, resolved: `recovered after N attempts, <elapsed>`; no new anomaly and no injection. */
async function resolveRecovered({ dataRoot, record, at, log }) {
  const card = await findCard({ dataRoot, ticketId: record.ticketId, assignmentId: record.assignmentId, now: at, log })
  const cardId = card?.id ?? record.cardId ?? null
  if (cardId === null) return false
  record.cardId = cardId
  return resolveCard({
    dataRoot,
    cardId,
    attempts: record.attempts,
    elapsedMs: Date.parse(at) - Date.parse(record.createdAt),
    now: at,
    log,
  })
}

/** The 100%-fail outcome: the card stays open with the reason and `不会自动重试`. */
async function mustFail({ dataRoot, dirs, record, reason, at, log, notify = true }) {
  const cardId = await cardFor({ dataRoot, record, cause: record.lastCause ?? 'other', at, log })
  if (cardId === null) return false
  const marked = await mustFailCard({ dataRoot, cardId, reason, now: at, log })
  if (notify && record.notified !== true) {
    const sent = await notifyTerminal({
      dataRoot,
      dirs,
      ticketId: record.ticketId,
      assignmentId: record.assignmentId,
      ticketTitle: record.title,
      recordTitle: record.title,
      dispatcher: record.dispatcher === 'subspv' ? 'subspv' : 'spv',
      thread: record.thread,
      cause: record.lastCause ?? 'other',
      reason,
      entryId: cardId,
      at,
      log,
    })
    if (sent) record.notified = true
  }
  return marked
}

/** The dispatcher a ticket's mandate names, from the queue-file lookup (fallback: source, else spv). */
function dispatcherOf(ticket, dirs) {
  const scope = ticket?.mandate?.basis?.scope ?? {}
  return queueKind({ scope, spvQueueDir: dirs.spvQueueDir, subspvQueueDir: dirs.subspvQueueDir }) === 'subspv'
    ? 'subspv'
    : 'spv'
}

/**
 * One terminal interruption notice to the dispatcher's own channel (SPV outbox or subspv inbox), with
 * the deterministic `failure-<ticket>-<assignment>` id: the failure scan (#107) and the retry ladder
 * describe the same interruption, so whichever writes first wins and the other sees it already delivered.
 */
async function notifyTerminal({
  dataRoot,
  dirs,
  ticketId,
  assignmentId,
  dispatcher,
  thread,
  cause,
  reason,
  entryId,
  at,
  log,
}) {
  try {
    const delivered = await deliverNotice({
      dispatcher,
      id: failureNoticeId(ticketId, assignmentId),
      ticketId,
      assignmentId,
      thread: thread ?? 'main',
      text: [
        `工单 ${ticketId}（${String(assignmentId).slice(0, 8)}）的 worker 中断了，这次中断不会自动重试，需要你决定是否重发或改请求。`,
        `原因：${cause}（${CAUSE_LABELS[cause] ?? cause}）—— ${reason}`,
        ...(entryId === null || entryId === undefined ? [] : [`已记入 wca-box anomaly：${entryId}`]),
      ].join('\n'),
      source: 'retry-notice',
      spvQueueDir: dirs?.spvQueueDir,
      subspvQueueDir: dirs?.subspvQueueDir,
      at,
    })
    if (delivered.already) log?.(`retry ${ticketId}/${assignmentId}: dispatcher notice already delivered`)
    return true
  } catch (error) {
    log?.(`warning: retry ${ticketId}/${assignmentId}: could not notify the dispatcher (${messageOf(error)})`)
    return false
  }
}

/**
 * One retry tick. Only `waiting` records whose `nextAt` is due move; everything is persisted before
 * the next round so a restart keeps the schedule.
 */
export async function tickRetries({
  entry,
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  now = new Date().toISOString(),
  config = retryConfig(),
  preflight = () => runPreflight(),
  fetchImpl,
  postRetryImpl = postRetry,
  ticket = null,
  log = () => {},
} = {}) {
  const counts = { due: 0, retried: 0, recovered: 0, waiting: 0, stopped: 0, reminders: 0, notified: 0 }
  const dirs = queueDirs({ entry, spvQueueDir, subspvQueueDir })
  const at = typeof now === 'string' ? now : new Date(now).toISOString()
  const nowMs = Date.parse(at)
  const ledger = await readRetries(dataRoot, log)
  const records = Object.values(ledger.retries)
  if (records.length === 0) return counts
  const due = records.filter(record => record?.state === 'waiting' && Number.isFinite(Date.parse(record.nextAt)) && Date.parse(record.nextAt) <= nowMs)
  if (due.length === 0) return counts
  counts.due = due.length
  let dirty = false
  for (const record of due) {
    let current = ticket
    let readError = null
    if (current === null) {
      try {
        current = await ticketById({ port: entry?.port, id: record.ticketId, fetchImpl })
      } catch (error) {
        readError = error
        log(`warning: retry ${record.ticketId}: cannot read ticket (${messageOf(error)}); retried next poll`)
      }
    }
    if (record.mode === 'host-resume') {
      const outcome = await watchHostResume({
        record,
        current,
        readError,
        at,
        nowMs,
        config,
        dataRoot,
        log,
        note,
      })
      if (outcome.dirty) dirty = true
      if (outcome.action === 'recovered') {
        // The replacement host took the assignment over: the same interruption card is resolved in
        // place, with no extra injection.
        await resolveRecovered({ dataRoot, record, at, log })
        counts.recovered += 1
        continue
      }
      if (outcome.action === 'waiting') {
        counts.waiting += 1
        continue
      }
      // The assignment ended while we watched: a failed/ended assignment is retryable, so fall
      // through to the normal blocker/preflight/postRetry path in this same tick.
    }
    if (readError !== null) continue
    if (current === null) {
      record.state = 'stopped'
      record.stopReason = '工单已不存在'
      record.nextAt = null
      record.history.push({ at, event: 'notRetryable', reason: record.stopReason })
      dirty = true
      counts.stopped += 1
      await mustFail({ dataRoot, dirs, record, reason: record.stopReason, at, log })
      continue
    }
    const blocker = retryBlocker(current)
    if (blocker !== null) {
      record.state = 'stopped'
      record.stopReason = blocker
      record.nextAt = null
      record.history.push({ at, event: 'notRetryable', reason: blocker })
      dirty = true
      counts.stopped += 1
      log(`retry ${record.ticketId}/${record.assignmentId}: notRetryable — ${blocker}`)
      await mustFail({ dataRoot, dirs, record, reason: blocker, at, log })
      continue
    }
    const verdict = await preflight()
    record.lastPreflight = { at, result: verdict.result, reason: verdict.reason, auth: verdict.auth === true }
    if (verdict.result === 'credit' && verdict.auth === true) {
      // Every slot refused the key: waiting the 15m tail forever would never fix it. This is the
      // 100%-fail real interruption, so stop with the must-fail note instead of another wait.
      record.attempts += 1
      record.state = 'stopped'
      record.stopReason = `密钥无效：${verdict.reason ?? '所有槽位都返回 401/403'}`
      record.nextAt = null
      record.history.push({ at, event: 'notRetryable', auth: true, reason: record.stopReason })
      dirty = true
      counts.stopped += 1
      log(`retry ${record.ticketId}/${record.assignmentId}: preflight auth failure; stopping (${record.stopReason})`)
      await mustFail({ dataRoot, dirs, record, reason: record.stopReason, at, log })
    } else if (verdict.result === 'credit' || verdict.result === 'rate') {
      // A wait still counts as a fired attempt for the operator-facing title/notes, but it must not
      // consume a ladder rung.
      record.attempts += 1
      record.nextAt = iso(nowMs + config.tail)
      record.history.push({ at, event: 'wait', cause: verdict.result, attempt: record.attempts, nextAt: record.nextAt })
      dirty = true
      counts.waiting += 1
      log(`retry ${record.ticketId}/${record.assignmentId}: ${verdict.result}; waiting until ${record.nextAt}`)
      await announceTick({ dataRoot, dirs, record, cause: verdict.result, reason: verdict.reason, at, log })
    } else if (verdict.result === 'network') {
      record.attempts += 1
      record.rungs = (record.rungs ?? 0) + 1
      record.nextAt = iso(nowMs + rungFor(record.rungs + 1, config))
      record.history.push({ at, event: 'retry', cause: 'provider-network', attempt: record.attempts, nextAt: record.nextAt })
      dirty = true
      counts.waiting += 1
      await announceTick({ dataRoot, dirs, record, cause: 'provider-network', reason: verdict.reason, at, log })
    } else {
      const result = await postRetryImpl({ port: entry?.port, ticketId: record.ticketId, fetchImpl })
      if (result.ok) {
        record.attempts += 1
        record.state = 'retried'
        record.nextAt = null
        record.history.push({ at, event: 'retry', attempt: record.attempts, status: result.status })
        dirty = true
        counts.retried += 1
        log(`retry ${record.ticketId}: retried successfully (attempt ${record.attempts})`)
        await resolveRecovered({ dataRoot, record, at, log })
      } else if (result.code === 'notRetryable') {
        record.attempts += 1
        record.state = 'stopped'
        record.stopReason = result.error ?? valuesText(result.values) ?? 'retry endpoint refused: notRetryable'
        record.nextAt = null
        record.history.push({ at, event: 'notRetryable', status: result.status, reason: record.stopReason })
        dirty = true
        counts.stopped += 1
        await mustFail({ dataRoot, dirs, record, reason: record.stopReason, at, log })
      } else if (result.network === true) {
        record.attempts += 1
        record.rungs = (record.rungs ?? 0) + 1
        record.nextAt = iso(nowMs + rungFor(record.rungs + 1, config))
        record.history.push({ at, event: 'retry', attempt: record.attempts, error: result.error, nextAt: record.nextAt })
        dirty = true
        counts.waiting += 1
        await announceTick({ dataRoot, dirs, record, cause: 'provider-network', reason: result.error ?? 'network', at, log })
      } else {
        // The orchestrator answered but refused for another reason; keep the ladder moving, but do not
        // consume a rung for what may be a transient 5xx.
        record.attempts += 1
        record.nextAt = iso(nowMs + config.tail)
        record.history.push({ at, event: 'error', status: result.status, error: result.error, nextAt: record.nextAt })
        dirty = true
        counts.waiting += 1
        await announceTick({ dataRoot, dirs, record, cause: `HTTP ${result.status ?? '?'}`, reason: result.error ?? 'unknown', at, log })
      }
    }
    record.updatedAt = at
    if (record.state === 'waiting' && nowMs - Date.parse(record.reminderAt) >= REMIND_MS) {
      record.reminderAt = at
      record.history.push({ at, event: 'reminder', attempt: record.attempts })
      dirty = true
      counts.reminders += 1
      await note({
        dataRoot,
        record,
        line: `仍在重试中：第 ${Math.max(1, record.attempts)} 次，上次原因 ${record.lastCause}（${CAUSE_LABELS[record.lastCause] ?? record.lastCause}），下次 ${record.nextAt}。`,
        now: at,
        log,
      })
    }
  }
  if (dirty) await writeRetries(dataRoot, ledger)
  return counts
}

/** Operator stop: one ticket (all its assignments) or everything still waiting. */
export async function stopRetries({ dataRoot, ticketId, all = false, now = new Date().toISOString(), log = () => {} } = {}) {
  const ledger = await readRetries(dataRoot, log)
  const stoppedRecords = []
  for (const record of Object.values(ledger.retries)) {
    if (record?.state !== 'waiting') continue
    if (!all && String(record.ticketId) !== String(ticketId)) continue
    record.state = 'stopped'
    record.stopReason = 'operator stop'
    record.nextAt = null
    record.updatedAt = now
    record.history.push({ at: now, event: 'stop', by: all ? 'operator --stop-all' : 'operator --stop' })
    stoppedRecords.push(record)
  }
  // A stopped record must not leave a card promising "重试中": append the terminal reason and strip
  // the retry suffix in place. The box work is best-effort so a stopped ledger still stops the ladder.
  for (const record of stoppedRecords) {
    try {
      await mustFail({ dataRoot, record, reason: 'operator stop', at: now, log, notify: false })
    } catch (error) {
      log(`warning: retry: could not record the operator stop for ${record.ticketId} (${messageOf(error)})`)
    }
  }
  if (stoppedRecords.length > 0) await writeRetries(dataRoot, ledger)
  return { stopped: stoppedRecords.length }
}

/** Rows for `wheelchair-agent retry` status: waiting first, then the rest, oldest first. */
export async function statusRetries({ dataRoot, log = () => {} } = {}) {
  const ledger = await readRetries(dataRoot, log)
  return Object.values(ledger.retries)
    .filter(record => record !== null && typeof record === 'object')
    .sort((left, right) => {
      const weight = value => (value?.state === 'waiting' ? 0 : 1)
      return weight(left) - weight(right) || String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''))
    })
}

/** The status text; kept pure so the CLI only prints it. */
export function formatRetryRows(rows, heldRows = []) {
  const lines = []
  if (rows.length === 0) lines.push('retry: 没有记录')
  else {
    lines.push('retry:')
    for (const row of rows) {
      const next = row.state === 'waiting' ? `next ${row.nextAt}` : (row.stopReason ?? row.state)
      lines.push(`  ${row.ticketId}  ${row.assignmentId}  ${row.state}  attempts=${row.attempts}  cause=${row.lastCause}  ${next}`)
    }
  }
  if (heldRows.length > 0) {
    lines.push('held:')
    for (const row of heldRows) {
      const next = row.state === 'held' ? `next probe ${row.nextAt}` : row.state
      lines.push(`  ${row.id}  ${row.kind}  ${row.reason}  ${row.state}  ${next}`)
    }
  }
  return `${lines.join('\n')}\n`
}

function valuesText(values) {
  if (values === null || values === undefined) return null
  if (typeof values === 'string') return values
  try {
    const text = JSON.stringify(values)
    return text === '{}' ? null : text
  } catch {
    return null
  }
}

function iso(ms) {
  return new Date(ms).toISOString()
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
