/**
 * SPV preset 的自定义工具（dispatch_worker / dispatch_subspv / message_subspv / message_worker /
 * queue_wca_status / wca_box_list / wca_box_add / wca_box_resolve），外加把结果推进会话的后台注入器。
 *
 * 这是**工具插件**（`ctx.tools.register`），不是斜杠命令：用户希望 SPV 这个 agent 自己调用它们来派活，所以它们必须出现在
 * 模型的工具表里，由模型决定何时调用。
 *
 * 与 superagent 侧严格分开：本文件不 import `~/opt/dsh-plugins/dsh-superagent/` 的任何东西，只按下文描述的文件布局与它对话。
 * 唯一的接口是 `<queue>/{pending,done,outbox}/` 里的 JSON 文件（见 `src/shared/queue.js` 与 `ARCHITECTURE/spv-source.md`）。
 *
 * 工具：
 *   dispatch_worker   确保该部署在跑，写 pending/，立刻返回 id/thread/project
 *   dispatch_subspv   把任务写进某个部署的 subspv 队列，返回 id/thread
 *   message_subspv    给某个部署的 subspv 留一条消息，下次唤醒时送达
 *   message_worker    给该线程/票据上**已经活着**的 worker 发消息；没人活着就报错且不写队列
 *   queue_wca_status  非阻塞：pending 里还没取走的任务 + 已到但未读的消息
 *   wca_box_list / wca_box_add / wca_box_resolve  读写共享信箱
 *
 * 结果不是工具：阻塞式的结果工具已删除。worker 的 reply/notice 由 `src/spv/injector.js` 在后台轮询 outbox，
 * 消费后作为一条新消息 `followup` 进本会话（见 `apply` 里的 `ctx.effect`）。所以模型没有「读结果」这个动作，
 * 也没有超时；派完活接着说自己的话即可。
 *
 * 读写 outbox/pending 在 `src/spv/outbox.js`，写任务在 `src/spv/dispatch.js`，路径规则在 `src/spv/paths.js`。
 * 收件箱的写入在 `src/spv/inbox.js`，与 CLI 的 `inbox add` 共用 `createSpvMessage()`。
 *
 * 为什么不 `import { defineTool } from '@deepseek-ai/dsh-tools'`：本包是用户级 preset 引用的普通目录，不在 dsh 的
 * 安装树里，`@deepseek-ai/dsh-tools` 这个 bare specifier 从本包位置解析不到，preset 会整个 mount 失败。
 * 用原始 JSON Schema 直接注册就没有任何 dsh 包依赖：参数校验由各 `execute` 自己做（校验文案本来也该写在这里）。
 */
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

