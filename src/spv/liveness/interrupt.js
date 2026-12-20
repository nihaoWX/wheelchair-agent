/**
 * One interruption is one mailbox anomaly.
 *
 * The ladder fires many attempts, but the operator must not get a new anomaly per attempt: the entry
 * stays the same and grows a line. This module owns that lifecycle for both retry layers:
 *
 *   - `ensureCard` adopts the anomaly #107/the patrol already wrote for the assignment, or creates the
 *     first one when an interrupt-ended assignment never had a failure notice;
 *   - `announceAttempt` is silent for the first three attempts, then rewrites the title with the next
 *     retry time, appends one line and — once per card, persisted by the caller — injects one notice
 *     into the dispatcher's own queue channel (SPV outbox or subspv inbox; never the operator inbox);
 *   - `resolveCard` closes the card with `recovered after N attempts, <elapsed>`;
 *   - `mustFailCard` keeps it open with the reason and `不会自动重试`.
 *
 * The mailbox has no update verb, so title/status rewrites go through `box-update.js` under the same
 * lock the Rust core uses. Every helper tolerates a missing entry and never throws at the caller: an
 * unwritable data root must not break retrying or a session.
 */
import { addEntry, getEntry, KIND_ANOMALY, listEntries } from '../../shared/box.js'
import { deliverNotice, noticeId, queueDirs } from '../inbox/notify.js'
import { appendEntryDetail, updateEntry } from './box-update.js'

/** `HH:MM` in the operator's local timezone: "next 03:05" must mean the operator's 03:05. */
export function displayClock(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '')
  if (!Number.isFinite(ms)) return '--:--'
  return new Date(ms).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit' })
}

