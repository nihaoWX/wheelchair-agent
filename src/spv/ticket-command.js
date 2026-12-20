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
import { openTickets, orchestratorBase, ticketById } from './liveness/tickets.js'
import { writeTicketCommand } from './queue-write.js'

/** Same window for every host; the same stop after five minutes is a new command, not a retry. */
export const STOP_COMMAND_WINDOW_MS = 5 * 60_000
/**
 * How long a stop for a just-dispatched ticket (no orchestrator ticket yet) is held. Evaluation can
 * take up to a few minutes before the ticket exists; after this the held command is dropped instead
 * of lingering forever, and a stop against a dispatch task file older than this is treated as the
 * ordinary "not open" error rather than "too fresh".
 */
export const STOP_DEFER_TTL_MS = 30 * 60_000
/** Poll interval of the helper that forwards held stops once the ticket appears. */
export const STOP_DELIVER_INTERVAL_MS = 5_000
/** `reason` carries the user's words, so it may be as long as a dispatched task. */
const REASON_LIMIT = 20_000
/** Same shape `message_worker` accepts: URL/log-safe, from the ticket list. */
const TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
/** Directory under `<queue>/ticket-command/` the consumer ignores (it only reads top-level files). */
const DEFERRED_DIR = 'deferred'
/** Deferred files already reported as unreadable, so one corrupt record warns once. */
const UNREADABLE_WARNED = new Set()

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

/** The dispatch id recorded on a ticket's mandate (`basis.scope.queueId`), when the projection carries it. */
function queueIdOf(ticket) {
  const value = ticket?.mandate?.basis?.scope?.queueId
  return typeof value === 'string' ? value.trim() : ''
}

/** Whether one ticket projection is the ticket `id` names, either by ticket id or by the dispatch that created it. */
function ticketMatches(item, id) {
  return String(item?.id ?? '') === id || queueIdOf(item) === id
}

/**
 * Ended tickets, for the early-dispatch proof: a stop against a dispatch_worker id is only deferred
 * when the ticket has not been created yet. A ticket that already ended (under its own id or under
 * the dispatch id recorded in its mandate) must still be an error. The default HTTP probe reads the
 * ended list and fetches details only for rows that can possibly belong to this dispatch; a list
 * lookup that itself fails is a problem, never proof of "not created".
 */
async function listEndedTickets({ port, ticket, since } = {}) {
  if (port === null || port === undefined) return { tickets: [] }
  const base = orchestratorBase(port)
  const response = await fetch(`${base}/orchestrator/api/tickets?state=ended&limit=200`, {
    method: 'GET',
    headers: { accept: 'application/json', 'x-orchestrator-request': '1', host: `127.0.0.1:${port}` },
    signal: AbortSignal.timeout(2500),
  })
  if (!response.ok) return { tickets: [], error: `HTTP ${response.status}` }
  const body = await response.json().catch(() => ({}))
  const list = Array.isArray(body?.tickets) ? body.tickets : Array.isArray(body?.items) ? body.items : []
  // `since` is the dispatch task's numeric mtime (readDispatchTask's `at`); a string timestamp is
  // also accepted for callers that pass the ISO form.
  const sinceMs = typeof since === 'number' ? since : Date.parse(String(since ?? ''))
  const tickets = []
  for (const item of list) {
    if (ticketMatches(item, ticket)) {
      tickets.push(item)
      continue
    }
    // List rows drop the mandate; a dispatch-id match therefore needs the detail read. Only tickets
    // created after the dispatch (minus a clock-skew allowance) can belong to it.
    if (item?.mandate !== undefined) continue
    const created = Date.parse(String(item?.createdAt ?? ''))
    if (!Number.isFinite(sinceMs) || !Number.isFinite(created) || created < sinceMs - 5 * 60_000) continue
    const id = String(item?.id ?? '')
    if (id === '') continue
    try {
      const detail = await ticketById({ port, id })
      if (detail !== null && ticketMatches(detail, ticket)) tickets.push(detail)
    } catch {
      // A detail read that fails leaves this row unchecked; the caller only needs "is any ended
      // ticket this dispatch?", and failing open here would defer a stop for an ended ticket.
      return { tickets: [], error: `cannot read ended ticket ${id}` }
    }
  }
  return { tickets }
}

