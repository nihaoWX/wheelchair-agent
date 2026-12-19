/**
 * The write side of the dispatch ledger: JS spawns `wca-tools` for every dispatch and keeps the
 * JSON-on-stdout contract, so no caller needs to know about SQLite.
 *
 * The ledger is an extra bookkeeping path, not a delivery gate. A ledger that cannot be reached must
 * never stop a dispatch: `recordDispatch()` degrades to "deliver and record one anomaly". A missing
 * parent is also a degradation, not a refusal: the row is retried with `parent_id: null`, the
 * dispatch is delivered, and one deduplicated anomaly names the lost parent. Only a definite refusal
 * (bad input, a real id conflict, an illegal transition) is thrown back to the caller.
 *
 * This module is intentionally dependency-free apart from the local box/home helpers; `install.sh`
 * copies it next to `dispatch.js` in both the preset and the webui package.
 *
 * One ledger per data root, but the root is chosen from the process environment: `$WCA_DISPATCH_DB`
 * wins, otherwise `< $WHEELCHAIR_AGENT_HOME or $HOME/.wheelchair-agent >/dispatch.db`. Two processes
 * started with different HOME/WHEELCHAIR_AGENT_HOME values therefore write two different ledgers
 * silently; the launcher or systemd unit must pin both variables for the same deployment.
 */
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { KIND_ANOMALY, addEntry, searchEntries } from './box.js'
import { resolveData } from './home.js'

/** The anomaly title is stable: the de-dupe search and the operator-facing box both use it. */
export const ANOMALY_TITLE = '派活已投递但未记账'
/** A row that was written but whose pending file could not be written: the ledger says `failed`. */
export const QUEUE_ANOMALY_TITLE = '派活已记账但投递失败'
/** The parent row disappeared; the child is delivered with `parent_id: null` and this one anomaly. */
export const PARENT_ANOMALY_TITLE = '派活父任务已丢失'
/** The ledger contract this client understands; doctor compares a binary's `--version` with it. */
export const EXPECTED_VERSION = 1
const TIMEOUT_MS = 10_000
const MAX_STDOUT = 1024 * 1024
const BIN_NAME = 'wca-tools'
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function envOf(options) {
  return { ...process.env, ...(options.env ?? {}) }
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the binary the way a real install needs it: an explicit override, the installed BIN_DIR,
 * a checkout build, then PATH. The installed BIN_DIR is `$SPV_BIN_DIR` or `$HOME/.local/bin`, the
 * same pair `install.sh` uses; the checkout fallback keeps `npm test` working without an install.
 */
export function resolveBinary(options = {}) {
  const env = envOf(options)
  if (typeof options.binary === 'string' && options.binary.trim() !== '') return options.binary
  const configured = String(env.WCA_TOOLS_BIN ?? '').trim()
  if (configured !== '') return configured.includes('/') ? resolve(configured) : configured
  const binDir = String(env.SPV_BIN_DIR ?? '').trim() || join(env.HOME || homedir(), '.local/bin')
  for (const candidate of [
    resolve(binDir, BIN_NAME),
    join(REPO_ROOT, `target/release/${BIN_NAME}`),
    join(REPO_ROOT, `target/debug/${BIN_NAME}`),
  ]) {
    if (executable(candidate)) return candidate
  }
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (dir !== '' && executable(join(dir, BIN_NAME))) return join(dir, BIN_NAME)
  }
  return BIN_NAME
}

const binaryOf = resolveBinary

function dbOf(options) {
  const env = envOf(options)
  if (String(env.WCA_DISPATCH_DB ?? '').trim() !== '') return undefined
  const root = options.dataRoot ?? resolveData({ env, migrate: false }).root
  return join(root, 'dispatch.db')
}

function storageError(message, extra = {}) {
  return { ok: false, code: 'storage_error', message, ...extra }
}

