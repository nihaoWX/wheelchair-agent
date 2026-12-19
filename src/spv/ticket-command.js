/**
 * `stop_ticket` — stop one whole ticket (outcome `stopped`), never a single worker session.
 *
 * Stopping is the human's power, not the agent's: the tool therefore requires `reason`, the user's
 * explicit request or authorization in their own words.
 *
 * The command is written to `<queue>/ticket-command/<id>.json`, a sibling of `pending/`. `pending/` is
 * the Source's human-message queue; a stop record there would be consumed as a person's request. The
 * vendored `dsh-superagent/src/sources/ticket-command.ts` Source polls the `ticket-command/` directory,
 * handles the record and moves it into `ticket-command/read/`. Nothing about the outcome comes back
 * through this tool: it arrives as a notice on that ticket, which is why the result says `queued`.
 *
 * The record shape is fixed: `{id, ticket, action, reason, project, createdAt}`. `id` is
 * `cmd-<digest>` where the digest is the content of the command (ticket + reason + project), not a
 * timestamp. Deduplication is by `ticket + reason`: the same reason within the window returns the
 * previous id (`duplicate: true`) instead of writing a second record; a different reason is a different
 * command and gets its own record even inside the window. A per-ticket marker under `.ticket-commands/`
 * remembers recent commands after the consumer has moved their files away.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { dirsOf } from '../shared/queue.js'
import { openTickets } from './liveness/tickets.js'
import { writeTicketCommand } from './queue-write.js'

/** Same window for every host; the same stop after five minutes is a new command, not a retry. */
export const STOP_COMMAND_WINDOW_MS = 5 * 60_000
/** `reason` carries the user's words, so it may be as long as a dispatched task. */
const REASON_LIMIT = 20_000
/** Same shape `message_worker` accepts: URL/log-safe, from the ticket list. */
const TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function text(value) {
  return String(value ?? '').trim()
}

function digestOf({ ticket, reason, project }) {
  return createHash('sha256').update(JSON.stringify(['stop', ticket, project, reason])).digest('hex')
}

function checkTicketArg(value) {
  const ticket = text(value)
  if (ticket === '') {
    throw new Error(
      'ticket is required: pass the exact id of the open ticket to stop (the id shown by ' +
        'queue_wca_status or the ticket list). Nothing was queued.',
    )
  }
  if (!TICKET_PATTERN.test(ticket)) {
    throw new Error(
      `invalid ticket ${JSON.stringify(ticket)}: pass the exact id shown by queue_wca_status or the ticket ` +
        'list. Nothing was queued.',
    )
  }
  return ticket
}

/**
 * Why `reason` is mandatory: superagent only ends a ticket on an explicit human request, and a stop is
 * irreversible for that ticket. A tool call without the user's words would turn the agent's guess into
 * that request.
 */
function checkReasonArg(value) {
  const reason = text(value)
  if (reason === '') {
    throw new Error(
      'reason is required: stopping a ticket is the human\'s power (停单是人的权力), not the agent\'s own ' +
        'decision. Pass the user\'s explicit request or authorization verbatim (their words, not a summary). ' +
        'Nothing was queued.',
    )
  }
  if (reason.length > REASON_LIMIT) {
    throw new Error(
      `reason is ${reason.length} characters, over the ${REASON_LIMIT} limit. Quote the user's request, or ` +
        'point at the message that carries it. Nothing was queued.',
    )
  }
  return reason
}

async function openTicketsOf(target, openTicketsImpl) {
  const list = typeof openTicketsImpl === 'function' ? openTicketsImpl : openTickets
  try {
    const listed = await list({ port: target.port, project: target.project })
    return {
      ...target,
      tickets: Array.isArray(listed?.tickets) ? listed.tickets : [],
      problem: typeof listed?.error === 'string' ? listed.error : undefined,
    }
  } catch (error) {
    return { ...target, tickets: [], problem: error?.message ?? String(error) }
  }
}

