/**
 * `stop_ticket` — stop one whole ticket (outcome `stopped`), never a single worker session.
 *
 * Stopping is the human's power, not the agent's: the tool therefore requires `reason`, the user's
 * explicit request or authorization in their own words. The command is written into the same
 * deployment queue `dispatch_worker`/`message_worker` use, as a `kind: "ticket-command"` record, and
 * a superagent consumer ends the ticket when it reads it. Nothing about the outcome comes back through
 * this tool: it arrives as a notice on that ticket, which is why the rendered result says so.
 *
 * The record id is `cmd-<digest>`; a per-ticket marker under `.ticket-commands/` makes repeated calls
 * within the window return the previous record instead of queueing a second stop. `attemptKey` exists
 * in the record shape for a caller that wants its own stable key, but the tool signature is fixed to
 * `(ticket, reason)`, so this implementation derives idempotency from the ticket + reason + clock and
 * the window marker rather than asking the model for a key.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { dirsOf } from '../shared/queue.js'
import { openTickets } from './liveness/tickets.js'
import { writeTaskRecord } from './queue-write.js'

/** Same window for every host; a re-stop after five minutes is a new decision, not a retry. */
export const STOP_COMMAND_WINDOW_MS = 5 * 60_000
/** `reason` carries the user's words, so it may be as long as a dispatched task. */
const REASON_LIMIT = 20_000
/** Same shape `message_worker` accepts: URL/log-safe, from the ticket list. */
const TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
/** How long the tool waits to report whether the orchestrator took the command out of `pending/`. */
const CONSUME_TIMEOUT_MS = 5000
const POLL_MS = 100

function text(value) {
  return String(value ?? '').trim()
}

function digestOf(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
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
        'stop_ticket only ends a running, queued, waiting or blocked ticket; an ended ticket needs no stop. ' +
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

/** Serializes "read the marker, decide, write" for one ticket; without it two simultaneous calls both queue. */
async function withTicketLock(dirs, ticket, run) {
  const lockRoot = join(dirs.pending, '..', '.ticket-locks')
  await mkdir(lockRoot, { recursive: true })
  const lock = join(lockRoot, ticket)
  const deadline = Date.now() + 2_000
  let handle
  for (;;) {
    try {
      handle = await open(lock, 'wx', 0o644)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stale = false
      try {
        stale = Date.now() - (await stat(lock)).mtimeMs > 60_000
      } catch (statError) {
        if (statError?.code !== 'ENOENT') throw statError
        stale = true
      }
      if (stale) {
        await rm(lock, { force: true })
        continue
      }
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
  }
}

/** The last command for this ticket, from the marker this tool owns; missing/corrupt reads as none. */
async function readMarker(markerRoot, ticket) {
  try {
    const body = await readFile(join(markerRoot, `${ticket}.json`), 'utf8')
    const record = JSON.parse(body)
    return record !== null && typeof record === 'object' && typeof record.id === 'string' ? record : null
  } catch {
    return null
  }
}

async function writeMarker(markerRoot, ticket, record) {
  await mkdir(markerRoot, { recursive: true })
  const temporary = join(markerRoot, `.${ticket}.${randomUUID()}.tmp`)
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, join(markerRoot, `${ticket}.json`))
}

async function pendingExists(dirs, id) {
  try {
    await stat(join(dirs.pending, `${id}.json`))
    return true
  } catch {
    return false
  }
}

async function waitForConsumption(dirs, id, { timeoutMs, pollMs }) {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    if (!(await pendingExists(dirs, id))) return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, Math.max(10, pollMs)))
  }
}