async function endedTicketsOf(target, ticket, since, endedTicketsImpl) {
  const list = typeof endedTicketsImpl === 'function' ? endedTicketsImpl : listEndedTickets
  try {
    const listed = await list({ port: target.port, project: target.project, ticket, since })
    return {
      tickets: Array.isArray(listed?.tickets) ? listed.tickets : [],
      problem: typeof listed?.error === 'string' ? listed.error : undefined,
    }
  } catch (error) {
    return { tickets: [], problem: error?.message ?? String(error) }
  }
}

function whereOf(probed) {
  return probed
    .map(target => {
      const port = target.port === null || target.port === undefined ? 'no port' : `port ${target.port}`
      const name = target.project === undefined || target.project === '' ? target.root : target.project
      return `${name} (${port}${target.problem === undefined ? '' : `; ${target.problem}`})`
    })
    .join('; ')
}

function notOpenError(ticket, probed) {
  return new Error(
    `ticket ${ticket} is not open in ${probed.length} deployment${probed.length === 1 ? '' : 's'} (${whereOf(probed)}). ` +
      'stop_ticket only ends a live open ticket (running, queued, waiting, blocked or failed); an ended ticket needs ' +
      'no stop. ' +
      'Nothing was queued.',
  )
}

/** One dispatch_worker task file from `pending/` or `done/`, preferring pending (not consumed yet). */
async function readDispatchTask(root, ticket) {
  const dirs = dirsOf(root)
  for (const directory of [dirs.pending, dirs.done]) {
    const file = join(directory, `${ticket}.json`)
    try {
      const record = JSON.parse(await readFile(file, 'utf8'))
      // Only a dispatch task is evidence of a ticket about to be created. A `kind: 'message'`
      // record (message_worker) is delivered to an existing ticket and never creates one.
      if (
        record !== null &&
        typeof record === 'object' &&
        record.kind !== 'message' &&
        String(record.id ?? '') === ticket
      ) {
        const at = Date.parse(String(record.at ?? ''))
        const mtime = Number.isFinite(at) ? at : (await stat(file)).mtimeMs
        return { directory: directory === dirs.pending ? 'pending' : 'done', record, at: mtime }
      }
    } catch {
      // Missing or unreadable: no proof of a dispatch in this directory.
    }
  }
  return undefined
}

/**
 * Resolve the ticket a stop command names.
 *
 * Returns one of:
 *   - `{ kind: 'open', target, ticket: <real ticket id> }`: an open ticket matched by id or by the
 *     dispatch id its mandate records; ambiguity across deployments or tickets throws;
 *   - `{ kind: 'deferred', target, since }`: no open ticket, every deployment's probe succeeded, the
 *     id is a dispatch_worker task id in exactly one deployment's `pending/` or `done/` younger than
 *     the early window, and no ended ticket belongs to it. The stop came too soon after the dispatch
 *     and the orchestrator has not created the ticket yet;
 *   - throws for an unknown/ended ticket, an ambiguous match, a failed probe, or a dispatch task
 *     older than the early window.
 */
