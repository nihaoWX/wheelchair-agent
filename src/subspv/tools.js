/**
 * The subspv-side tools: one wrapper around the task queue, one around the SPV channel, and the
 * shared worker-dispatch, worker-message and mailbox tools.
 *
 * These objects are deliberately dsh-independent (plain JSON Schema, no `@deepseek-ai/dsh-tools`
 * import): `src/spv/subspv-tools.js` mounts them into a live session, while the queue tests call
 * `execute` directly. `root` is the subspv queue (`<stateDir>/subspv`); `project` is the deployment
 * this host is bound to, used only by `dispatch_worker`.
 */
import { resolveBoxRoot } from '../shared/box.js'
import { boxAddTool, boxListTool, boxResolveTool } from '../shared/box-tools.js'
import { dirsOf } from '../shared/queue.js'
import { ageOf, ticketLine } from '../shared/tickets.js'
import { subspvMessageSpv, subspvStatus, subspvTicketStatus } from '../shared/subspv/messages.js'
import { waitedText } from '../shared/subspv/pending-stale.js'
import { readPendingTasks } from '../shared/subspv/tasks.js'
import { waitingHintOf, waitingSummaryOf } from '../shared/subspv/waiting.js'
import {
  checkPreset,
  checkTask,
  checkThread,
  ensureDeploymentStarted,
  ensureDispatchAllowed,
  messageWorker,
  stopTicket,
  submitTask,
} from '../spv/dispatch.js'
import { probe, serviceDown } from '../spv/health.js'
import { missingQueue, resolveRoot } from '../spv/paths.js'
import { checkThreadMerge } from '../spv/thread-guard.js'

function text(value) {
  return String(value ?? '').trim()
}

/**
 * The queue component's "how did the last round end" tail.
 *
 * `lastReportAt` (a real answer) and `lastSyntheticReportAt` (the host-written fallback close) are both
 * ISO-8601 UTC strings, so they compare lexicographically. A fallback close that is the latest one has
 * to be named: printing only `last report` makes a round that ended without an answer look answered.
 * When the real report is the latest (or there is no fallback timestamp) the text is byte-identical to
 * the previous wording.
 */
function lastRoundTail(status) {
  const real = text(status?.lastReportAt) || undefined
  const synthetic = text(status?.lastSyntheticReportAt) || undefined
  const syntheticIsLatest = synthetic !== undefined && (real === undefined || synthetic > real)
  if (!syntheticIsLatest) return `last report ${real ?? 'never'}`
  const close = `last close ${synthetic} (host fallback, no answer)`
  return real === undefined ? `no report yet, ${close}` : `last report ${real}, ${close}`
}

/** The project this subspv host serves: config first, then the env the launcher exported. */
function projectOf(config) {
  return text(config?.project) || text(process.env.WHEELCHAIR_SUBSPV_PROJECT)
}

/**
 * Write one task into the deployment queue the same way the SPV host does. Everything that can fail
 * happens before the write, so a returned id always means a worker will eventually see the task.
 */
function parentIdOf(config) {
  const id = typeof config?.currentTaskId === 'function' ? config.currentTaskId() : config?.parentId
  return text(id) || undefined
}

