/**
 * Task files and the `waiting-slot` → `queued-to-subspv` state machine.
 *
 * A subspv project's own queue is serial: one task at a time, later tasks wait. The limit that can
 * be *two* is at the SPV-project level (one SPV project may hold two wakeable subspv slots), so it
 * lives in the slot ledger (`state.json`), not in this queue. `dispatch_subspv` writes the task
 * and records which side of the limit it landed on; `promoteWaitingTasks` moves the oldest waiting
 * task forward when a task ends. Nothing here wakes a session or starts a timer.
 */
import { access, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { resolveLegacyStateDir } from '../home.js'
import { recordDispatch, markDispatchFailed } from '../dispatch-ledger.js'
import { dirsOf, readTask, subspvQueueOp } from '../queue.js'
import { MAX_RUNNING, SUBSPV_DIR, readState, statePathOf, withStateLock, writeState } from './state.js'

export { DEFAULT_TIMEOUT_MS, THREAD_PATTERN, parseTask, taskSchema } from './schema.js'

/** The lifecycle recorded on a task file. `busy` is true for the first two. */
export const TASK_STATES = Object.freeze({
  queued: 'queued-to-subspv',
  waiting: 'waiting-slot',
  processing: 'processing',
  done: 'done',
})

/** The task file a dispatch would write; ids are validated enough to be a safe file name. */
function taskFileOf(root, id) {
  const value = String(id ?? '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)) {
    throw new Error(`invalid subspv task id ${JSON.stringify(id)}`)
  }
  return join(dirsOf(root).pending, `${value}.json`)
}

async function prepareDirs(root) {
  const dirs = dirsOf(root)
  await subspvQueueOp({ op: 'ensure-subspv-dirs', dirs })
  return dirs
}

/** Write one task file atomically through the Rust core; the caller decides the slot state. */
export async function writeTaskFile(root, task) {
  const file = taskFileOf(root, task.id)
  await prepareDirs(root)
  await subspvQueueOp({ op: 'write-json', file, value: task })
  return file
}

/**
 * The pending directories already reported missing, so a 2 s poll loop warns about a given path once
 * instead of on every tick. Module state, not a file: a new host process starts a new warning, which is
 * what makes a fresh deployment notice the problem without any code path to reset it.
 */
const warnedMissingPending = new Set()

/**
 * Every task still in `pending/`, in queue order. A corrupt file is skipped (and quarantined by the
 * caller's normal queue maintenance, not by a status read), so one bad task cannot hide the rest.
 */
export async function readPendingTasks(root, { logger = console } = {}) {
  const dirs = dirsOf(root)
  let names
  try {
    names = await readdir(dirs.pending)
  } catch (error) {
    // A queue that was never created and a queue that is empty hold the same tasks (none), but they
    // mean different things to a caller asking "is anything stuck?": silence about a typo'd or
    // unmounted path is the mistake the 12-05 case punished. Warn once per path, and still return an
    // empty list so a first `dispatch_subspv` does not have to pre-create the directory.
    if (error?.code === 'ENOENT') {
      if (!warnedMissingPending.has(dirs.pending)) {
        warnedMissingPending.add(dirs.pending)
        try {
          logger?.warn?.(`[subspv] the pending directory ${dirs.pending} does not exist; treating the queue as empty`)
        } catch {
          // logging is best-effort
        }
      }
      return []
    }
    throw error
  }
  const tasks = []
  for (const name of names.filter(item => item.endsWith('.json') && !item.startsWith('.')).sort()) {
    try {
      const task = await readTask(join(dirs.pending, name))
      if (task !== null && typeof task === 'object' && !Array.isArray(task)) tasks.push({ ...task, file: join(dirs.pending, name) })
    } catch (error) {
      try {
        logger?.warn?.(`[subspv] ignoring unreadable task ${name}: ${error?.message ?? error}`)
      } catch {
        // logging is best-effort
      }
    }
  }
  return tasks
}

/** Messages written by subspv, oldest first. Used by status (`lastReportAt`) and tests. */
export async function readOutboxMessages(root, { logger = console } = {}) {
  const dirs = dirsOf(root)
  let names
  try {
    names = await readdir(dirs.outbox)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const numbered = names.filter(name => /^\d+\.json$/.test(name)).sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10))
  const messages = []
  for (const name of numbered) {
    try {
      const message = await readTask(join(dirs.outbox, name))
      if (message !== null && typeof message === 'object') messages.push({ ...message, file: join(dirs.outbox, name) })
    } catch (error) {
      try {
        logger?.warn?.(`[subspv] ignoring unreadable outbox message ${name}: ${error?.message ?? error}`)
      } catch {
        // logging is best-effort
      }
    }
  }
  return messages
}

