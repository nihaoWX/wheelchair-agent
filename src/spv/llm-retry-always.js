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
 * **上游压力类错误多试几次**：`OUTPUT_TOKEN_LIMIT` / `EMPTY_RESPONSE` / `REASONING_LIMIT` 是上游压力导致
 * 的空响应/截断（重试通常可恢复），默认最多重试 `DEFAULT_TRANSIENT_ATTEMPTS`（6）次后才按不重试处理；在这
 * 几次里仍走同一条 1m/5m/15m 梯子。永久性错误（401/413/400 invalid_request_error/模型与套餐配置错）
 * 仍然一次都不重试，见 `classifyFailure()`。
 *
 * Visibility is one line per attempt plus one summary per consecutive 24h in the session log, so a
 * stuck session is diagnosable without hourly noise, and `records/llm-retries.json` keeps the same
 * facts across restarts. Deterministic (not retryable) interruptions also write one anomaly and inject
 * one notice to the dispatcher's own queue channel (SPV outbox / subspv inbox; never the user inbox).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { readStopMarker } from '../shared/llm-retry-stop.js'
import { listDeployments } from '../shared/deployments.js'
import { deliverNotice, noticeId, queueDirs } from './inbox/notify.js'
import { queueKind } from './inbox/failures.js'
import { announceAttempt, ensureCard, mustFailCard, resolveCard } from './liveness/interrupt.js'
import { ticketById } from './liveness/tickets.js'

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
// A session killed before its turn boundary never asks us to forget its slot. Drop those after a week
// so `records/llm-retries.json` cannot grow one dead `session:turn:step` entry per crashed turn forever.
const LEDGER_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Upstream-pressure codes: a transient empty response / output truncation / reasoning stall that
 * retrying usually recovers. They are retried like other transient failures, but bounded: after
 * `DEFAULT_TRANSIENT_ATTEMPTS` attempts the failure is terminal (must-fail card + dispatcher notice),
 * instead of the forever ladder. HTTP 400 invalid_request_error is never in this set.
 */
const TRANSIENT_PRESSURE_CODES = new Set(['OUTPUT_TOKEN_LIMIT', 'EMPTY_RESPONSE', 'REASONING_LIMIT'])
/** Extra attempts for an upstream-pressure failure before giving up (6 in total, provider-side plus ours). */
const DEFAULT_TRANSIENT_ATTEMPTS = 6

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
  // dsh reports a spent account quota as QUOTA/ACCOUNT_QUOTA with HTTP 402; that is the credit class.
  if (CREDIT_CODES.has(code) || status === 402) {
    return { retry: true, cause: 'credit' }
  }
  if (/insufficient credits?|credit balance|out of credits|quota|额度不足|余额不足/.test(lower)) {
    return { retry: true, cause: 'credit' }
  }
  if (status === 400 || code === 'INVALID_REQUEST' || code === 'BAD_REQUEST' || /invalid_request_error|PROVIDER_HTTP_ERROR, status 400\b/i.test(message)) {
    return { retry: false, reason: `400-class request error${message === '' ? '' : ` (${message.slice(0, 200)})`}` }
  }
  if (/model[^.]{0,40}(not found|not available|unsupported)|invalid (model|request|parameter)/.test(lower)) {
    return { retry: false, reason: '400-class model/request error (the configuration must change, not the timing)' }
  }
  if (/plan[^.]{0,40}(not allowed|disallowed)|not allowed for (this|your) plan/.test(lower)) {
    return { retry: false, reason: 'plan-not-allowed (the account cannot use this model)' }
  }
  if (TRANSIENT_PRESSURE_CODES.has(code)) return { retry: true, cause: code.toLowerCase(), bounded: true }
  // The provider's own bounded budget stopped after a few transient retries (SERVER / EMPTY_RESPONSE /
  // REASONING_LIMIT / TIMEOUT / THROTTLED); the text arrives as a plain Error (dsh-llm calls it
  // UNKNOWN), but it is upstream pressure we can still retry a few more times, not a request error.
  if (/自动重试后仍失败|automatic retries|still failed after \d+ retr/.test(message)) {
    return { retry: true, cause: 'upstream-pressure', bounded: true }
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

/** Codes that mean "the account has no usable quota left", retried as the credit class. */
const CREDIT_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'INSUFFICIENT_CREDITS', 'BILLING'])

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
/** Best-effort: drop slots whose last attempt is older than the TTL. Returns how many went away. */
function pruneLedger(ledger, now, logger) {
  let dropped = 0
  for (const [slot, entry] of Object.entries(ledger.retries)) {
    if (entry === null || typeof entry !== 'object') continue
    const last = Number.isFinite(entry.lastRetryAt) ? entry.lastRetryAt : Number.NaN
    if (Number.isFinite(last) && now - last < LEDGER_TTL_MS) continue
    delete ledger.retries[slot]
    dropped += 1
  }
  if (dropped > 0) logger.info(`llm-retry-always: pruned ${dropped} ledger slot(s) idle for over 7 days`)
  return dropped
}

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