/** The one deployment whose open tickets contain this ticket; refuses ambiguity instead of guessing. */
async function locateTicket({ resolveTargets, openTickets: openTicketsImpl, ticket }) {
  const targets = typeof resolveTargets === 'function' ? await resolveTargets() : resolveTargets
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error(
      'stop_ticket found no deployment to send the command to: the deployment registry has no queue. Run ' +
        '"wheelchair-agent deployment list", then retry. Nothing was queued.',
    )
  }
  const probed = await Promise.all(targets.map(target => openTicketsOf(target, openTicketsImpl)))
  const found = []
  for (const target of probed) {
    const live = target.tickets.find(item => String(item?.id ?? '') === ticket)
    if (live !== undefined) found.push({ target, live })
  }
  if (found.length === 0) {
    const where = probed
      .map(target => {
        const port = target.port === null || target.port === undefined ? 'no port' : `port ${target.port}`
        const name = target.project === undefined || target.project === '' ? target.root : target.project
        return `${name} (${port}${target.problem === undefined ? '' : `; ${target.problem}`})`
      })
      .join('; ')
    throw new Error(
      `ticket ${ticket} is not open in ${probed.length} deployment${probed.length === 1 ? '' : 's'} (${where}). ` +
        'stop_ticket only ends a live open ticket (running, queued, waiting, blocked or failed); an ended ticket needs ' +
        'no stop. ' +
        'Nothing was queued.',
    )
  }
  if (found.length > 1) {
    throw new Error(
      `ticket ${ticket} is open in ${found.length} deployments ` +
        `(${found.map(item => item.target.project || item.target.root).join(', ')}); a ticket belongs to one ` +
        'orchestrator. Nothing was queued; retry after the duplicate deployment is removed.',
    )
  }
  return found[0]
}

/**
 * Serializes "read the marker, decide, write" for one ticket; without it two simultaneous calls both queue.
 * The lock file exists only while the call runs; the directory is removed once empty. A lock a killed
 * writer left behind (older than 60s) is cleared by the next caller before it takes the lock.
 */
