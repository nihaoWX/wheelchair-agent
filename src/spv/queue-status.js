/**
 * `queue_wca_status`: the queue counts plus the ticket status behind them.
 *
 * This tool is deliberately separate from the dispatch tools: its report is read-only, its per-deployment
 * ticket view reads `orchestrator.sqlite` through `src/shared/tickets.js`, and its unread cursor is a
 * watermark file rather than a queue mutation. Keeping it out of `src/spv/tools.js` also keeps that
 * module inside the repository's line budget.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { listDeployments, missingDeploymentError } from '../shared/deployments.js'
import { KIND_ANOMALY, resolveBoxRoot, stats } from '../shared/box.js'
import { dirsOf } from '../shared/queue.js'
import { ageOf, DAY_MS, readTicketStatus, ticketLine } from '../shared/tickets.js'
import { readPendingTasks } from '../shared/subspv/tasks.js'
import { waitedText } from '../shared/subspv/pending-stale.js'
import { waitingHintOf, waitingSummaryOf } from '../shared/subspv/waiting.js'
import { checkProject, checkThread } from './dispatch.js'
import { deploymentState } from './health.js'
import { ownDeployment, ownSpvProject } from './ownership.js'
import { RESULT_KINDS, archiveNonDeliverable, pendingTasks, unreadMessages } from './outbox.js'
import { resolveRoot, resolveRoots } from './paths.js'

/** 未读超过这么久就值得在摘要里提一句。 */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000
/** 默认摘要的硬上限（行 / 字节）：摘要不是全量报告，超了就用一行指路。 */
const DEFAULT_MAX_LINES = 15
const DEFAULT_MAX_BYTES = 1536
/** 不带 `limit` 时任何模式都不得超过这么多行。 */
const HARD_MAX_LINES = 40
/** `--unread` 默认列这么多条；只有显式传 `--limit` 才放宽。 */
const EXPANDED_UNREAD = 10
/** 默认摘要最多列这么多条未解决 anomaly。 */
const SHOW_ANOMALIES = 5

/** 只保留会被注入的结果消息；`acknowledgement` 在归档前也不该算未读。 */
function isActionable(message) {
  return RESULT_KINDS.has(String(message.kind))
}

/**
 * 一份部署里还没被注入器消费的结果：主 outbox 加上同一 stateDir 下的 subspv outbox。
 *
 * 两个 outbox 都可能压着结果；只报主队列会让「subspv 汇报永远送不到」看起来像 0 未读。这个数字不受
 * `--thread/--kind/--since` 过滤影响：它就是磁盘上还躺着、注入器还没搬走的条数。
 */
/**
 * The subspv queue of one deployment, read for the per-task wait ages.
 *
 * The subspv queue root is derived exactly like `undeliveredCount`'s second outbox: `queue.root` is
 * `<stateDir>/spv`, so its parent plus `subspv` is the queue `dispatch_subspv` writes and the consumer
 * polls. A read error is `null` (unknown), never an empty queue: "no tasks" and "cannot see the tasks"
 * must not print the same line. Ages and thresholds come from `waiting.js`, the same helper
 * `runtime_status` uses.
 */
async function subspvWaitingOf(queueRoot, { now = Date.now() } = {}) {
  try {
    const tasks = await readPendingTasks(join(dirname(queueRoot), 'subspv'), { logger: { warn: () => {} } })
    return waitingSummaryOf(tasks, { now })
  } catch {
    return null
  }
}

async function undeliveredCount(root) {
  // One broken outbox must not fail the whole status line: same contract as runningOf(). The count is a disk
  // snapshot of deliverable results. A restarted injector archives its baseline into `outbox/read/superseded/`, so
  // results it will never replay do not stay here; a file stranded by a session that never ran the injector again
  // can still show up until it does (or until `wheelchair-agent outbox prune --apply`).
  const counts = await Promise.all([root, join(dirname(root), 'subspv')].map(async queueRoot =>
    (await unreadMessages(dirsOf(queueRoot)).catch(() => [])).filter(isActionable).length))
  return counts.reduce((sum, count) => sum + count, 0)
}

