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
 *   - an id with no `tasks[id]` record is NOT provably ours and is reported as `unattributed`;
 *   - nothing is written unless at least one id was released, so a repeated stop (and a missing or
 *     corrupt ledger) leaves the file byte-identical, and a missing `state.json` is never created.
 *
 * The write mirrors `markSubspvTaskDone`: filter `running`/`waiting`, mark the task `done` with
 * `reportAt`, bump `updatedAt`, then promote the next waiting task so the freed slot is reused at once.
 */
import { promoteWaitingTasks, TASK_STATES } from './tasks.js'
import { readState, statePathOf, withStateLock, writeState } from './state.js'

/**
 * Release the slots of `project`. Returns what happened; throws only when the ledger cannot be locked
 * or written, so the caller can report the failure without losing the stop itself. A corrupt ledger
 * never throws here: `readState` already falls back to empty state with a warning.
 */
export async function releaseStoppedProjectTasks(root, { project, now = new Date().toISOString(), logger = console } = {}) {
  const wanted = String(project ?? '').trim()
  if (wanted === '') throw new Error('releaseStoppedProjectTasks needs a project')
  const ledgerFile = statePathOf(root)
  const released = []
  const unattributed = []
  let spvProjectId = null
  let wrote = false
  await withStateLock(ledgerFile, async () => {
    const state = await readState(ledgerFile, { logger })
    for (const id of state.running) {
      if (released.includes(id) || unattributed.includes(id)) continue
      const record = state.tasks[id]
      if (record === undefined) {
        unattributed.push(id)
        continue
      }
      if (String(record.project ?? '') === wanted) released.push(id)
    }
    if (released.length === 0) return
    state.running = state.running.filter(id => !released.includes(id))
    state.waiting = state.waiting.filter(id => !released.includes(id))
    for (const id of released) {
      state.tasks[id].state = TASK_STATES.done
      state.tasks[id].reportAt = now
    }
    if (state.spvProject !== null) spvProjectId = state.spvProject
    state.updatedAt = now
    await writeState(ledgerFile, state)
    wrote = true
  })
  const promoted = wrote ? await promoteWaitingTasks(spvProjectId, now, { root }) : []
  return { released, unattributed, promoted, wrote, ledgerFile }
}