/**
 * Claim the next task for execution: the rename into `done/` is the consumed marker (same contract
 * as `spv/`), and the claim patch records `processing`/`claimedAt` on the moved file.
 */
export async function claimSubspvTask(root, taskId, { now = new Date().toISOString() } = {}) {
  const dirs = dirsOf(root)
  const file = taskFileOf(root, taskId)
  const task = await readTask(file)
  const patch = { state: TASK_STATES.processing, claimedAt: now }
  await subspvQueueOp({ op: 'claim-task', file, dirs, patch })
  const stateFile = statePathOf(root)
  await withStateLock(stateFile, async () => {
    const state = await readState(stateFile)
    if (state.tasks[taskId] !== undefined) {
      state.tasks[taskId].state = TASK_STATES.processing
      state.updatedAt = now
      await writeState(stateFile, state)
    }
  })
  return { ...task, ...patch, file: join(dirs.done, `${taskId}.json`) }
}

/**
 * Write a task and record its slot.
 *
 * `state.running.length < 2` means this task is immediately wakeable (`queued-to-subspv`);
 * otherwise it waits for a promotion (`waiting-slot`). The ledger and the task file are written in
 * that order so a crashed second write leaves at worst an orphaned task file, never a slot pointing
 * at nothing.
 */
export async function dispatchSubspvTask({
  root,
  spvProject = null,
  task,
  now = new Date().toISOString(),
  stateFile,
  target = 'subspv',
  parentId = null,
  ledger = {},
} = {}) {
  const ledgerInput = {
    id: task.id,
    parent_id: parentId ?? task.parentId ?? null,
    actor: 'spv',
    target,
    project: task.project ?? '',
    thread: task.thread ?? '',
    ask: task.goal ?? task.task ?? '',
  }
  await recordDispatch(ledgerInput, ledger ?? {})
  const ledgerFile = stateFile ?? statePathOf(root)
  let slot = TASK_STATES.queued
  let file
  let snapshot
  try {
    await withStateLock(ledgerFile, async () => {
      const state = await readState(ledgerFile)
      slot = state.running.length < MAX_RUNNING ? TASK_STATES.queued : TASK_STATES.waiting
      // Remember the shared ledger on the task itself: a report is written from the subspv
      // deployment's queue root, which cannot otherwise find the SPV project's `<stateDir>/subspv/`.
      const record = { ...task, state: slot, ...(stateFile === undefined ? {} : { spvStateFile: ledgerFile }) }
      file = await writeTaskFile(root, record)
      if (state.spvProject === null) state.spvProject = spvProject ?? task.project ?? null
      if (slot === TASK_STATES.queued) state.running.push(record.id)
      else state.waiting.push(record.id)
      state.tasks[record.id] = {
        project: record.project ?? null,
        file,
        createdAt: record.createdAt ?? now,
        state: slot,
        // Also keep the shared ledger on the ledger entry: a promotion or a later report may only have
        // this record to follow, and falling back to the queue-local `statePathOf(root)` would undo #138.
        spvStateFile: ledgerFile,
      }
      state.updatedAt = now
      await writeState(ledgerFile, state)
      snapshot = { task: record, file, slot, state }
    })
  } catch (error) {
    await markDispatchFailed(
      ledgerInput,
      `cannot write subspv pending/${task.id}.json: ${error?.message ?? error}`,
      ledger ?? {},
    )
    throw error
  }
  return snapshot
}

/**
 * Promote the OLDEST waiting task (by `createdAt`) into a free slot and return the promoted list
 * (empty when there is nothing to promote). One call promotes at most one task: a report frees one
 * slot, and the serial subspv queue has one next task.
 *
 * `promoteWaitingTasks(spvProjectId, now)` defaults to the SPV project's ledger at
 * `<stateDir>/subspv/state.json`, which is where `dispatch_subspv` writes when the session has
 * no deployment identity. A caller holding the ledger directory passes `{ root }`; a caller with a
 * resolved state dir passes `{ stateDir }`. A deployment whose queue is not `<ledger>/pending` —
 * every `deployment add`-style registration — also passes `{ queueRoot }`, because the promoted
 * task's file has to be patched where the queue actually keeps it.
 */
