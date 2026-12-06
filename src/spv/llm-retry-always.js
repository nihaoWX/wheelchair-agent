/**
 * Keep one session's LLM requests alive across provider credit/quota exhaustion and transient failures.
 *
 * dsh's `agent/request-error` hook lets a plugin turn a failed request into a retry decision. The
 * built-in `llm-retry` plugin only retries a configured number of times and, in its `always` mode,
 * delegates to the provider's own policy — which is exactly what runs out of credits. This plugin is
 * mounted above it: when the lower layers return no decision, we classify the failure and, for the
 * causes that a later attempt really can fix, wait and return `{ kind: 'retry' }` so dsh re-sends the
 * same request. The session survives and no assistant message is written for a failed attempt.
 *
 * The ladder (1m, 5m, 15m, then 15m forever) is deliberate: the first minutes absorb a short rate
 * limit, while an exhausted balance can stay empty for hours. There is no attempt cap — an operator
 * stops the session, sets `WHEELCHAIR_LLM_RETRY_FOREVER=0`, or sends a message. Waits are cancellable
 * through the request's own signal; a disposed plugin aborts every wait it owns.
 *
 * Visibility is one line per attempt plus one summary per consecutive 24h in the session log, so a
 * stuck session is diagnosable without hourly noise, and `records/llm-retries.json` keeps the same
 * facts across restarts.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { readStopMarker } from '../shared/llm-retry-stop.js'

/** The plugin name, unique in the preset and in the whole-process profiles that mount it. */
export const NAME = 'wheelchair-agent:llm-retry-always'

/** The hook group: `agent/request-error` is emitted by the agent loop after a failed request. */
export const inject = ['agents']

/** Default wait before attempt 1, 2, 3; afterwards every attempt waits the tail. */
export const DEFAULT_LADDER = ['1m', '5m', '15m']

/** Default tail: a provider that is down for hours is reprobed every 15 minutes, forever. */
export const DEFAULT_TAIL = '15m'

/** setTimeout's ceiling (~24.8 days); longer waits are re-armed in chunks so no timer overflows. */
export const MAX_TIMER_MS = 2 ** 31 - 1

/** A provider hint longer than this is ignored: past 15 minutes the tail is the better answer. */
const MAX_RETRY_AFTER_MS = 15 * 60 * 1000

/** The one summary line per consecutive 24h. */
const SUMMARY_MS = 24 * 60 * 60 * 1000

/** A failure whose `code` is in this set is worth another request. */
const RETRYABLE_CODES = new Set(['RATE_LIMIT', 'THROTTLED', 'PROVIDER_HTTP_5XX', 'TIMEOUT', 'TRANSPORT', 'SERVER'])

/** The per-session ledger of attempts, relative to the data root. */
const LEDGER_FILE = join('records', 'llm-retries.json')

/** Parse `"1m"`, `"90s"`, `"2h"` or a number of milliseconds; a bare number string counts minutes. */
export function parseDelay(value, { fallback = null } = {}) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback
  }
  if (typeof value !== 'string') return fallback
  const text = value.trim().toLowerCase()
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(text)
  if (match === null) return fallback
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return fallback
  const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? 'm']
  return Math.round(amount * scale)
}

/** Normalise a configured ladder (array or comma-separated string) into positive millisecond waits. */
function parseLadder(value, fallback) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? value.split(',')
      : fallback
  const parsed = raw.map(entry => parseDelay(entry, { fallback: null })).filter(entry => entry !== null && entry > 0)
  return parsed.length > 0 ? parsed : fallback.map(entry => parseDelay(entry))
}

/** The wait before `attempt` (1-based), honouring a short provider hint and the ladder tail. */
export function delayForAttempt(attempt, options = {}) {
  const { providerRetryAfterMs, maxRetryAfterMs = MAX_RETRY_AFTER_MS } = options
  const hint = Number(providerRetryAfterMs)
  if (Number.isFinite(hint) && hint > 0 && hint <= maxRetryAfterMs) return Math.round(hint)
  const ladder = parseLadder(options.ladder, DEFAULT_LADDER)
  const tail = parseDelay(options.tail, { fallback: parseDelay(DEFAULT_TAIL) })
  const index = Math.max(0, Math.floor(attempt) - 1)
  return index < ladder.length ? ladder[index] : tail
}

/**
 * Decide whether one failure is worth another request.
 * Returns `{ retry: true, cause }` or `{ retry: false, reason }`; the caller logs the reason.
 */
