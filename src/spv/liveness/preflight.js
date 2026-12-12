/**
 * Cheap provider preflight: "could a request be sent right now?"
 *
 * It asks the currently configured commandcode slots with one `max_tokens: 1` chat request and maps
 * the answer to `ok | credit | rate | network`. It never retries, never streams, and never touches
 * the dsh provider bundle (which is a cordis plugin, not a standalone import). Dispatch calls it
 * before writing a task; `wheelchair-agent preflight` is the same function behind a CLI.
 *
 * Slot discovery mirrors the provider's own resolution order closely enough for a preflight: the
 * credentials file's refs (plus the same names in the environment) and `~/.commandcode/auth.json` as
 * the last resort. The provider rotates slots itself; the preflight is conservative and only blocks
 * when *every* discovered slot is unusable.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Default provider base; overridable for tests and for an operator's proxy. */
export const PREFLIGHT_API_BASE = 'https://api.commandcode.ai'
/** A cheap, usually present model; the caller can pass the model it is about to use. */
export const PREFLIGHT_MODEL = 'deepseek/deepseek-v4.1-flash'
/** One request must not hang a dispatch turn. */
export const PREFLIGHT_TIMEOUT_MS = 8000
/** Environment override for the probe model; empty or whitespace means "unset". */
const PREFLIGHT_MODEL_ENV = 'WCA_PREFLIGHT_MODEL'
/** Default ref names, in the order the operator is likely to have filled them. */
const DEFAULT_REFS = ['COMMANDCODE_API_KEY', 'COMMANDCODE_API_KEY_2', 'COMMANDCODE_API_KEY_3']
/** CLI exit codes promised by `wheelchair-agent preflight`. */
export const PREFLIGHT_EXIT = Object.freeze({ ok: 0, credit: 1, rate: 2, network: 3 })

/**
 * Parse the `refs:` map from `~/.dsh/.credentials.yaml` without a YAML dependency. Only top-level
 * two-space `NAME: value` lines are read; a key with an empty value is kept out.
 */
export function parseCredentials(text) {
  const refs = {}
  for (const line of String(text ?? '').split('\n')) {
    const match = /^\s{2}([A-Za-z_][A-Za-z0-9_]*):\s*(?:"([^"]*)"|'([^']*)'|(\S+))\s*$/.exec(line)
    if (match === null) continue
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (value !== '') refs[match[1]] = value
  }
  return refs
}

/** Read the credentials file, tolerating its absence (headless installs only use the environment). */
export function readCredentialRefs({ home = homedir(), dshHome } = {}) {
  const base = String(dshHome ?? '').trim() || join(home, '.dsh')
  try {
    return parseCredentials(readFileSync(join(base, '.credentials.yaml'), 'utf8'))
  } catch {
    return {}
  }
}

/** Read `~/.commandcode/auth.json`; the provider itself treats it as the last fallback. */
function readAuthJson({ home = homedir(), readFile = readFileSync } = {}) {
  try {
    const value = JSON.parse(readFile(join(home, '.commandcode', 'auth.json'), 'utf8'))
    const key = value?.apiKey ?? value?.key ?? value?.token
    return typeof key === 'string' && key.trim() !== '' ? key.trim() : null
  } catch {
    return null
  }
}

/**
 * Discover candidate slots, in order: the known refs first, then any other `COMMANDCODE*` ref, then
 * the same names from the environment (which override), then `auth.json` as `default`. Duplicate
 * key values collapse, as the provider dedupes them.
 */
export function resolveSlots({ env = process.env, home = homedir(), dshHome, refs } = {}) {
  const stored = refs ?? readCredentialRefs({ home, dshHome })
  const names = [...DEFAULT_REFS]
  for (const name of Object.keys(stored)) if (/^COMMANDCODE/i.test(name) && !names.includes(name)) names.push(name)
  for (const name of Object.keys(env)) if (/^COMMANDCODE_API_KEY/i.test(name) && !names.includes(name)) names.push(name)
  const slots = []
  const seen = new Set()
  const add = (id, key) => {
    const value = typeof key === 'string' ? key.trim() : ''
    if (value === '' || seen.has(value)) return
    seen.add(value)
    slots.push({ id, key: value })
  }
  for (const name of names) add(name, env[name] ?? stored[name])
  add('default', readAuthJson({ home }))
  return slots
}

/**
 * Map one provider answer to the four-word verdict. Body text matters as much as the status: the
 * provider reports exhausted credits as 429 on some endpoints and 402 on others, and reports an
 * ordinary rate limit with "rate limit" in the body.
 */
export function classifyPreflight({ status, body = '', error } = {}) {
  if (error !== undefined && error !== null) return 'network'
  const bodyText = String(body ?? '')
  const code = Number(status)
  if (!Number.isFinite(code) || code <= 0) return 'network'
  if (code >= 200 && code < 300) return 'ok'
  if (code === 402 || /insufficient|credit|balance|payment|billing|quota/i.test(bodyText)) return 'credit'
  if (code === 429 || /rate.?limit|too many requests|slow down|throttl/i.test(bodyText)) return 'rate'
  if (code === 401 || code === 403 || /unauthori[sz]ed|forbidden|invalid api key|authentication/i.test(bodyText)) return 'credit'
  if (code >= 500) return 'network'
  // A 4xx that names neither credit nor rate is a request-shape/model problem, not a dead provider:
  // the slot can send, so do not hold dispatch on it.
  return 'ok'
}

