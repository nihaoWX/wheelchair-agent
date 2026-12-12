/**
 * The thin HTTP face the liveness/retry code needs from the deployment's orchestrator.
 *
 * `health.js` already answers "is it alive"; these are the two facts it does not expose: open
 * tickets with their assignments, and the existing `POST …/retry` endpoint. Fetch is injected so the
 * tests never open a socket.
 */
import { safeSummary } from '../inbox/failures.js'

/** Same limit the failure scan uses for one list page. */
export const OPEN_LIMIT = 200
/** Short: one patrol round must not hang on a wedged orchestrator. */
export const FETCH_TIMEOUT_MS = 2500

/** Parse one JSON answer; a non-JSON body is an error the caller turns into `network`. */
async function readJson(response) {
  const text = await response.text()
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`invalid JSON from ${response.url ?? 'the orchestrator'}`)
  }
}

async function getJson(url, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS, headers = {} } = {}) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: 'application/json', 'x-orchestrator-request': '1', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  })
  return { response, body: await readJson(response) }
}

/** `http://127.0.0.1:<port>` — every orchestrator route is same-origin guarded, so the host matches. */
export function orchestratorBase(port) {
  return `http://127.0.0.1:${Number(port)}`
}

/**
 * Open tickets, with assignments. The list route may or may not carry assignments; when it does not,
 * each ticket is read once. `detail: false` returns the list rows as they come (every row carries
 * `threads`; `assignments` stays the list's count) and skips the per-ticket detail reads — the
 * thread-merge guard only needs ids, titles, states and threads. Returns `{tickets}` or `{error}` —
 * never throws.
 */
export async function openTickets({ port, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS, detail = true } = {}) {
  const base = orchestratorBase(port)
  try {
    const { response, body } = await getJson(`${base}/orchestrator/api/tickets?state=open&limit=${OPEN_LIMIT}`, {
      fetchImpl,
      timeoutMs,
      headers: { host: `127.0.0.1:${port}` },
    })
    if (!response.ok) return { error: `HTTP ${response.status}`, tickets: [] }
    const list = Array.isArray(body?.tickets) ? body.tickets : Array.isArray(body?.items) ? body.items : []
    const tickets = []
    for (const item of list) {
      if (!detail || Array.isArray(item?.assignments)) {
        tickets.push(item)
        continue
      }
      const id = String(item?.id ?? '')
      if (id === '') continue
      const ticketDetail = await ticketById({ port, id, fetchImpl, timeoutMs })
      if (ticketDetail !== null) tickets.push(ticketDetail)
    }
    return { tickets }
  } catch (error) {
    return { error: messageOf(error), tickets: [] }
  }
}

/** One ticket's full detail, `null` when it does not exist; a transport error is thrown so callers
 * can tell "gone" from "orchestrator down". */
export async function ticketById({ port, id, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const { response, body } = await getJson(`${orchestratorBase(port)}/orchestrator/api/tickets/${encodeURIComponent(id)}`, {
    fetchImpl,
    timeoutMs,
    headers: { host: `127.0.0.1:${port}` },
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const ticket = body?.ticket ?? body
  return ticket !== null && typeof ticket === 'object' && !Array.isArray(ticket) ? ticket : null
}

/** The latest assignment, the one `POST …/retry` acts on. */
export function latestAssignment(ticket) {
  const list = Array.isArray(ticket?.assignments) ? ticket.assignments : []
  return list.length === 0 ? undefined : list[list.length - 1]
}

/**
 * Mirror of superagent's `canRetry()` in words: `null` means "the endpoint should accept it", a
 * string is the exact unmet condition to record when it refuses. Kept next to `postRetry()` so the
 * record never loses why a ticket stopped.
 */
export function retryBlocker(ticket) {
  if (ticket === null || ticket === undefined) return '工单不存在'
  if (ticket.ended !== undefined && ticket.ended !== null) {
    const outcome = typeof ticket.ended?.outcome === 'string' ? ticket.ended.outcome : 'ended'
    return `工单已结束（${outcome}）：只有 open 工单能重试`
  }
  const assignment = latestAssignment(ticket)
  if (assignment === undefined) return '工单没有 assignment，无法重试'
  const deliveryFailed = ticket.delivery !== undefined && ticket.delivery !== null
  if (deliveryFailed) return null
  if (assignment.report?.state === 'failed' || assignment.report?.state === 'blocked') {
    const reportedAt = typeof assignment.report.at === 'string' ? assignment.report.at : ''
    const interrupted = (Array.isArray(ticket.inputs) ? ticket.inputs : []).some(input =>
      input?.kind === 'trigger' && input?.human === true && input?.context !== true &&
      typeof input?.at === 'string' && input.at > reportedAt)
    if (interrupted) return '失败后已有 operator 的新消息（waitsForPerson=false），重试会抢在人的回复前'
    return null
  }
  if (assignment.state === 'running') {
    return '最新 assignment 仍在 running：没有 failed/blocked 的 report，也没有失败的投递'
  }
  return `最新 assignment 状态为 ${String(assignment.state ?? 'unknown')}：只有 failed/blocked 的 report（或失败的投递）才能重试`
}

/**
 * `POST /orchestrator/api/tickets/:id/retry` with the same-origin header the route demands. A 400
 * `notRetryable` body keeps the server's `values`/`error` so the caller can record the exact reason.
 */
export async function postRetry({ port, ticketId, fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  try {
    const response = await fetchImpl(
      `${orchestratorBase(port)}/orchestrator/api/tickets/${encodeURIComponent(ticketId)}/retry`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-orchestrator-request': '1',
          host: `127.0.0.1:${port}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
    )
    let body = {}
    try {
      body = await readJson(response)
    } catch {
      body = {}
    }
    return {
      ok: response.ok,
      status: response.status,
      code: typeof body?.code === 'string' ? body.code : undefined,
      error: typeof body?.error === 'string' ? body.error : undefined,
      values: body?.values,
      ticket: body?.ticket,
    }
  } catch (error) {
    return { ok: false, status: 0, network: true, error: messageOf(error) }
  }
}

/** A safe one-line summary for titles, without re-implementing `safeSummary`. */
export function ticketSummary(ticket, field = 'title') {
  return safeSummary(ticket?.[field] ?? '')
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