async function locateTicket({
  resolveTargets,
  openTickets: openTicketsImpl,
  endedTickets: endedTicketsImpl,
  ticket,
  ttlMs = STOP_DEFER_TTL_MS,
  nowMs = Date.now(),
}) {
  const targets = typeof resolveTargets === 'function' ? await resolveTargets() : resolveTargets
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error(
      'stop_ticket found no deployment to send the command to: the deployment registry has no queue. Run ' +
        '"wheelchair-agent deployment list", then retry. Nothing was queued.',
    )
  }
  const probed = await Promise.all(targets.map(target => openTicketsOf(target, openTicketsImpl)))
  const found = []
  const byDispatch = []
  for (const target of probed) {
    const live = target.tickets.find(item => String(item?.id ?? '') === ticket)
    if (live !== undefined) found.push({ target, live })
    for (const item of target.tickets) {
      if (String(item?.id ?? '') !== ticket && queueIdOf(item) === ticket) byDispatch.push({ target, item })
    }
  }
  if (found.length > 1) {
    throw new Error(
      `ticket ${ticket} is open in ${found.length} deployments ` +
        `(${found.map(item => item.target.project || item.target.root).join(', ')}); a ticket belongs to one ` +
        'orchestrator. Nothing was queued; retry after the duplicate deployment is removed.',
    )
  }
  if (found.length === 1) return { kind: 'open', target: found[0].target, ticket: String(found[0].live.id ?? '') }
  if (byDispatch.length > 1) {
    throw new Error(
      `dispatch ${ticket} matches ${byDispatch.length} open tickets ` +
        `(${byDispatch.map(item => `${item.item?.id ?? '?'} on ${item.target.project || item.target.root}`).join(', ')}); ` +
        'a dispatch belongs to one ticket, so this is unexpected. Nothing was queued; retry after the duplicate ' +
        'ticket or deployment is removed.',
    )
  }
  if (byDispatch.length === 1) {
    return { kind: 'open', target: byDispatch[0].target, ticket: String(byDispatch[0].item.id ?? ticket) }
  }

  // Not open anywhere. A failed open-ticket probe means absence cannot be proven: refuse rather than
  // guess "just dispatched".
  if (probed.some(target => target.problem !== undefined)) throw notOpenError(ticket, probed)

  // Evidence that this id is a dispatch_worker task: its task record in pending/ (queued) or done/
  // (consumed), in exactly one deployment. A task in two deployments is ambiguous and refuses.
  const evidence = []
  for (const target of probed) {
    const task = await readDispatchTask(target.root, ticket)
    if (task !== undefined) evidence.push({ target, task })
  }
  if (evidence.length > 1) {
    throw new Error(
      `dispatch ${ticket} has dispatched task files in ${evidence.length} deployments ` +
        `(${evidence.map(item => item.target.project || item.target.root).join(', ')}); cannot tell which ` +
        'orchestrator will create its ticket. Nothing was queued; retry after the duplicate deployment is removed.',
    )
  }
  if (evidence.length === 0) throw notOpenError(ticket, probed)

  const { target, task } = evidence[0]
  // Too old to be the just-dispatched window: this is an ordinary missing/ended ticket, not a fresh
  // dispatch waiting for its ticket.
  if (nowMs - task.at > ttlMs) {
    throw new Error(
      `ticket ${ticket} is not open in 1 deployment (${target.project || target.root}): its dispatched task ` +
        `file was written ${Math.round((nowMs - task.at) / 60_000)} minutes ago, past the ${Math.round(ttlMs / 60_000)}-minute ` +
        'early window, so the orchestrator will not create a ticket for it now. An unknown or ended ticket needs ' +
        'no stop. Nothing was queued.',
    )
  }
  // A ticket that already ended must still error, never look like "not created yet".
  const ended = await endedTicketsOf(target, ticket, task.at, endedTicketsImpl)
  if (ended.problem !== undefined) {
    throw new Error(
      `ticket ${ticket} is not open in 1 deployment (${target.project || target.root}; cannot check ended tickets: ` +
        `${ended.problem}) and its dispatched task file is recent. Nothing was queued; retry when the ` +
        'orchestrator is reachable.',
    )
  }
  if (ended.tickets.some(item => ticketMatches(item, ticket))) {
    throw new Error(
      `ticket ${ticket} already ended in ${target.project || target.root} (its dispatch task is in ` +
        `${task.directory}/ and the orchestrator lists it as ended); an ended ticket needs no stop. Nothing was queued.`,
    )
  }
  return { kind: 'deferred', target, task, since: task.at }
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