import { deploymentSlug, listDeployments, missingDeploymentError } from '../shared/deployments.js'
import { resolveData, resolveLegacyStateDir } from '../shared/home.js'
import { writeHookSpoolEvent } from '../shared/hooks.js'
import { dirsOf } from '../shared/queue.js'
import { KIND_ANOMALY, resolveBoxRoot, stats } from '../shared/box.js'
import { boxAddTool, boxListTool, boxResolveTool } from '../shared/box-tools.js'
import { findSpvProjectOfWorker } from '../shared/spv-projects.js'
import { parseTask } from '../shared/subspv/schema.js'
import { dispatchSubspvTask } from '../shared/subspv/tasks.js'
import { readState, statePathOf, subspvRootOf } from '../shared/subspv/state.js'
import { writeSpvMessage } from '../shared/subspv/messages.js'
import {
  checkPreset,
  checkProject,
  checkTask,
  checkThread,
  ensureDeploymentStarted,
  ensureDispatchAllowed, messageWorker, stopTicket,
  submitTask,
} from './dispatch.js'
import { probe, serviceDown, deploymentState } from './health.js'
import { providerGate } from './liveness/gate.js'
import { startResultInjector } from './injector.js'
import { ownDeployment, ownSpvProject } from './ownership.js'
import { RESULT_KINDS, archiveNonDeliverable, pendingTasks, unreadMessages } from './outbox.js'
import { TASK_STATES } from '../shared/subspv/tasks.js'
import { missingQueue, resolveDeploymentEntry, resolveRoot, resolveRoots } from './paths.js'
import { ensureSubspvHostStarted } from './subspv-ensure.js'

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
async function undeliveredCount(root) {
  // One broken outbox must not fail the whole status line: same contract as runningOf(). The count is a disk
  // snapshot, so it also includes messages a restarted injector treats as baseline and never replays; a
  // permanently stranded file can therefore keep the number > 0.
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

/** 这个部署的 subspv 里在跑/已占槽的任务数；读不到账本就是 0，不阻塞状态摘要。 */
async function runningOf(root) {
  try {
    const ledger = await readState(statePathOf(join(dirname(root), 'subspv')), { logger: { warn() {} } })
    return Object.values(ledger.tasks ?? {}).filter(task => task.state === TASK_STATES.queued || task.state === TASK_STATES.processing).length
  } catch {
    return 0
  }
}

/**
 * Release a held record through `tickHeld`, so the ledger and the queue agree and the task is
 * dispatched exactly once. `resolveEntry` supplies the deployment for the release (the tool already
 * resolved it); a failure returns the record still held with the reason in its history.
 */
async function releaseHeldNow({ record, dataRoot, resolveEntry, force = false }) {
  const { releaseHeld, tickHeld, readHeld } = await import('./liveness/held.js')
  const { releaseHeldTask } = await import('./liveness/release.js')
  // `holdTask` schedules the first probe 15m out; marking it due is what makes the release happen now.
  const released = await releaseHeld({
    dataRoot,
    id: record.id,
    by: force ? 'operator --force' : 'provider recovery',
  })
  if (!released.released) throw new Error(`held task ${record.id} could not be marked for release`)
  await tickHeld({
    dataRoot,
    now: new Date().toISOString(),
    only: record.id,
    preflight: () => ({ result: 'ok', reason: 'dispatch 放行已挂起的任务' }),
    release: item => releaseHeldTask(item, { resolveEntry }),
  })
  const after = (await readHeld(dataRoot)).tasks[record.id]
  if (after?.state !== 'released') {
    const last = [...(after?.history ?? [])].reverse().find(item => item.event === 'error')
    throw new Error(`held task ${record.id} could not be released: ${last?.reason ?? 'unknown'}`)
  }
  return after
}

/** 读一条队列并整理成 status 的形状：pending 任务条目 + 未读结果条目。 */
async function readQueueReport(dirs, thread, { kind, since } = {}) {
  const tasks = await pendingTasks(dirs)
  const messages = await unreadMessages(dirs, thread)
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
      .map(message => ({
        id: String(message.id ?? ''),
        thread: String(message.thread ?? message.address?.thread ?? 'main'),
        kind: String(message.kind ?? 'unknown'),
        at: String(message.at ?? ''),
        preview: preview(message.text, 120),
      })),
  }
}

/** 插件名（Loader 诊断里显示的名字）。 */
export const name = 'spv-tools'
/** 需要 `tools` 注册表；不需要任何 superagent 服务，通道只有文件。 */
export const inject = ['tools']

