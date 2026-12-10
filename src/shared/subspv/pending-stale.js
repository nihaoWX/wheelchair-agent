/**
 * A `pending/` task nobody consumed must become visible instead of waiting silently forever.
 *
 * The subspv consumer announces a task only when it runs (`pollOnce`); if no host consumes the queue,
 * a task can sit in `pending/` — or be parked at `waiting-slot` in the ledger — for days without a
 * trace. The same check runs from three places, so it does not depend on which one is alive:
 *
 *   1. the consumer's own poll (`consumer-poll`): covers a host that is up but wedged;
 *   2. `subspv status` (`subspv-status`): covers a human asking;
 *   3. the inbox watcher's liveness round (`liveness-round`): covers the 12-05 case, where the host is
 *      gone, no consumer polls at all, and only the watcher still runs.
 *
 * No timer and no resident process: each caller already has a cycle. One `wca-box` anomaly per stuck
 * task (idempotent across repeated passes) is opened and resolved once the task is no longer pending.
 *
 * A `waiting-slot` task is a legal backlog, not a stuck one: the SPV project has room for two wakeable
 * subspv slots and the third dispatch waits for a promotion by design. Those tasks get their own
 * wording and a much longer threshold (`PENDING_WAITING_STALE_MS`, 6h) so a queue that never moves is
 * still reported, without calling every ordinary third dispatch "stuck".
 *
 * Threshold: `PENDING_STALE_MS` = 30 minutes for a wakeable task, overridable with
 * `WHEELCHAIR_SUBSPV_PENDING_STALE_MS`. 30 min is ~15x the consumer's 2 s poll (a live consumer never
 * trips it), is short enough for a human to notice in the same working session, and matches the
 * existing 30 min `SPV_LIVENESS_STALE_MS` posture of "one number for 'this should have moved by now'".
 *
 * Read honesty: a queue that cannot be read is *unknown*, not empty. The pass then reports nothing and
 * — crucially — resolves nothing, because "not in the list I could not read" is not evidence that a
 * task stopped waiting.
 */
import { join } from 'node:path'

import { KIND_ANOMALY, addEntry, listEntries, reopenEntry, resolveEntry, searchEntries } from '../box.js'
import { TASK_STATES, readPendingTasks } from './tasks.js'

export const PENDING_STALE_MS = 30 * 60 * 1000
/** A `waiting-slot` task is a legal backlog: only a queue that has not moved for this long is news. */
export const PENDING_WAITING_STALE_MS = 6 * 60 * 60 * 1000
/** The anomaly's `source`; also the idempotence key together with project + task id. */
export const PENDING_SOURCE = 'subspv-pending'

function text(value) {
  return String(value ?? '').trim()
}

function info(logger, message) {
  try {
    logger?.info?.(`subspv-pending: ${message}`)
  } catch {
    // Logging must never break the check.
  }
}

function warn(logger, message) {
  try {
    logger?.warn?.(`subspv-pending: ${message}`)
  } catch {
    // Same.
  }
}

/** A positive integer from `WHEELCHAIR_SUBSPV_PENDING_STALE_MS`; malformed values fall back. */
export function stalePendingMsOf(env = process.env) {
  const raw = Number(env?.WHEELCHAIR_SUBSPV_PENDING_STALE_MS)
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  return PENDING_STALE_MS
}

/** The threshold for a `waiting-slot` task; the same knob, six times the base unless overridden. */
export function waitingStaleMsOf(base) {
  const value = Number.isFinite(base) && base > 0 ? Math.floor(base) : PENDING_STALE_MS
  return Math.max(value * 6, PENDING_WAITING_STALE_MS)
}

/** `31m` / `2h 05m`, for the title and the human-facing note. */
export function waitedText(ms) {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}

function detailOf(task, { root, waited, thresholdMs, triggeredBy, now }) {
  return [
    `taskId: ${text(task.id)}`,
    `project: ${text(task.project)}`,
    `state: ${text(task.state) || '(unknown)'}`,
    `file: ${text(task.file)}`,
    `queue: ${root}`,
    `createdAt: ${text(task.createdAt)}`,
    `detectedAt: ${now}`,
    `waited: ${waitedText(waited)} (${waited} ms)`,
    `threshold: ${waitedText(thresholdMs)} (${thresholdMs} ms; WHEELCHAIR_SUBSPV_PENDING_STALE_MS overrides)`,
    `triggered-by: ${triggeredBy}`,
  ].join('\n')
}

/**
 * Is this task over its own threshold? A `waiting-slot` task is a legal backlog on a longer fuse; every
 * other pending state is wakeable and uses the short one.
 */
function thresholdFor(task, baseMs) {
  return text(task?.state) === TASK_STATES.waiting ? waitingStaleMsOf(baseMs) : baseMs
}

/** The title distinguishes "nobody woke it" from "it is waiting its turn, too long". */
function titleOf(task, waited) {
  const taskId = text(task.id)
  const project = text(task.project)
  if (text(task.state) === TASK_STATES.waiting) {
    return `pending task ${taskId} on ${project} has waited its slot for ${waitedText(waited)}`
  }
  return `pending task ${taskId} on ${project} has waited ${waitedText(waited)} unconsumed`
}