/** Atomic write of a JSON record inside `<queue>/ticket-command/deferred/`. */
async function writeDeferredRecord(dirs, record) {
  const directory = join(dirs.root, 'ticket-command', DEFERRED_DIR)
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${record.id}.${randomUUID()}.tmp`)
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, join(directory, `${record.id}.json`))
}

export function stopTicketTool({
  resolveTargets,
  openTickets: openTicketsImpl,
  endedTickets: endedTicketsImpl,
  windowMs = STOP_COMMAND_WINDOW_MS,
  ttlMs = STOP_DEFER_TTL_MS,
  now = Date.now,
} = {}) {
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
      'command already queued instead of writing another; a different reason is a new command. Calling it ' +
      'with the id dispatch_worker just returned, before the orchestrator has created the ticket, is not an ' +
      'error: the command is recorded and delivered automatically once the ticket appears; do not resend it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['ticket', 'reason'],
      properties: {
        ticket: {
          type: 'string',
          description:
            'Exact id of the open ticket to stop (from queue_wca_status or the ticket list), or the id ' +
            'dispatch_worker just returned for a ticket the orchestrator has not created yet.',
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
          deferred: { type: 'boolean', description: 'True when the ticket does not exist yet (just dispatched) and the command is held until the orchestrator creates it.' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const status = 'It is waiting in ticket-command/ for the orchestrator to consume it; do not resend it.'
        const outcome = 'The outcome (the ticket ending as "stopped") arrives as a notice on that ticket, not here.'
        if (value.deferred === true) {
          const early =
            `The earlier dispatch_worker call already succeeded, but this stop came too soon: the orchestrator ` +
            `has not created the ticket yet. Stop command ${value.id} for dispatch ${value.ticket} is recorded as ` +
            'waiting and will be delivered automatically as soon as the orchestrator creates that ticket; ' +
            'do not resend it.'
          const already =
            `The earlier dispatch_worker call already succeeded, but this stop came too soon: the orchestrator ` +
            `has not created the ticket yet. Stop command ${value.id} for dispatch ${value.ticket} was already ` +
            `recorded at ${value.createdAt} (same reason within ${Math.round(windowMs / 60_000)} minutes); nothing ` +
            'new was written. It will be delivered automatically once the orchestrator creates the ticket; do not resend it.'
          return [{
            type: 'text',
            text: (value.duplicate ? already : early) +
              (value.note === undefined ? '' : ` Note: ${value.note}.`),
          }]
        }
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
      const named = checkTicketArg(args.ticket)
      const nowMs = Number(clock())
      const located = await locateTicket({
        resolveTargets,
        openTickets: openTicketsImpl,
        endedTickets: endedTicketsImpl,
        ticket: named,
        ttlMs,
        nowMs,
      })
      const { target } = located
      const ticket = located.kind === 'open' ? located.ticket : named
      const deferred = located.kind === 'deferred'
      const dirs = dirsOf(target.root)
      const project = text(target.project)
      let queue
      try {
        queue = await stat(dirs.root)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      if (queue === undefined || !queue.isDirectory()) {
        throw new Error(
          `the deployment queue for ${project || target.root} does not exist; start the deployment first ` +
            'and retry. Nothing was queued.',
        )
      }
      const markerRoot = join(dirs.root, '.ticket-commands')
      return withTicketLock(dirs, ticket, async () => {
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
            ...(deferred ? { deferred: true } : {}),
          }
        }
        const createdAt = new Date(nowMs).toISOString()
        const record = { id: `cmd-${digest.slice(0, 16)}`, ticket, action: 'stop', reason, project, createdAt }
        if (deferred) await writeDeferredRecord(dirs, record)
        else await writeTicketCommand(dirs, record)
        let note
        try {
          await writeMarker(markerRoot, ticket, [...previous, { digest, id: record.id, createdAt, ...(deferred ? { deferred: true } : {}) }])
        } catch (error) {
          note = deferred
            ? `the stop is recorded as waiting, but its rate-limit marker was not saved (${error?.code ?? 'unknown error'})`
            : `the command is queued, but its rate-limit marker was not saved (${error?.code ?? 'unknown error'})`
        }
        return {
          id: record.id,
          ticket,
          action: 'stop',
          queued: true,
          duplicate: false,
          createdAt,
          ...(deferred ? { deferred: true } : {}),
          ...(note === undefined ? {} : { note }),
        }
      })
    },
  }
}

/** Reads one deferred record; a corrupt or incomplete file reads as undefined. */
async function readDeferredRecord(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      typeof parsed.id !== 'string' ||
      typeof parsed.ticket !== 'string' ||
      parsed.action !== 'stop' ||
      typeof parsed.reason !== 'string' ||
      typeof parsed.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(parsed.createdAt))
    ) {
      return undefined
    }
    return parsed
  } catch {
    return undefined
  }
}

/** Remove `<queue>/ticket-command/deferred/` once it is empty; a failure is harmless to the next poll. */
async function pruneEmptyDeferredDir(dirs) {
  const directory = join(dirs.root, 'ticket-command', DEFERRED_DIR)
  try {
    if ((await readdir(directory)).length === 0) await rmdir(directory)
  } catch {
    // Missing or racing with another writer: the next deferred poll handles it.
  }
}

/**
 * Forwards held stop commands (a `stop_ticket` called with the dispatch_worker id before the
 * orchestrator created the ticket) once the ticket exists under its real id.
 *
 * Each deployment's `<queue>/ticket-command/deferred/` is read. A held record is:
 *   - delivered when an open ticket in that deployment has `id === record.ticket` or
 *     `mandate.basis.scope.queueId === record.ticket`: the record is rewritten with the real ticket
 *     id and the same `cmd-<digest>` id for that ticket, written to `<queue>/ticket-command/` under
 *     the ticket lock and the rate-limit marker, then removed from `deferred/`;
 *   - dropped once its createdAt is older than `ttlMs`, so a dead command cannot linger forever;
 *   - left pending while the ticket is not yet open, or when the deployment's open-ticket probe fails.
 *
 * `deferred/` is not read by dsh-superagent's ticket-command Source (it only lists top-level files),
 * so a held command never reaches the consumer with the dispatch id before the ticket exists.
 */
export async function resolveDeferredStopCommands({
  resolveTargets,
  openTickets: openTicketsImpl,
  ttlMs = STOP_DEFER_TTL_MS,
  now = Date.now,
  logger = console,
  windowMs = STOP_COMMAND_WINDOW_MS,
} = {}) {
  if (typeof resolveTargets !== 'function') throw new Error('resolveDeferredStopCommands needs resolveTargets()')
  const clock = typeof now === 'function' ? now : Date.now
  const report = { delivered: 0, pending: 0, dropped: 0 }
  const targets = typeof resolveTargets === 'function' ? await resolveTargets() : resolveTargets
  if (!Array.isArray(targets) || targets.length === 0) return report
  const queue = []
  for (const target of targets) {
    const dirs = dirsOf(target.root)
    const directory = join(dirs.root, 'ticket-command', DEFERRED_DIR)
    let names
    try {
      names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const file = join(directory, name)
      const record = await readDeferredRecord(file)
      if (record === undefined) {
        // One warning per bad file across timer rounds, not once every 5 seconds.
        if (!UNREADABLE_WARNED.has(file)) {
          UNREADABLE_WARNED.add(file)
          logger?.warn?.(`[stop_ticket] skipping unreadable deferred record ${name}`)
        }
        report.pending += 1
        continue
      }
      UNREADABLE_WARNED.delete(file)
      queue.push({ target, dirs, file, record })
    }
  }
  if (queue.length === 0) return report

  const probed = new Map()
  const probeOf = async target => {
    const key = target.root
    if (!probed.has(key)) probed.set(key, probeOpenTickets(target, openTicketsImpl))
    return probed.get(key)
  }
  const nowMs = Number(clock())
  const grouped = new Map()
  for (const item of queue) {
    const key = item.target.root
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key).push(item)
  }
  for (const items of grouped.values()) {
    const target = items[0].target
    const probedTarget = await probeOf(target)
    for (const { dirs, file, record } of items) {
      const started = Date.parse(record.createdAt)
      if (!Number.isFinite(started) || nowMs - started >= ttlMs) {
        try {
          await rm(file, { force: true })
          await pruneEmptyDeferredDir(dirs)
          report.dropped += 1
        } catch (error) {
          logger?.warn?.(`[stop_ticket] could not drop expired deferred command ${record.id}: ${error?.message ?? error}`)
          report.pending += 1
        }
        continue
      }
      if (probedTarget.problem !== undefined) {
        report.pending += 1
        continue
      }
      const matches = probedTarget.tickets.filter(ticket => String(ticket?.id ?? '') === record.ticket || queueIdOf(ticket) === record.ticket)
      if (matches.length === 0) {
        report.pending += 1
        continue
      }
      if (matches.length > 1) {
        logger?.warn?.(
          `[stop_ticket] deferred command ${record.id} for dispatch ${record.ticket} matches ${matches.length} open tickets; left pending`,
        )
        report.pending += 1
        continue
      }
      const realTicket = String(matches[0].id ?? '')
      try {
        await deliverDeferredRecord({ dirs, file, record, realTicket, windowMs, nowMs, logger })
        await pruneEmptyDeferredDir(dirs)
        report.delivered += 1
      } catch (error) {
        logger?.warn?.(`[stop_ticket] could not deliver deferred command ${record.id}: ${error?.message ?? error}`)
        report.pending += 1
      }
    }
  }
  return report
}

/** One deployment's open tickets for the deliverer, with the same probe error contract as stop_ticket. */
async function probeOpenTickets(target, openTicketsImpl) {
  return openTicketsOf(target, openTicketsImpl)
}

async function deliverDeferredRecord({ dirs, file, record, realTicket, windowMs, nowMs, logger }) {
  const project = text(record.project)
  const markerRoot = join(dirs.root, '.ticket-commands')
  await withTicketLock(dirs, realTicket, async () => {
    const digest = digestOf({ ticket: realTicket, reason: record.reason, project })
    const existing = insideWindow(await readMarker(markerRoot, realTicket), nowMs, windowMs)
    const id = `cmd-${digest.slice(0, 16)}`
    if (!existing.some(entry => entry.digest === digest)) {
      // The delivered command is fresh: stamping it with the deferred record's old createdAt would
      // let the 5-minute duplicate window treat an immediate retry as a new command.
      const createdAt = new Date(Number(nowMs)).toISOString()
      await writeTicketCommand(dirs, {
        id,
        ticket: realTicket,
        action: 'stop',
        reason: record.reason,
        project,
        createdAt,
      })
      try {
        await writeMarker(markerRoot, realTicket, [
          ...existing,
          { digest, id, createdAt, fromDeferred: record.id },
        ])
      } catch (error) {
        logger?.warn?.(`[stop_ticket] deferred command ${record.id} delivered, but its marker was not saved (${error?.code ?? 'unknown error'})`)
      }
    }
  })
  await rm(file, { force: true })
}

/**
 * Start the timer that runs `resolveDeferredStopCommands` every `intervalMs`; returns the stop
 * function for the plugin fiber (the timer is unref'd and cleared on stop, like the result injector).
 */
export function startStopCommandDeliverer({
  resolveTargets,
  openTickets: openTicketsImpl,
  ttlMs = STOP_DEFER_TTL_MS,
  intervalMs = STOP_DELIVER_INTERVAL_MS,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) },
  now = Date.now,
  logger = console,
} = {}) {
  if (typeof resolveTargets !== 'function') throw new Error('startStopCommandDeliverer needs resolveTargets()')
  let stopped = false
  let timer
  let lastWarning
  const schedule = () => {
    if (stopped) return
    timer = timers.setTimeout(() => {
      void resolveDeferredStopCommands({
        resolveTargets,
        openTickets: openTicketsImpl,
        ttlMs,
        now,
        logger,
      })
        .catch(error => {
          const message = `[stop_ticket] deferred deliverer round failed: ${error?.message ?? error}`
          if (message !== lastWarning) {
            lastWarning = message
            logger?.warn?.(message)
          }
        })
        .finally(schedule)
    }, Math.max(50, Number(intervalMs) || STOP_DELIVER_INTERVAL_MS))
    timer?.unref?.()
  }
  schedule()
  return () => {
    stopped = true
    if (timer !== undefined) timers.clearTimeout(timer)
  }
}
