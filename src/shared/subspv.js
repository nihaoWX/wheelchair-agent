/**
 * Public batch-2 surface for the subspv queue and protocol.
 *
 * Keep this file a thin facade: the implementation lives in `src/shared/subspv/` so the state
 * machine (`state.js`, `tasks.js`) stays separable from message I/O (`messages.js`). It is also the
 * one import for callers that should not care about the split.
 */
export { taskSchema, parseTask } from './subspv/schema.js'
export {
  TASK_STATES,
  dispatchSubspvTask,
  promoteWaitingTasks,
  markSubspvTaskDone,
  readPendingTasks,
} from './subspv/tasks.js'
export { subspvRootOf } from './subspv/state.js'
export { subspvMessageSpv, writeSpvMessage, expireQuestions, subspvStatus } from './subspv/messages.js'