async function dispatchWorker(config, { project, task, thread, preset }) {
  // A worker dispatched by a subspv carries the subspv task id as its parent dispatch. The host
  // supplies it from the turn it is currently running (`subspv-watch`), not from model input.
  const parentId = parentIdOf(config)
  if (typeof config?.dispatchTask === 'function') {
    return config.dispatchTask({ project, task, thread, preset, ...(parentId === undefined ? {} : { parentId }) })
  }
  const targetRoot = resolveRoot(config, { project })
  const target = await ensureDeploymentStarted(targetRoot)
  if (target.entry === null) {
    const health = await probe()
    if (!health.alive) throw serviceDown(health)
  }
  // A new dispatch on the default "main" thread would attach to an old open ticket and the worker
  // would continue that ticket's scope. Reject before writing; explicit threads still append but
  // report the ticket they join.
  const merged = await checkThreadMerge({ target, project, thread, openTickets: config?.openTickets })
  const admitted = await ensureDispatchAllowed(target)
  try {
    const record = await submitTask(dirsOf(targetRoot), {
      project,
      task,
      thread,
      preset,
      target: 'worker',
      source: 'subspv_tools',
      ...(parentId === undefined ? {} : { parentId }),
    })
    const note = [merged, admitted.note].filter(item => item !== undefined).join('; ')
    return {
      id: record.id,
      thread: record.thread,
      project: record.project,
      ...(note === '' ? {} : { note }),
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw missingQueue(targetRoot)
    throw error
  }
}

/** One line for the tickets behind this deployment's workers; `unknown` when the store is absent. */
function ticketsDetail(status) {
  if (status.ticketsAvailable === false) return status.ticketProblem ?? 'no ticket database'
  const tickets = Array.isArray(status.tickets) ? status.tickets : []
  const count = wanted => tickets.filter(ticket => ticket.status === wanted).length
  const waiting = tickets.find(ticket => ticket.status === 'waiting-for-trigger')
  return `${count('working')} working, ` +
    `${count('waiting-for-trigger')} waiting-for-trigger` +
    (waiting === undefined ? '' : ` (${waiting.thread}, ${ageOf(waiting.since)})`) +
    `, ${count('ready-for-review')} ready-for-review, ${count('needs-person')} needs-person, ` +
    `${count('failed')} failed, ${count('queued')} queued`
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
    return [boxListTool({ boxRoot }), boxAddTool({ boxRoot, actor: boundProject === '' ? 'subspv' : `subspv:${boundProject}` }), boxResolveTool({ boxRoot })]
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
        'Report this subspv host\'s runtime without waiting, one line per component: the host process, the ' +
        'queue (queued tasks with how long each has waited, busy/idle, last report, and a hint when one is ' +
        'past its fuse), the tickets on this deployment when its database is ' +
        'readable (which are working, waiting for a trigger, ready for review, needing a person, failed or queued), open questions, and SPV ' +
        'messages buffered for this host. Each line is ready/paused/down/unknown plus one reason, not a full ' +
        'health tree. Pass `json` for the complete structured report, including every task and ticket. It is ' +
        'not the SPV project\'s dispatch queue and not its two-slot budget (that is `dispatch_subspv` on the ' +
        'SPV side); it also does not read worker results, which arrive through the queue by themselves. Use ' +
        'it before deciding whether a question is urgent, whether a previous task is still running, or why ' +
        'a ticket looks stuck.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          json: { type: 'boolean', description: 'Return the full structured status instead of one line per component.' },
          tickets: { type: 'boolean', description: 'List each ticket with its status and report state, instead of only the waiting-for-trigger summary.' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          if (args?.json === true) return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
          const lines = []
          for (const component of value.components ?? []) {
            lines.push(
              `${component.name}: ${component.state}` +
                (component.detail === undefined ? '' : ` (${component.detail})`),
            )
          }
          // One line per queued task, capped like the ticket list; the over-threshold ones are marked so
          // the hint above can be traced to the task that caused it.
          const ages = Array.isArray(value.waiting?.ages) ? value.waiting.ages : []
          for (const age of ages.slice(0, 5)) {
            const waited = age.waitedMs === null || age.waitedMs === undefined ? 'age unknown' : waitedText(age.waitedMs)
            lines.push(`  task ${age.id} queued ${waited}${age.waitingTooLong === true ? ' (over threshold)' : ''}`)
          }
          if (ages.length > 5) lines.push(`  … and ${ages.length - 5} more queued`)
          if (args?.tickets === true) {
            for (const ticket of (value.tickets ?? []).slice(0, 10)) lines.push(`  ${ticketLine(ticket)}`)
          } else {
            for (const ticket of (value.tickets ?? []).filter(item => item.status === 'waiting-for-trigger').slice(0, 3)) {
              lines.push(`  waiting-for-trigger: ${ticket.thread} (${ageOf(ticket.since)})`)
            }
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args = {}) {
        const host = {
          project: boundProject || null,
          pid: process.pid,
          uptimeSeconds: Math.round(process.uptime()),
        }
        try {
          const [status, ticketStatus, pendingTasks] = await Promise.all([
            subspvStatus(queueRoot),
            subspvTicketStatus(queueRoot),
            // The wait ages need the task files, not just the count: `subspvStatus` deliberately keeps its
            // public shape, so this reads the same queue once more.
            readPendingTasks(queueRoot),
          ])
          // One helper, identical thresholds to the wca-box anomaly and to `queue_wca_status`: the two
          // tools must never disagree about how long a task has waited.
          const waiting = waitingSummaryOf(pendingTasks)
          const waitingHint = waitingHintOf(waiting)
          const openQuestions = Array.isArray(status.openQuestions) ? status.openQuestions : []
          const inbox = Array.isArray(status.inbox) ? status.inbox : []
          const now = Date.now()
          const overdue = openQuestions.filter(question => {
            const deadline = Date.parse(String(question.deadlineAt ?? ''))
            return Number.isFinite(deadline) && deadline < now
          }).length
          const components = [
            {
              name: 'host',
              state: 'ready',
              detail: `pid ${host.pid}, up ${Math.max(0, Math.round(host.uptimeSeconds / 60))}m`,
            },
            {
              name: 'queue',
              state: waitingHint === null ? 'ready' : 'paused',
              detail:
                `${status.queued ?? 0} queued` +
                (waiting.queued === 0 || waiting.oldestText === null ? '' : `, oldest ${waiting.oldestText}`) +
                `, ${status.busy === true ? 'busy' : 'idle'}, ${lastRoundTail(status)}` +
                (waitingHint === null ? '' : `, ${waitingHint}`),
            },
            {
              // Tickets, not queue files: the reason a deployment can look "idle" while a ticket is
              // actually waiting for the SPV to merge or answer.
              name: 'tickets',
              state: ticketStatus.ticketsAvailable === false ? 'unknown' : 'ready',
              detail: ticketsDetail(ticketStatus),
            },
            {
              name: 'questions',
              state: overdue > 0 ? 'paused' : 'ready',
              detail: overdue > 0
                ? `${openQuestions.length} open, ${overdue} past the deadline`
                : `${openQuestions.length} open`,
            },
            {
              name: 'inbox',
              state: 'ready',
              detail: `${inbox.length} buffered`,
            },
          ]
          return { ...status, ...ticketStatus, host, components, waiting }
        } catch (error) {
          const reason = error?.message ?? String(error)
          return {
            host,
            components: [
              { name: 'host', state: 'ready', detail: `pid ${host.pid}` },
              { name: 'queue', state: 'down', detail: reason },
              { name: 'questions', state: 'down', detail: `unavailable: ${reason}` },
              { name: 'inbox', state: 'down', detail: `unavailable: ${reason}` },
            ],
          }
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
        'conversation. New work must pass its own project-local thread: the default "main" thread is refused ' +
        'when an open ticket already carries it, because the task would silently continue that ticket\'s old ' +
        'scope. Do not use it to talk to SPV (use `message_spv`).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task'],
        properties: {
          task: { type: 'string', description: 'The instruction, with the outcome and how to verify it.' },
          thread: { type: 'string', description: 'Project-local work thread. Pass your own name for new work; the default "main" is refused when an open ticket already carries it, since the task would continue that ticket\'s old scope. Replies return on it.' },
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
            note: { type: 'string', description: 'Set when this dispatch joined an existing open ticket or had to add the sender to the deployment policy.' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Dispatched ${value.id} on thread "${value.thread}" for project ${value.project}. ` +
            (value.note === undefined ? '' : `Note: ${value.note}. `) +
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
    messageWorker(config, { project: boundProject, source: 'subspv_tools' }),
    stopTicket(config, { project: boundProject }),
    ...boxTools(),
  ]
}
