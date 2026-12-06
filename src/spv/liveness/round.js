/**
 * One liveness round, shared by the inbox watcher and the CLI so both see the same patrol.
 *
 * Order matters: scan first (so stale assignments and their causes exist), then schedule retries for
 * fresh failures, then move due retries, then release held dispatches whose provider came back.
 * `deps` carries test seams (`preflight`, `fetchImpl`, `release`, `releaseDeps`) and is threaded through
 * without being defaulted here, so production keeps the real implementations.
 */
import { tickHeld } from './held.js'
import { scanLiveness } from './patrol.js'
import { enqueueRetries, tickRetries } from './retry.js'

export async function livenessRound({
  entry = null,
  dataRoot,
  inboxRoot,
  tickets,
  now = new Date().toISOString(),
  deps = {},
  log = () => {},
} = {}) {
  let scan = { planes: {}, stale: [], tickets: Array.isArray(tickets) ? tickets : [], recorded: 0, injected: 0, duplicates: 0, injectionFailed: 0 }
  if (entry !== null && entry !== undefined) {
    scan = await scanLiveness({ entry, dataRoot, inboxRoot, tickets, now, deps, log })
  } else if (Array.isArray(tickets)) {
    scan.tickets = tickets
  }
  const scheduled = await enqueueRetries({ tickets: scan.tickets, stale: scan.stale, dataRoot, now, log })
  const retries = entry === null || entry === undefined
    ? null
    : await tickRetries({ entry, dataRoot, now, preflight: deps.preflight, fetchImpl: deps.fetchImpl, log })
  const held = await tickHeld({
    dataRoot,
    now,
    preflight: deps.preflight,
    release: deps.release ?? (record => import('./release.js').then(module => module.releaseHeldTask(record, deps.releaseDeps ?? {}))),
    log,
  })
  return {
    planes: scan.planes,
    stale: scan.stale.length,
    recorded: scan.recorded,
    injected: scan.injected,
    scheduled: scheduled.created,
    retries,
    held,
  }
}