/** The request a failure belongs to: the session plus its turn/step, when dsh provides them. */
function interruptionKeyOf(payload, provider, model, now) {
  const session = payload?.agent?.session?.id ?? payload?.agent?.sessionId ?? payload?.session?.id ?? null
  if (session === null || session === undefined || String(session) === '') {
    // No session id in this dsh build's payload: fall back to provider+model+the first retry of this
    // process, so one stuck provider still maps to one entry instead of one per failure.
    return { fallback: true, key: `${provider}/${model}:${now}`, sessionId: null, turn: null, step: null }
  }
  const turn = payload?.turn?.id ?? payload?.turn ?? 0
  const step = payload?.step ?? 0
  return { fallback: false, key: `${session}:${turn}:${step}`, sessionId: String(session), turn: String(turn), step }
}

/** A failure is one interruption until it recovers: one card, one injected notice. */
function interruptionFor(map, payload, provider, model, now, entry = null) {
  const { fallback, key, sessionId, turn, step } = interruptionKeyOf(payload, provider, model, now)
  if (fallback) {
    for (const [existingKey, state] of map) {
      if (state.provider === provider && state.model === model && state.resolved !== true && existingKey.startsWith(`${provider}/${model}:`)) {
        return { key: existingKey, state }
      }
    }
  }
  const existing = map.get(key)
  if (existing !== undefined) return { key, state: existing }
  const state = {
    provider,
    model,
    attempts: 0,
    key,
    sessionId,
    turn,
    step,
    firstAt: now,
    cardId: null,
    baseTitle: null,
    injected: false,
    resolved: false,
    mustFail: false,
    aborted: false,
  }
  hydrateInterruption(state, entry, fallback)
  map.set(key, state)
  return { key, state }
}

/**
 * A process restart loses the in-memory state but not the ledger entry. Restore the parts that keep
 * the next attempt honest: how many times this interruption already fired (`displayAttempts`), which
 * card it owns, whether that card was already injected, and its stable title. The entry is only
 * adopted when it belongs to the same interruption key, so a new interruption starts at attempt 1.
 * In fallback mode (no session in the payload) the key carries the first-failure timestamp, so the
 * entry is adopted by its provider/model prefix instead — the card and the quiet counter survive a
 * restart there too.
 */
function hydrateInterruption(state, entry, fallback = false) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return
  if (fallback) {
    if (!String(entry.interruption ?? '').startsWith(`${state.provider}/${state.model}:`)) return
  } else if (entry.interruption !== state.key) return
  const display = Number.isFinite(entry.displayAttempts) ? entry.displayAttempts : entry.attempt
  if (Number.isFinite(display) && display > 0) state.attempts = display
  if (typeof entry.cardId === 'string' && entry.cardId !== '') state.cardId = entry.cardId
  if (typeof entry.baseTitle === 'string' && entry.baseTitle !== '') state.baseTitle = entry.baseTitle
  state.injected = entry.injected === true
  if (Number.isFinite(entry.firstRetryAt)) state.firstAt = entry.firstRetryAt
}

