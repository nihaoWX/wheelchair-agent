/**
 * tests/lib/test-resources.mjs — run-scoped names and cross-process locks for the shared parts of the
 * test infrastructure.
 *
 * `tests/run-suite.mjs` gives every suite a private `TMPDIR`, so two suites inside *one* run cannot
 * collide. Two `run-suite` processes still share things that live outside that `TMPDIR`: fixed TCP
 * ports, the checkout's own `preset/` sources, and any leftover directory under the system temp
 * directory. This module owns the two mechanisms that make those safe:
 *
 *   - `runScopedName()` / `runScopedPath()` / `prepareWorktreeProduct()` put `WCA_TEST_RUN_ID` in the
 *     product name, so two runs preparing the same logical thing write to different paths. A product
 *     is reserved with an `O_CREAT|O_EXCL` reservation file before anything is written, so the loser
 *     can say which suite is preparing it (pid and start time) instead of silently overwriting it.
 *   - `acquireResourceLock()` serialises a resource that cannot be split per run (a shared file or a
 *     fixed name in the system temp root). The lock file records the holder (`pid`, `runId`,
 *     `startedAt`, `acquiredAt`); a waiter waits at most `timeoutMs` and then fails with the holder's
 *     identity instead of hanging or degrading into a suite timeout. A lock whose holder is dead is
 *     reaped, so a crashed run cannot block the next one forever.
 *
 * Nothing here is a substitute for the private `TMPDIR`: prefer a run-scoped path, and lock only the
 * cases where isolation is impossible.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LOCK_PREFIX = 'wheelchair-agent-test-lock-'
const LOCK_SUFFIX = '.json'
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_POLL_MS = 50
const SAFE = /[^A-Za-z0-9_.-]/g

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The run this process belongs to; a standalone suite gets its own marker so nothing uses an empty id. */
export const RUN_ID = text(process.env.WCA_TEST_RUN_ID) || `standalone-${process.pid}-${randomUUID().slice(0, 8)}`
export const RUN_STARTED_AT = Number(process.env.WCA_TEST_RUN_STARTED_AT ?? '') || Date.now()
/** The shared temp root (the run's private root when under `run-suite`, else the system temp dir). */
export const SYSTEM_TMP = text(process.env.WCA_TEST_SYSTEM_TMP) || tmpdir()

/** Turn a human label into a filename-safe fragment without collapsing two labels into one. */
export function safeName(label) {
  const safe = String(label).replace(SAFE, '-').replace(/^-+|-+$/g, '')
  if (safe === '') throw new Error(`test resource label ${JSON.stringify(label)} has no usable characters`)
  return safe
}

/** `name` with this run's id appended, so two runs never pick the same product path. */
export function runScopedName(name, runId = RUN_ID) {
  return `${safeName(name)}-${String(runId).replace(SAFE, '-')}`
}

/** A path under a shared root that is still private to this run. */
export function runScopedPath(name, { root = SYSTEM_TMP, runId = RUN_ID } = {}) {
  return join(root, runScopedName(name, runId))
}

/** Whether `pid` still exists; `EPERM` means it is there but owned by someone else. */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    return error?.code === 'EPERM'
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]
    if (state === 'Z' || state === 'X') return false
  } catch {
    // No /proc: signal 0 is the best answer this platform offers.
  }
  return true
}

/** A fixed, bounded sleep that does not burn the CPU while waiting for another process. */
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(ms))
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The one-line identity the lock/product winner prints, so the loser names a person-actionable holder. */
export function describeHolder(record) {
  if (record === null || typeof record !== 'object') return 'an unknown test suite (its holder record is unreadable)'
  const pid = Number.isInteger(record.pid) && record.pid > 0 ? `pid ${record.pid}` : 'pid unknown'
  const started = Number.isFinite(record.startedAt) ? new Date(record.startedAt).toISOString() : 'start time unknown'
  const run = text(record.runId) === '' ? 'run unknown' : `run ${record.runId}`
  return `${pid}, started at ${started}, ${run}`
}

