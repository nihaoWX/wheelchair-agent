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
 *
 * The consumed file must also stop looking like a crash. `consume-task` is a pure rename, so
 * `done/<id>.json` still says `state: 'processing'` with its original `claimedAt`; the consumer's
 * crash-recovery path (`crashedClaim()`) then re-feeds it at `claimedAt + timeoutMs` (24 h by default),
 * re-running the very task the operator stopped. After the rename the done file is therefore stamped
 * `{state: 'done', releasedAt, releasedBy: 'subspv stop'}` through the same `update-task` op the end
 * path uses — the task is closed, not merely moved.
 *
 * The ledger directory and the queue directory are NOT the same path. `root` is the ledger dir
 * (`<stateDir>/subspv`); the queue is `subspvRootOf({project, entry})`, which is `<entry.stateDir>/subspv`
 * for a `deployment add`-style registration and `<stateDir>/<slug>/subspv` for a `migrate`-style one.
 * A task's real file is therefore taken from `record.file` (written by `dispatchSubspvTask`), falling
 * back to `<queueRoot>/pending/<id>.json` — never from `root`. Treating `root` as the queue made the
 * release print `OK: released …` while consuming nothing, which silently brought the MAX_RUNNING bug
 * back on every layout except the single one where the two paths coincide.
 */
import { access } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { dirsOf, subspvQueueOp } from '../queue.js'
import { TASK_STATES, promoteWaitingTasks } from './tasks.js'
import { readState, statePathOf, withStateLock, writeState } from './state.js'

/** A task id that can safely be a file name; the ledger is the only source of these. */
function assertTaskId(id) {
  const value = String(id ?? '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)) {
    throw new Error(`invalid subspv task id ${JSON.stringify(id)}`)
  }
  return value
}

/**
 * Consume one released task's pending file (the rename into `done/` is the consumed marker).
 *
 * `file` is the record's own `record.file` when the ledger carries one; otherwise the documented
 * `<queueRoot>/pending/<id>.json` layout. `queueRoot` is the queue, not the ledger: the two differ on
 * every `deployment add`-style registration. A file that is already gone is not an error: a
 * crash-recovery path may have moved it before us.
 */
async function consumePending(queueRoot, id, record) {
  const taskId = assertTaskId(id)
  const recorded = typeof record?.file === 'string' && record.file.trim() !== '' ? record.file.trim() : null
  const file = recorded ?? join(queueRoot, 'pending', `${taskId}.json`)
  try {
    await access(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return { consumed: false, file }
    throw error
  }
  await subspvQueueOp({ op: 'consume-task', file, dirs: dirsOf(queueRoot) })
  return { consumed: true, file }
}

/**
 * Mark the already-consumed `done/<id>.json` as ended, so a restarted consumer's crash-recovery path
 * does not re-feed it. `consume-task` only renames, and the file kept `processing` + `claimedAt`.
 */
async function markConsumed(queueRoot, file, now) {
  const done = join(dirsOf(queueRoot).done, basename(file))
  try {
    await subspvQueueOp({
      op: 'update-task',
      file: done,
      patch: { state: TASK_STATES.done, releasedAt: now, releasedBy: 'subspv stop' },
    })
  } catch (error) {
    // No file in `done/` either (a task that never made it to disk, or one already cleaned up): there is
    // nothing to stamp, and the ledger write already freed the slot.
    if (error?.code !== 'ENOENT') throw error
  }
}

/**
 * Release the slots of `project`. Returns what happened; throws only when the ledger cannot be locked
 * or written, so the caller can report the failure without losing the stop itself. A corrupt ledger
 * never throws here: `readState` already falls back to empty state with a warning.
 *
 * `root` is the LEDGER directory. `queueRoot` is the queue that holds the task files; it may be
 * omitted only when the two coincide, which is the rare layout, so a caller with a deployment entry
 * must pass `subspvRootOf({ project, entry })`. Both are needed: the ledger decides the slot, the
 * queue is where the consumed file lives. The waiting task that gets promoted is also read from the
 * queue, via the same `record.file` fallback.
 *
 * A task file that cannot be consumed lands in `failed` instead of aborting the release: the ledger
 * write is the durable decision, and the caller prints the file that needs a look.
 */
export async function releaseStoppedProjectTasks(root, { project, queueRoot, now = new Date().toISOString(), logger = console } = {}) {
  const wanted = String(project ?? '').trim()
  if (wanted === '') throw new Error('releaseStoppedProjectTasks needs a project')
  const ledgerFile = statePathOf(root)
  // No entry-based derivation here: this module only knows the paths it was handed. Defaulting to the
  // ledger dir keeps a caller that owns a single-directory layout working, and every other caller is
  // expected to pass the queue it resolved from the deployment registry.
  const tasks = String(queueRoot ?? '').trim() || String(root)
  const released = []
  const unattributed = []
  const failed = []
  const records = new Map()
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
      if (String(record.project) === wanted) {
        released.push(id)
        records.set(id, record)
      }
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
  if (!wrote) return { released, unattributed, failed, promoted: [], wrote, ledgerFile, queueRoot: tasks }
  for (const id of released) {
    try {
      const consumed = await consumePending(tasks, id, records.get(id))
      // Stamp `done/` whether or not there was a pending file: a consumer that already CLAIMED the task
      // left its file in `done/` with `state: 'processing'` + `claimedAt`, and that is the one a
      // restarted consumer's crash-recovery path would re-feed. The rename alone never cleared it.
      await markConsumed(tasks, consumed.file, now)
    } catch (error) {
      failed.push({ id, error: String(error?.message ?? error) })
    }
  }
  // Promotion needs BOTH paths, and they are not the same one: `promoteWaitingTasks` takes its ledger
  // from `root` (`statePathOf(root)`) and its task files from `queueRoot`, so handing it only the queue
  // root promoted nothing and silently wrote a second `state.json` under the queue. The ledger is `root`
  // here; the queue is where a task without `record.file` still has to be looked up.
  //
  // Freeing `n` slots has to promote `n` tasks, not one: a release of two running tasks otherwise left
  // `waiting` holding a task while `running` was already empty. `promoteWaitingTasks` stops on its own
  // when nothing is waiting or no slot is free, so the loop terminates and cannot overshoot `MAX_RUNNING`.
  const promoted = []
  while (true) {
    const next = await promoteWaitingTasks(spvProjectId, now, { root: String(root), queueRoot: tasks })
    if (next.length === 0) break
    promoted.push(...next)
  }
  return { released, unattributed, failed, promoted, wrote, ledgerFile, queueRoot: tasks }
}
