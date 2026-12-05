/**
 * The subspv-side tools: one wrapper around the task queue, one around the SPV channel, and the
 * shared worker-dispatch / mailbox tools.
 *
 * These objects are deliberately dsh-independent (plain JSON Schema, no `@deepseek-ai/dsh-tools`
 * import): `src/spv/subspv-tools.js` mounts them into a live session, while the queue tests call
 * `execute` directly. `root` is the subspv queue (`<stateDir>/subspv`); `project` is the deployment
 * this host is bound to, used only by `dispatch_worker`.
 */
import { resolveBoxRoot } from '../shared/box.js'
import { boxAddTool, boxListTool, boxResolveTool } from '../shared/box-tools.js'
import { dirsOf } from '../shared/queue.js'
import { subspvMessageSpv, subspvStatus } from '../shared/subspv/messages.js'
import {
  checkPreset,
  checkTask,
  checkThread,
  ensureDeploymentStarted,
  ensureDispatchAllowed,
  submitTask,
} from '../spv/dispatch.js'
import { probe, serviceDown } from '../spv/health.js'
import { missingQueue, resolveRoot } from '../spv/paths.js'

function text(value) {
  return String(value ?? '').trim()
}

/** The project this subspv host serves: config first, then the env the launcher exported. */
function projectOf(config) {
  return text(config?.project) || text(process.env.WHEELCHAIR_SUBSPV_PROJECT)
}

/**
 * Write one task into the deployment queue the same way the SPV host does. Everything that can fail
 * happens before the write, so a returned id always means a worker will eventually see the task.
 */
async function dispatchWorker(config, { project, task, thread, preset }) {
  if (typeof config?.dispatchTask === 'function') {
    return config.dispatchTask({ project, task, thread, preset })
  }
  const targetRoot = resolveRoot(config, { project })
  const target = await ensureDeploymentStarted(targetRoot)
  if (target.entry === null) {
    const health = await probe()
    if (!health.alive) throw serviceDown(health)
  }
  const admitted = await ensureDispatchAllowed(target)
  try {
    const record = await submitTask(dirsOf(targetRoot), { project, task, thread, preset, source: 'subspv_tools' })
    return {
      id: record.id,
      thread: record.thread,
      project: record.project,
      ...(admitted.note === undefined ? {} : { note: admitted.note }),
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw missingQueue(targetRoot)
    throw error
  }
}

/**
 * Tools bound to one subspv root. `runtime_status` never exposes the SPV project's two-slot budget:
 * that belongs to `dispatch_subspv` on the SPV side; this host only knows whether its own queue is
 * busy. `dispatch_worker` is the same worker channel the SPV host has, because a subspv may hand
 * implementation to a worker and then review its PR.
 */
export function defineSubspvTools({ root, project, config } = {}) {
  const queueRoot = text(root)
  if (queueRoot === '') throw new Error('defineSubspvTools needs the subspv queue root')
  const boundProject = text(project) || projectOf(config)
  const boxTools = () => {
    const boxRoot = () => resolveBoxRoot(config).root
    return [boxListTool({ boxRoot }), boxAddTool({ boxRoot }), boxResolveTool({ boxRoot })]
  }
  return [
    {
      name: 'message_spv',
      description:
        'Leave a message for the SPV in this project\'s channel. Use kind "question" when a decision cannot be ' +
        'made locally: it expires after an hour (questionTimeoutMs) and then the subspv decides itself, so include ' +
        'your recommendation and the default you will take. Use kind "report" exactly once per wake, at the end: ' +
        'state what changed, where the PR is, and what you verified. This tool buffers the message; it does not ' +
        'wake SPV and does not wait for an answer. Do not use it for progress chatter or to dispatch work.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'body'],
        properties: {
          kind: { type: 'string', enum: ['question', 'report'] },
          body: { type: 'string', description: 'Markdown body; what you need decided, or what you delivered.' },
          taskId: { type: 'string', description: 'Required for report: the dispatch task id this report closes.' },
          questionTimeoutMs: { type: 'integer', minimum: 60000, maximum: 86400000 },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          required: ['id'],
          properties: { id: { type: 'string' }, kind: { type: 'string' } },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Buffered ${value.kind ?? 'message'} ${value.id} for the SPV; it is delivered when the SPV next reads this queue.`,
        }],
      },
      async execute(args) {
        return subspvMessageSpv(queueRoot, {
          kind: args?.kind,
          body: args?.body,
          taskId: args?.taskId,
          questionTimeoutMs: args?.questionTimeoutMs,
        })
      },
    },
    {
      name: 'runtime_status',
      description:
        'Report this subspv host\'s runtime without waiting: whether it is busy, how many tasks are queued, the ' +
        'last report time, open questions with deadlines, and SPV messages buffered for this host. It is not the ' +
        'SPV project\'s dispatch queue and not its two-slot budget (that is `dispatch_subspv` on the SPV side); it ' +
        'also does not read worker results, which arrive through the queue by themselves. Use it before deciding ' +
        'whether a question is urgent or whether a previous task is still running.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{
          type: 'text',
          text:
            `${value.host?.project ?? 'subspv'} (pid ${value.host?.pid ?? '?'}) ` +
            `${value.busy ? 'busy' : 'idle'}, queued ${value.queued ?? 0}, ` +
            `open questions ${Array.isArray(value.openQuestions) ? value.openQuestions.length : 0}, ` +
            `last report ${value.lastReportAt ?? 'never'}.`,
        }],
      },
      async execute() {
        const status = await subspvStatus(queueRoot)
        return {
          ...status,
          host: {
            project: boundProject || null,
            pid: process.pid,
            uptimeSeconds: Math.round(process.uptime()),
          },
        }
      },
    },
    {
      name: 'dispatch_worker',
      description:
        'Hand one self-contained implementation task to a background worker and return immediately. Use it for ' +
        'code changes and PR delivery when this subspv should not edit the repository itself; the worker owns ' +
        'branch, commit, tests and PR. The task is written into this project\'s deployment queue; the deployment ' +
        'that owns that queue (the SPV host) consumes the worker result, so it is not injected back into this ' +
        'subspv session. `task` must carry the outcome and how to verify it, because the worker cannot see this ' +
        'conversation. Do not use it to talk to SPV (use `message_spv`).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task'],
        properties: {
          task: { type: 'string', description: 'The instruction, with the outcome and how to verify it.' },
          thread: { type: 'string', description: 'Work thread; defaults to "main". Replies return on it.' },
          preset: { type: 'string', description: 'dsh agent preset for the worker, e.g. "cordis"; omit for the default.' },
        },
      },
      output: {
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
      async execute(args) {
        const task = checkTask(args.task)
        const thread = checkThread(args.thread)
        const preset = checkPreset(args.preset)
        const targetProject = boundProject
        if (targetProject === '' && !text(config?.queueDir) && text(process.env.SPV_QUEUE_DIR) === '') {
          throw new Error(
            'dispatch_worker needs the subspv project: start the host with WHEELCHAIR_SUBSPV_PROJECT set, ' +
              'or pass project/stateDir config',
          )
        }
        return dispatchWorker(config, { project: targetProject, task, thread, preset })
      },
    },
    ...boxTools(),
  ]
}
