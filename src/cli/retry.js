/**
 * `wheelchair-agent retry` — see and stop the supervisor retry ladder, and release held dispatch.
 * There is deliberately no "start": retries are automatic, stopping is the only operator action.
 */
import { DATA_ROOT, UsageError } from './io.js'
import { clearStopMarker, writeStopMarker } from '../shared/llm-retry-stop.js'

export const RETRY_USAGE = `wheelchair-agent retry [options]

Show the retry ladder (default), stop it, or force a held dispatch out.

  --status             list waiting/stopped retries and held dispatches (the default)
  --stop <ticket>      stop retrying one ticket
  --stop-all           stop every waiting retry/held dispatch and live plugin retries
  --resume-all         delete the stop marker, re-enabling live plugin retries
  --force <held-id>    release one held task immediately, without waiting for the provider
  --json               print JSON instead of lines
  --now <iso>          internal: evaluate the schedule at this time (tests)`

export async function commandRetry(argv) {
  let json = false
  let stopTicket
  let stopAll = false
  let resumeAll = false
  let forceId
  let status = false
  let now = new Date().toISOString()
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${RETRY_USAGE}\n`)
      return 0
    }
    if (word === '--json') {
      json = true
      continue
    }
    if (word === '--stop-all') {
      stopAll = true
      continue
    }
    if (word === '--resume-all') {
      resumeAll = true
      continue
    }
    if (word === '--status') {
      status = true
      continue
    }
    if (word === '--stop' || word === '--force' || word === '--now') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${word} needs a value`)
      if (word === '--stop') stopTicket = value
      else if (word === '--force') forceId = value
      else {
        if (!Number.isFinite(Date.parse(value))) throw new UsageError('--now must be an ISO timestamp')
        now = value
      }
      index += 1
      continue
    }
    throw new UsageError(`unknown argument ${JSON.stringify(word)} for "retry"`)
  }
  if (stopTicket !== undefined && stopAll) throw new UsageError('--stop and --stop-all are mutually exclusive')
  if (resumeAll && (stopAll || stopTicket !== undefined || forceId !== undefined)) {
    throw new UsageError('--resume-all cannot be combined with --stop, --stop-all or --force')
  }
  const { formatRetryRows, statusRetries, stopRetries } = await import('../spv/liveness/retry.js')
  const { releaseHeld, statusHeld, stopHeld, tickHeld } = await import('../spv/liveness/held.js')
  if (resumeAll) {
    const removed = clearStopMarker({ dataRoot: DATA_ROOT })
    process.stdout.write(
      json
        ? `${JSON.stringify({ resumed: true, removed })}\n`
        : `resumed retries: ${removed ? 'stop marker removed' : 'no stop marker was present'}\n`,
    )
    return 0
  }
  if (forceId !== undefined) {
    const result = await releaseHeld({ dataRoot: DATA_ROOT, id: forceId, now })
    if (result.record === null) throw new UsageError(`no held task ${JSON.stringify(forceId)} (see "wheelchair-agent retry --status")`)
    if (!result.released && result.record.state === 'releasing') {
      // Another process already claimed the release; it will finish or the crash grace will win.
      if (json) process.stdout.write(`${JSON.stringify({ force: forceId, releasing: true })}\n`)
      else process.stdout.write(`${forceId}: a release is already running for this task (not restarting it)\n`)
      return 0
    }
    if (!result.released) throw new UsageError(`held task ${forceId} is already ${result.record.state}`)
    const { releaseHeldTask } = await import('../spv/liveness/release.js')
    const counts = await tickHeld({
      dataRoot: DATA_ROOT,
      now,
      only: forceId,
      release: record => releaseHeldTask(record, {}),
      log: line => process.stderr.write(`${line}\n`),
    })
    if (json) {
      process.stdout.write(`${JSON.stringify({ force: forceId, ...counts })}\n`)
    } else if (counts.released > 0) {
      process.stdout.write(`${forceId}: released (dispatched immediately)\n`)
    } else if (counts.failed > 0) {
      process.stderr.write(`${forceId}: release failed (see "wheelchair-agent retry --status" and the deployment log)\n`)
      return 1
    } else {
      process.stdout.write(`${forceId}: still held (nothing was released)\n`)
    }
    return 0
  }
  if (stopAll || stopTicket !== undefined) {
    const stopped = await stopRetries({ dataRoot: DATA_ROOT, ...(stopAll ? { all: true } : { ticketId: stopTicket }), now })
    const held = stopAll ? await stopHeld({ dataRoot: DATA_ROOT, all: true, now }) : { stopped: 0 }
    const marker = stopAll ? writeStopMarker({ dataRoot: DATA_ROOT, now }) : null
    const text = `stopped ${stopped.stopped} retr${stopped.stopped === 1 ? 'y' : 'ies'}${stopAll ? ` and ${held.stopped} held` : ''}` +
      (marker === null ? '' : '; live sessions will stop at their next failure')
    process.stdout.write(
      json
        ? `${JSON.stringify({ stopped: stopped.stopped, held: held.stopped, stopMarker: marker })}\n`
        : `${text}\n`,
    )
    return 0
  }
  const rows = await statusRetries({ dataRoot: DATA_ROOT })
  const heldRows = await statusHeld({ dataRoot: DATA_ROOT })
  if (json) process.stdout.write(`${JSON.stringify({ retries: rows, held: heldRows }, null, 2)}\n`)
  else process.stdout.write(formatRetryRows(rows, heldRows))
  return 0
}