async function withTicketLock(dirs, ticket, run) {
  const lockRoot = join(dirs.root, '.ticket-locks')
  await mkdir(lockRoot, { recursive: true })
  await pruneStaleLocks(lockRoot)
  const lock = join(lockRoot, ticket)
  const deadline = Date.now() + 2_000
  let handle
  for (;;) {
    try {
      handle = await open(lock, 'wx', 0o644)
      break
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // The previous holder removed the empty lock directory; recreate it and retry.
        await mkdir(lockRoot, { recursive: true }).catch(() => {})
        continue
      }
      if (error?.code !== 'EEXIST') throw error
      if (await pruneStaleLock(lock)) continue
      if (Date.now() > deadline) {
        throw new Error('another stop_ticket call for this ticket is still writing; retry shortly. Nothing was queued.')
      }
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  try {
    return await run()
  } finally {
    await handle.close().catch(() => {})
    await rm(lock, { force: true }).catch(() => {})
    await rmdir(lockRoot).catch(() => {})
  }
}

/** Remove lock files older than the 60s stale cutoff; ignore anything that vanished or cannot be removed. */
async function pruneStaleLocks(lockRoot) {
  let entries
  try {
    entries = await readdir(lockRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    await pruneStaleLock(join(lockRoot, entry.name))
  }
}

/** Delete `lock` when it is stale; true when gone (so the caller retries the exclusive open). */
async function pruneStaleLock(lock) {
  let stale = false
  try {
    stale = Date.now() - (await stat(lock)).mtimeMs > 60_000
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return true
  }
  if (!stale) return false
  await rm(lock, { force: true })
  return true
}

/** Recent commands for this ticket, oldest first; missing/corrupt reads as none. */
async function readMarker(markerRoot, ticket) {
  try {
    const body = await readFile(join(markerRoot, `${ticket}.json`), 'utf8')
    const parsed = JSON.parse(body)
    if (!Array.isArray(parsed?.entries)) return []
    return parsed.entries.filter(
      entry =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.id === 'string' &&
        typeof entry.digest === 'string' &&
        typeof entry.createdAt === 'string',
    )
  } catch {
    return []
  }
}

async function writeMarker(markerRoot, ticket, entries) {
  await mkdir(markerRoot, { recursive: true })
  const temporary = join(markerRoot, `.${ticket}.${randomUUID()}.tmp`)
  await writeFile(temporary, `${JSON.stringify({ entries }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, join(markerRoot, `${ticket}.json`))
}

/** Entries still inside the window; a clock that went backwards drops them (never trusts a future stamp). */
function insideWindow(entries, nowMs, windowMs) {
  return entries.filter(entry => {
    const at = Date.parse(entry.createdAt)
    return Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < windowMs
  })
}

export function stopTicketTool({ resolveTargets, openTickets: openTicketsImpl, windowMs = STOP_COMMAND_WINDOW_MS, now = Date.now } = {}) {
  if (typeof resolveTargets !== 'function') throw new Error('stopTicketTool needs resolveTargets()')
  const clock = typeof now === 'function' ? now : Date.now
  return {
    name: 'stop_ticket',
    description:
      'Stop one whole ticket (outcome "stopped"). Use it only when the user explicitly asks to stop or ' +
      'abandon that ticket: stopping is the human\'s power, so "reason" must quote the user\'s request or ' +
      'authorization. This is not a way to correct a live worker (use message_worker) and not a retry: ' +
      'a stopped ticket is ended and no message can resume it. The command is ' +
      'written into the deployment\'s ticket-command queue and the result arrives later as a notice on that ' +
      'ticket; this tool never returns the outcome. The same ticket and reason within the window return the ' +
      'command already queued instead of writing another; a different reason is a new command.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['ticket', 'reason'],
      properties: {
        ticket: {
          type: 'string',
          description: 'Exact id of the open ticket to stop (from queue_wca_status or the ticket list).',
        },
        reason: {
          type: 'string',
          description: 'The user\'s explicit request or authorization, in their words: why this ticket is stopped.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'ticket', 'action', 'queued', 'duplicate', 'createdAt'],
        properties: {
          id: { type: 'string' },
          ticket: { type: 'string' },
          action: { type: 'string', enum: ['stop'] },
          queued: { type: 'boolean', description: 'True once the record is on disk; this tool never claims the orchestrator consumed it.' },
          duplicate: { type: 'boolean', description: 'True when the same ticket and reason were stopped inside the window; no new record was written.' },
          createdAt: { type: 'string', description: 'ISO timestamp of the command this result describes.' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const status = 'It is waiting in ticket-command/ for the orchestrator to consume it; do not resend it.'
        const outcome = 'The outcome (the ticket ending as "stopped") arrives as a notice on that ticket, not here.'
        return [{
          type: 'text',
          text: value.duplicate
            ? `Stop command ${value.id} for ticket ${value.ticket} was already queued at ${value.createdAt} ` +
              `(same reason within ${Math.round(windowMs / 60_000)} minutes); nothing new was written. ${status} ${outcome}`
            : `Queued stop command ${value.id} for ticket ${value.ticket} at ${value.createdAt}. ${status} ${outcome}` +
              (value.note === undefined ? '' : ` Note: ${value.note}.`),
        }]
      },
    },
    async execute(args = {}) {
      const reason = checkReasonArg(args.reason)
      const ticket = checkTicketArg(args.ticket)
      const { target } = await locateTicket({ resolveTargets, openTickets: openTicketsImpl, ticket })
      const dirs = dirsOf(target.root)
      const project = text(target.project)
      const markerRoot = join(dirs.root, '.ticket-commands')
      return withTicketLock(dirs, ticket, async () => {
        const nowMs = Number(clock())
        const digest = digestOf({ ticket, reason, project })
        const previous = insideWindow(await readMarker(markerRoot, ticket), nowMs, windowMs)
        const seen = previous.find(entry => entry.digest === digest)
        if (seen !== undefined) {
          return {
            id: seen.id,
            ticket,
            action: 'stop',
            queued: true,
            duplicate: true,
            createdAt: seen.createdAt,
          }
        }
        const createdAt = new Date(nowMs).toISOString()
        const record = { id: `cmd-${digest.slice(0, 16)}`, ticket, action: 'stop', reason, project, createdAt }
        await writeTicketCommand(dirs, record)
        let note
        try {
          await writeMarker(markerRoot, ticket, [...previous, { digest, id: record.id, createdAt }])
        } catch (error) {
          note = `the command is queued, but its rate-limit marker was not saved (${error?.code ?? 'unknown error'})`
        }
        return {
          id: record.id,
          ticket,
          action: 'stop',
          queued: true,
          duplicate: false,
          createdAt,
          ...(note === undefined ? {} : { note }),
        }
      })
    },
  }
}
