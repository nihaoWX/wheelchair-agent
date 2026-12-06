/**
 * The provider gate the dispatch tools run before queueing work.
 *
 * A credit/rate verdict does not fail the dispatch: the task is persisted as held and released
 * automatically when the provider recovers. The gate is idempotent by the held id (`kind + project +
 * thread + task text`): a repeat dispatch of the same task returns the persisted record instead of
 * creating a second copy, and an `ok`/`--force` dispatch releases that record exactly once (the tool
 * calls `releaseHeldTask` through `tickHeld`) rather than queueing a second task.
 */
import { resolveBoxRoot } from '../../shared/box.js'
import { heldId, holdTask, readHeld } from './held.js'
import { blocksDispatch, preflight as runPreflight } from './preflight.js'

const HELD_NOTE = reason =>
  `已挂起（provider ${reason}）：任务已持久化保存，provider 恢复后自动释放；--force 可立即放行。`

export async function providerGate({
  config = {},
  force = false,
  kind = 'worker',
  project = '',
  thread = 'main',
  payload = {},
  log = () => {},
} = {}) {
  const dataRoot = String(config.dataRoot ?? '').trim() || resolveBoxRoot({}).root
  // The repository test suite has its own seams and must never reach the real provider. A caller that
  // injects `preflight` still exercises the hold/force behaviour.
  if (config.preflight === undefined && (process.env.WCA_TEST_RUN_ID !== undefined || process.env.NODE_TEST_CONTEXT !== undefined)) {
    return { held: false }
  }
  const taskText = String(payload.task ?? payload.goal ?? '')
  const id = heldId({ kind, project, thread, task: taskText })
  const existing = (await readHeld(dataRoot, log)).tasks[id]
  const heldRecord = existing?.state === 'held' ? existing : null

  if (force) {
    // Never pre-mark the record: the tool releases it through tickHeld, which dispatches exactly once.
    if (heldRecord !== null) return { held: false, forced: true, release: heldRecord, dataRoot }
    return { held: false, forced: true, dataRoot }
  }
  const preflight = typeof config.preflight === 'function' ? config.preflight : () => runPreflight(config.preflightOptions ?? {})
  let verdict
  try {
    verdict = await preflight()
  } catch (error) {
    log(`warning: provider preflight failed (${error?.message ?? error}); dispatching without a hold`)
    return { held: false, verdict: { result: 'network' }, dataRoot }
  }
  if (heldRecord !== null) {
    if (blocksDispatch(verdict)) {
      return {
        held: true,
        id,
        fresh: false,
        reason: verdict.result,
        note: HELD_NOTE(verdict.result),
        dataRoot,
      }
    }
    // The provider recovered: release the persisted copy, never queue a second one.
    return { held: false, release: heldRecord, verdict, dataRoot }
  }
  if (!blocksDispatch(verdict)) return { held: false, verdict, dataRoot }
  const result = await holdTask({ dataRoot, kind, project, thread, payload, reason: verdict.result, cause: verdict.result, log })
  return {
    held: true,
    id: result.record.id,
    fresh: result.fresh,
    reason: verdict.result,
    note: HELD_NOTE(verdict.result),
    dataRoot,
  }
}
