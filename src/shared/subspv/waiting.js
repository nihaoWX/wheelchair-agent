/**
 * How long each queued subspv task has waited, and which ones are past their fuse — one helper for both
 * readers so `runtime_status` (subspv side) and `queue_wca_status` (SPV side) cannot disagree.
 *
 * The thresholds come from `pending-stale.js`, the module that already opens a wca-box anomaly for a
 * stuck task: `PENDING_STALE_MS` (30 min, `WHEELCHAIR_SUBSPV_PENDING_STALE_MS` overrides) for a
 * wakeable task, and `waitingStaleMsOf()` (6 h) for one legitimately parked at `waiting-slot`, because
 * that is a legal backlog rather than a stuck queue. Reusing them is the point: a second number would
 * eventually disagree with the anomaly the operator already gets.
 *
 * Pure and synchronous: callers already read the tasks (`readPendingTasks`), so this only does
 * arithmetic on their `createdAt`; `now` is injected so tests never sleep.
 */
import { PENDING_STALE_MS, stalePendingMsOf, waitedText, waitingStaleMsOf } from './pending-stale.js'
import { TASK_STATES } from './tasks.js'

function text(value) {
  return String(value ?? '').trim()
}

/**
 * Per-task wait ages plus the over-threshold list.
 *
 * Returns `{ages, queued, oldestId, oldestMs, oldestText, overThreshold, overThresholdMs, ...}` where
 * each age is `{id, project, state, createdAt, waitedMs, thresholdMs, waitingTooLong}`. `waitedMs` is
 * `null` when the task has no usable `createdAt`: an unknown age is not "just now", and it is never
 * counted as over threshold.
 */
export function waitingSummaryOf(tasks, { now = Date.now(), staleMs } = {}) {
  // No explicit `staleMs`: read the shared source, which also honours WHEELCHAIR_SUBSPV_PENDING_STALE_MS.
  // A constant here would disagree with the anomaly the moment that override is set.
  const baseMs = Number.isFinite(staleMs) && staleMs > 0 ? Math.floor(staleMs) : stalePendingMsOf()
  const waitingMs = waitingStaleMsOf(baseMs)
  const nowMs = now instanceof Date ? now.getTime() : Number(now)
  const ages = []
  if (Number.isFinite(nowMs)) {
    for (const task of Array.isArray(tasks) ? tasks : []) {
      const id = text(task?.id)
      if (id === '') continue
      const state = text(task?.state) || null
      const created = Date.parse(text(task?.createdAt))
      const waitedMs = Number.isFinite(created) ? Math.max(0, nowMs - created) : null
      // A `waiting-slot` task has its own, longer fuse; anything else is wakeable now.
      const thresholdMs = state === TASK_STATES.waiting ? waitingMs : baseMs
      ages.push({
        id,
        project: text(task?.project) || null,
        state,
        createdAt: text(task?.createdAt) || null,
        waitedMs,
        thresholdMs,
        waitingTooLong: waitedMs !== null && waitedMs >= thresholdMs,
      })
    }
  }
  const oldest = ages
    .filter(age => age.waitedMs !== null)
    .sort((left, right) => right.waitedMs - left.waitedMs)[0]
  const over = ages.filter(age => age.waitingTooLong)
  // The hint's number is the smallest fuse among the ugly ones: saying "over 30m" about a task parked
  // at `waiting-slot` (6 h) would be false.
  const overThresholdMs = over.length === 0 ? null : Math.min(...over.map(age => age.thresholdMs))
  return {
    ages,
    queued: ages.length,
    oldestId: oldest?.id ?? null,
    oldestMs: oldest?.waitedMs ?? null,
    oldestText: oldest === undefined ? null : waitedText(oldest.waitedMs),
    overThreshold: over.map(age => age.id),
    // The count the JSON callers report, so "how many are stuck" never needs a second calculation.
    waitingTooLong: over.length,
    overThresholdMs,
  }
}

/** `1 waiting over 30m`, or null when nothing is past its fuse. Shared so both renderers agree. */
export function waitingHintOf(summary) {
  const count = Array.isArray(summary?.overThreshold) ? summary.overThreshold.length : 0
  if (count === 0) return null
  const ms = Number.isFinite(summary?.overThresholdMs) ? summary.overThresholdMs : PENDING_STALE_MS
  return `${count} waiting over ${waitedText(ms)}`
}