export function stopTicketTool({
  resolveTargets,
  openTickets: openTicketsImpl,
  consumeTimeoutMs = CONSUME_TIMEOUT_MS,
  pollMs = POLL_MS,
  windowMs = STOP_COMMAND_WINDOW_MS,
  now = Date.now,
} = {}) {
  if (typeof resolveTargets !== 'function') throw new Error('stopTicketTool needs resolveTargets()')
  const clock = typeof now === 'function' ? now : Date.now
  return {
    name: 'stop_ticket',
    description:
      'Stop one whole ticket (outcome "stopped"). Use it only when the user explicitly asks to stop or ' +
      'abandon that ticket: stopping is the human\'s power, so "reason" must quote the user\'s request or ' +
      'authorization. This is not a way to correct a running worker (use message_worker) and not a retry: ' +
      'a stopped ticket is ended, and waking a failed/blocked one is message_worker\'s job. The command is ' +
      'written into the deployment queue and the result arrives later as a notice on that ticket; this tool ' +
      'never returns the outcome. A second call for the same ticket within the window returns the command ' +
      'already queued instead of writing another.',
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
        required: ['id', 'ticket', 'action', 'state', 'duplicate', 'consumed', 'createdAt'],
        properties: {
          id: { type: 'string' },
          ticket: { type: 'string' },
          action: { type: 'string', enum: ['stop'] },
          state: { type: 'string', enum: ['consumed', 'queued'] },
          duplicate: { type: 'boolean', description: 'True when the same ticket was stopped inside the window; no new record was written.' },
          consumed: { type: 'boolean', description: 'True once the orchestrator took the command out of pending/.' },
          createdAt: { type: 'string', description: 'ISO timestamp of the command this result describes.' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const tail = value.consumed
          ? 'The orchestrator took it out of the queue.'
          : 'It is still in pending/, so the orchestrator has not read it yet; do not resend it.'
        const outcome = 'The outcome (the ticket ending as "stopped") arrives as a notice on that ticket, not here.'
        return [{
          type: 'text',
          text: value.duplicate
            ? `Stop command ${value.id} for ticket ${value.ticket} was already queued at ${value.createdAt} ` +
              `(within ${Math.round(windowMs / 60_000)} minutes); nothing new was written. ${tail} ${outcome}`
            : `Queued stop command ${value.id} for ticket ${value.ticket} at ${value.createdAt}. ${tail} ${outcome}` +
              (value.note === undefined ? '' : ` Note: ${value.note}.`),
        }]
      },
    },
    async execute(args = {}) {
      const reason = checkReasonArg(args.reason)
      const ticket = checkTicketArg(args.ticket)
      const { target } = await locateTicket({ resolveTargets, openTickets: openTicketsImpl, ticket })
      const dirs = dirsOf(target.root)
      const markerRoot = join(dirs.pending, '..', '.ticket-commands')
      return withTicketLock(dirs, ticket, async () => {
        const nowMs = Number(clock())
        const previous = await readMarker(markerRoot, ticket)
        if (previous !== null) {
          const at = Date.parse(previous.createdAt)
          if (Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < windowMs) {
            const consumed = !(await pendingExists(dirs, previous.id))
            return {
              id: previous.id,
              ticket,
              action: 'stop',
              state: consumed ? 'consumed' : 'queued',
              duplicate: true,
              consumed,
              createdAt: previous.createdAt,
            }
          }
        }
        const createdAt = new Date(nowMs).toISOString()
        const record = {
          id: `cmd-${digestOf('ticket-command', ticket, 'stop', reason, createdAt).slice(0, 16)}`,
          kind: 'ticket-command',
          ticket,
          action: 'stop',
          text: reason,
          createdAt,
        }
        await writeTaskRecord(dirs, record)
        let note
        try {
          await writeMarker(markerRoot, ticket, record)
        } catch (error) {
          note = `the command is queued, but its rate-limit marker was not saved (${error?.code ?? 'unknown error'})`
        }
        const consumed = await waitForConsumption(dirs, record.id, { timeoutMs: consumeTimeoutMs, pollMs })
        return {
          id: record.id,
          ticket,
          action: 'stop',
          state: consumed ? 'consumed' : 'queued',
          duplicate: false,
          consumed,
          createdAt,
          ...(note === undefined ? {} : { note }),
        }
      })
    },
  }
}