/** 一行预览：把正文压成单行，避免工具输出被长文本淹没。 */
function preview(text, limit) {
  const flat = String(text ?? '').trim().replace(/\s+/g, ' ')
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * The SPV project a `dispatch_subspv` call belongs to.
 *
 * `root` is this SPV session's own queue dir (`<stateDir>/spv`), so its parent directory is the SPV
 * project's state dir — the place the two-slot ledger has to live, because one SPV project owns
 * several subspv deployments. The spv-projects registry, when it exists, gives the nicer project
 * path for the hook payload; a missing or unreadable registry must not block dispatch, so the state
 * dir is the fallback identity.
 */
function spvProjectOf(queueRoot, project) {
  try {
    const entry = findSpvProjectOfWorker(project)
    if (entry !== undefined) return entry.root
  } catch {
    // The registry is optional for dispatch; the queue's own state dir still names the project.
  }
  return dirname(queueRoot)
}

/**
 * The "make sure the subspv host is up" step, with a seam for tests.
 *
 * Production runs the real on-demand start (`ensureSubspvHostStarted`): a host that is not running is
 * started with the same command the operator would type, and a start that fails throws before any task
 * file is written. Tests inject `config.startSubspvHost` so they never spawn a dsh process.
 */
function startSubspvHostOf(config) {
  const injected = config?.startSubspvHost
  if (typeof injected === 'function') return injected
  return project => ensureSubspvHostStarted(project)
}

/**
 * 三个工具的定义。派单按项目解析：`queueDir` 设置 > `$SPV_QUEUE_DIR` > 注册表中该项目 > 报错。
 * 挂载时不知道这次会话会派给哪个项目，所以 `dispatch_worker` 在调用时用 `config` 再解析一次。
 * `queue_wca_status` 也按注册表现场解析，逐份部署分组汇报，`--project` 只报一份；注册表不存在（或本进程无法
 * 识别自己属于哪份部署）时，把原因作为 `problem` 报出来，而不是退回旧队列。
 *
 * 队列目录不存在不在挂载时报错——那时 superagent 可能只是还没启动，报错会挡住整个会话；改由每次调用报。
 *
 * `state` 是插件实例的共享状态：**任何**拿到 `exec.agent` 的工具调用都把它记下来（不只是
 * `dispatch_worker`），注入器用 `getAgent()` 读它。会话还没调用过任何工具时是 undefined，注入器此时不消费
 * 任何消息，但会留一条 warn，而不是静默把结果留在磁盘上。
 */
export function defineSpvTools(root, state, config = {}) {
  // The injector is driven by the session handle, so remembering it must not depend on which tool the model
  // happens to call first. Every returned tool is wrapped once; a missing handle stays undefined.
  const rememberAgent = exec => {
    if (exec?.agent !== undefined && exec?.agent !== null) state.agent = exec.agent
  }
  const withAgent = tool => ({ ...tool, execute: (args, exec) => { rememberAgent(exec); return tool.execute(args, exec) } })
  // 信箱根与队列根不同源：它在数据根（`$WHEELCHAIR_AGENT_HOME` 或 `~/.wheelchair-agent`）下，
  // 与收件箱、work 记录一致。解析放成闭包，挂载时拿不到数据根也不该挡住整个会话。
  // message_worker 和队列写入口（dispatch.js）是同一份实现，因此和信箱工具一起挂在这一处。
  const boxRoot = () => resolveBoxRoot(config).root
  const localTools = () => [messageWorker(config), stopTicket(config), boxListTool({ boxRoot }), boxAddTool({ boxRoot }), boxResolveTool({ boxRoot })]
  return [
    {
      name: 'dispatch_worker',
      description:
        'Hand one self-contained task to a background worker and return immediately. Do not do implementation ' +
        'work yourself: code changes and PR delivery go through this tool, because editing the repository here ' +
        'leaves no prepare step, no branch, no PR and no review; the worker owns that path.\n\n' +
        'The project argument is required and selects both the clone the worker gets ("tools/<name>" or ' +
        '"research/<name>") and the deployment that reads the task: it is written into that project\'s own ' +
        'queue. A project with no registered deployment fails with the exact "wheelchair-agent deployment ' +
        'add" command that creates one; deployments are never created automatically. The worker cannot see this ' +
        'conversation, so the task must carry everything it needs, including the outcome and how to verify it. ' +
        'Reuse the thread name for follow-ups on the same line of work. For dsh plugin, dsh web UI or panel ' +
        'work pass preset "cordis" (creator mode); otherwise omit it. Do not use this for a project that has a ' +
        'subspv deployment and should be handled by that subspv: use `dispatch_subspv`. Do not use it to send ' +
        'a note: use `message_subspv`.\n\n' +
        'Do not wait, do not poll, and do not look for a tool that reads the result: there is no timeout and ' +
        'no such tool. The result arrives later by itself as a new user message on the thread; "reply" means ' +
        'the worker finished, "notice" needs the operator\'s attention. The deployment that reads the ' +
        'project is started on demand first, with the same argv as "wheelchair-agent service start"; when it ' +
        'cannot be started nothing is queued and the error names the project.\n\n' +
        'Report only what the worker actually said: do not claim success on its behalf, and do not quietly ' +
        'substitute your own attempt when it fails.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['project', 'task'],
        properties: {
          project: {
            type: 'string',
            description: 'Required. Project the worker gets a clone of: "tools/<name>" or "research/<name>".',
          },
          task: {
            type: 'string',
            description: 'The instruction, in natural language, with the outcome and how to verify it.',
          },
          thread: {
            type: 'string',
            description: 'Conversation thread for this work; defaults to "main". Replies come back on the same thread.',
          },
          preset: {
            type: 'string',
            description: 'dsh agent preset the worker runs, e.g. "cordis" (creator mode, for dsh plugin or web UI work), "ptc", "standard". Omit to use superagent\'s default worker preset.',
          },
          force: {
            type: 'boolean',
            description: 'Skip the provider preflight and release a held copy of the same task immediately (dispatched exactly once) or dispatch normally when no copy is held.',
          },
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
            state: { type: 'string', description: '"held" when the provider preflight held the task; it is persisted and released automatically.' },
            note: { type: 'string', description: 'Set when this dispatch had to add the sender to the deployment policy, or explains a held task.' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.state === 'held'
            ? `${value.note ?? `Task ${value.id} is held`}. Do not wait for it; it is released automatically once the provider recovers.`
            : `Dispatched ${value.id} on thread "${value.thread}" for project ${value.project}. ` +
              (value.note === undefined ? '' : `Note: ${value.note}. `) +
              `The result will arrive later by itself as a new message on thread "${value.thread}"; ` +
              'keep the conversation going and do not wait for it.',
        }],
      },
      async execute(args, exec) {
        const project = checkProject(args.project)
        const task = checkTask(args.task)
        const thread = checkThread(args.thread)
        const preset = checkPreset(args.preset)
        // 先路由、再确保该部署在跑、最后才写任务：停止的队列没有读者，先写只会让一次失败的派活看起来
        // 成功。队列不属于任何注册部署（纯 SPV_QUEUE_DIR 覆盖）时没有实例可拉，保留旧的服务探活。
        const targetRoot = resolveRoot(config, { project })
        const target = await ensureDeploymentStarted(targetRoot)
        if (target.entry === null) {
          const health = await probe()
          if (!health.alive) throw serviceDown(health)
        }
        // 策略检查必须在写队列之前：allowlist 没配上时，写进去的任务会被 Source 以 not_a_member 丢掉，
        // 而工具却报成功。ensureDispatchAllowed() 失败就不写、不报成功。
        const admitted = await ensureDispatchAllowed(target)
        // A provider that is out of credit or rate limited must not lose the task: hold it (persisted,
        // auto-released on recovery) instead of queueing it behind a dead worker. This runs after the
        // routing/admission checks so a bad project or a policy miss still fails with its own reason.
        const gate = await providerGate({
          config,
          force: args.force === true,
          kind: 'worker',
          project,
          thread,
          payload: { task, preset },
        })
        if (gate.held) return { id: gate.id, thread, project, state: 'held', note: gate.note }
        if (gate.release !== undefined) {
          const released = await releaseHeldNow({
            record: gate.release,
            dataRoot: gate.dataRoot,
            force: args.force === true,
            resolveEntry: () => target.entry ?? { project, queueDir: targetRoot, stateDir: dirname(targetRoot) },
          })
          return {
            id: released.releasedId,
            thread,
            project,
            note: `released the held task on thread "${thread}"; it was queued exactly once`,
          }
        }
        try {
          const record = await submitTask(dirsOf(targetRoot), { project, task, thread, preset })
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
      },
    },
    {
      name: 'dispatch_subspv',
      description:
        'Hand one task to a deployed subspv project. `project` must be a registered deployment (the same path ' +
        '`dispatch_worker` uses for its queue); the call first lets actor `subspv:<project slug>` dispatch into that ' +
        'deployment, then writes the task into `<stateDir>/subspv/pending/` and returns immediately. At most two ' +
        'subspv tasks per SPV project are wakeable; a third is recorded as waiting for a slot (排队中：当前 2 个 ' +
        'subspv 在跑) and is promoted when one of the first two reports. Nothing is written when the project or ' +
        'the admission check fails.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['project', 'goal', 'acceptance'],
        properties: {
          project: { type: 'string', description: 'Registered deployment project path, e.g. "tools/demo".' },
          goal: { type: 'string', description: 'What subspv should achieve (intent, not implementation steps).' },
          acceptance: { type: 'string', description: 'How subspv and the operator judge the result.' },
          thread: { type: 'string', description: 'Thread inside the subspv queue; defaults to "main".' },
          allowMerge: { type: 'boolean', description: 'Whether subspv may merge its own PR; defaults to false.' },
          timeoutMs: { type: 'integer', description: 'Task budget in ms; defaults to 24h.' },
          preset: { type: 'string', description: 'dsh agent preset id for subspv (optional).' },
          force: { type: 'boolean', description: 'Skip the provider preflight and dispatch anyway; also marks a held copy of the same task for immediate release.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'project', 'thread', 'queued', 'state'],
          properties: {
            id: { type: 'string' },
            project: { type: 'string' },
            thread: { type: 'string' },
            queued: { type: 'boolean' },
            state: { type: 'string' },
            note: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.state === 'held'
            ? `${value.note ?? `Subspv task ${value.id} is held`}. Do not wait for it; it is released automatically once the provider recovers.`
            : value.state === 'waiting-slot'
            ? `Subspv task ${value.id} for "${value.project}" is recorded but waiting: ` +
              '排队中：当前 2 个 subspv 在跑. It will be promoted when one of them reports; do not wait for it.'
            : `Dispatched subspv task ${value.id} to "${value.project}" on thread "${value.thread}". ` +
              'The result will arrive later by itself; do not wait for it.',
        }],
      },
      async execute(args, exec) {
        const project = checkProject(args.project)
        const entry = resolveDeploymentEntry(project)
        const goal = checkTask(args.goal)
        const acceptance = checkTask(args.acceptance)
        const thread = checkThread(args.thread)
        const preset = checkPreset(args.preset)
        const target = await ensureDeploymentStarted(entry.queueDir)
        // The subspv host is a second process in the same project; it must be alive before the task
        // file exists, otherwise nobody is there to wake up and the task would look queued but never
        // run. An already-running host is left untouched — restarting it would drop its live session.
        // `config.startSubspvHost` is the test seam (the suite uses a stub); production runs the CLI.
        await startSubspvHostOf(config)(project)
        // The subspv is a different actor in the same deployment: admit it before writing anything, so a
        // policy miss cannot leave a task nobody is allowed to read.
        const admitted = await ensureDispatchAllowed(target, {
          id: `subspv:${deploymentSlug(project)}`,
          name: 'subspv',
        })
        // Same rule as dispatch_worker: hold instead of losing the task, but only after the deployment,
        // host and policy checks passed.
        const gate = await providerGate({
          config,
          force: args.force === true,
          kind: 'subspv',
          project,
          thread,
          payload: { goal, acceptance, allowMerge: args.allowMerge === true, timeoutMs: args.timeoutMs, preset },
        })
        if (gate.held) return { id: gate.id, project, thread, queued: false, state: 'held', note: gate.note }
        if (gate.release !== undefined) {
          const released = await releaseHeldNow({
            record: gate.release,
            dataRoot: gate.dataRoot,
            force: args.force === true,
            resolveEntry: () => entry,
          })
          return {
            id: released.releasedId,
            project,
            thread,
            queued: true,
            note: `released the held task for ${project}; it was queued exactly once`,
          }
        }
        const queueRoot = subspvRootOf({ project, entry })
        // The two-slot budget belongs to the SPV project, not to this deployment. `queueRoot` is
        // this subspv project's queue; the ledger is the sibling `subspv/` directory under the SPV
        // project's state dir, shared by every deployment the same SPV dispatches to. A production
        // SPV session has no deployment identity (`root === undefined`), so fall back to the SPV
        // state dir the CLI itself uses rather than letting the ledger drift per deployment.
        const spvStateDir = root === undefined ? resolveLegacyStateDir(config) : dirname(root)
        const spvQueueRoot = root ?? join(spvStateDir, 'spv')
        const spvProject = spvProjectOf(spvQueueRoot, project)
        const task = parseTask({
          id: randomUUID(),
          project,
          thread,
          goal,
          acceptance,
          allowMerge: args.allowMerge === true,
          timeoutMs: args.timeoutMs,
          createdAt: new Date().toISOString(),
          requestedBy: 'spv',
          preset,
        })
        const dispatched = await dispatchSubspvTask({
          root: queueRoot,
          spvProject,
          task,
          stateFile: statePathOf(join(spvStateDir, 'subspv')),
        })
        const summary = goal.length <= 200 ? goal : `${goal.slice(0, 197)}...`
        writeHookSpoolEvent(
          'spv.dispatchsubspv',
          {
            taskId: task.id,
            project,
            thread,
            goal,
            goalSummary: summary,
            spvProject,
            state: dispatched.slot,
            at: task.createdAt,
          },
          { eventId: `dispatchsubspv:${task.id}` },
        )
        const note = dispatched.slot === 'waiting-slot' ? '排队中：当前 2 个 subspv 在跑' : admitted.note
        return {
          id: task.id,
          project,
          thread,
          queued: true,
          state: dispatched.slot,
          ...(note === undefined ? {} : { note }),
        }
      },
    },
    {
      name: 'message_subspv',
      description:
        'Buffer one message for a deployed subspv. It is written into `<stateDir>/subspv/inbox/<n>.json` and ' +
        'delivered in write order when subspv next wakes; an idle subspv does not lose it. Use this for context ' +
        'or answers, not for new work (that is `dispatch_subspv`).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['project', 'body'],
        properties: {
          project: { type: 'string', description: 'Registered deployment project path.' },
          body: { type: 'string', description: 'Message body (Markdown).' },
          thread: { type: 'string', description: 'Thread inside the subspv queue; defaults to "main".' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'project', 'thread', 'buffered'],
          properties: {
            id: { type: 'string' },
            project: { type: 'string' },
            thread: { type: 'string' },
            buffered: { type: 'boolean' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `Buffered message ${value.id} for subspv "${value.project}".` }],
      },
      async execute(args, exec) {
        const project = checkProject(args.project)
        const entry = resolveDeploymentEntry(project)
        const root = subspvRootOf({ project, entry })
        const message = await writeSpvMessage(root, { body: args.body, thread: args.thread })
        return { id: message.id, project, thread: message.thread, buffered: true }
      },
    },
    {
      name: 'queue_wca_status',
      description:
        'Summarize the dispatch queue without waiting. The default is one line per deployment: tasks waiting, ' +
        'actionable unread results, how many results are still undelivered (worker outbox + subspv outbox), ' +
        'and how many subspv tasks are running, plus at most three lines that need ' +
        'attention (stale unread, unresolved worker failures, paused/down deployments). It never injects results ' +
        'and acknowledgements are not results: they are never listed, though the first scan reports how many it archived on the deployment line. This is the queue, not the mailbox: use ' +
        '`wca_box_list` for decisions and anomalies. Pass `unread` to list unread results (default 10, `limit` to ' +
        'show more), `kind` to filter one message kind, `since` for an ISO timestamp or a span like 2h/1d, `thread` ' +
        'for one thread, `project` for one deployment, or `json` for the full structured report. The default is ' +
        'capped at 15 lines/1.5 KB; without `limit` no report exceeds 40 lines.',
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
          limit: {
            type: 'integer',
            description: 'Maximum unread results to list; also lifts the 40-line cap for that explicit request.',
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
          required: ['pending', 'unread', 'deployments', 'archived', 'attention'],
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
                required: ['id', 'thread', 'kind', 'preview'],
                properties: {
                  id: { type: 'string' },
                  thread: { type: 'string' },
                  kind: { type: 'string' },
                  at: { type: 'string' },
                  preview: { type: 'string' },
                },
              },
            },
            deployments: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['project', 'queueDir', 'pending', 'unread', 'undelivered', 'running'],
                properties: {
                  // dsh 的 schema 子集只接受单个 type 字符串（type 数组会让整个 preset mount 失败），
                  // 可空字段必须写成 oneOf。
                  project: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                  queueDir: { type: 'string' },
                  pending: { type: 'integer' },
                  unread: { type: 'integer' },
                  // 主 outbox + subspv outbox 里还没被注入器消费的结果条数。
                  undelivered: { type: 'integer' },
                  running: { type: 'integer' },
                  archived: { type: 'integer' },
                },
              },
            },
            archived: { type: 'integer' },
            attention: { type: 'array', items: { type: 'string' } },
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
            lines.push(
              `${name} (${group.queueDir}): ${group.pending} waiting, ${group.unread} unread actionable, ` +
                `${group.undelivered} undelivered, ${group.running} running${archived}`,
            )
          }
          if (value.deployments.length === 0) {
            lines.push(
              value.spvProject === undefined
                ? 'no deployments: none'
                : `no subspv projects yet: bind one with "wheelchair-agent spv-project add ${value.spvProject.root} --worker <project>"`,
            )
          }
          const expanded =
            args.unread === true ||
            args.thread !== undefined ||
            args.kind !== undefined ||
            args.since !== undefined ||
            args.limit !== undefined
          if (expanded) {
            const limit = Math.min(1000, Math.max(1, args.limit ?? EXPANDED_UNREAD))
            for (const item of value.unread.slice(0, limit)) {
              lines.push(`  ${item.id} [${item.kind}] ${item.thread}: ${item.preview}`)
            }
            if (value.unread.length > limit) lines.push(`  … and ${value.unread.length - limit} more (raise --limit)`)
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
            problem: own.entry === null
              ? `${error.message} (instance: ${own.reason})`
              : error.message,
          }
        }
        const pending = []
        const unread = []
        const deployments = []
        const archivedByProject = new Map()
        let archived = 0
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
          try {
            report = await readQueueReport(queueDirs, thread, { kind: args.kind, since })
          } catch (error) {
            // 一份部署的队列还没建好（服务没启动）不该让整个 status 失败：它报 0，别的部署照常。
            if (error.code !== 'ENOENT') throw error
            report = { pending: [], unread: [] }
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
            running: await runningOf(queue.root),
            archived: archivedByProject.get(queue.project) ?? 0,
          })
        }
        const attention = []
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
          ...(spv.root !== null ? { spvProject: { root: spv.root, workers: [...spv.workers] } } : {}),
          ...(spv.root === null && own.entry === null
            ? { problem: `ownership: ${own.reason}; polling nothing until this instance can be identified` }
            : {}),
        }
      },
    },
    // 本宿主本地挂载的工具：共享信箱三件套 + message_worker（队列写入口只有 dispatch.js 一份）。
    ...localTools(),
  ].map(withAgent)
}