/** The open anomaly for this exact task, if one was recorded before (`searchEntries` then `addEntry`). */
async function anomalyFor(dataRoot, { project, taskId, now }) {
  const found = await searchEntries(dataRoot, { query: taskId, status: 'all', now }).catch(() => ({ entries: [] }))
  return (found.entries ?? []).find(
    entry => entry.source === PENDING_SOURCE && entry.project === project && entry.ticket === taskId,
  )
}

/**
 * One staleness pass for `project`'s pending tasks. `now` and `staleMs` are injected, so tests never
 * sleep. Missing arguments (no queue root, project or box data root) make this a harmless no-op, which
 * is how `pollOnce` keeps its old behaviour when a caller does not pass a data root.
 *
 * `result.unreadable` is true when the queue could not be read: nothing was reported and nothing was
 * resolved, because the pass learned nothing.
 */
export async function reportStalePending({
  root,
  project,
  dataRoot,
  now = Date.now(),
  staleMs,
  triggeredBy = 'consumer-poll',
  logger = console,
} = {}) {
  const queueRoot = text(root)
  const wanted = text(project)
  const box = text(dataRoot)
  const result = { reported: [], reopened: [], resolved: [], thresholdMs: 0, trigger: triggeredBy, unreadable: false }
  if (queueRoot === '' || wanted === '' || box === '') return result
  const thresholdMs = Number.isFinite(staleMs) && staleMs > 0 ? Math.floor(staleMs) : stalePendingMsOf()
  result.thresholdMs = thresholdMs
  const at = new Date(typeof now === 'number' ? now : Date.parse(now))
  if (!Number.isFinite(at.getTime())) return result
  const nowMs = at.getTime()
  const stamp = at.toISOString()
  let tasks
  try {
    tasks = await readPendingTasks(queueRoot, { logger })
  } catch (error) {
    // "Cannot read the queue" is not "the queue is empty": reporting nothing is right, resolving
    // everything is not — a chmod/permission blip would otherwise mark live tasks as fixed.
    result.unreadable = true
    warn(logger, `cannot read the pending queue ${queueRoot}: ${error.message}; nothing reported or resolved this pass`)
    return result
  }
  const pending = new Set()
  // `readPendingTasks` carries the file path; the fallback names the documented layout anyway, because
  // that is what an operator opens.
  const fileOf = task => text(task.file) || join(String(queueRoot), 'pending', `${text(task.id)}.json`)
  for (const task of tasks) {
    if (text(task?.project) !== wanted) continue
    const taskId = text(task.id)
    if (taskId === '') continue
    pending.add(taskId)
    const created = Date.parse(text(task.createdAt))
    if (!Number.isFinite(created)) continue
    const waited = nowMs - created
    const threshold = thresholdFor(task, thresholdMs)
    if (waited < threshold) continue
    try {
      const existing = await anomalyFor(box, { project: wanted, taskId, now: stamp })
      if (existing !== undefined) {
        if (existing.status !== 'open') {
          // The task was handled before (read/resolved/auto) and is stuck again: reopen the same
          // entry, never add a second.
          await reopenEntry(box, { id: existing.id, by: PENDING_SOURCE, note: `still pending (${triggeredBy})`, now: stamp })
          result.reopened.push(taskId)
        }
        continue
      }
      const entry = await addEntry(box, {
        kind: KIND_ANOMALY,
        title: titleOf(task, waited),
        detail: detailOf({ ...task, file: fileOf(task) }, { root: queueRoot, waited, thresholdMs: threshold, triggeredBy, now: stamp }),
        project: wanted,
        ticket: taskId,
        source: PENDING_SOURCE,
        now: stamp,
      })
      result.reported.push(taskId)
      info(logger, `recorded anomaly ${entry?.id ?? '?'} for the stale pending task ${taskId} (${triggeredBy})`)
    } catch (error) {
      warn(logger, `cannot record the stale pending task ${taskId}: ${error.message}`)
    }
  }
  // A task that is no longer pending must not leave its anomaly open. Only this source and this
  // project are touched; another project's stale task is its own host's business. This runs only on a
  // successful read: an unreadable queue tells us nothing about what stopped waiting.
  try {
    const open = await listEntries(box, { kind: KIND_ANOMALY, status: 'open', project: wanted, now: stamp })
    for (const entry of open.entries ?? []) {
      if (entry.source !== PENDING_SOURCE) continue
      const taskId = text(entry.ticket)
      if (taskId === '' || pending.has(taskId)) continue
      await resolveEntry(box, {
        id: entry.id,
        by: PENDING_SOURCE,
        note: `task ${taskId} is no longer pending`,
        now: stamp,
      })
      result.resolved.push(taskId)
    }
  } catch (error) {
    warn(logger, `cannot resolve the finished pending tasks of ${wanted}: ${error.message}`)
  }
  return result
}