/** Human duration for the resolution line: `2m`, `1h 5m`, `3d 4h`. */
export function formatElapsed(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0))
  const minutes = Math.floor(total / 60_000)
  if (minutes < 1) return `${Math.round(total / 1000)}s`
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`
}

/** The suffix the operator sees on a card that keeps retrying. */
export function stripRetrySuffix(title) {
  return String(title ?? '').replace(/\s*（重试中，下次 [^）]*）\s*$/, '')
}

/** `worker 失败：标题（重试中，下次 03:05）` — the cause stays in the base title. */
export function interruptionTitle(base, nextAt) {
  return `${stripRetrySuffix(base)}（重试中，下次 ${displayClock(nextAt)}）`
}

/** The anomaly for one (ticket, assignment), preferring the open one, newest first. */
export async function findCard({ dataRoot, ticketId, assignmentId, now, log = () => {} } = {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '' || assignmentId === undefined || assignmentId === null) return null
  try {
    const listed = await listEntries(dataRoot, { status: 'all', limit: 2000, now })
    const entries = Array.isArray(listed?.entries) ? listed.entries : []
    const matches = entries
      .filter(entry => entry?.ticket === ticketId && entry?.assignment === assignmentId)
      .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')))
    const open = matches.filter(entry => entry.status === 'open')
    const found = open[open.length - 1] ?? matches[matches.length - 1]
    // A stale snapshot may predate the card: return a marker, not null, so the caller does not
    // create a second card; a card already visible in the snapshot is still safe to adopt.
    if (found === undefined && listed?.stale === true) return { stale: true, snapshotAt: listed.snapshotAt }
    return found ?? null
  } catch (error) {
    log(`warning: interruption: cannot list wca-box (${messageOf(error)})`)
    return null
  }
}

/**
 * Adopt the existing anomaly or create the one for this interruption. Returns
 * `{id, entry, created}`; `id` is null only when the mailbox itself is unavailable.
 */
export async function ensureCard({
  dataRoot,
  ticketId,
  assignmentId,
  title,
  detail,
  cause,
  thread = 'main',
  project = '',
  source = 'retry',
  now = new Date().toISOString(),
  log = () => {},
} = {}) {
  const existing = await findCard({ dataRoot, ticketId, assignmentId, now, log })
  if (existing?.stale === true) return { id: null, entry: null, created: false, stale: true }
  if (existing !== null) return { id: existing.id, entry: existing, created: false }
  try {
    const entry = await addEntry(dataRoot, {
      kind: KIND_ANOMALY,
      title: String(title ?? ''),
      detail: String(detail ?? ''),
      ...(project === '' ? {} : { project }),
      thread,
      ticket: ticketId,
      assignment: assignmentId,
      source,
      now,
    })
    return { id: entry?.id ?? null, entry: entry ?? null, created: true }
  } catch (error) {
    log(`warning: interruption: could not create the anomaly for ${ticketId}/${assignmentId} (${messageOf(error)})`)
    return { id: null, entry: null, created: false }
  }
}

/**
 * Record one fired attempt on the card. Attempts 1–3 are silent (the entry exists, open, with no
 * extra note or injection). From attempt 4 on the title carries the next retry time, one line is
 * appended, and the caller's persisted `injected` flag turns the notice into exactly one.
 */
export async function announceAttempt({
  dataRoot,
  dispatcher = 'spv',
  noticeIdOf = null,
  ticketId = '',
  assignmentId = '',
  spvQueueDir,
  subspvQueueDir,
  cardId,
  baseTitle,
  attempts,
  cause,
  reason,
  nextAt,
  thread = 'main',
  body = '',
  now = new Date().toISOString(),
  injected = false,
  log = () => {},
} = {}) {
  if (cardId === null || cardId === undefined || String(cardId) === '') return { injected }
  if (Number(attempts) <= 3) return { injected }
  const title = interruptionTitle(baseTitle, nextAt)
  const line = `第 ${attempts} 次尝试：${cause}${reason === undefined || reason === '' ? '' : `（${reason}）`}；下次 ${nextAt}。`
  try {
    await updateEntry(dataRoot, { id: cardId, title, now })
  } catch (error) {
    log(`warning: interruption: could not update the title of ${cardId} (${messageOf(error)})`)
  }
  try {
    await appendEntryDetail(dataRoot, { id: cardId, line, now })
  } catch (error) {
    log(`warning: interruption: could not append to ${cardId} (${messageOf(error)})`)
  }
  if (injected === true) return { injected }
  // The attempt line is always part of the notice, whether or not the caller supplied a body.
  const noticeBody = body === '' ? `${title}（${line}）` : `${body}\n${line}`
  const injectedNow = await injectCard({
    dispatcher,
    id: typeof noticeIdOf === 'function'
      ? noticeIdOf()
      : noticeId('attempt', ticketId === '' ? 'llm' : ticketId, assignmentId === '' ? cardId : assignmentId),
    ticketId,
    assignmentId,
    spvQueueDir,
    subspvQueueDir,
    title,
    body: noticeBody,
    thread,
    now,
    log,
  })
  // At-least-once notice: a crash between the injection and the caller's `injected` persist may send
  // it twice. The card itself stays exactly-once (adopted by ticket+assignment, updated in place).
  return { injected: injectedNow }
}

/**
 * Close the card once the work recovered: same entry, resolved, with the attempt count and elapsed.
 * `note` replaces the recovered sentence for an honest neutral outcome (a cancelled session); the
 * retry suffix is always stripped, because a resolved card must not promise another attempt.
 */
export async function resolveCard({
  dataRoot,
  cardId,
  attempts,
  elapsedMs,
  note = null,
  now = new Date().toISOString(),
  log = () => {},
} = {}) {
  if (cardId === null || cardId === undefined || String(cardId) === '') return false
  try {
    const entry = await currentCard(dataRoot, cardId, log)
    const title = stripRetrySuffix(entry?.title ?? '')
    const line = note ?? `recovered after ${Number(attempts) === 1 ? '1 attempt' : `${attempts} attempts`}, ${formatElapsed(elapsedMs)}`
    await appendEntryDetail(dataRoot, { id: cardId, line, now })
    await updateEntry(dataRoot, { id: cardId, ...(title === '' ? {} : { title }), status: 'resolved', now })
    return true
  } catch (error) {
    log(`warning: interruption: could not resolve ${cardId} (${messageOf(error)})`)
    return false
  }
}

/**
 * The 100%-fail outcome: the card must end up open, say why, and say that no automatic retry follows.
 * Reopening matters when a downstream decision had already resolved the card and the transport then
 * classified the failure as terminal — a resolved card must not silently hide a must-fail.
 */
export async function mustFailCard({ dataRoot, cardId, reason, now = new Date().toISOString(), log = () => {} } = {}) {
  if (cardId === null || cardId === undefined || String(cardId) === '') return false
  try {
    const entry = await currentCard(dataRoot, cardId, log)
    const base = stripRetrySuffix(entry?.title ?? '')
    const title = base === '' || base.endsWith('（不会自动重试）') ? base : `${base}（不会自动重试）`
    await appendEntryDetail(dataRoot, { id: cardId, line: `不会自动重试：${reason}`, now })
    if (title !== '') await updateEntry(dataRoot, { id: cardId, title, status: 'open', by: 'liveness', now })
    return true
  } catch (error) {
    log(`warning: interruption: could not note the must-fail reason on ${cardId} (${messageOf(error)})`)
    return false
  }
}

/** The current mailbox entry, tolerating a vanished id (the caller then leaves the title alone). */
async function currentCard(dataRoot, cardId, log) {
  try {
    const entry = await getEntry(dataRoot, cardId)
    return entry ?? null
  } catch (error) {
    log(`warning: interruption: could not read ${cardId} (${messageOf(error)})`)
    return null
  }
}

/**
 * One interruption notice to the dispatcher's own queue channel; never throws, because visibility must
 * not break the work. A deterministic `id` (see `inbox/notify.js`) makes a crash-and-retry idempotent:
 * an already-delivered message is not written twice.
 */
export async function injectCard({
  dispatcher = 'spv',
  id = '',
  ticketId = '',
  assignmentId = '',
  spvQueueDir,
  subspvQueueDir,
  title,
  body,
  thread = 'main',
  now = new Date().toISOString(),
  log = () => {},
} = {}) {
  const dirs = queueDirs({ spvQueueDir, subspvQueueDir })
  try {
    const delivered = await deliverNotice({
      dispatcher,
      id: id === '' ? noticeId('interruption', ticketId || 'llm', assignmentId || now) : id,
      ticketId,
      assignmentId,
      thread,
      // The mailbox entry carries the title; the dispatcher notice repeats it as the first line so the
      // message is readable on its own.
      text: String(title ?? '').trim() === '' ? String(body ?? '') : `${title}\n${body ?? ''}`,
      source: 'interruption',
      spvQueueDir: dirs.spvQueueDir,
      subspvQueueDir: dirs.subspvQueueDir,
      at: now,
    })
    return delivered.delivered
  } catch (error) {
    log(`warning: interruption: injection to ${dispatcher} failed (${messageOf(error)})`)
    return false
  }
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