/**
 * 注册三个工具，并让插件自己持有结果注入器。
 *
 * 注入器每轮重新解析注册表，监听**所有**已登记部署的队列（外加旧规则那条），所以会话运行期间新增的部署
 * 也会被接上，它第一次出现时取自己的基线、不重放积压结果。派活时 `dispatch_worker` 再按项目解析。
 * 注入器挂在 `ctx.effect` 上，返回的 stop 函数交给插件 fiber，所以会话关闭时定时器随之清掉，不会在进程里
 * 空转；它本身没有超时，插件挂着就一直等。
 */
export function apply(ctx, config = {}) {
  // 没有部署上下文不能挡住整个会话挂载：dispatch_subspv 会退到 CLI 的 SPV state dir；
  // dispatch_worker/queue_wca_status 会在调用时报出指路错误，状态工具会把它显示成 problem。
  let root
  try {
    root = resolveRoot(config)
  } catch {
    root = undefined
  }
  const state = { agent: undefined }
  for (const tool of defineSpvTools(root, state, config)) ctx.tools.register(tool)
  ctx.effect(
    () =>
      startResultInjector({
        queuesOf: () =>
          resolveRoots(config).flatMap(entry => [
            { project: entry.project, root: entry.root },
            // Each deployment's subspv outbox is a second result stream for the SPV session: questions and
            // reports arrive there, with the same dedup identity (root + filename + thread). The injector
            // takes `dirs`, so `root` stays the subspv queue root rather than its outbox.
            (() => {
              const root = join(dirname(entry.root), 'subspv')
              return { project: entry.project, root, dirs: dirsOf(root) }
            })(),
          ]),
        getAgent: () => state.agent,
        // 与 `injectBrief`（src/spv/cron-plugin.js）同样的消息形状：`followup` 排到下一轮，不打断当前回合。
        inject: (agent, text, message) => {
          agent.followup({
            id: 'spv-result-' + (message.id || Date.now()),
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
          })
        },
        // 回信记录：结束扫描（`src/spv/inbox/ends.js`）据此把「这次 assignment 有过回信」与「从来没有人回」
        // 分开；同一份记录还用于升级时的种子。解析不了数据根时返回 undefined，注入器就只做注入、不记。
        dataRoot: () => {
          try {
            return resolveData({ migrate: false }).root
          } catch {
            return undefined
          }
        },
        logger: ctx.logger,
      }),
    'spv result injector',
  )
}