/**
 * Resolution ends the interruption, so its ladder entry must go too: the next interruption for the
 * same provider/model starts again at 1m. Only an entry that still belongs to `key` is deleted, so a
 * newer interruption that already took the provider/model slot is left alone.
 */
function forgetInterruption(file, state, logger) {
  const ledger = readLedger(file, logger)
  const modelKey = `${state.provider}/${state.model}`
  let changed = false
  for (const [slot, entry] of Object.entries(ledger.retries)) {
    if (entry === null || typeof entry !== 'object') continue
    const owner = entry.interruption
    const same = owner === state.key || (state.sessionId === null && String(owner ?? '').startsWith(`${modelKey}:`))
    if (!same) continue
    delete ledger.retries[slot]
    changed = true
  }
  if (changed) writeLedger(file, ledger, logger)
}

/**
 * Find the ledger entry that belongs to this interruption: the slot named by its key, or (no-session
 * fallback) any slot whose owner has this provider/model prefix. Returns the slot too, so an adopted
 * fallback entry can be moved to the new key instead of leaving a duplicate behind.
 */
/**
 * A ledger entry only lends its ladder position to the interruption it belongs to. An entry from an
 * unrelated (older, still unresolved) interruption must not make a new one wait 5m/15m for its first
 * retry. Fallback keys (no session in the payload) are matched by their provider/model prefix.
 */
function entryOwnedBy(entry, currentKey, modelKey) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return false
  const owner = entry.interruption
  if (owner === undefined || owner === null) return false
  if (owner === currentKey.key) return true
  return currentKey.fallback === true && String(owner).startsWith(`${modelKey}:`)
}

