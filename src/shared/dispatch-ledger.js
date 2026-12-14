/**
 * The write side of the dispatch ledger: JS spawns `wca-tools` for every dispatch and keeps the
 * JSON-on-stdout contract, so no caller needs to know about SQLite.
 *
 * The ledger is an extra bookkeeping path, not a delivery gate. A ledger that cannot be reached must
 * never stop a dispatch: `recordDispatch()` degrades to "deliver and record one anomaly". Only a
 * definite refusal (bad input, a real id conflict, a missing parent, an illegal transition) is thrown
 * back to the caller, because in those cases the ledger has proven the row is not what the caller
 * thinks it is.
 *
 * This module is intentionally dependency-free apart from the local box/home helpers; `install.sh`
 * copies it next to `dispatch.js` in both the preset and the webui package.
 */
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { KIND_ANOMALY, addEntry, searchEntries } from './box.js'
import { resolveData } from './home.js'

/** The anomaly title is stable: the de-dupe search and the operator-facing box both use it. */
export const ANOMALY_TITLE = '派活已投递但未记账'
const TIMEOUT_MS = 10_000
const MAX_STDOUT = 1024 * 1024
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function envOf(options) {
  return { ...process.env, ...(options.env ?? {}) }
}

function binaryOf(options) {
  const env = envOf(options)
  if (typeof options.binary === 'string' && options.binary.trim() !== '') return options.binary
  const configured = String(env.WCA_TOOLS_BIN ?? '').trim()
  if (configured !== '') return configured.includes('/') ? resolve(configured) : configured
  for (const candidate of [join(REPO_ROOT, 'target/release/wca-tools'), join(REPO_ROOT, 'target/debug/wca-tools')]) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try the next build profile; a missing binary is handled by `recordDispatch` as a storage
      // failure, not by throwing out of the dispatch path.
    }
  }
  return join(REPO_ROOT, 'target/release/wca-tools')
}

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
    const child = spawn(binary, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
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
      if (envelope.ok === true) return { ok: true, dispatch: envelope.dispatch }
      return {
        ok: false,
        code: typeof envelope.code === 'string' ? envelope.code : 'storage_error',
        message: typeof envelope.message === 'string' ? envelope.message : `wca-tools ${subcommand} refused the request`,
        ...(stderr === '' ? {} : { stderr }),
      }
    }
    timer = setTimeout(() => {
      child.kill('SIGKILL')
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
        child.kill('SIGKILL')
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

/** Register one dispatch. Returns the envelope; it never throws for a ledger refusal. */
export function register(input, options = {}) {
  return invoke('register', input, options)
}

/** Read one dispatch back by id. */
export function get(id, options = {}) {
  return invoke('get', { id }, options)
}

function refusal(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function retryable(result) {
  return result.code === 'storage_error' || result.code === 'invalid_path'
}

function sameDispatch(row, input) {
  if (row === null || typeof row !== 'object') return false
  return String(row.id) === String(input.id)
    && (row.parent_id ?? null) === (input.parent_id ?? null)
    && row.actor === input.actor
    && row.target === input.target
    && row.project === input.project
    && row.thread === input.thread
    && row.ask === input.ask
}

/**
 * Record one dispatch with the ledger's failure policy. `ok:true` means the row was written (or an
 * identical row already existed); a degraded result means the caller should deliver anyway; a refusal
 * throws an error carrying `.code`.
 */
export async function recordDispatch(input, options = {}) {
  let result = await register(input, options)
  if (retryable(result)) result = await register(input, options)
  if (result.ok) return result
  if (result.code === 'duplicate_id') {
    const existing = await get(input.id, options)
    if (existing.ok && sameDispatch(existing.dispatch, input)) return { ok: true, duplicate: true, dispatch: existing.dispatch }
    throw refusal(
      'duplicate_id',
      `dispatch ${input.id} already exists with different fields; nothing was queued`,
    )
  }
  if (retryable(result)) {
    await recordAnomaly(input, result, options)
    return { ok: false, degraded: true, code: result.code, message: result.message, binaryMissing: result.binaryMissing }
  }
  throw refusal(
    result.code ?? 'ledger_refused',
    `dispatch ${input.id} was refused by the ledger (${result.code ?? 'unknown'}): ${result.message ?? 'no detail'}`,
  )
}

/** Best-effort anomaly, de-duplicated by title+project+thread so a broken binary cannot spam the box. */
async function recordAnomaly(input, result, options) {
  const env = envOf(options)
  let dataRoot
  try {
    dataRoot = options.dataRoot ?? resolveData({ env, migrate: false }).root
  } catch {
    return
  }
  try {
    const found = await searchEntries(dataRoot, { query: ANOMALY_TITLE, status: 'all', limit: 50 })
    if ((found?.entries ?? []).some(entry => entry.title === ANOMALY_TITLE && entry.project === input.project && entry.thread === input.thread)) return
  } catch {
    // If the box cannot be searched, still try to add; the Rust mailbox merges where it can.
  }
  try {
    await addEntry(dataRoot, {
      kind: KIND_ANOMALY,
      title: ANOMALY_TITLE,
      detail: `dispatch ${input.id} was delivered but not recorded (${result.code}): ${result.message ?? 'no detail'}`,
      project: input.project,
      thread: input.thread,
      source: 'dispatch',
      actor: input.actor,
    })
  } catch {
    // A broken mailbox must not turn a delivered dispatch into a failed one.
  }
}
