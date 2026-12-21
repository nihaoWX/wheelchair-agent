/**
 * The cross-process slot ledger of one SPV project: `<stateDir>/subspv/state.json`.
 *
 * Batch 2 deliberately keeps this small and boring. There is no timer, no session and no network
 * here: `dispatch_subspv` reads it to decide between `queued-to-subspv` (a wakeable slot is
 * free) and `waiting-slot` (two slots are already taken), and `promoteWaitingTasks` advances the
 * oldest waiting task when a task ends. The future host is the only thing that will act on the
 * result; this module just records the decision (atomic temp file + rename) so a crashed write can
 * never leave half a ledger behind.
 *
 * A corrupt or unreadable `state.json` is not fatal: the ledger falls back to empty state and warns,
 * because the queue itself (task files) is still readable and losing the slot bookkeeping must not
 * turn into "the orchestrator refuses to dispatch at all".
 */
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { deploymentSlug } from '../deployments.js'
import { resolveLegacyStateDir } from '../home.js'

/** Queue directory name under a deployment's state dir; sibling of `spv/`. */
export const SUBSPV_DIR = 'subspv'
/** Ledger file inside the subspv queue root. */
export const STATE_FILE = 'state.json'
/** How many subspv tasks may hold a wakeable slot under one SPV project. */
export const MAX_RUNNING = 2

/**
 * The subspv queue root for a deployment entry, an explicit state dir, or a project path.
 *
 * `entry.stateDir` wins because the registry is the deployment's identity: a deployment may be
 * registered with a `--state-dir` override that the project path alone cannot reproduce.
 */
export function subspvRootOf({ project, stateDir, entry } = {}) {
  if (entry !== undefined && entry !== null) {
    const base = String(entry.stateDir ?? '').trim()
    if (base === '') throw new Error('the deployment entry has no stateDir; cannot locate the subspv queue')
    return join(base, SUBSPV_DIR)
  }
  const override = String(stateDir ?? '').trim()
  if (override !== '') return join(override, SUBSPV_DIR)
  const wanted = String(project ?? '').trim()
  if (wanted === '') {
    throw new Error('a subspv root needs a deployment entry, a stateDir or a project path')
  }
  return join(resolveLegacyStateDir({}), deploymentSlug(wanted), SUBSPV_DIR)
}

/** `state.json` inside one subspv root. */
export function statePathOf(root) {
  return join(String(root), STATE_FILE)
}

/** A well-shaped empty ledger; `spvProject` is recorded for diagnostics. */
export function emptyState(spvProject = null) {
  return { spvProject: spvProject === null ? null : String(spvProject), running: [], waiting: [], tasks: {}, updatedAt: null, session: null }
}

/**
 * The subspv host's bound session, `{id, createdAt?}`, or null.
 *
 * This field is a first-class part of the ledger: `subspv-watch` writes it so a restarted host can
 * come back into its own conversation by recorded id. A missing/blank id or a non-string `createdAt`
 * is dropped; anything else is left to the caller.
 */
function normalizeSession(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  if (id === '') return null
  const session = { id }
  if (typeof value.createdAt === 'string' ? value.createdAt.trim() !== '' : false) session.createdAt = value.createdAt
  return session
}

/** Coerce whatever was on disk into the public shape; unknown fields are dropped on the next write. */
function normalizeState(value, spvProject = null) {
  const state = emptyState(spvProject)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return state
  if (typeof value.spvProject === 'string' && value.spvProject.trim() !== '') state.spvProject = value.spvProject.trim()
  state.session = normalizeSession(value.session)
  for (const key of ['running', 'waiting']) {
    if (!Array.isArray(value[key])) continue
    for (const id of value[key]) {
      const text = String(id ?? '').trim()
      if (text !== '' && text.length <= 200 && !state[key].includes(text)) state[key].push(text)
    }
  }
  if (value.tasks !== null && typeof value.tasks === 'object' && !Array.isArray(value.tasks)) {
    for (const [id, record] of Object.entries(value.tasks)) {
      if (record === null || typeof record !== 'object' || Array.isArray(record)) continue
      const entry = {
        project: typeof record.project === 'string' ? record.project : null,
        file: typeof record.file === 'string' ? record.file : null,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
        state: typeof record.state === 'string' ? record.state : null,
      }
      if (typeof record.spvStateFile === 'string') entry.spvStateFile = record.spvStateFile
      if (typeof record.reportAt === 'string') entry.reportAt = record.reportAt
      if (typeof record.endedAt === 'string') entry.endedAt = record.endedAt
      if (record.synthetic === true) entry.synthetic = true
      state.tasks[id] = entry
    }
  }
  if (typeof value.updatedAt === 'string') state.updatedAt = value.updatedAt
  return state
}

/**
 * Read the ledger. A missing file is empty state without a warning; corrupt JSON or an I/O error is
 * empty state **with** one warning (`logger.warn`), and never throws, so a damaged ledger cannot
 * block dispatch.
 */
export async function readState(file, { logger = console } = {}) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      try {
        logger?.warn?.(`[subspv] could not read ${file}: ${error?.message ?? error}; using empty state`)
      } catch {
        // A logger that throws must not defeat the fallback.
      }
    }
    return emptyState()
  }
  try {
    return normalizeState(JSON.parse(text))
  } catch (error) {
    try {
      logger?.warn?.(`[subspv] ${file} is not valid JSON (${error?.message ?? error}); using empty state`)
    } catch {
      // Same: logging is best-effort.
    }
    return emptyState()
  }
}

const LOCK_RETRY_MS = 10
const LOCK_TIMEOUT_MS = 10_000
const LOCK_STALE_MS = 30_000

/**
 * Serialise a read-modify-write of the ledger across processes.
 *
 * The atomic rename in `writeState` prevents a torn file, but not a lost update: two dispatches that
 * both read `running: []` would both claim a slot. A sibling `.lock` file (O_EXCL) closes that window;
 * a lock older than 30s is treated as a crashed holder. The whole batch is short, so a plain spin is
 * cheaper than pulling in a dependency.
 */
export async function withStateLock(file, work, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const lock = `${String(file)}.lock`
  await mkdir(dirname(lock), { recursive: true })
  const started = Date.now()
  for (;;) {
    try {
      const handle = await open(lock, 'wx')
      try {
        await handle.writeFile(String(process.pid))
      } finally {
        await handle.close()
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(lock)
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await rm(lock, { force: true })
          continue
        }
      } catch {
        // The holder just released it; retry immediately.
        continue
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`timed out after ${timeoutMs}ms waiting for the subspv state lock ${lock}`)
      }
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  try {
    return await work()
  } finally {
    await rm(lock, { force: true }).catch(() => {})
  }
}

/** Atomically replace the ledger with `state` (sibling temp file, mode 0644, one rename). */
export async function writeState(file, state) {
  const target = String(file)
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`
  const text = `${JSON.stringify(state, null, 2)}\n`
  await writeFile(temporary, text, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, target)
  return state
}