/** The error a loser throws: the resource, the holder's identity, and how long we waited. */
export class TestResourceBusyError extends Error {
  constructor(resource, holder, { waitedMs = 0, root = null } = {}) {
    super(`another test suite is preparing ${resource} (${describeHolder(holder)}); waited ${waitedMs}ms`)
    this.name = 'TestResourceBusyError'
    this.code = 'WCA_TEST_RESOURCE_BUSY'
    this.resource = resource
    this.holder = holder
    this.waitedMs = waitedMs
    this.root = root
  }
}

/**
 * Reserve and create a "worktree product" under a shared root.
 *
 * The reservation file is `<product>.lock.json`, created with `O_EXCL`, and holds this run's identity
 * before the product directory exists. Two runs preparing the same logical `name` therefore never share
 * a product, and the loser gets a `TestResourceBusyError` naming the winner rather than an empty
 * directory it mistake for its own.
 *
 * Returns the product path. Call `releaseWorktreeProduct()` (or use `withWorktreeProduct`) when done.
 */
export function prepareWorktreeProduct(name, { root = SYSTEM_TMP, runId = RUN_ID, startedAt = RUN_STARTED_AT } = {}) {
  const productName = runScopedName(name, runId)
  const product = join(root, productName)
  const reservation = `${product}.lock.json`
  const record = {
    kind: 'worktree-product',
    name: String(name),
    runId,
    pid: process.pid,
    startedAt,
    reservedAt: Date.now(),
    host: hostname(),
    token: randomUUID(),
  }
  let fd
  try {
    fd = openSync(reservation, 'wx', 0o600)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    throw new TestResourceBusyError(`worktree ${productName}`, readJson(reservation), { root })
  }
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`)
    closeSync(fd)
    mkdirSync(product)
  } catch (error) {
    rmSync(reservation, { force: true })
    rmSync(product, { recursive: true, force: true })
    throw error
  }
  return product
}

/**
 * Remove a product and its reservation. The reservation must belong to `runId` (default: this run), so a
 * process cannot delete a product another suite reserved even if it learned the path.
 */
export function releaseWorktreeProduct(product, { runId = RUN_ID } = {}) {
  if (typeof product !== 'string') return
  const reservation = `${product}.lock.json`
  const record = readJson(reservation)
  if (record === null || (record.runId !== runId && record.pid !== process.pid)) return
  rmSync(product, { recursive: true, force: true })
  rmSync(reservation, { force: true })
}

/** Prepare, use and release a worktree product; the release runs even when `fn` throws. */
export function withWorktreeProduct(name, options = {}, fn) {
  if (typeof options === 'function') {
    fn = options
    options = {}
  }
  const product = prepareWorktreeProduct(name, options)
  try {
    return fn(product)
  } finally {
    releaseWorktreeProduct(product)
  }
}

/**
 * Acquire a cross-process lock for a resource that cannot be made run-private.
 *
 * Waits at most `timeoutMs`; a live holder is reported with `TestResourceBusyError` (pid and start
 * time), never an unexplained timeout. A holder whose pid is gone is reaped and the wait continues.
 * Returns `{ resource, path, holder, release }`; `release()` only removes the file this handle owns.
 */
export function acquireResourceLock(
  label,
  { timeoutMs = DEFAULT_TIMEOUT_MS, pollMs = DEFAULT_POLL_MS, root = SYSTEM_TMP, pid = process.pid, runId = RUN_ID, holderStartedAt = RUN_STARTED_AT } = {},
) {
  const resource = safeName(label)
  const path = join(root, `${LOCK_PREFIX}${resource}${LOCK_SUFFIX}`)
  const token = randomUUID()
  const record = {
    kind: 'resource-lock',
    resource,
    runId,
    pid,
    startedAt: holderStartedAt,
    acquiredAt: Date.now(),
    host: hostname(),
    token,
  }
  const startedAt = Date.now()
  const deadline = startedAt + Math.max(0, Number(timeoutMs) || 0)
  let lastHolder = null
  while (true) {
    let fd
    try {
      fd = openSync(path, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const holder = readJson(path)
      lastHolder = holder
      if (holder === null || !Number.isInteger(holder.pid) || !pidAlive(holder.pid)) {
        // Stale: move it aside atomically, then remove the copy. Two waiters may race here; only one
        // rename succeeds and the loser simply loops and tries `open(..., 'wx')` again.
        const aside = `${path}.stale-${randomUUID()}`
        try {
          renameSync(path, aside)
          unlinkSync(aside)
        } catch {}
        continue
      }
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new TestResourceBusyError(`resource ${resource}`, holder, { waitedMs: Date.now() - startedAt, root })
      }
      sleepSync(Math.min(pollMs, left))
      continue
    }
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`)
      closeSync(fd)
    } catch (error) {
      rmSync(path, { force: true })
      throw error
    }
    return {
      resource,
      path,
      holder: record,
      release: () => {
        const current = readJson(path)
        if (current === null || current.token !== token) return
        rmSync(path, { force: true })
      },
    }
  }
}