export function classifyFailure(failure = {}) {
  const source = failure ?? {}
  const code = String(source.code ?? source.errorCode ?? '').toUpperCase()
  const status = Number(source.status ?? source.statusCode ?? source.httpStatus ?? 0)
  const message = String(source.message ?? source.detail ?? '')
  const lower = message.toLowerCase()
  if (code === 'INVALID_CREDENTIAL' || status === 401) {
    return { retry: false, reason: 'INVALID_CREDENTIAL (the API key or account is invalid; fix the credential)' }
  }
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || status === 413) {
    return { retry: false, reason: 'CONTEXT_WINDOW_EXCEEDED/413 (the request will never fit; shrink the conversation)' }
  }
  if (/context (window|length)|maximum context|prompt is too long|input is too long/.test(lower)) {
    return { retry: false, reason: 'context window exceeded (the request will never fit; shrink the conversation)' }
  }
  if (/insufficient credits?|credit balance|out of credits|quota|额度不足|余额不足/.test(lower)) {
    return { retry: true, cause: 'credit' }
  }
  if (status === 400 || code === 'INVALID_REQUEST' || code === 'BAD_REQUEST') {
    return { retry: false, reason: `400-class request error${message === '' ? '' : ` (${message.slice(0, 200)})`}` }
  }
  if (/model[^.]{0,40}(not found|not available|unsupported)|invalid (model|request|parameter)/.test(lower)) {
    return { retry: false, reason: '400-class model/request error (the configuration must change, not the timing)' }
  }
  if (/plan[^.]{0,40}(not allowed|disallowed)|not allowed for (this|your) plan/.test(lower)) {
    return { retry: false, reason: 'plan-not-allowed (the account cannot use this model)' }
  }
  if (RETRYABLE_CODES.has(code)) return { retry: true, cause: code.toLowerCase() }
  if (status === 429) return { retry: true, cause: 'status 429' }
  if (status >= 500) return { retry: true, cause: `status ${status}` }
  if (/timed? ?out|econnreset|econnrefused|enotfound|eai_again|socket hang up|network error/.test(lower)) {
    return { retry: true, cause: 'network' }
  }
  return {
    retry: false,
    reason: `unclassified failure${code === '' ? '' : ` (code ${code})`}${status === 0 ? '' : ` (status ${status})`}`,
  }
}

/** The kill switch: config wins, then `WHEELCHAIR_LLM_RETRY_FOREVER !== '0'` (default on). */
export function retryForeverEnabled(config = {}, env = process.env) {
  if (typeof config.retryForever === 'boolean') return config.retryForever
  if (config.retryForever === 'false' || config.retryForever === '0') return false
  if (config.retryForever === 'true' || config.retryForever === '1') return true
  return String(env.WHEELCHAIR_LLM_RETRY_FOREVER ?? '1') !== '0'
}

/** One wait that resolves `true` when the timer elapsed and `false` when the request was aborted. */
export function waitDelay(delayMs, signal, timers = { setTimeout, clearTimeout }) {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    let remaining = Math.max(0, Math.round(delayMs))
    let timer
    const settle = value => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => {
      timers.clearTimeout(timer)
      settle(false)
    }
    const arm = () => {
      const chunk = Math.min(remaining, MAX_TIMER_MS)
      timer = timers.setTimeout(() => {
        remaining -= chunk
        if (remaining > 0) arm()
        else settle(true)
      }, chunk)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    arm()
  })
}

