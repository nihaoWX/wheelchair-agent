/**
 * The dispatch-side task contract.
 *
 * `state`, `claimedAt` and `doneAt` are deliberately absent: those are runtime fields owned by the
 * queue state machine, and letting a caller pass them in would let a task claim a slot before the
 * ledger has counted it.
 */
import { boolean, integer, object, text } from '../schema.js'

export const DEFAULT_TIMEOUT_MS = 24 * 60 * 60 * 1000
export const THREAD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export const taskSchema = object({
  id: text({ min: 1, max: 200 }),
  project: text({ min: 1, max: 200 }),
  thread: text({ min: 1, max: 64 }),
  goal: text({ min: 1, max: 20000 }),
  acceptance: text({ min: 1, max: 20000 }),
  allowMerge: boolean({ fallback: false }),
  timeoutMs: integer({ fallback: DEFAULT_TIMEOUT_MS, min: 1000, max: 7 * 24 * 60 * 60 * 1000 }),
  createdAt: text({ min: 1, max: 64 }),
  requestedBy: text({ min: 1, max: 16 }),
  preset: text({ max: 64 }),
})

/** Validate and normalise one dispatch request (a blank `preset` is omitted). */
export function parseTask(input = {}) {
  const task = taskSchema.parse(input)
  if (!THREAD_PATTERN.test(task.thread)) {
    throw new Error(`invalid thread ${JSON.stringify(task.thread)}: use 1-64 characters from A-Z a-z 0-9 . _ -`)
  }
  if (task.preset === '') delete task.preset
  return task
}
