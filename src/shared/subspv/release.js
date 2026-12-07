/**
 * Free the ledger slots a stopped subspv host never released.
 *
 * `stop` kills the host process, but the slot ledger (`state.json`) is written by `dispatch_subspv`
 * and freed by a report (`markSubspvTaskDone`). A host killed without a report therefore leaves its
 * assignment in `running` forever, and `MAX_RUNNING` then blocks every later dispatch of the SPV
 * project. This is the one place that frees those slots from the stop path, by the ledger's own
 * ownership field — never by guessing:
 *
 *   - only an id in `running` whose `tasks[id].project` equals the project being stopped is released;
 *   - an id owned by another project is untouched;
 *   - an id with no `tasks[id]` record, or one whose record carries no project, is NOT provably ours:
 *     it is reported as `unattributed` and left alone;
 *   - nothing is written unless at least one id was released, so a repeated stop (and a missing or
 *     corrupt ledger) leaves the file byte-identical, and a missing `state.json` is never created.
 *
 * Releasing consumes the task; it does not fake an end. `markSubspvTaskDone` is the *report* path: it
 * moves `pending/<id>.json` into `done/` and stamps `reportAt`, and a report written afterwards is
 * then refused ("a dispatch has exactly one report") — so the worker's result would be lost. Here the
 * pending file is consumed through the same core `consume-task` move, and the ledger record is marked
 * `done` **without** `reportAt`: the slot is free, `pending/` no longer holds a task a restarted
 * consumer would feed past `MAX_RUNNING`, and a late report is still accepted (the report path then
 * writes the timestamp). The waiting list is not rewritten and the freed slot is filled by the
 * explicit promotion below, exactly like a normal end.
 */
import { access } from 'node:fs/promises'

import { dirsOf, subspvQueueOp } from '../queue.js'
import { TASK_STATES, promoteWaitingTasks } from './tasks.js'
import { readState, statePathOf, withStateLock, writeState } from './state.js'

/** `<root>/pending/<id>.json`, the layout `tasks.js` writes; an unsafe id can never be a path. */
function taskFilePath(root, id) {
  const value = String(id ?? '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)) {
    throw new Error(`invalid subspv task id ${JSON.stringify(id)}`)
  }
  return `${String(root).replace(/\/+$/, '')}/pending/${value}.json`
}

/**
 * Consume one released task's pending file (the rename into `done/` is the consumed marker). A file
 * that is already gone is not an error: a crash-recovery path may have moved it before us.
 */
async function consumePending(root, id) {
  const file = taskFilePath(root, id)
  try {
    await access(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return { consumed: false, file }
    throw error
  }
  await subspvQueueOp({ op: 'consume-task', file, dirs: dirsOf(root) })
  return { consumed: true, file }
}

/**
 * Release the slots of `project`. Returns what happened; throws only when the ledger cannot be locked
 * or written, so the caller can report the failure without losing the stop itself. A corrupt ledger
 * never throws here: `readState` already falls back to empty state with a warning.
 *
 * A task file that cannot be consumed lands in `failed` instead of aborting the release: the ledger
 * write is the durable decision, and the caller prints the file that needs a look.
 */
export async function releaseStoppedProjectTasks(root, { project, now = new Date().toISOString(), logger = console } = {}) {
  const wanted = String(project ?? '').trim()
  if (wanted === '') throw new Error('releaseStoppedProjectTasks needs a project')
  const ledgerFile = statePathOf(root)
  const released = []
  const unattributed = []
  const failed = []
  let spvProjectId = null
  let wrote = false
  await withStateLock(ledgerFile, async () => {
    const state = await readState(ledgerFile, { logger })
    for (const id of state.running) {
      if (released.includes(id) || unattributed.includes(id)) continue
      const record = state.tasks[id]
      // No record at all, or a record that names no project, is not proof of ownership.
      if (record === undefined || String(record.project ?? '') === '') {
        unattributed.push(id)
        continue
      }
      if (String(record.project) === wanted) released.push(id)
    }
    if (released.length === 0) return
    state.running = state.running.filter(id => !released.includes(id))
    for (const id of released) {
      // `done`, but deliberately no `reportAt`: this slot was freed, not reported.
      state.tasks[id].state = TASK_STATES.done
    }
    if (state.spvProject !== null) spvProjectId = state.spvProject
    state.updatedAt = now
    await writeState(ledgerFile, state)
    wrote = true
  })
  if (!wrote) return { released, unattributed, failed, promoted: [], wrote, ledgerFile }
  for (const id of released) {
    try {
      const consumed = await consumePending(root, id)
      // Its pending file is already gone (a crash-recovery path may have moved it): the slot is still
      // freed, and saying nothing keeps a routine stop quiet.
      if (consumed.consumed !== true) continue
    } catch (error) {
      failed.push({ id, error: String(error?.message ?? error) })
    }
  }
  const promoted = await promoteWaitingTasks(spvProjectId, now, { root })
  return { released, unattributed, failed, promoted, wrote, ledgerFile }
}