/** `"1m"`, `"30s"`, `"2h"` for log lines and reminders. */
function formatDelay(ms) {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`
  if (ms % 60_000 === 0) return `${ms / 60_000}m`
  if (ms % 1000 === 0) return `${ms / 1000}s`
  return `${ms}ms`
}

/** The ledger file for one data root. */
function ledgerPath({ dataRoot, ledgerFile }) {
  return ledgerFile ?? join(dataRoot, LEDGER_FILE)
}

/** Read `{version, retries: {[provider/model]: entry}}`; a missing or corrupt file is empty. */
function readLedger(file, logger) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const retries = parsed?.retries
    if (retries === null || typeof retries !== 'object' || Array.isArray(retries)) return { version: 1, retries: {} }
    return { version: 1, retries }
  } catch (error) {
    if (error?.code !== 'ENOENT') logger.warn(`llm-retry-always: ignoring unreadable ledger ${file}: ${error?.message ?? error}`)
    return { version: 1, retries: {} }
  }
}

/** Persist the ledger atomically; a failed write must never break the retry decision itself. */
function writeLedger(file, ledger, logger) {
  const temporary = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
    renameSync(temporary, file)
  } catch (error) {
    logger.warn(`llm-retry-always: could not write ${file}: ${error?.message ?? error}`)
  }
}

/** Mount the plugin: one hook listener, one lifetime for every wait this plugin owns. */
export function apply(ctx, config = {}) {
  const logger = config.logger ?? ctx?.logger ?? console
  const settings = {
    retryForever: retryForeverEnabled(config, config.env ?? process.env),
    ladder: config.ladder,
    tail: config.tail,
    dataRoot: config.dataRoot ?? config.env?.WHEELCHAIR_AGENT_HOME ?? process.env.WHEELCHAIR_AGENT_HOME ?? join(homedir(), '.wheelchair-agent'),
    ledgerFile: config.ledgerFile,
    now: typeof config.now === 'function' ? config.now : () => Date.now(),
    timers: config.timers ?? { setTimeout, clearTimeout },
  }
  const lifetime = new AbortController()
  const active = new Set()
  // One line per session when the operator stops live retries; the file is cheap to stat per event.
  let stoppedNoted = false

  const track = operation => {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  /** True when `retry --stop-all` asked live sessions to stop; logs the reason once per session. */
  function stoppedByOperator() {
    const stopped = readStopMarker({ dataRoot: settings.dataRoot })
    if (stopped === null) return false
    if (!stoppedNoted) {
      stoppedNoted = true
      logger.info(
        `llm-retry-always: stopped by ${stopped.by ?? 'the operator'}${stopped.at === null ? '' : ` at ${stopped.at}`} ` +
          '(delete the marker or run "wheelchair-agent retry --resume-all" to re-enable)',
      )
    }
    return true
  }

  async function handle(payload, next) {
    const decided = await next()
    if (decided !== undefined) return decided
    if (stoppedByOperator()) return undefined
    if (!settings.retryForever) return undefined
    const failure = payload?.failure ?? {}
    const provider = String(payload?.provider ?? failure.provider ?? 'provider')
    const model = String(payload?.model ?? failure.model ?? 'model')
    const verdict = classifyFailure(failure)
    if (!verdict.retry) {
      logger.warn(`llm-retry-always: not retrying ${provider}/${model}: ${verdict.reason}`)
      return undefined
    }
    const signal = payload?.signal
    if (signal?.aborted || lifetime.signal.aborted) return undefined
    const file = ledgerPath(settings)
    const ledger = readLedger(file, logger)
    const key = `${provider}/${model}`
    const before = ledger.retries[key] ?? {}
    const attempt = (Number.isFinite(before.attempt) ? before.attempt : 0) + 1
    const delay = delayForAttempt(attempt, {
      ladder: settings.ladder,
      tail: settings.tail,
      providerRetryAfterMs: failure.providerRetryAfterMs,
    })
    const now = settings.now()
    const message = String(failure.message ?? '').split('\n')[0].slice(0, 120)
    const reason = message === '' ? verdict.cause : message
    logger.info(
      `llm-retry-always: attempt ${attempt} for ${provider}/${model} after ${formatDelay(delay)} ` +
        `(${failure.code ?? verdict.cause}: ${reason})`,
    )
    const entry = {
      attempt,
      firstRetryAt: before.firstRetryAt ?? now,
      lastRetryAt: now,
      lastSummaryAt: before.lastSummaryAt ?? now,
      lastReason: reason,
      lastCode: failure.code ?? verdict.cause,
      lastDelayMs: delay,
    }
    if (now - entry.lastSummaryAt >= SUMMARY_MS) {
      logger.info(
        `llm-retry-always: still retrying ${provider}/${model} — attempt ${attempt} over ` +
          `${formatDelay(now - entry.firstRetryAt)} (${reason})`,
      )
      entry.lastSummaryAt = now
    }
    ledger.retries[key] = entry
    writeLedger(file, ledger, logger)
    const combined = signal === undefined ? lifetime.signal : AbortSignal.any([signal, lifetime.signal])
    const elapsed = await waitDelay(delay, combined, settings.timers)
    if (!elapsed || combined.aborted) return undefined
    // `retry --stop-all` may land during the wait: that retry must not fire.
    if (stoppedByOperator()) return undefined
    return { kind: 'retry' }
  }

  const dispose = typeof ctx?.on === 'function'
    ? ctx.on('agent/request-error', (payload, next) => track(handle(payload, next)))
    : undefined
  ctx?.effect?.(() => async () => {
    dispose?.()
    lifetime.abort(new Error('llm-retry-always disposed'))
    await Promise.allSettled([...active])
  }, 'llm-retry-always: abort and drain active waits')
}
