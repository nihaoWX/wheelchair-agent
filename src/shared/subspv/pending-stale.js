/**
 * A `pending/` task nobody consumed must become visible instead of waiting silently forever.
 *
 * The subspv consumer announces a task only when it runs (`pollOnce`); if no host consumes the queue,
 * a task can sit in `pending/` — or be parked at `waiting-slot` in the ledger — for days without a
 * trace. This module is the staleness check both a poll and `subspv status` call: no timer, no resident
 * process. It opens ONE `wca-box` anomaly per stuck task (idempotent across the 2 s poll) and resolves
 * that anomaly once the task is no longer pending. The anomaly names who noticed it (`consumer-poll`
 * or `subspv-status`).
 *
 * Threshold: `PENDING_STALE_MS` = 30 minutes, overridable with
 * `WHEELCHAIR_SUBSPV_PENDING_STALE_MS`. 30 min is ~15x the consumer's 2 s poll (a live consumer never
 * trips it), is short enough for a human to notice in the same working session, and matches the
 * existing 30 min `SPV_LIVENESS_STALE_MS` posture of "one number for 'this should have moved by now'".
 */
import { join } from 'node:path'

import { KIND_ANOMALY, addEntry, listEntries, reopenEntry, resolveEntry, searchEntries } from '../box.js'
import { readPendingTasks } from './tasks.js'

export const PENDING_STALE_MS = 30 * 60 * 1000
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

/** The open anomaly for this exact task, if one was recorded before (`searchEntries` then `addEntry`). */
async function anomalyFor(dataRoot, { project, taskId }) {
  const found = await searchEntries(dataRoot, { query: taskId, status: 'all' }).catch(() => ({ entries: [] }))
  return (found.entries ?? []).find(
    entry => entry.source === PENDING_SOURCE && entry.project === project && entry.ticket === taskId,
  )
}

/**
 * One staleness pass for `project`'s pending tasks. `now` and `staleMs` are injected, so tests never
 * sleep. Missing arguments (no queue root, project or box data root) make this a harmless no-op, which
 * is how `pollOnce` keeps its old behaviour when a caller does not pass a data root.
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
  const result = { reported: [], reopened: [], resolved: [], thresholdMs: 0, trigger: triggeredBy }
  if (queueRoot === '' || wanted === '' || box === '') return result
  const thresholdMs = Number.isFinite(staleMs) && staleMs > 0 ? Math.floor(staleMs) : stalePendingMsOf()
  result.thresholdMs = thresholdMs
  const at = new Date(typeof now === 'number' ? now : Date.parse(now))
  if (!Number.isFinite(at.getTime())) return result
  const nowMs = at.getTime()
  const stamp = at.toISOString()
  const tasks = await readPendingTasks(queueRoot, { logger }).catch(error => {
    warn(logger, `cannot read the pending queue ${queueRoot}: ${error.message}`)
    return []
  })
  const pending = new Set()
  // `readPendingTasks` does not carry the file path; the detail names it anyway, because that is what an
  // operator opens. The queue layout is `<root>/pending/<id>.json`.
  const fileOf = id => join(String(queueRoot), 'pending', `${id}.json`)
  for (const task of tasks) {
    if (text(task?.project) !== wanted) continue
    const taskId = text(task.id)
    if (taskId === '') continue
    pending.add(taskId)
    const created = Date.parse(text(task.createdAt))
    if (!Number.isFinite(created)) continue
    const waited = nowMs - created
    if (waited < thresholdMs) continue
    try {
      const existing = await anomalyFor(box, { project: wanted, taskId })
      if (existing !== undefined) {
        if (existing.status === 'resolved') {
          // The task was resolved before and is stuck again: reopen the same entry, never add a second.
          await reopenEntry(box, { id: existing.id, by: PENDING_SOURCE, note: `still pending (${triggeredBy})`, now: stamp })
          result.reopened.push(taskId)
        }
        continue
      }
      const entry = await addEntry(box, {
        kind: KIND_ANOMALY,
        title: `pending task ${taskId} on ${wanted} has waited ${waitedText(waited)}`,
        detail: detailOf({ ...task, file: fileOf(taskId) }, { root: queueRoot, waited, thresholdMs, triggeredBy, now: stamp }),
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
  // project are touched; another project's stale task is its own host's business.
  try {
    const open = await listEntries(box, { kind: KIND_ANOMALY, status: 'open', project: wanted })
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