/** `--since`：ISO 时间或 `2h` / `30m` / `1d` 这类相对时间，返回毫秒时间戳。 */
function sinceOf(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return undefined
  const relative = /^(\d+)\s*([hdm])$/.exec(raw)
  if (relative !== null) {
    const unit = { h: 3_600_000, d: 86_400_000, m: 60_000 }[relative[2]]
    return Date.now() - Number(relative[1]) * unit
  }
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) throw new Error(`--since needs an ISO timestamp or a span like 2h/1d, got ${JSON.stringify(raw)}`)
  return parsed
}

/** 一条消息的时间；坏值当作最旧，仍然参与 `since` 过滤。 */
function messageAt(message) {
  const parsed = Date.parse(String(message.at ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}

/** 默认摘要超出行/字节上限时截断，并留一行说明怎么展开。 */
function fitOutput(lines, { maxLines, maxBytes, more = '… output truncated' }) {
  const suffixOf = omitted => (typeof more === 'function' ? more(omitted) : more)
  let kept = [...lines]
  let omitted = 0
  if (kept.length > maxLines) {
    const room = Math.max(1, maxLines - 1)
    omitted = kept.length - room
    kept = kept.slice(0, room)
  }
  const sizeOf = () =>
    Buffer.byteLength(kept.join('\n')) +
    (omitted > 0 ? Buffer.byteLength(suffixOf(omitted)) + 1 : 0)
  while (kept.length > 0 && sizeOf() > maxBytes) {
    kept.pop()
    omitted += 1
  }
  if (omitted > 0) kept.push(suffixOf(omitted))
  return kept
}

/**
 * The unread acknowledgement cursor for one queue: `<queue>/ack.json`. It is a watermark, not a
 * delete: old results stay on disk for the injector, and a later status read simply stops listing
 * them. That keeps batch acknowledgement from destroying the only copy of a result.
 */
const ACK_FILE = 'ack.json'

async function readAckWatermark(root) {
  try {
    const parsed = JSON.parse(await readFile(join(root, ACK_FILE), 'utf8'))
    const at = Date.parse(String(parsed?.acknowledgedAt ?? ''))
    return Number.isFinite(at) ? at : undefined
  } catch {
    // No cursor yet (or a corrupt one): every result is still unread.
    return undefined
  }
}

async function writeAckWatermark(root, at) {
  await mkdir(root, { recursive: true })
  await writeFile(
    join(root, ACK_FILE),
    `${JSON.stringify({ acknowledgedAt: new Date(at).toISOString() }, null, 2)}\n`,
  )
}

/** How far back `ack` reaches: a span like 24h/7d or an ISO timestamp; one day by default. */
function ackCutoffOf(value, now = Date.now()) {
  const raw = String(value ?? '').trim()
  if (raw === '') return now - DAY_MS
  const relative = /^(\d+)\s*([hdm])$/.exec(raw)
  if (relative !== null) {
    const unit = { h: 3_600_000, d: 86_400_000, m: 60_000 }[relative[2]]
    return now - Number(relative[1]) * unit
  }
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) {
    throw new Error(`--older-than needs an ISO timestamp or a span like 24h/7d, got ${JSON.stringify(raw)}`)
  }
  return parsed
}

/** 读一条队列并整理成 status 的形状：pending 任务条目 + 未读结果条目。 */
async function readQueueReport(dirs, thread, { kind, since, acknowledgedBefore } = {}) {
  const tasks = await pendingTasks(dirs)
  const messages = await unreadMessages(dirs, thread)
  const now = Date.now()
  return {
    pending: tasks
      .filter(task => thread === undefined || task.thread === thread)
      .map(task => ({
        id: task.id,
        thread: task.thread,
        project: task.project,
        at: task.at,
        preview: preview(task.text, 120),
      })),
    unread: messages
      .filter(message => (kind === undefined ? isActionable(message) : String(message.kind) === kind))
      .filter(message => since === undefined || messageAt(message) >= since)
      // Acknowledged means "the cursor is past it", not "the file is gone": the injector still sees
      // the result, while status stops calling it unread.
      .filter(message => acknowledgedBefore === undefined || messageAt(message) > acknowledgedBefore)
      // Oldest first, so the stalest result is the first one a person sees and the one a batch ack hits.
      .sort((left, right) => messageAt(left) - messageAt(right))
      .map(message => ({
        id: String(message.id ?? ''),
        thread: String(message.thread ?? message.address?.thread ?? 'main'),
        kind: String(message.kind ?? 'unknown'),
        at: String(message.at ?? ''),
        age: ageOf(message.at, now),
        stale: now - messageAt(message) > STALE_AFTER_MS,
        preview: preview(message.text, 120),
      })),
  }
}

function preview(text, limit) {
  const flat = String(text ?? '').trim().replace(/\s+/g, ' ')
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

export function queueStatusTool({ config }) {
  return {
    name: 'queue_wca_status',
    description:
      'Summarize the dispatch queue and the tickets behind it without waiting. The default is one line per ' +
      'deployment: tasks waiting, actionable unread results, how many results are still undelivered (deliverable ' +
      'results in the worker outbox + subspv outbox; results the injector never replays are archived instead), and how many tickets are working, waiting for a trigger, ready for review, needing a person, failed or queued ' +
      '(read-only from the deployment\'s orchestrator.sqlite; "unknown" when that database is missing), plus at ' +
      'most three lines that need attention (a ticket waiting for a trigger, stale unread, unresolved worker ' +
      'failures, paused/down deployments). It never injects results and acknowledgements are not results: they ' +
      'are never listed, though the first scan reports how many it archived on the deployment line. This is the ' +
      'queue, not the mailbox: use `wca_box_list` for decisions and anomalies. Pass `unread` to list unread ' +
      'results (default 10, `limit` to show more), `tickets` for per-ticket status (default 10), `includeEnded` ' +
      'to add tickets that ended in the last 24h, `ack` with `olderThan` (default 24h) to move the unread cursor ' +
      'past old results without deleting them, `kind` to filter one message kind, `since` for an ISO timestamp ' +
      'or a span like 2h/1d, `thread` for one thread, `project` for one deployment, or `json` for the full ' +
      'structured report. The default is capped at 15 lines/1.5 KB; without `limit` no report exceeds 40 lines.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: {
          type: 'string',
          description: "Only this project's deployment (\"tools/<name>\" or \"research/<name>\"); omit to report every registered deployment.",
        },
        thread: {
          type: 'string',
          description: 'Only this thread; omit to report every thread.',
        },
        unread: {
          type: 'boolean',
          description: 'List unread actionable results (default 10) instead of only the per-deployment summary.',
        },
        tickets: {
          type: 'boolean',
          description: 'List per-ticket status (default 10, `limit` to show more) instead of only the counts on each deployment line.',
        },
        includeEnded: {
          type: 'boolean',
          description: 'Include tickets ended in the last 24h in the ticket view (default: ended tickets are omitted).',
        },
        ack: {
          type: 'boolean',
          description: 'Move the unread cursor past results older than `olderThan` (default 24h); files are kept, only the status view stops listing them.',
        },
        olderThan: {
          type: 'string',
          description: 'With `ack`: a span such as 24h, 7d or an ISO timestamp; defaults to 24h.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum unread results or tickets to list; also lifts the 40-line cap for that explicit request.',
        },
        kind: {
          type: 'string',
          description: 'Only unread messages of this kind, e.g. "reply", "notice"; acknowledgement is never included by default.',
        },
        since: {
          type: 'string',
          description: 'Only unread messages at or after this time: an ISO timestamp or a span such as 2h, 30m, 1d.',
        },
        json: {
          type: 'boolean',
          description: 'Return the full structured report (all actionable unread and pending entries) instead of the summary.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['pending', 'unread', 'deployments', 'archived', 'attention', 'tickets'],
        properties: {
          pending: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'thread', 'project', 'preview'],
              properties: {
                id: { type: 'string' },
                thread: { type: 'string' },
                project: { type: 'string' },
                at: { type: 'string' },
                preview: { type: 'string' },
              },
            },
          },
          unread: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'thread', 'kind', 'age', 'stale', 'preview'],
              properties: {
                id: { type: 'string' },
                thread: { type: 'string' },
                kind: { type: 'string' },
                at: { type: 'string' },
                age: { type: 'string' },
                stale: { type: 'boolean' },
                preview: { type: 'string' },
              },
            },
          },
          deployments: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['project', 'queueDir', 'pending', 'unread', 'undelivered', 'working', 'waitingForTrigger', 'readyForReview', 'needsPerson', 'failed', 'queued'],
              properties: {
                // dsh 的 schema 子集只接受单个 type 字符串（type 数组会让整个 preset mount 失败），
                // 可空字段必须写成 oneOf。
                project: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                queueDir: { type: 'string' },
                pending: { type: 'integer' },
                unread: { type: 'integer' },
                // 主 outbox + subspv outbox 里还没被注入器消费的结果条数。
                undelivered: { type: 'integer' },
                // null 表示这份部署的工单库读不到：必须显示 unknown，而不是编一个 0。
                working: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                waitingForTrigger: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                readyForReview: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                needsPerson: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                failed: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                queued: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                ticketProblem: { type: 'string' },
                archived: { type: 'integer' },
                // The subspv queue's wait ages; null when that queue cannot be read (unknown, not empty).
                subspv: {
                  oneOf: [
                    { type: 'null' },
                    {
                      type: 'object',
                      additionalProperties: false,
                      required: ['queued', 'oldestMs', 'oldestText', 'overThreshold', 'waitingTooLong', 'ages'],
                      properties: {
                        queued: { type: 'integer' },
                        oldestId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                        oldestMs: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                        oldestText: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                        overThreshold: { type: 'array', items: { type: 'string' } },
                        waitingTooLong: { type: 'integer' },
                        overThresholdMs: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                        ages: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            required: ['id', 'project', 'state', 'waitedMs', 'thresholdMs', 'waitingTooLong'],
                            properties: {
                              id: { type: 'string' },
                              project: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                              state: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                              createdAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                              waitedMs: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                              thresholdMs: { type: 'integer' },
                              waitingTooLong: { type: 'boolean' },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          archived: { type: 'integer' },
          attention: { type: 'array', items: { type: 'string' } },
          tickets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'project', 'thread', 'status', 'assignmentState', 'reportState', 'since'],
              properties: {
                id: { type: 'string' },
                project: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                thread: { type: 'string' },
                status: { type: 'string' },
                assignmentState: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                reportState: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                since: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              },
            },
          },
          acknowledged: { type: 'integer' },
          acknowledgedAt: { type: 'string' },
          problem: { type: 'string' },
          spvProject: {
            description: 'the spv project this session is, when it is one; its subspv projects are the deployments',
            type: 'object',
            additionalProperties: false,
            required: ['root', 'workers'],
            properties: {
              root: { type: 'string' },
              workers: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
      render: (args, value) => {
        if (args.json === true) return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        const lines = []
        if (value.acknowledged !== undefined) {
          lines.push(
            `acknowledged: ${value.acknowledged} result(s) older than ${args.olderThan ?? '24h'} ` +
              '(cursor moved; files kept)',
          )
        }
        if (value.spvProject !== undefined) {
          const count = value.spvProject.workers.length
          lines.push(`scope: spv project ${value.spvProject.root} (${count} subspv project${count === 1 ? '' : 's'})`)
        }
        if (value.problem !== undefined) lines.push(`problem: ${value.problem}`)
        for (const line of value.attention.slice(0, 3)) lines.push(line)
        for (const group of value.deployments) {
          const name = group.project === null ? 'this instance' : group.project
          const archived = group.archived > 0
            ? `; archived ${group.archived} non-deliverable message(s)`
            : ''
          const working = group.working === null
            ? `working unknown${group.ticketProblem === undefined ? '' : ` (${group.ticketProblem})`}`
            : `${group.working} working (${group.waitingForTrigger} waiting-for-trigger, ` +
              `${group.readyForReview} ready-for-review, ${group.needsPerson} needs-person, ` +
              `${group.failed} failed, ${group.queued} queued)`
          // A stuck subspv queue is invisible in every other count: its tasks are not source messages,
          // so without this line "0 waiting" can hide a task nobody has consumed for hours.
          const subspv = group.subspv === null || group.subspv === undefined
            ? '; subspv queue unreadable'
            : group.subspv.queued === 0
              ? ''
              : `; ${group.subspv.queued} subspv waiting` +
                (group.subspv.oldestText === null ? '' : `, oldest ${group.subspv.oldestText}`)
          lines.push(
            `${name} (${group.queueDir}): ${group.pending} waiting, ${group.unread} unread actionable, ` +
              `${group.undelivered} undelivered, ${working}${archived}${subspv}`,
          )
        }
        if (value.deployments.length === 0) {
          lines.push(
            value.spvProject === undefined
              ? 'no deployments: none'
              : `no subspv projects yet: bind one with "wheelchair-agent spv-project add ${value.spvProject.root} --worker <project>"`,
          )
        }
        const wantsTickets = args.tickets === true || args.includeEnded === true
        const wantsUnread =
          args.unread === true ||
          args.thread !== undefined ||
          args.kind !== undefined ||
          args.since !== undefined ||
          (args.limit !== undefined && !wantsTickets)
        const expanded = wantsTickets || wantsUnread
        const limit = Math.min(1000, Math.max(1, args.limit ?? EXPANDED_UNREAD))
        if (wantsUnread) {
          for (const item of value.unread.slice(0, limit)) {
            lines.push(
              `  ${item.id} [${item.kind}] ${item.thread}: ${item.preview} ` +
                `(${item.age}${item.stale === true ? ', stale' : ''})`,
            )
          }
          if (value.unread.length > limit) lines.push(`  … and ${value.unread.length - limit} more (raise --limit)`)
        }
        if (wantsTickets) {
          for (const item of value.tickets.slice(0, limit)) {
            lines.push(`  ${ticketLine(item)}`)
          }
          if (value.tickets.length > limit) lines.push(`  … and ${value.tickets.length - limit} more (raise --limit)`)
        }
        // 默认摘要 15 行；展开模式不带 limit 也最多 40 行；显式 limit 才放宽到 40+。
        const maxLines = args.limit !== undefined
          ? Math.max(HARD_MAX_LINES, Math.min(1000, args.limit + 10))
          : expanded ? HARD_MAX_LINES : DEFAULT_MAX_LINES
        return [{
          type: 'text',
          text: fitOutput(lines, {
            maxLines,
            // 默认摘要守住 1.5 KB；显式展开时只受行数上限约束，`--limit` 要多少给多少。
            maxBytes: expanded ? Number.POSITIVE_INFINITY : DEFAULT_MAX_BYTES,
            more: omitted => `… ${omitted} more; use --thread/--kind/--since/--json`,
          }).join('\n'),
        }]
      },
    },
    async execute(args, exec) {
      const thread = args.thread === undefined ? undefined : checkThread(args.thread)
      const project = args.project === undefined ? undefined : checkProject(args.project)
      const since = sinceOf(args.since)
      const ack = args.ack === true
      const cutoff = ack ? ackCutoffOf(args.olderThan) : undefined
      let acknowledged = 0
      const registry = listDeployments()
      if (project !== undefined && !registry.exists) {
        throw missingDeploymentError(project, registry.file, false)
      }
      // 会话身份优先是 spv 项目：它的 subspv 项目就是绑定的部署，因此列的是它们的队列。只有不认领
      // spv 项目身份时，才回退到旧的一条部署身份。
      const spv = ownSpvProject()
      const own = spv.root === null ? ownDeployment() : null
      let queues
      try {
        if (project !== undefined) {
          queues = [{ project, root: resolveRoot(config, { project }) }]
        } else if (spv.root !== null) {
          queues = spv.deployments.map(entry => ({ project: entry.project, root: entry.queueDir }))
        } else {
          queues = resolveRoots(config)
        }
      } catch (error) {
        // 注册表是唯一来源：没有它（或本进程无法识别自己）时把原因当 problem 报出来，不退回旧队列。
        if (project !== undefined) throw error
        return {
          pending: [],
          unread: [],
          deployments: [],
          archived: 0,
          attention: [],
          tickets: [],
          ...(ack ? { acknowledged: 0 } : {}),
          problem: own.entry === null
            ? `${error.message} (instance: ${own.reason})`
            : error.message,
        }
      }
      const pending = []
      const unread = []
      const deployments = []
      const ticketsById = new Map()
      const archivedByProject = new Map()
      let archived = 0
      let ackWritten = false
      const stateOf = config.deploymentState ?? deploymentState
      const probes = new Map()
      for (const queue of queues) {
        const entry = registry.deployments?.find(item => item.project === queue.project)
        if (Number.isInteger(entry?.port)) {
          probes.set(
            queue.project,
            Promise.resolve()
              .then(() => stateOf(`http://127.0.0.1:${entry.port}`))
              .catch(error => ({ alive: false, reason: error?.message ?? String(error) })),
          )
        }
      }
      for (const queue of queues) {
        const queueDirs = dirsOf(queue.root)
        let report
        let archivedHere = 0
        try {
          archivedHere = await archiveNonDeliverable(queueDirs)
          archived += archivedHere
          if (archivedHere > 0) archivedByProject.set(queue.project, archivedHere)
        } catch (error) {
          // 归档失败只影响未读数，不能挡住状态报告；注入器会在下一轮继续尝试并记录警告。
          if (error.code !== 'ENOENT' && config.logger?.warn !== undefined) {
            config.logger.warn(`[spv] could not archive the outbox at ${queue.root}: ${error?.message ?? error}`)
          }
        }
        // The acknowledgement cursor is read even without `ack`: an earlier batch must keep old
        // results out of the unread list without touching the files the injector still consumes.
        const acknowledgedBefore = await readAckWatermark(queue.root)
        let watermark = acknowledgedBefore
        if (ack) {
          try {
            const messages = await unreadMessages(queueDirs, thread)
            const fresh = messages
              .filter(message => (args.kind === undefined ? isActionable(message) : String(message.kind) === args.kind))
              .filter(message => messageAt(message) > (acknowledgedBefore ?? Number.NEGATIVE_INFINITY))
              .filter(message => messageAt(message) <= cutoff)
            acknowledged += fresh.length
            const next = Math.max(acknowledgedBefore ?? Number.NEGATIVE_INFINITY, cutoff)
            if (fresh.length > 0) {
              await writeAckWatermark(queue.root, next)
              watermark = next
              ackWritten = true
            }
          } catch (error) {
            // A queue that was never created has nothing to acknowledge.
            if (error.code !== 'ENOENT') throw error
          }
        }
        try {
          report = await readQueueReport(queueDirs, thread, {
            kind: args.kind,
            since,
            acknowledgedBefore: Number.isFinite(watermark) ? watermark : undefined,
          })
        } catch (error) {
          // 一份部署的队列还没建好（服务没启动）不该让整个 status 失败：它报 0，别的部署照常。
          if (error.code !== 'ENOENT') throw error
          report = { pending: [], unread: [] }
        }
        const entry = registry.deployments?.find(item => item.project === queue.project)
        const stateDir = typeof entry?.stateDir === 'string' ? entry.stateDir : dirname(queue.root)
        const ticketStatus = await readTicketStatus(stateDir, { includeEnded: args.includeEnded === true })
        for (const ticket of ticketStatus.tickets) {
          ticketsById.set(ticket.id, { ...ticket, project: queue.project })
        }
        pending.push(...report.pending)
        unread.push(...report.unread)
        deployments.push({
          project: queue.project,
          queueDir: queue.root,
          pending: report.pending.length,
          unread: report.unread.length,
          // 不受 --thread/--kind/--since 影响：磁盘上还没被注入器搬走的结果总数（含 subspv outbox）。
          undelivered: await undeliveredCount(queue.root),
          // Wait ages of the subspv queue this deployment's host consumes (`null` = unreadable).
          subspv: await subspvWaitingOf(queue.root),
          // 从工单派生，不再数 subspv ledger；读不到工单库就是 null（unknown），绝不伪造 0。
          working: ticketStatus.available ? ticketStatus.counts.working : null,
          waitingForTrigger: ticketStatus.available ? ticketStatus.counts.waitingForTrigger : null,
          readyForReview: ticketStatus.available ? ticketStatus.counts.readyForReview : null,
          needsPerson: ticketStatus.available ? ticketStatus.counts.needsPerson : null,
          failed: ticketStatus.available ? ticketStatus.counts.failed : null,
          queued: ticketStatus.available ? ticketStatus.counts.queued : null,
          ...(ticketStatus.available ? {} : { ticketProblem: ticketStatus.reason }),
          archived: archivedByProject.get(queue.project) ?? 0,
        })
      }
      // Across deployments the same ticket must appear once; the deployment line still carries its
      // own counts. Waiting/blocked/failed first, then oldest first, matching tickets.js.
      const ticketPriority = status =>
        ({ 'needs-person': 0, 'waiting-for-trigger': 1, 'ready-for-review': 2, failed: 3, working: 4, queued: 5, idle: 6, ended: 7 })[status] ?? 99
      const tickets = [...ticketsById.values()].sort((left, right) =>
        ticketPriority(left.status) - ticketPriority(right.status) ||
        String(left.since ?? '').localeCompare(String(right.since ?? '')) ||
        left.id.localeCompare(right.id))
      unread.sort((left, right) => messageAt(left) - messageAt(right))
      const attention = []
      const waiting = tickets.find(ticket => ticket.status === 'waiting-for-trigger')
      if (waiting !== undefined) {
        attention.push(`waiting-for-trigger: ${waiting.thread} (${ageOf(waiting.since)})`)
      }
      const oldest = unread.reduce((min, item) => {
        const at = messageAt(item)
        return at > 0 && (min === undefined || at < min.at) ? { at, item } : min
      }, undefined)
      if (oldest !== undefined && Date.now() - oldest.at > STALE_AFTER_MS) {
        const hours = Math.floor((Date.now() - oldest.at) / 3_600_000)
        attention.push(
          `stale: ${oldest.item.id} on ${oldest.item.thread} has waited ${hours}h; use --unread to list unread results`,
        )
      }
      // One line per deployment with a subspv task past its fuse: the project, the oldest task and how
      // long it has waited. The same helper and threshold `runtime_status` reports, so the two views
      // cannot disagree about "stuck".
      for (const group of deployments) {
        const hint = group.subspv === null || group.subspv === undefined ? null : waitingHintOf(group.subspv)
        if (hint === null) continue
        const oldest = group.subspv.oldestId === null
          ? ''
          : `; oldest ${group.subspv.oldestId} waited ${waitedText(group.subspv.oldestMs)}`
        attention.push(`subspv pending: ${group.project ?? 'this instance'} — ${hint}${oldest}`)
      }
      try {
        const boxRoot = resolveBoxRoot(config).root
        const totals = await stats(boxRoot)
        const anomalies = totals.openByKind?.[KIND_ANOMALY] ?? 0
        if (anomalies > 0) {
          attention.push(`failed: ${anomalies} unresolved worker failure record(s); run wca_box_list`)
        }
      } catch {
        // 信箱读不到不是队列状态，忽略。
      }
      for (const [name, probe] of probes) {
        const state = await probe
        if (state.paused === true) {
          attention.push(`paused: ${name} — ${state.problem ?? 'setup is incomplete'}`)
        } else if (state.alive === false) {
          attention.push(`down: ${name} — ${state.reason ?? 'not responding'}`)
        }
      }
      // 没有端口的部署从未 setup：没有可探测的服务，但仍要出现在“需要注意”里，而不是伪装成空队列。
      // 真实问题（stale/failed/paused/down）排在前面，15 行上限不会先把它们挤掉。
      for (const queue of queues) {
        const entry = registry.deployments?.find(item => item.project === queue.project)
        if (!Number.isInteger(entry?.port)) {
          attention.push(`not setup: ${queue.project ?? 'this instance'} — deployment has no port`)
        }
      }
      for (const worker of spv.missingWorkers ?? []) {
        attention.push(
          `not registered: ${worker} — subspv project of spv project ${spv.root} has no registered deployment`,
        )
      }
      return {
        pending,
        unread,
        deployments,
        archived,
        attention: attention.slice(0, 3),
        tickets,
        ...(ack ? { acknowledged, ...(ackWritten ? { acknowledgedAt: new Date(cutoff).toISOString() } : {}) } : {}),
        ...(spv.root !== null ? { spvProject: { root: spv.root, workers: [...spv.workers] } } : {}),
        ...(spv.root === null && own.entry === null
          ? { problem: `ownership: ${own.reason}; polling nothing until this instance can be identified` }
          : {}),
      }
    },
  }
}