/** Run one wca-tools command. The child reads stdin to EOF, so `end()` is part of the protocol. */
function invoke(subcommand, input, options) {
  let db
  try {
    db = dbOf(options)
  } catch (error) {
    return Promise.resolve(storageError(`cannot resolve the dispatch data root: ${error?.message ?? error}`))
  }
  const binary = binaryOf(options)
  const args = [...(db === undefined ? [] : ['--db', db]), subcommand]
  const env = envOf(options)
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : TIMEOUT_MS
  return new Promise(resolvePromise => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer
    const child = spawn(binary, args, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const killTree = () => {
      // `detached` puts the child in its own process group, so a shell wrapper's `sleep` grandchild
      // dies with it instead of keeping the ledger call's stderr pipe open.
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // the child is already gone
        }
      }
    }

    const finish = result => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolvePromise(result)
    }
    const parse = () => {
      let envelope
      try {
        envelope = JSON.parse(stdout)
      } catch {
        return storageError(`wca-tools ${subcommand} returned no parseable JSON`, { stderr })
      }
      if (envelope === null || typeof envelope !== 'object' || typeof envelope.ok !== 'boolean') {
        return storageError(`wca-tools ${subcommand} returned an invalid envelope`, { stderr })
      }
      if (envelope.ok === true) {
        if (subcommand === 'advance') {
          return {
            ok: true,
            advanced: Array.isArray(envelope.advanced) ? envelope.advanced : [],
            errors: Array.isArray(envelope.errors) ? envelope.errors : [],
            ...(Object.hasOwn(envelope, 'event_log') ? { event_log: envelope.event_log } : {}),
          }
        }
        if (subcommand === 'list') {
          return {
            ok: true,
            present: envelope.present === true,
            dispatches: Array.isArray(envelope.dispatches) ? envelope.dispatches : [],
          }
        }
        return { ok: true, dispatch: envelope.dispatch }
      }
      return {
        ok: false,
        code: typeof envelope.code === 'string' ? envelope.code : 'storage_error',
        message: typeof envelope.message === 'string' ? envelope.message : `wca-tools ${subcommand} refused the request`,
        ...(stderr === '' ? {} : { stderr }),
      }
    }
    timer = setTimeout(() => {
      killTree()
      finish(storageError(`wca-tools ${subcommand} timed out after ${timeoutMs} ms`, { stderr }))
    }, timeoutMs)
    child.on('error', error => {
      finish(storageError(`cannot run wca-tools: ${error?.message ?? error}`, {
        binaryMissing: error?.code === 'ENOENT',
        stderr,
      }))
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (stdout.length > MAX_STDOUT) {
        killTree()
        finish(storageError(`wca-tools ${subcommand} printed more than ${MAX_STDOUT} bytes`, { stderr }))
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      stderr = `${stderr}${chunk}`.slice(-4096)
    })
    child.on('close', () => finish(parse()))
    // A binary that exits before reading stdin (bad usage, crash) makes `end()` emit EPIPE; the
    // close/error handlers already carry the real outcome.
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}

/**
 * Advance every ledger row the evidence in `stateDirs` proves. Read-only on the evidence sources;
 * only the ledger is written. One pass returns the rows it changed plus per-source/per-row errors.
 */
export function advance(stateDirs, options = {}) {
  const input = { state_dirs: Array.isArray(stateDirs) ? stateDirs : [] }
  const eventLog = typeof options.eventLog === 'string' ? options.eventLog.trim() : ''
  if (eventLog !== '') input.event_log = resolve(eventLog)
  return invoke('advance', input, options)
}

/** Register one dispatch. Returns the envelope; it never throws for a ledger refusal. */
export function register(input, options = {}) {
  return invoke('register', input, options)
}

/**
 * Read the ledger's dispatch index (no `ask`) without writing. A missing ledger is the successful
 * `{ok:true,present:false,dispatches:[]}` answer; an old binary or an unreadable/corrupt ledger is a
 * degraded `{ok:false,code,message}` the caller may fall back from, never a throw.
 */
export function listDispatches(options = {}) {
  return invoke('list', {}, options)
}

/** Read one dispatch back by id. */
export function get(id, options = {}) {
  return invoke('get', { id }, options)
}

/** Move one dispatch to a new state. The caller never supplies the current state. */
export function transition(id, to, options = {}) {
  return invoke('transition', { id, to, ...(options.note === undefined ? {} : { note: options.note }) }, options)
}

