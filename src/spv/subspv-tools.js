/**
 * `/subspv-tools` — the subspv host's tools, mounted in the SUBSPV process.
 *
 * Batch 2 shipped them as plain objects (`src/subspv/tools.js`) so the queue tests could call them
 * without a dsh context. Without a plugin row they exist only in that library: the first real
 * end-to-end run proved it — the subspv session woke, did the work, and then spent its turns
 * searching the filesystem for `message_spv` because the tool was never in its tool table.
 *
 * The queue root is the same directory `subspv-consumer` reads: `<stateDir>/subspv`. Both values come
 * from the process environment the host was started with (`wheelchair-agent subspv start` exports
 * them), so one profile serves every project. The project is needed by `dispatch_worker`: it selects
 * the deployment queue the worker is dispatched into.
 *
 * These are tools, not commands: the model decides when to report or ask, exactly like the SPV host's
 * tools. The mailbox is resolved inside the host, which is why the queue root alone is not enough.
 */
import { join } from 'node:path'

import { defineSubspvTools } from '../subspv/tools.js'
import { messageTargetsFor } from './targets.js'
import { startStopCommandDeliverer } from './ticket-command.js'

/**
 * dsh's tool registry requires an `output` descriptor with a `render` function on every tool
 * (`tool "x" must declare output { schema, render }`). Batch 2's objects predate that rule, so the
 * plugin adds the descriptors here instead of teaching the pure library about dsh's presentation
 * model. Tools that already carry their own descriptor (the shared mailbox factories) keep it.
 */
function withOutput(tool) {
  if (tool.output !== undefined) return tool
  const output = OUTPUTS[tool.name]
  if (output === undefined) throw new Error(`subspv-tools has no output descriptor for ${tool.name}`)
  return { ...tool, output }
}

/** One text line per tool: the model reads it, dsh shows it in the tool result. */
const OUTPUTS = {
  message_spv: {
    schema: {
      type: 'object',
      additionalProperties: true,
      required: ['id', 'kind', 'at', 'thread', 'body'],
      properties: {
        id: { type: 'string' },
        kind: { type: 'string' },
        at: { type: 'string' },
        thread: { type: 'string' },
        body: { type: 'string' },
        taskId: { type: 'string' },
        deadlineAt: { type: 'string' },
        released: { type: 'boolean' },
      },
    },
    render: (_args, value) => [{
      type: 'text',
      text: value?.kind === 'report'
        ? `Report ${value.id} sent for task ${value.taskId}; the dispatch is closed.`
        : `Question ${value.id} sent; the answer deadline is ${value.deadlineAt}. Keep working and decide yourself if it expires.`,
    }],
  },
  runtime_status: {
    schema: {
      type: 'object',
      additionalProperties: true,
      required: ['queued', 'busy'],
      properties: {
        queued: { type: 'number' },
        busy: { type: 'boolean' },
        lastReportAt: { type: 'string' },
        lastSyntheticReportAt: { type: 'string' },
      },
    },
    render: (_args, value) => [{
      type: 'text',
      text: `queued ${value?.queued ?? 0}, ${value?.busy === true ? 'busy' : 'idle'}` +
        (value?.lastReportAt ? `, last report ${value.lastReportAt}` : '') +
        (value?.host?.pid ? ` (pid ${value.host.pid})` : ''),
    }],
  },
  dispatch_worker: {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'thread', 'project'],
      properties: {
        id: { type: 'string' },
        thread: { type: 'string' },
        project: { type: 'string' },
        note: { type: 'string' },
      },
    },
    render: (_args, value) => [{
      type: 'text',
      text: `Dispatched ${value.id} on thread "${value.thread}" for project ${value.project}. ` +
        'The worker result goes to the deployment queue owner, not back into this session; do not wait for it.',
    }],
  },
}

/** Plugin name used by the profile's plugin row. */
export const name = 'subspv-tools'
/** The tool registry plus the watch service that exposes the currently running task id. */
export const inject = ['tools', 'subspvWatch']

/**
 * Where this host's subspv queue lives: `<stateDir>/subspv`, the batch-2 layout that
 * `dispatch_subspv` writes and `subspv-consumer` polls.
 */
export function queueRootOf({ stateDir = '' } = {}) {
  const dir = String(stateDir ?? '').trim()
  if (dir === '') throw new Error('subspv-tools needs the subspv state dir (`stateDir` or WHEELCHAIR_SUBSPV_STATE_DIR)')
  return join(dir, 'subspv')
}

/** Mount the tools; every failure here means the host cannot report, so fail loudly at startup. */
export function apply(ctx, config = {}) {
  const stateDir = String(config.stateDir ?? process.env.WHEELCHAIR_SUBSPV_STATE_DIR ?? '').trim()
  if (stateDir === '') {
    throw new Error('subspv-tools needs stateDir: set WHEELCHAIR_SUBSPV_STATE_DIR or the `stateDir` config')
  }
  const root = queueRootOf({ stateDir })
  const project = String(config.project ?? process.env.WHEELCHAIR_SUBSPV_PROJECT ?? '').trim()
  // `dispatch_worker` stamps the worker's parent_id with the subspv task currently being run. That id
  // lives in the host session (`subspv-watch`), not in model input, so read it from the service.
  const currentTaskId = () => {
    const watch = ctx?.subspvWatch
    return typeof watch?.currentTaskId === 'function' ? watch.currentTaskId() : ''
  }
  const toolConfig = { ...config, currentTaskId }
  const tools = defineSubspvTools({ root, project, config: toolConfig }).map(withOutput)
  for (const tool of tools) ctx.tools.register(tool)
  // A stop_ticket called with the id dispatch_worker just returned is held until the orchestrator
  // creates the ticket; this host's deliverer forwards it to the one deployment this subspv serves.
  // `ctx.effect` is a cordis Context method like in `spv-tools`/`subspv-consumer`, so the timer is
  // owned by this plugin fiber and cleared on stop; without the effect a held command would just
  // expire after its TTL while the tool has already promised it would be delivered. `project` is
  // passed even when empty: messageTargetsFor then reports the missing project instead of falling
  // back to every registered deployment (the same scope `stop_ticket` itself uses).
  const startDeliverer = () =>
    startStopCommandDeliverer({
      resolveTargets: () => messageTargetsFor(toolConfig, { project }),
      openTickets: config.openTickets,
      ttlMs: config.stopDeferTtlMs,
      intervalMs: config.stopDeliverIntervalMs,
      timers: config.stopDeliverTimers,
      now: config.now,
      logger: ctx.logger,
    })
  if (typeof ctx.effect === 'function') ctx.effect(startDeliverer, 'subspv stop-command deliverer')
  else startDeliverer()
  return { root, tools: tools.map(tool => tool.name) }
}
