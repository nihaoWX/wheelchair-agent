/**
 * The subspv protocol in files: questions, reports and the inbox buffered while subspv is idle.
 *
 * Everything here is pure I/O — no timer, no wake, no session. A `question` records a one-hour
 * deadline so a later host can decide whether subspv waited too long; `report` is the single end of
 * a dispatch, so it also frees the task's slot. `expireQuestions` is the predicate a future timer
 * will call, and it is deliberately callable with an explicit `now` from tests.
 */
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { dirsOf, readTask, subspvQueueOp } from '../queue.js'
import { readTicketStatus } from '../tickets.js'
import { markSubspvTaskDone, readPendingTasks, readOutboxMessages, TASK_STATES } from './tasks.js'
import { readState, statePathOf, writeState } from './state.js'

/** A question waits one hour for an spv/user decision; after that subspv decides for itself. */
export const QUESTION_TIMEOUT_MS = 60 * 60 * 1000
const THREAD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function isoNow(now) {
  if (now instanceof Date) return now.toISOString()
  if (typeof now === 'string' && !Number.isNaN(Date.parse(now))) return new Date(now).toISOString()
  if (now !== undefined && now !== null) throw new Error(`invalid time ${JSON.stringify(now)}`)
  return new Date().toISOString()
}

function checkThread(thread) {
  const value = thread === undefined || thread === null || String(thread).trim() === '' ? 'main' : String(thread).trim()
  if (!THREAD_PATTERN.test(value)) {
    throw new Error(`invalid thread ${JSON.stringify(value)}: use 1-64 characters from A-Z a-z 0-9 . _ -`)
  }
  return value
}

async function ensureQueue(root) {
  await subspvQueueOp({ op: 'ensure-subspv-dirs', dirs: dirsOf(root) })
}

async function writeNumbered(root, dirname, message) {
  const dir = join(root, dirname)
  const name = await subspvQueueOp({ op: 'write-numbered', dir, message })
  return { ...message, file: join(dir, name) }
}

async function readNumbered(root, dirname) {
  let names
  try {
    names = await readdir(join(root, dirname))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const ordered = names
    .filter(name => /^\d+\.json$/.test(name))
    .sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10))
  const values = []
  for (const name of ordered) {
    const value = await readTask(join(root, dirname, name))
    if (value !== null && typeof value === 'object') values.push({ ...value, file: join(root, dirname, name) })
  }
  return values
}

/**
 * Tasks already claimed from this queue (`done/`). Only `processing` ones are still running; a
 * report marks the file `done`. Kept local so `tasks.js` stays inside its export budget.
 */
