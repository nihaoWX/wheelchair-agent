/**
 * The default-thread merge guard shared by `dispatch_worker` (SPV and subspv hosts) and
 * `dispatch_subspv`.
 *
 * dsh-superagent's intake attaches a person's trigger on a thread to every live ticket subscribed to
 * that thread. The dispatch tools default to thread `main`, so a new task written to `main` while an
 * old ticket is still open becomes an input to that old ticket: the worker keeps working the old
 * scope and the new instruction is never seen as new work.
 *
 * The rule here is deliberately narrow:
 *   - omitted `thread` (or explicitly `main`) + an open ticket on that thread -> refuse before any
 *     queue file is written, naming the old ticket, its title, and an explicit project-local thread
 *     that unblocks the caller;
 *   - an explicit thread other than `main` keeps the existing append capability, but the dispatch
 *     reports which ticket it is joining so the caller can see the merge.
 *
 * A failed ticket lookup is not a refusal: this guard must not turn a transient status API problem
 * into a dispatch outage. The old behavior (write the task) stays in that case.
 */
import { deploymentSlug } from '../shared/deployments.js'

import { openTickets } from './liveness/tickets.js'

/** The one thread a dispatch may not use implicitly when an old ticket is still open on it. */
const DEFAULT_THREAD = 'main'
/** Thread key prefix the spv Source uses (`main` -> `spv:main`). */
const THREAD_KEY_PREFIX = 'spv:'

/** Thread keys a ticket carries, in either projection the API has used (`{key}` or a bare string). */
function threadKeysOf(ticket) {
  const keys = (Array.isArray(ticket?.threads) ? ticket.threads : [])
    .map(thread => (typeof thread === 'string' ? thread : thread?.key))
    .filter(key => typeof key === 'string' && key !== '')
  if (keys.length === 0 && typeof ticket?.thread === 'string' && ticket.thread !== '') keys.push(ticket.thread)
  return keys
}

/** ` ("title")`, shortened to a size an error message can print. */
function titleSuffix(ticket) {
  const title = typeof ticket?.title === 'string' ? ticket.title.replace(/\s+/g, ' ').trim() : ''
  if (title === '') return ''
  const chars = Array.from(title)
  return ` ("${chars.length <= 120 ? title : `${chars.slice(0, 117).join('')}...`}")`
}

/** The explicit thread a caller can pass instead of the default: project-local and filename-safe. */
function suggestedThread(project) {
  // `checkThread` accepts at most 64 characters; keep the suggestion valid for a long project name.
  return `${(deploymentSlug(project) || 'work').slice(0, 62)}-2`
}

/** The refusal for a default-thread dispatch that would continue an old ticket's scope. */
function mergedError({ project, thread, ticket }) {
  return new Error(
    `thread "${thread}" already has the open ticket ${ticket.id}${titleSuffix(ticket)} on ${project}; ` +
      'dispatching there would append the new task to that ticket, so the worker would continue the old ' +
      'scope instead of starting this work. Nothing was queued. Pass an explicit project-local thread for ' +
      `the new work, for example "thread": "${suggestedThread(project)}". Explicit thread names are unchanged ` +
      'and may still append to an open ticket; an intentional follow-up belongs in a message on the old ' +
      'ticket\'s thread, not a new dispatch.',
  )
}

/**
 * Check one dispatch against the deployment's open tickets.
 *
 * @param {object} options
 * @param {{entry?: {port?: number|null, project?: string}}} options.target the started deployment;
 *   `target.entry` is null for a pure queue override, where no ticket store exists (legacy path).
 * @param {string} options.project the project being dispatched to.
 * @param {string} options.thread the normalized dispatch thread (`checkThread`'s result).
 * @param {Function} [options.openTickets] test seam; defaults to the deployment's ticket API.
 * @returns {Promise<string|undefined>} a note when an explicit thread joins an open ticket.
 * @throws when the default thread has an open ticket.
 */
export async function checkThreadMerge({ target, project, thread, openTickets: openTicketsImpl } = {}) {
  const entry = target?.entry
  const port = entry?.port
  if (entry === null || entry === undefined || port === null || port === undefined) return undefined

  const list = typeof openTicketsImpl === 'function' ? openTicketsImpl : openTickets
  let tickets = []
  try {
    // The list rows already carry every ticket's threads; skip the per-ticket detail reads unless
    // this API's list projection predates `threads`.
    let listed = await list({ port, project: entry.project ?? project, detail: false })
    const rows = Array.isArray(listed?.tickets) ? listed.tickets : []
    if (rows.length > 0 && !rows.some(ticket => Array.isArray(ticket?.threads))) {
      listed = await list({ port, project: entry.project ?? project, detail: true })
    }
    const wanted = `${THREAD_KEY_PREFIX}${thread}`
    tickets = (Array.isArray(listed?.tickets) ? listed.tickets : [])
      .filter(ticket => ticket?.state !== 'ended' && threadKeysOf(ticket).includes(wanted))
  } catch {
    // Status lookup failed: keep the old behavior rather than blocking every dispatch on it.
    return undefined
  }
  if (tickets.length === 0) return undefined

  const id = String(tickets[0]?.id ?? '').trim()
  if (id === '') return undefined
  const ticket = { ...tickets[0], id }
  if (thread === DEFAULT_THREAD) throw mergedError({ project, thread, ticket })
  return `new task appended to the existing open ticket ${id}${titleSuffix(ticket)} on thread "${thread}"`
}