/**
 * Resolve the model to probe: an explicit `model` wins, then `WCA_PREFLIGHT_MODEL`, then
 * PREFLIGHT_MODEL. A blank value counts as unset at every level. Both `probeSlot` and `preflight`
 * call this, so the two defaults cannot drift apart.
 */
function resolvePreflightModel({ model, env = process.env } = {}) {
  const explicit = typeof model === 'string' ? model.trim() : ''
  if (explicit !== '') return explicit
  const override = typeof env?.[PREFLIGHT_MODEL_ENV] === 'string' ? env[PREFLIGHT_MODEL_ENV].trim() : ''
  return override !== '' ? override : PREFLIGHT_MODEL
}

/**
 * One slot, one request. Returns `{id, result, reason}` and never throws: a throw is `network`.
 */
export async function probeSlot(slot, {
  fetchImpl = globalThis.fetch,
  apiBase = PREFLIGHT_API_BASE,
  model,
  env = process.env,
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
  now = new Date().toISOString(),
} = {}) {
  const probeModel = resolvePreflightModel({ model, env })
  const url = `${String(apiBase).replace(/\/+$/, '')}/provider/v1/chat/completions`
  let response
  let body = ''
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${slot.key}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'wheelchair-agent-preflight',
      },
      body: JSON.stringify({
        model: probeModel,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    try {
      body = await response.text()
    } catch {
      body = ''
    }
  } catch (error) {
    return { id: slot.id, result: 'network', reason: `请求发不出去：${messageOf(error)}`, at: now }
  }
  const result = classifyPreflight({ status: response?.status, body })
  const status = response?.status ?? '?'
  // 401/403 is a key problem, not a missing balance: the operator's next move is a different
  // COMMANDCODE_API_KEY_2/_3, even though the verdict stays `credit` (the slot cannot send). The
  // separate `auth` flag lets the ladder stop instead of waiting the 15m tail forever.
  const auth = result === 'credit' && isAuthAnswer(response?.status, body)
  const reason =
    result === 'ok'
      ? `HTTP ${status}，可以发送`
      : auth
        ? `密钥无效：HTTP ${status}（换 COMMANDCODE_API_KEY_2/_3）`
        : `HTTP ${status}：${oneLine(body) || '无正文'}`
  return { id: slot.id, result, reason, auth, at: now }
}

/**
 * Ask every slot until one is `ok`. With no slot at all the answer is `network` (nobody can judge);
 * otherwise the aggregate follows the operator's next action: any credit → credit, else rate, else
 * network. `checked` records every slot that was actually probed.
 */
export async function preflight({
  fetchImpl,
  slots,
  model,
  apiBase = PREFLIGHT_API_BASE,
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
  now = new Date().toISOString(),
  env = process.env,
  home,
  dshHome,
} = {}) {
  const probeModel = resolvePreflightModel({ model, env })
  const list = slots ?? resolveSlots({ env, home, dshHome })
  if (list.length === 0) {
    // No credential means "cannot judge", not "out of credit": holding every dispatch on a machine
    // with no key configured would be worse than letting the worker fail with its own error.
    return {
      result: 'network',
      reason: '没有可用的 commandcode 槽位：请设置 COMMANDCODE_API_KEY（或写入 ~/.dsh/.credentials.yaml）',
      checked: [],
      model: probeModel,
      at: now,
    }
  }
  const checked = []
  for (const slot of list) {
    const outcome = await probeSlot(slot, { fetchImpl, apiBase, model: probeModel, timeoutMs, now })
    checked.push(outcome)
    if (outcome.result === 'ok') {
      return { result: 'ok', reason: `${slot.id}：${outcome.reason}`, checked, model: probeModel, at: now }
    }
  }
  const results = checked.map(item => item.result)
  const result = results.includes('credit') ? 'credit' : results.includes('rate') ? 'rate' : 'network'
  // Every probed slot refusing the key is the 100%-fail case: keep the dispatch-blocking `credit`
  // verdict (the slot cannot send) but flag it so dispatch/retry stop and say "密钥无效" instead of
  // waiting forever for a balance that will never recover.
  const auth = result === 'credit' && checked.length > 0 && checked.every(item => item.auth === true)
  const reason = auth
    ? '密钥无效：所有已探测槽位都返回 401/403（换 COMMANDCODE_API_KEY_2/_3）'
    : checked.map(item => `${item.id}: ${item.result}${item.reason === undefined ? '' : `（${item.reason}）`}`).join('；')
  return { result, auth, reason, checked, model: probeModel, at: now }
}

/** The name the doctor check (`liveness.interrupted-worker`) and callers use. */
export const runPreflight = preflight

/** True when the verdict must hold a dispatch instead of writing a task. */
export function blocksDispatch(verdict) {
  const kind = typeof verdict === 'string' ? verdict : verdict?.result
  return kind === 'credit' || kind === 'rate'
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}

/** A 401/403 (or an auth word in the body) is a dead key, not a spent balance. */
function isAuthAnswer(status, body) {
  if (status === 401 || status === 403) return true
  return /invalid api key|invalid (?:credential|token)|unauthori[sz]ed|authentication|forbidden/i.test(String(body ?? ''))
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
}