async function readDoneTasks(root) {
  const dirs = dirsOf(root)
  let names
  try {
    names = await readdir(dirs.done)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const tasks = []
  for (const name of names.filter(item => item.endsWith('.json') && !item.startsWith('.')).sort()) {
    try {
      const task = await readTask(join(dirs.done, name))
      if (task !== null && typeof task === 'object' && !Array.isArray(task)) tasks.push(task)
    } catch {
      // A corrupt done file is queue maintenance's business; one bad file must not hide the rest.
    }
  }
  return tasks
}

/** Buffer an SPV message for subspv; it is delivered in write order on the next wake. */
export async function writeSpvMessage(root, { body, thread, now } = {}) {
  const text = String(body ?? '').trim()
  if (text === '') throw new Error('a subspv message needs a body')
  if (text.length > 20000) throw new Error('a subspv message body must be at most 20000 characters')
  const at = isoNow(now)
  await ensureQueue(root)
  const value = { id: `spv-msg-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, at, thread: checkThread(thread), body: text }
  return writeNumbered(root, 'inbox', value)
}

/** Read the buffered SPV messages, oldest first. */
export function readSpvMessages(root) {
  return readNumbered(root, 'inbox')
}

/** All questions ever asked by subspv, oldest first (files are named `<question id>.json`). */
export async function readQuestions(root) {
  let names
  try {
    names = await readdir(join(root, 'questions'))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const questions = []
  for (const name of names.filter(item => item.endsWith('.json') && !item.startsWith('.')).sort()) {
    const value = await readTask(join(root, 'questions', name))
    if (value !== null && typeof value === 'object') questions.push({ ...value, file: join(root, 'questions', name) })
  }
  return questions.sort((left, right) => String(left.askedAt ?? '').localeCompare(String(right.askedAt ?? '')) || String(left.id).localeCompare(String(right.id)))
}

/**
 * Write a question or report from subspv.
 *
 * `question`: outbox message + `<root>/questions/<id>.json` with `deadlineAt = askedAt + 1h`
 * (overridable for tests). `report`: allowed once per task; writing it marks the task done and
 * frees its slot, but promotion of a waiting task stays an explicit caller decision.
 */
export async function subspvMessageSpv(root, { kind, body, taskId, thread, questionTimeoutMs, now } = {}) {
  if (kind !== 'question' && kind !== 'report') {
    throw new Error(`a subspv message needs kind "question" or "report" (got ${JSON.stringify(kind)})`)
  }
  const text = String(body ?? '').trim()
  if (text === '') throw new Error(`a subspv ${kind} needs a body`)
  if (text.length > 20000) throw new Error('a subspv message body must be at most 20000 characters')
  const at = isoNow(now)
  await ensureQueue(root)
  const id = `subspv-${kind}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const message = { id, kind, at, thread: checkThread(thread), body: text }

  if (kind === 'report') {
    const target = String(taskId ?? '').trim()
    if (target === '') throw new Error('a report needs the taskId of the dispatch it ends')
    const state = await readState(statePathOf(root))
    const already = state.tasks[target]?.reportAt
    if (already !== undefined || (await hasRealReport(root, target))) {
      throw new Error(`task ${JSON.stringify(target)} has already reported; a dispatch has exactly one report`)
    }
    const known = [...await readPendingTasks(root), ...await readDoneTasks(root)].some(task => task.id === target)
    if (!known) {
      throw new Error(`no task ${JSON.stringify(target)} in this subspv queue; a report must name a dispatched task`)
    }
    message.taskId = target
    await writeNumbered(root, 'outbox', message)
    await markSubspvTaskDone(root, target, { now: at, report: true })
    return { ...message, released: true }
  }

  const timeout = questionTimeoutMs === undefined ? QUESTION_TIMEOUT_MS : Number(questionTimeoutMs)
  if (!Number.isInteger(timeout) || timeout < 60_000 || timeout > 24 * 60 * 60 * 1000) {
    throw new Error('questionTimeoutMs must be an integer between 60000 and 86400000')
  }
  message.deadlineAt = new Date(Date.parse(at) + timeout).toISOString()
  if (taskId !== undefined && String(taskId).trim() !== '') message.taskId = String(taskId).trim()
  await writeNumbered(root, 'outbox', message)
  await subspvQueueOp({
    op: 'write-json',
    file: join(root, 'questions', `${id}.json`),
    value: { id, askedAt: at, deadlineAt: message.deadlineAt, resolvedAt: null },
  })
  return message
}

/** Whether a real report already exists for `taskId`; `writeSyntheticReport` and the tool use it alike. */
export async function hasRealReport(root, taskId) {
  // The injector moves consumed messages into outbox/read/; a report there still counts, otherwise
  // a second report would slip through after the first one has been delivered. A synthetic report is
  // the host's placeholder, not subspv's answer: it must not block the real report that follows it.
  const messages = [...await readOutboxMessages(root), ...await readNumbered(root, join('outbox', 'read'))]
  return messages.some(
    message => message.kind === 'report' && String(message.taskId ?? '') === String(taskId) && message.synthetic !== true,
  )
}

/**
 * The host's fallback when a turn ends without `message_spv`: write a report-shaped placeholder into
 * the outbox, which is the channel SPV actually reads. It is deliberately not a real report: no
 * `reportAt` is recorded for it, and a later real report for the same task is still accepted.
 *
 * Returns the written message, `null` when a real report already exists (including after the caller's
 * earlier check, which closes the race with a report written during wrap-up).
 */
export async function writeSyntheticReport(root, { taskId, body, thread, now } = {}) {
  const target = String(taskId ?? '').trim()
  if (target === '') throw new Error('a synthetic report needs the taskId of the dispatch it ends')
  const text = String(body ?? '').trim()
  if (text === '') throw new Error('a synthetic report needs a body')
  if (text.length > 20000) throw new Error('a synthetic report body must be at most 20000 characters')
  const at = isoNow(now)
  await ensureQueue(root)
  const state = await readState(statePathOf(root))
  if (state.tasks[target]?.reportAt !== undefined || (await hasRealReport(root, target))) return null
  const message = {
    id: `subspv-report-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    kind: 'report',
    at,
    thread: checkThread(thread),
    body: text,
    taskId: target,
    synthetic: true,
  }
  await writeNumbered(root, 'outbox', message)
  return message
}

/**
 * Resolve every question whose deadline has passed (`now >= deadlineAt`) and return the pending
 * notices. The boundary is inclusive, and an already-resolved question is never returned twice.
 */
export async function expireQuestions(root, now = new Date().toISOString()) {
  const at = isoNow(now)
  const instant = Date.parse(at)
  const questions = await readQuestions(root)
  const notices = []
  for (const question of questions) {
    if (question.resolvedAt !== undefined && question.resolvedAt !== null) continue
    const deadline = Date.parse(question.deadlineAt)
    if (Number.isNaN(deadline) || instant < deadline) continue
    const value = { ...question, resolvedAt: at }
    delete value.file
    await subspvQueueOp({ op: 'write-json', file: question.file, value })
    notices.push({
      id: question.id,
      askedAt: question.askedAt,
      deadlineAt: question.deadlineAt,
      resolvedAt: at,
      notice: `问题 ${question.id} 已超过 1 小时未得到答复，由 subspv 自行决定。`,
    })
  }
  return notices
}

/**
 * One row per subspv task for `runtime_status`: the ledger covers done/processing/queued/waiting,
 * pending files add the thread (and can exist without a ledger entry in deployment-local mode).
 */
function taskStatus(pending, state) {
  const byId = new Map()
  for (const [id, record] of Object.entries(state.tasks ?? {})) {
    byId.set(id, {
      id,
      thread: null,
      state: record.state ?? null,
      reportState: record.state === TASK_STATES.done
        ? (record.synthetic === true ? 'failed' : 'ended')
        : null,
      since: record.createdAt ?? null,
    })
  }
  for (const task of pending) {
    const id = String(task.id ?? '')
    if (id === '') continue
    const known = byId.get(id)
    byId.set(id, {
      id,
      thread: typeof task.thread === 'string' ? task.thread : known?.thread ?? null,
      state: typeof task.state === 'string' ? task.state : known?.state ?? TASK_STATES.queued,
      reportState: known?.reportState ?? null,
      since: typeof task.createdAt === 'string' ? task.createdAt : known?.since ?? null,
    })
  }
  const priority = value => ({
    [TASK_STATES.processing]: 0,
    [TASK_STATES.queued]: 1,
    [TASK_STATES.waiting]: 2,
    [TASK_STATES.done]: 3,
  })[value] ?? 4
  return [...byId.values()].sort((left, right) =>
    priority(left.state) - priority(right.state) ||
    String(left.since ?? '').localeCompare(String(right.since ?? '')) ||
    left.id.localeCompare(right.id))
}

/**
 * `runtime_status()`: the queue's own view. It reports `busy` (never `running`, never a "≤2" limit)
 * because the two-slot budget belongs to the SPV project, not to this subspv.
 */
export async function subspvStatus(root, { thread } = {}) {
  const wanted = thread === undefined ? null : checkThread(thread)
  const pending = await readPendingTasks(root)
  const done = await readDoneTasks(root)
  const state = await readState(statePathOf(root))
  const ledgerBusy = Object.values(state.tasks).some(task => task.state === TASK_STATES.queued || task.state === TASK_STATES.processing)
  const fileBusy = pending.some(task => task.state === TASK_STATES.queued || task.state === TASK_STATES.processing || task.state === undefined)
  // With the SPV-project-wide ledger the local `state.json` is absent; the claimed (still running)
  // task then lives only in `done/`, so status has to look there as well.
  const doneBusy = done.some(task => task.state === TASK_STATES.processing)
  const messages = await readOutboxMessages(root)
  const reports = messages.filter(message => message.kind === 'report')
  const realReports = reports.filter(message => message.synthetic !== true)
  const syntheticReports = reports.filter(message => message.synthetic === true)
  // A report is consumed from outbox/ by the injector. The local ledger holds the timestamp only in
  // deployment-local mode; in SPV-wide mode `lastReportAt` covers reports still in outbox/ or read/.
  // Only a real answer counts as a report; a host-written synthetic close is tracked separately (and
  // survives injector consumption via the ledger's `endedAt`), so `lastReportAt` and `hasRealReport`
  // agree.
  const ledgerReports = Object.values(state.tasks).map(task => task.reportAt).filter(value => typeof value === 'string')
  const ledgerSyntheticReports = Object.values(state.tasks)
    .filter(task => task.synthetic === true)
    .map(task => task.endedAt)
    .filter(value => typeof value === 'string')
  const lastReportAt = [...realReports.map(message => message.at), ...ledgerReports].sort().at(-1) ?? null
  const lastSyntheticReportAt =
    [...syntheticReports.map(message => message.at), ...ledgerSyntheticReports].sort().at(-1) ?? null
  const questions = (await readQuestions(root)).filter(question => question.resolvedAt === undefined || question.resolvedAt === null)
  const inbox = (await readSpvMessages(root)).filter(message => wanted === null || message.thread === wanted)
  return {
    queued: pending.length,
    busy: ledgerBusy || fileBusy || doneBusy,
    lastReportAt,
    lastSyntheticReportAt,
    openQuestions: questions.map(question => ({ id: question.id, deadlineAt: question.deadlineAt })),
    inbox: inbox.map(message => ({ id: message.id, at: message.at, thread: message.thread, body: message.body })),
  }
}

/**
 * The ticket-side view for `runtime_status`, kept separate so `subspvStatus()` keeps its exact public
 * shape (existing callers and tests do not have to learn about tickets). Read-only and best-effort: a
 * deployment without `orchestrator.sqlite` reports `unknown` rather than zero.
 */
export async function subspvTicketStatus(root, { now = Date.now() } = {}) {
  const pending = await readPendingTasks(root)
  const state = await readState(statePathOf(root))
  const ticketStatus = await readTicketStatus(dirname(String(root)), { now })
  return {
    tasks: taskStatus(pending, state),
    waitingForTrigger: ticketStatus.available ? ticketStatus.counts.waitingForTrigger : null,
    tickets: ticketStatus.tickets,
    ticketsAvailable: ticketStatus.available,
    ...(ticketStatus.available ? {} : { ticketProblem: ticketStatus.reason }),
  }
}