export async function promoteWaitingTasks(spvProjectId, now = new Date().toISOString(), { root, stateDir, queueRoot: queue } = {}) {
  // `root` is the LEDGER directory (`<stateDir>/subspv`); the task files normally live in that same
  // layout, which is why the fallback below derives them from it. A `deployment add`-style deployment
  // keeps its queue under `<entry.stateDir>/subspv`, a different path, so that caller passes `queueRoot`
  // explicitly. A record's own `file` still wins in both cases, so a recovered ledger never needs either.
  const spvStateDir = stateDir ?? resolveLegacyStateDir({})
  const ledgerRoot = root ?? join(spvStateDir, SUBSPV_DIR)
  const queueRoot = queue ?? ledgerRoot
  const ledgerFile = statePathOf(ledgerRoot)
  return withStateLock(ledgerFile, async () => {
    const state = await readState(ledgerFile)
    if (state.waiting.length === 0) return []
    // A promotion is only legal when a wakeable slot is free. This guard makes the ledger's
    // `running.length <= MAX_RUNNING` invariant hold even if a caller promotes twice.
    if (state.running.length >= MAX_RUNNING) return []
    const oldest = state.waiting
      .map(id => ({ id, record: state.tasks[id] }))
      .filter(item => item.record !== undefined)
      .sort((left, right) => String(left.record.createdAt ?? '').localeCompare(String(right.record.createdAt ?? '')) || left.id.localeCompare(right.id))[0]
    if (oldest === undefined) {
      state.waiting = []
      state.updatedAt = now
      await writeState(ledgerFile, state)
      return []
    }
    state.waiting = state.waiting.filter(id => id !== oldest.id)
    if (!state.running.includes(oldest.id)) state.running.push(oldest.id)
    oldest.record.state = TASK_STATES.queued
    state.tasks[oldest.id] = oldest.record
    state.updatedAt = now
    const file = oldest.record.file ?? taskFileOf(queueRoot, oldest.id)
    try {
      await access(file)
      const patch = { state: TASK_STATES.queued, promotedAt: now }
      // A task file recreated by a recovery path may have lost the ledger path the dispatch stamped
      // on it; the ledger entry still has it, and the later report needs it to free the right slot.
      if (typeof oldest.record.spvStateFile === 'string' && oldest.record.spvStateFile !== '') {
        patch.spvStateFile = oldest.record.spvStateFile
      }
      await subspvQueueOp({ op: 'update-task', file, patch })
    } catch {
      // The task file may have been consumed by a crash-recovery path; the ledger promotion is still
      // the durable decision, so keep it.
    }
    await writeState(ledgerFile, state)
    return [{ id: oldest.id, project: oldest.record.project, file, createdAt: oldest.record.createdAt, state: TASK_STATES.queued }]
  })
}

/**
 * End a task: consume a still-pending file (rename = consumed), mark it `done`, and free its slot.
 * Promotion is a separate explicit call, so the caller can decide when the next wake happens.
 *
 * `report` is true only for a real `message_spv` report and is the only thing that records
 * `reportAt`. The host's fallback for a silent turn passes `synthetic` instead: the task is closed
 * with `endedAt`/`synthetic`, so "didn't reply" is never recorded as "replied".
 */
export async function markSubspvTaskDone(
  root,
  taskId,
  { now = new Date().toISOString(), promote = false, spvProject = null, stateFile, report = false, synthetic = false } = {},
) {
  const dirs = dirsOf(root)
  const pendingFile = taskFileOf(root, taskId)
  let file = join(dirs.done, `${taskId}.json`)
  let record = null
  try {
    await access(pendingFile)
    record = await readTask(pendingFile)
    await subspvQueueOp({ op: 'consume-task', file: pendingFile, dirs })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const patch = { state: TASK_STATES.done, doneAt: now }
  if (synthetic) Object.assign(patch, { endedAt: now, synthetic: true })
  try {
    await access(file)
    if (record === null) record = await readTask(file)
    await subspvQueueOp({ op: 'update-task', file, patch })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  // In the SPV-project-wide mode the dispatch stamped the shared ledger file onto the task; a report
  // arrives through the subspv deployment's own queue and must free that shared slot, not a local
  // ledger this deployment never wrote.
  const carried = typeof record?.spvStateFile === 'string' && record.spvStateFile !== '' ? record.spvStateFile : null
  const ledgerFile = stateFile ?? carried ?? statePathOf(root)
  let spvProjectId = spvProject
  await withStateLock(ledgerFile, async () => {
    const state = await readState(ledgerFile)
    state.running = state.running.filter(id => id !== taskId)
    state.waiting = state.waiting.filter(id => id !== taskId)
    if (state.tasks[taskId] !== undefined) {
      state.tasks[taskId].state = TASK_STATES.done
      // Keep the moment the report actually arrived when a report already recorded it; a later close
      // (the consumer re-marking the task done) must not rewrite that timestamp.
      if (report && state.tasks[taskId].reportAt === undefined) state.tasks[taskId].reportAt = now
      if (synthetic) {
        state.tasks[taskId].endedAt = now
        state.tasks[taskId].synthetic = true
      }
    }
    if (spvProjectId === null) spvProjectId = state.spvProject
    state.updatedAt = now
    await writeState(ledgerFile, state)
  })
  const promoted = promote ? await promoteWaitingTasks(spvProjectId, now, { root: dirname(ledgerFile) }) : []
  return { id: taskId, state: TASK_STATES.done, file, promoted }
}
