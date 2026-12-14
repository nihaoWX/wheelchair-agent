/**
 * Production releaser for held dispatch: rebuild the dispatch from the held record and run it through
 * the same primitives the tools use, so a released task is indistinguishable from a fresh dispatch.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { resolveLegacyStateDir } from '../../shared/home.js'
import { dirsOf } from '../../shared/queue.js'
import { parseTask } from '../../shared/subspv/schema.js'
import { statePathOf, subspvRootOf } from '../../shared/subspv/state.js'
import { dispatchSubspvTask } from '../../shared/subspv/tasks.js'
import { ensureDeploymentStarted, submitTask } from '../dispatch.js'
import { resolveDeploymentEntry } from '../paths.js'
import { ensureSubspvHostStarted } from '../subspv-ensure.js'

/**
 * `record.payload` is exactly what `holdTask` captured from the dispatch:
 * worker `{task, preset?}`, subspv `{goal, acceptance, allowMerge, timeoutMs, preset?}`.
 * Every dependency is injectable so tests never touch a real deployment.
 */
export async function releaseHeldTask(record, {
  resolveEntry = resolveDeploymentEntry,
  ensureStarted = ensureDeploymentStarted,
  startHost = ensureSubspvHostStarted,
  submit = submitTask,
  queueDirs = dirsOf,
  dispatchSubspv = dispatchSubspvTask,
  spvStateDir = resolveLegacyStateDir({}),
  now = new Date().toISOString(),
} = {}) {
  const entry = resolveEntry(record.project)
  const payload = record.payload ?? {}
  if (record.kind === 'subspv') {
    const task = parseTask({
      id: randomUUID(),
      project: record.project,
      thread: record.thread,
      goal: payload.goal,
      acceptance: payload.acceptance,
      allowMerge: payload.allowMerge === true,
      timeoutMs: payload.timeoutMs,
      preset: payload.preset,
      createdAt: now,
      requestedBy: 'spv',
    })
    await startHost(record.project)
    const queueRoot = subspvRootOf({ project: record.project, entry })
    // The queue and the ledger are different files: the task lands in the deployment's queue
    // (`<entry.stateDir>/subspv`), while its slot belongs to the SPV project's shared ledger
    // (`<SPV stateDir>/subspv/state.json`) — the one `MAX_RUNNING` is enforced against and the one
    // `subspv stop` releases. Writing the slot into the queue's own `state.json` (the pre-#125
    // location) freed nothing and created a ledger that release never read.
    const dispatched = await dispatchSubspv({
      root: queueRoot,
      spvProject: record.project,
      task,
      target: 'subspv',
      stateFile: statePathOf(join(spvStateDir, 'subspv')),
    })
    return { ok: true, id: task.id, slot: dispatched.slot }
  }
  await ensureStarted(entry.queueDir)
  const message = await submit(queueDirs(entry.queueDir), {
    project: record.project,
    task: payload.task,
    thread: record.thread,
    preset: payload.preset,
  })
  return { ok: true, id: message.id }
}
