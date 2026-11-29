/** The lease book: wait for the session lease, then choose between --resume and a fresh fallback launch. */

import { occupiedSessionNotice, sessionHolders, waitForLeaseFree } from '../session.js'
import { readArmed, resumeDetail, writeArmed } from '../restart-ux.js'

/** The pid of the holder that blocks the lease (ignoring the orchestrator itself), or undefined. */
function leaseBlockedBy(holders, selfPid) {
  const blocking = holders.filter(holder => holder.pid !== Number(selfPid))
  return blocking.length === 0 ? undefined : blocking[0].pid
}

/**
 * Wait (bounded) for the session lease to be released, then record the holder the launch must avoid.
 *
 * A process that held session.lock while not carrying the patch was only found by its descriptor; the marker
 * carries the blocked pid so the narrator's fallback does not race the old holder.
 */
async function waitForLease(pre, stateDir, record) {
  let leaseBlockedPid
  if (pre.sessionDir !== undefined) {
    const lease = await waitForLeaseFree({
      sessionDir: pre.sessionDir,
      procRoot: pre.procRoot,
      timeoutMs: pre.leaseMs,
      selfPid: process.pid,
      say: line => record(line),
    })
    if (!lease.ok) {
      leaseBlockedPid = lease.holder?.pid
      if (leaseBlockedPid !== undefined) {
        record(occupiedSessionNotice({ sessionId: pre.sessionId, pid: leaseBlockedPid }))
        try {
          const marker = readArmed(stateDir)
          if (marker !== undefined) writeArmed(stateDir, { ...marker, leaseBlockedPid })
        } catch {
          // The launch below already drops --resume; the marker is only the other process's hint.
        }
      }
    }
  }
  return leaseBlockedPid
}

export { leaseBlockedBy, waitForLease }