/** Acquire a lock, run `fn` and always release it. */
export function withResourceLock(label, options, fn) {
  const lock = acquireResourceLock(label, options)
  try {
    return fn(lock)
  } finally {
    lock.release()
  }
}

/* ---------------------------------------------------------------- shell entry point */

/** The lock file for `label`, shared by every run that passes the same root. */
export function resourceLockPath(label, { root = SYSTEM_TMP } = {}) {
  return join(root, `${LOCK_PREFIX}${safeName(label)}${LOCK_SUFFIX}`)
}

function cliFlags(argv) {
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (!word.startsWith('--')) continue
    const name = word.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${word} needs a value`)
    flags[name] = value
    index += 1
  }
  return flags
}

/**
 * `node tests/lib/test-resources.mjs acquire <label> --pid PID --timeout MS [--root DIR]
 *  --token-file FILE` / `... release <label> [--root DIR] --token-file FILE`.
 *
 * The shell form exists for `tests/test-install.sh`, whose critical section is a shell function. Because
 * the node process exits immediately, `--pid` lets the shell pass its own pid, so the lock still names a
 * live holder and is reaped only when that shell is really gone.
 */
function resourceLockCli(argv) {
  const [mode, label, ...rest] = argv
  const flags = cliFlags(rest)
  const root = flags.root ?? SYSTEM_TMP
  if (mode === 'acquire') {
    if (label === undefined) throw new Error('acquire needs a resource label')
    if (flags['token-file'] === undefined) throw new Error('acquire needs --token-file')
    try {
      const lock = acquireResourceLock(label, {
        root,
        timeoutMs: flags.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number(flags.timeout),
        pid: flags.pid === undefined ? process.pid : Number(flags.pid),
      })
      writeFileSync(flags['token-file'], `${lock.holder.token}\n`)
      return 0
    } catch (error) {
      if (error?.code !== 'WCA_TEST_RESOURCE_BUSY') throw error
      process.stderr.write(`${error.message}\n`)
      return 2
    }
  }
  if (mode === 'release') {
    if (label === undefined) throw new Error('release needs a resource label')
    if (flags['token-file'] === undefined) throw new Error('release needs --token-file')
    let token = ''
    try {
      token = readFileSync(flags['token-file'], 'utf8').trim()
    } catch {
      return 0
    }
    const path = resourceLockPath(label, { root })
    const current = readJson(path)
    if (current !== null && current.token === token) rmSync(path, { force: true })
    return 0
  }
  throw new Error(`unknown test-resource mode ${JSON.stringify(mode)}; use acquire or release`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = resourceLockCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`test-resources: ${error?.message ?? error}\n`)
    process.exitCode = 1
  }
}