function findInterruptionEntry(ledger, currentKey, modelKey) {
  const direct = ledger.retries[currentKey.key]
  if (entryOwnedBy(direct, currentKey, modelKey)) return { slot: currentKey.key, entry: direct }
  if (currentKey.fallback === true) {
    for (const [slot, entry] of Object.entries(ledger.retries)) {
      if (entryOwnedBy(entry, currentKey, modelKey)) return { slot, entry }
    }
  }
  return { slot: null, entry: null }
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
    spvQueueDir: config.spvQueueDir,
    subspvQueueDir: config.subspvQueueDir,
    subspvStateDir: config.subspvStateDir,
    entryPort: config.entryPort,
    port: config.port,
    fetchImpl: typeof config.fetchImpl === 'function' ? config.fetchImpl : undefined,
    env: config.env ?? process.env,
    transientAttempts: Number.isInteger(config.transientAttempts) && config.transientAttempts > 0
      ? config.transientAttempts
      : DEFAULT_TRANSIENT_ATTEMPTS,
  }
  const lifetime = new AbortController()
  const active = new Set()
  // One line per session when the operator stops live retries; the file is cheap to stat per event.
  let stoppedNoted = false
  // One interruption per (session, request): the same card grows a line, it never duplicates.
  const interruptions = new Map()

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

  /** Best-effort box/inbox work: an unwritable data root must never break the retry decision. */
  async function safely(what, operation) {
    try {
      return await operation()
    } catch (error) {
      logger.warn(`llm-retry-always: ${what} failed: ${error?.message ?? error}`)
      return undefined
    }
  }

  /** Dispatcher queue dirs for notices; explicit config dirs win over the process env. */
  function noticeDirs() {
    const stateDir = String(settings.subspvStateDir ?? '').trim()
    const subspvQueueDir = settings.subspvQueueDir ?? (stateDir === '' ? undefined : join(stateDir, 'subspv'))
    return queueDirs({ spvQueueDir: settings.spvQueueDir, subspvQueueDir, env: settings.env })
  }

  /** The deployment's management API port: explicit config, then the environment URL/port, then the registry entry for this queue. */
  function entryPortOf(dirs) {
    const explicit = Number(settings.entryPort ?? settings.port ?? 0)
    if (Number.isInteger(explicit) && explicit > 0) return explicit
    const env = settings.env ?? process.env
    const configured = String(env.DSH_SUPERAGENT_URL ?? env.SPV_SUPERAGENT_URL ?? '').trim()
    if (configured !== '') {
      const match = /:([0-9]+)(?:\/|$)/.exec(configured)
      if (match !== null) {
        const port = Number(match[1])
        if (Number.isInteger(port) && port > 0) return port
      }
    }
    const envPort = Number(String(env.DSH_SUPERAGENT_PORT ?? env.SPV_SUPERAGENT_PORT ?? '').trim() || 0)
    if (Number.isInteger(envPort) && envPort > 0) return envPort
    const dir = String(dirs.spvQueueDir ?? '').trim()
    if (dir === '') return 0
    try {
      const lookups = { ...env, WHEELCHAIR_AGENT_HOME: settings.dataRoot }
      const entry = listDeployments({ env: lookups }).deployments.find(item => item.queueDir === dir)
      const port = Number(entry?.port ?? 0)
      return Number.isInteger(port) && port > 0 ? port : 0
    } catch {
      return 0
    }
  }

  /**
   * Whether `sessionId` is the subspv host session of the deployment whose ledger is at
   * `<subspvQueueDir>/state.json`. The subspv host records its controller-created `session-<uuid>` in
   * that ledger (`subspv-watch` appends `session.id`), so a ledger match is the durable, verifiable
   * basis for "this session is the subspv of this project" — not a session-id prefix.
   */
  function subspvSessionOf(sessionId, dirs) {
    const files = new Set()
    if (String(settings.subspvStateDir ?? '').trim() !== '') {
      files.add(join(String(settings.subspvStateDir).trim(), 'subspv', 'state.json'))
    }
    if (String(dirs.subspvQueueDir ?? '').trim() !== '') {
      files.add(join(String(dirs.subspvQueueDir).trim(), 'state.json'))
    }
    for (const file of files) {
      try {
        const value = JSON.parse(readFileSync(file, 'utf8'))
        const recorded = typeof value?.session?.id === 'string' ? value.session.id.trim() : ''
        if (recorded !== '' && recorded === sessionId) {
          return { matched: true, project: String(value?.session?.project ?? value?.spvProject ?? '').trim() }
        }
      } catch {
        // Missing/unreadable ledger: not a match, keep the SPV fallback.
      }
    }
    return { matched: false, project: '' }
  }

  /**
   * Which dispatcher a session's interruptions belong to (`spv` or `subspv`, and the ticket / task they
   * were dispatched for). The basis is verifiable state, never a session-id prefix:
   *   - a worker session is `worker-<ticketId>` (dsh-superagent sets that id explicitly); its stored
   *     ticket's `mandate.basis.scope` says who dispatched it (`source` / `queueId` via `queueKind`);
   *   - a subspv host session has a controller-created `session-<uuid>` recorded under `session.id` in
   *     the subspv ledger (`<stateDir>/subspv/state.json`);
   *   - anything else is the SPV host session itself.
   */
  async function dispatcherOf(state) {
    const dirs = noticeDirs()
    const sessionId = state.sessionId === null ? '' : String(state.sessionId)
    if (sessionId.startsWith('worker-')) {
      const ticketId = sessionId.slice('worker-'.length)
      const port = entryPortOf(dirs)
      let ticket = null
      if (Number.isInteger(port) && port > 0) {
        try {
          ticket = await ticketById({ port, id: ticketId, fetchImpl: settings.fetchImpl })
        } catch (error) {
          logger.info(`llm-retry-always: cannot read ticket ${ticketId} for the dispatcher notice (${error?.message ?? error})`)
        }
      }
      const scope = ticket?.mandate?.basis?.scope ?? null
      const dispatcher = scope === null
        ? 'spv'
        : (queueKind({ scope, spvQueueDir: dirs.spvQueueDir, subspvQueueDir: dirs.subspvQueueDir }) === 'subspv' ? 'subspv' : 'spv')
      return {
        dirs,
        dispatcher,
        ticketId,
        assignmentId: `llm-${state.key}`,
        thread: String(scope?.thread ?? 'main') || 'main',
      }
    }
    const subspv = subspvSessionOf(sessionId, dirs)
    if (subspv.matched) {
      return { dirs, dispatcher: 'subspv', ticketId: sessionId, assignmentId: `llm-${state.key}`, thread: 'main' }
    }
    // The SPV host session (or an unknown session) is the SPV itself: its own channel is the SPV queue
    // outbox when a deployment queue is known; otherwise the notice stays in the anomaly.
    return { dirs, dispatcher: 'spv', ticketId: 'spv-session', assignmentId: `llm-${state.key}`, thread: 'main' }
  }

  /** One deterministic notice to the dispatcher for a terminal (never-retried) interruption. */
  async function notifyTerminal(state, cause, reason, at, cardId) {
    const target = await dispatcherOf(state)
    try {
      const delivered = await deliverNotice({
        dispatcher: target.dispatcher,
        id: noticeId('llm-notretryable', target.ticketId, state.key),
        ticketId: target.ticketId,
        assignmentId: target.assignmentId,
        thread: target.thread,
        text: [
          `LLM 中断（${state.provider}/${state.model}）：这次中断不会自动重试，需要你决定是否重发或改请求。`,
          `原因：${cause}（${reason}）`,
          ...(cardId === null || cardId === undefined ? [] : [`已记入 wca-box anomaly：${cardId}`]),
        ].join('\n'),
        source: 'llm-notretryable',
        spvQueueDir: target.dirs.spvQueueDir,
        subspvQueueDir: target.dirs.subspvQueueDir,
        at: new Date(at).toISOString(),
      })
      if (delivered.delivered) logger.info(`llm-retry-always: notRetryable notice sent to ${target.dispatcher} for ${state.key}`)
      return delivered.delivered
    } catch (error) {
      logger.warn(`llm-retry-always: could not notify ${target.dispatcher} about ${state.key}: ${error?.message ?? error}`)
      return false
    }
  }

  /** The one anomaly for this interruption: adopted on the first retry, then updated in place. */
  async function cardFor(state, cause, now) {
    if (state.cardId !== null) return state.cardId
    const base = `LLM 中断（${cause}）：${state.provider}/${state.model}`
    const ensured = await ensureCard({
      dataRoot: settings.dataRoot,
      ticketId: 'llm-retry-always',
      assignmentId: state.key,
      title: base,
      detail: `会话请求中断：${state.provider}/${state.model}（${cause}）。`,
      cause,
      thread: 'main',
      project: '',
      source: 'llm-retry-always',
      now: new Date(now).toISOString(),
      log: line => logger.info(line),
    })
    if (ensured.id !== null) {
      state.cardId = ensured.id
      state.baseTitle = base
    }
    return ensured.id ?? null
  }

  /**
   * The turn reached its stop boundary: whatever request we retried in this turn has finished (the
   * turn only closes after the model's success). Resolve the open cards for this session/turn — the
   * honest success signal, because dsh emits no event for a successful LLM response. A cancelled turn
   * resolves with a neutral note instead of claiming a recovery that did not happen.
   */
  async function stopTurn(payload) {
    const sessionId = payload?.agent?.session?.id ?? payload?.agent?.sessionId ?? payload?.agent?.session?.sessionId ?? null
    const turn = payload?.turn === undefined || payload?.turn === null ? null : String(payload?.turn?.id ?? payload?.turn)
    const aborted = payload?.signal?.aborted === true
    const at = settings.now()
    const file = ledgerPath(settings)
    for (const state of [...interruptions.values()]) {
      if (state.resolved === true || state.mustFail === true) continue
      if (state.attempts <= 0) continue
      // A no-session fallback state can never be matched by turn-stopping: without a session there is no
      // safe way to tell whose turn ended, so leave it to the TTL instead of resolving another session's card.
      if (state.sessionId === null || String(state.sessionId) !== String(sessionId)) continue
      if (turn !== null && state.turn !== null && String(state.turn) !== turn) continue
      // Silent attempts 1–3 may have no card at all (e.g. the box was unwritable at that moment).
      // There is nothing operator-visible to resolve then, but the interruption is still over: the
      // ladder entry must go, or the NEXT interruption would inherit this one's tail delay.
      if (state.cardId !== null) {
        await safely('resolve-turn', () =>
          resolveCard({
            dataRoot: settings.dataRoot,
            cardId: state.cardId,
            attempts: state.attempts,
            elapsedMs: at - state.firstAt,
            ...(aborted ? { note: '中断结束（会话已取消）' } : {}),
            now: new Date(at).toISOString(),
            log: line => logger.info(line),
          }),
        )
      }
      // The interruption is over: its ladder entry goes away so the NEXT interruption for this
      // provider/model starts again at 1m (a restart-resume of the same one still reads it).
      await safely('forget', () => forgetInterruption(file, state, logger))
      state.resolved = true
      state.aborted = aborted
      // Keep the in-memory map bounded on long sessions; the ledger still holds what a restart needs.
      interruptions.delete(state.key)
    }
  }

  async function handle(payload, next) {
    const decided = await next()
    const failure = payload?.failure ?? {}
    const provider = String(payload?.provider ?? failure.provider ?? 'provider')
    const model = String(payload?.model ?? failure.model ?? 'model')
    // A downstream decision is not a success: the transport may still turn this into a must-fail,
    // and a real recovery is only observable at the turn boundary (`agent/turn-stopping`). Leave the
    // decision untouched and the card open until then.
    if (decided !== undefined) return decided
    if (stoppedByOperator()) return undefined
    if (!settings.retryForever) return undefined
    const verdict = classifyFailure(failure)
    const now = settings.now()
    const file = ledgerPath(settings)
    const modelKey = `${provider}/${model}`
    const currentKey = interruptionKeyOf(payload, provider, model, now)
    const foundBefore = findInterruptionEntry(readLedger(file, logger), currentKey, modelKey)
    const priorAttempts = Number.isFinite(foundBefore.entry?.attempt) ? foundBefore.entry.attempt : 0
    // Upstream-pressure failures are bounded: after `transientAttempts` retries the failure is
    // terminal, with the same must-fail card and one dispatcher notice. Permanent failures stop at once.
    const exhausted = verdict.bounded === true && priorAttempts >= settings.transientAttempts
    if (!verdict.retry || exhausted) {
      const reason = exhausted
        ? `${verdict.cause}：上游压力错误在重试 ${settings.transientAttempts} 次后仍失败（${verdict.reason ?? verdict.cause}）`
        : verdict.reason
      await safely('must-fail', async () => {
        const { state } = interruptionFor(interruptions, payload, provider, model, now, foundBefore.entry ?? {})
        state.mustFail = true
        const cardId = await cardFor(state, 'notRetryable', now)
        if (cardId !== null) {
          await mustFailCard({
            dataRoot: settings.dataRoot,
            cardId,
            reason,
            now: new Date(now).toISOString(),
            log: line => logger.info(line),
          })
        }
        // One dispatcher notice per interruption (the deterministic id makes a retry idempotent).
        if (state.notified !== true) {
          const sent = await notifyTerminal(state, 'notRetryable', reason, now, cardId)
          if (sent) state.notified = true
        }
        // A new interruption must not inherit this one's ladder position.
        await forgetInterruption(file, state, logger)
        interruptions.delete(state.key)
      })
      logger.warn(`llm-retry-always: not retrying ${provider}/${model}: ${reason}`)
      return undefined
    }
    const signal = payload?.signal
    if (signal?.aborted || lifetime.signal.aborted) return undefined
    const ledger = readLedger(file, logger)
    const key = modelKey
    // One slot per interruption: a different (older, unresolved) interruption's entry is not this
    // one's ladder position (start at 1m); a restart of the SAME interruption keeps its attempt.
    const found = findInterruptionEntry(ledger, currentKey, key)
    const before = found.entry ?? {}
    const attempt = (Number.isFinite(before.attempt) ? before.attempt : 0) + 1
    const delay = delayForAttempt(attempt, {
      ladder: settings.ladder,
      tail: settings.tail,
      providerRetryAfterMs: failure.providerRetryAfterMs,
    })
    const message = String(failure.message ?? '').split('\n')[0].slice(0, 120)
    const reason = message === '' ? verdict.cause : message
    logger.info(
      `llm-retry-always: attempt ${attempt} for ${provider}/${model} after ${formatDelay(delay)} ` +
        `(${failure.code ?? verdict.cause}: ${reason})`,
    )
    const { state } = interruptionFor(interruptions, payload, provider, model, now, before)
    state.attempts += 1
    state.lastReason = reason
    // Attempts 1–3 are silent beyond the card existing; from the fourth the title carries the next
    // retry time, one line is appended, and the persisted flag keeps the notice to exactly one.
    const target = await dispatcherOf(state)
    await safely('announce', async () => {
      const cardId = await cardFor(state, verdict.cause, now)
      if (cardId === null) return
      const result = await announceAttempt({
        dataRoot: settings.dataRoot,
        dispatcher: target.dispatcher,
        noticeIdOf: () => noticeId('llm-retry', target.ticketId, state.key),
        ticketId: target.ticketId,
        assignmentId: target.assignmentId,
        spvQueueDir: target.dirs.spvQueueDir,
        subspvQueueDir: target.dirs.subspvQueueDir,
        cardId,
        baseTitle: state.baseTitle ?? `LLM 中断（${verdict.cause}）：${provider}/${model}`,
        attempts: state.attempts,
        cause: verdict.cause,
        reason,
        nextAt: new Date(now + delay).toISOString(),
        thread: target.thread,
        body: `会话请求（${provider}/${model}）已重试 ${state.attempts} 次：${verdict.cause}。`,
        now: new Date(now).toISOString(),
        injected: state.injected,
        log: line => logger.info(line),
      })
      state.injected = result.injected === true
    })
    const entry = {
      attempt,
      provider,
      model,
      firstRetryAt: before.firstRetryAt ?? now,
      lastRetryAt: now,
      lastSummaryAt: before.lastSummaryAt ?? now,
      lastReason: reason,
      lastCode: failure.code ?? verdict.cause,
      lastDelayMs: delay,
      interruption: state.key,
      cardId: state.cardId,
      injected: state.injected,
      displayAttempts: state.attempts,
      baseTitle: state.baseTitle ?? `LLM 中断（${verdict.cause}）：${provider}/${model}`,
    }
    // The box/inbox work above is awaited and slow; another session may have written the ledger in the
    // meantime. Re-read immediately before the mutation and write that freshest snapshot, so neither
    // session's slot is dropped (`readFileSync` + `writeFileSync` below are synchronous: no window).
    const latest = readLedger(file, logger)
    const fresh = findInterruptionEntry(latest, currentKey, key)
    if (fresh.entry !== null) {
      if (Number.isFinite(fresh.entry.firstRetryAt)) entry.firstRetryAt = Math.min(entry.firstRetryAt, fresh.entry.firstRetryAt)
      if (Number.isFinite(fresh.entry.lastSummaryAt)) entry.lastSummaryAt = Math.max(entry.lastSummaryAt, fresh.entry.lastSummaryAt)
    }
    if (fresh.slot !== null && fresh.slot !== state.key) delete latest.retries[fresh.slot]
    if (now - entry.lastSummaryAt >= SUMMARY_MS) {
      logger.info(
        `llm-retry-always: still retrying ${provider}/${model} — attempt ${attempt} over ` +
          `${formatDelay(now - entry.firstRetryAt)} (${reason})`,
      )
      entry.lastSummaryAt = now
    }
    pruneLedger(latest, now, logger)
    latest.retries[state.key] = entry
    writeLedger(file, latest, logger)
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
  const disposeTurn = typeof ctx?.on === 'function'
    ? ctx.on('agent/turn-stopping', payload => track(stopTurn(payload)))
    : undefined
  ctx?.effect?.(() => async () => {
    dispose?.()
    disposeTurn?.()
    lifetime.abort(new Error('llm-retry-always disposed'))
    await Promise.allSettled([...active])
  }, 'llm-retry-always: abort and drain active waits')
}
