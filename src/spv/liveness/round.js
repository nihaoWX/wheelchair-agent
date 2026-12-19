/**
 * One liveness round, shared by the inbox watcher and the CLI so both see the same patrol.
 *
 * Order matters: scan first (so stale assignments and their causes exist), then schedule retries for
 * fresh failures, then move due retries, then release held dispatches whose provider came back.
 * `deps` carries test seams (`preflight`, `fetchImpl`, `release`, `releaseDeps`) and is threaded through
 * without being defaulted here, so production keeps the real implementations.
 *
 * The round also asks "is a `pending/` task nobody consumed?" — the same check the consumer runs on its
 * own poll and `subspv status` runs when a human asks. It belongs here because this is the only periodic
 * path that still runs when the subspv HOST is down: with no host, nothing polls the queue at all, which
 * is exactly the 12-05 failure (two dispatches queued, host never started, no anomaly anywhere). The
 * check is idempotent across all three callers, so running it here as well as in the consumer only means
 * the anomaly appears sooner, never twice.
 */
import { reportStalePending } from '../../shared/subspv/pending-stale.js'
import { subspvRootOf } from '../../shared/subspv/state.js'
import { tickHeld } from './held.js'
import { scanLiveness } from './patrol.js'
import { enqueueRetries, tickRetries } from './retry.js'

/**
 * The stale-`pending/` pass for this deployment's SPV project. Any failure is a log line: a broken
 * mailbox or an unregistered project must never stop the patrol, the retry ladder or the PR loop.
 */
async function stalePendingPass({ entry, dataRoot, now, deps, log }) {
  const project = typeof entry?.project === 'string' ? entry.project.trim() : ''
  if (project === '' || typeof dataRoot !== 'string' || dataRoot === '') return null
  let root
  try {
    root = subspvRootOf({ project, entry })
  } catch (error) {
    log(`warning: cannot locate the subspv queue of ${project}: ${error.message}`)
    return null
  }
  try {
    const report = deps.stalePending ?? reportStalePending
    return await report({ root, project, dataRoot, now, triggeredBy: 'liveness-round', logger: { info: () => {}, warn: log, error: log } })
  } catch (error) {
    log(`warning: the stale pending check of ${project} failed: ${error.message}`)
    return null
  }
}

export async function livenessRound({
  entry = null,
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  tickets,
  now = new Date().toISOString(),
  deps = {},
  log = () => {},
} = {}) {
  let scan = { planes: {}, stale: [], tickets: Array.isArray(tickets) ? tickets : [], recorded: 0, injected: 0, duplicates: 0, injectionFailed: 0 }
  if (entry !== null && entry !== undefined) {
    scan = await scanLiveness({ entry, dataRoot, spvQueueDir, subspvQueueDir, tickets, now, deps, log })
  } else if (Array.isArray(tickets)) {
    scan.tickets = tickets
  }
  const scheduled = await enqueueRetries({ tickets: scan.tickets, stale: scan.stale, dataRoot, entry, spvQueueDir, subspvQueueDir, now, log })
  const retries = entry === null || entry === undefined
    ? null
    : await tickRetries({ entry, dataRoot, spvQueueDir, subspvQueueDir, now, preflight: deps.preflight, fetchImpl: deps.fetchImpl, log })
  const held = await tickHeld({
    dataRoot,
    now,
    preflight: deps.preflight,
    release: deps.release ?? (record => import('./release.js').then(module => module.releaseHeldTask(record, deps.releaseDeps ?? {}))),
    log,
  })
  // Independent of the held/retry ladder: a stale pending task is news even when everything else is calm.
  const stalePending = entry === null || entry === undefined
    ? null
    : await stalePendingPass({ entry, dataRoot, now, deps, log })
  return {
    planes: scan.planes,
    ledger: scan.ledger ?? null,
    stale: scan.stale.length,
    recorded: scan.recorded,
    injected: scan.injected,
    scheduled: scheduled.created,
    retries,
    held,
    stalePending: stalePending === null
      ? null
      : { reported: stalePending.reported, reopened: stalePending.reopened, resolved: stalePending.resolved, unreadable: stalePending.unreadable === true },
  }
}