function refusal(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function retryable(result) {
  return result.code === 'storage_error' || result.code === 'invalid_path'
}

const DISPATCH_FIELDS = ['id', 'parent_id', 'actor', 'target', 'project', 'thread', 'ask']

/** The fields that differ between a stored row and the requested one, in contract order. */
function differingFields(row, input) {
  if (row === null || typeof row !== 'object') return [...DISPATCH_FIELDS]
  return DISPATCH_FIELDS.filter(field => {
    const left = field === 'parent_id' ? (row[field] ?? null) : row[field]
    const right = field === 'parent_id' ? (input[field] ?? null) : input[field]
    return String(left) !== String(right)
  })
}

function sameDispatch(row, input) {
  return differingFields(row, input).length === 0
}

async function registerWithRetry(input, options) {
  let result = await register(input, options)
  if (retryable(result)) result = await register(input, options)
  return result
}

/**
 * Record one dispatch with the ledger's failure policy. `ok:true` means the row was written (or an
 * identical row already existed); a degraded result means the caller should deliver anyway; a refusal
 * throws an error carrying `.code`. A `parent_missing` refusal is degraded: the row is registered
 * again with `parent_id: null` and one anomaly names the lost parent.
 */
export async function recordDispatch(input, options = {}) {
  let effective = input
  let result = await registerWithRetry(input, options)
  if (result.code === 'parent_missing' && input.parent_id) {
    const lostParent = input.parent_id
    effective = { ...input, parent_id: null }
    result = await registerWithRetry(effective, options)
    if (result.ok) {
      await recordAnomaly(
        input,
        { code: 'parent_missing', message: `parent ${lostParent} is not in the ledger; delivered with parent_id null` },
        options,
        PARENT_ANOMALY_TITLE,
      )
      return { ...result, degraded: true, code: 'parent_missing', lost_parent_id: lostParent }
    }
  }
  if (result.ok) return result
  if (result.code === 'duplicate_id') {
    const existing = await get(effective.id, options)
    if (!existing.ok) {
      // The row exists, but we cannot read it to prove the fields are identical. A read that is down
      // must not block delivery; degrade exactly like a failed register and let the box explain.
      await recordAnomaly(effective, existing, options)
      return { ok: false, degraded: true, code: existing.code ?? 'storage_error', message: existing.message, binaryMissing: existing.binaryMissing }
    }
    const differing = differingFields(existing.dispatch, effective)
    if (differing.length === 0) return { ok: true, duplicate: true, dispatch: existing.dispatch }
    throw refusal(
      'duplicate_id',
      `dispatch ${effective.id} already exists with different fields: ${differing.join(', ')}; nothing was queued`,
    )
  }
  if (retryable(result)) {
    await recordAnomaly(effective, result, options)
    return { ok: false, degraded: true, code: result.code, message: result.message, binaryMissing: result.binaryMissing }
  }
  throw refusal(
    result.code ?? 'ledger_refused',
    `dispatch ${effective.id} was refused by the ledger (${result.code ?? 'unknown'}): ${result.message ?? 'no detail'}`,
  )
}

/**
 * Mark a recorded dispatch `failed` after the pending file could not be written, and leave one
 * anomaly. The caller still rethrows the queue-write error: delivery failed, but the ledger now
 * explains why instead of keeping a phantom `dispatched` row.
 */
export async function markDispatchFailed(input, message, options = {}) {
  const moved = await transition(input.id, 'failed', { ...options, note: message })
  await recordAnomaly(input, { code: 'queue_write_failed', message }, options, QUEUE_ANOMALY_TITLE)
  return moved
}

/** Best-effort anomaly, de-duplicated by title+project+thread so a broken binary cannot spam the box. */
async function recordAnomaly(input, result, options, title = ANOMALY_TITLE) {
  const env = envOf(options)
  let dataRoot
  try {
    dataRoot = options.dataRoot ?? resolveData({ env, migrate: false }).root
  } catch {
    return
  }
  try {
    const found = await searchEntries(dataRoot, { query: title, status: 'all', limit: 50 })
    if ((found?.entries ?? []).some(entry => entry.title === title && entry.project === input.project && entry.thread === input.thread)) return
  } catch {
    // If the box cannot be searched, still try to add; the Rust mailbox merges where it can.
  }
  try {
    await addEntry(dataRoot, {
      kind: KIND_ANOMALY,
      title,
      detail: title === QUEUE_ANOMALY_TITLE
        ? `dispatch ${input.id} was recorded but its pending file could not be written (${result.code}): ${result.message ?? 'no detail'}`
        : title === PARENT_ANOMALY_TITLE
          ? `dispatch ${input.id} lost its parent ${input.parent_id} (${result.code}): ${result.message ?? 'no detail'}`
          : `dispatch ${input.id} was delivered but not recorded (${result.code}): ${result.message ?? 'no detail'}`,
      project: input.project,
      thread: input.thread,
      source: 'dispatch',
      actor: input.actor,
    })
  } catch {
    // A broken mailbox must not turn a delivered dispatch into a failed one.
  }
}
