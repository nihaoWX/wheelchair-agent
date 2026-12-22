/**
 * subspv 宿主的队列消费循环。
 *
 * 批次 3a 的宿主只会"被喂一句话、回一句话"（`subspv-watch`）；这里接上批次 2 的队列，让
 * "spv 派活 → subspv 自己醒来干 → 干完把话带回 spv 收件箱"这条路真的能走通：
 *
 *   每 N 秒（`WHEELCHAIR_SUBSPV_POLL_MS`，默认 2s）
 *     → 扫 `<stateDir>/subspv/pending/*.json`，只接 `project` 等于本宿主项目的任务
 *     → claim（queue-op 把文件 rename 进 `done/`，同一个任务只喂一次）
 *     → `ask(renderTaskPrompt(task))` 把任务喂进会话
 *     → 一轮结束：结束任务（释放槽位）→ `promoteWaitingTasks()` 提升下一个
 *     → 没等到 `report` 就往 `<stateDir>/subspv/outbox` 写一条 `synthetic:true` 的 `report`，
 *       让 SPV 从它本来就监听的通道知道"这单没回话"
 *
 * 另外每一轮扫 `questions/*.json`，`deadlineAt` 过了就用 `prompt()` 催一次（同一问题只催一次）。
 *
 * 失败一律收敛成"记录 + 通知 + 继续提升"：宿主是常驻进程，**任何异常都不能让它退出**。
 *
 * 重喂规则：`pending/` 里出现一个 `processing` 任务只有一种可能——上一个宿主进程 claim 之后崩了
 * （claim 是 rename，正常路径不会再回到 `pending/`）。这种任务只有在 `claimedAt + timeoutMs` 之后
 * 才允许再喂一次，并打上 `refedAt`，保证"重启后最多重喂一次"。
 */
import { readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { hasRealReport, readQuestions, readSpvMessages, writeSyntheticReport } from '../shared/subspv/messages.js'
import {
  renderQuestionPrompt,
  renderSyntheticReportNotice,
  renderTaskFailureNotice,
  renderTaskPrompt,
} from '../shared/subspv/prompt.js'
import { readTask, subspvQueueOp } from '../shared/queue.js'
import { HEARTBEAT_STALE_MS, writeHeartbeat } from '../shared/subspv/heartbeat.js'
import { readState, statePathOf } from '../shared/subspv/state.js'
import { reportStalePending, stalePendingMsOf } from '../shared/subspv/pending-stale.js'
import { resolveBoxRoot } from '../shared/box.js'
import {
  TASK_STATES,
  claimSubspvTask,
  markSubspvTaskDone,
  promoteWaitingTasks,
  readPendingTasks,
} from '../shared/subspv/tasks.js'
import { resolveInboxRoot } from './inbox/items.js'
import { deliverNotice, noticeId, queueDirs } from './inbox/notify.js'
import { createSubspvMessage } from '../subspv/notify.js'

export const name = 'subspv-consumer'
export const inject = ['subspvWatch']

/** 默认轮询间隔；宿主是常驻进程，2 秒足够让"派活"看起来是实时的。 */
export const DEFAULT_POLL_MS = 2000
/** 单次 `ask` 的默认超时；任务里的 `timeoutMs` 优先。 */
export const DEFAULT_ASK_TIMEOUT_MS = 24 * 60 * 60 * 1000
/** question 到期后只催一次，标记字段写在 `questions/<id>.json` 里。 */
export const NUDGED_FIELD = 'nudgedAt'
/** 交给会话之后写回的标记字段：同一个消息文件不会再被喂一次（宿主重启/多开都成立）。 */
export const DELIVERED_FIELD = 'deliveredAt'

function info(logger, message) {
  try {
    logger?.info?.(`subspv-consumer: ${message}`)
  } catch {
    // 日志本身失败不能影响消费循环。
  }
}

function warn(logger, message) {
  try {
    logger?.warn?.(`subspv-consumer: ${message}`)
  } catch {
    // 同上。
  }
}

/**
 * `<stateDir>/subspv`: the queue root this host shares with `dispatch_subspv`.
 *
 * `project` is only a fallback for a hand-started host, and it must be an ABSOLUTE checkout then: the
 * queue identity `tools/alpha` is a name, so `tools/alpha/../subspv` would be a path inside the cwd.
 */
export function queueRootOf({ project, stateDir = '' } = {}) {
  const value = String(stateDir ?? '').trim()
  if (value !== '') return join(value, 'subspv')
  const projectPath = String(project ?? '').trim()
  if (projectPath === '') throw new Error('queueRootOf needs a project or a stateDir')
  if (!projectPath.startsWith('/')) {
    throw new Error(`subspv-consumer needs stateDir for project ${JSON.stringify(projectPath)}: a project ` +
      'name is not a checkout path, so the queue cannot be located without the state dir')
  }
  return join(projectPath, '..', 'subspv')
}

/** 轮询间隔取自 `WHEELCHAIR_SUBSPV_POLL_MS`；非法值是 2s，不报错。 */
export function pollMsOf(env = process.env) {
  const raw = Number(env?.WHEELCHAIR_SUBSPV_POLL_MS)
  if (Number.isFinite(raw) && raw >= 100) return Math.floor(raw)
  return DEFAULT_POLL_MS
}

/** 任务是否属于本宿主；`project` 是批次 2 写进任务文件的字段。 */
function mine(task, project) {
  return String(task?.project ?? '') === project
}

/**
 * 上一个宿主 claim 之后崩掉的任务：文件已经在 `done/` 里、状态停在 `processing`、没有 `doneAt`。
 * 这种任务只有超过它自己的 `timeoutMs`（且没被重喂过）才允许再喂一次。
 */
function crashedClaim(task, now, refeedMs) {
  if (task?.state !== TASK_STATES.processing) return false
  if (task.refedAt !== undefined) return false
  if (task.doneAt !== undefined) return false
  const claimedAt = Date.parse(task.claimedAt ?? '')
  if (!Number.isFinite(claimedAt)) return false
  const budget = Number.isFinite(task.timeoutMs) && task.timeoutMs > 0 ? task.timeoutMs : refeedMs
  return now - claimedAt >= budget
}

/**
 * 一条失败通知：交给 SPV 会话真正监听的通道（SPV 队列 `outbox/<id>.json`，`kind: 'reply'`），
 * 由注入器交进 SPV 会话——不再写用户收件箱（SPV 会话读不到它）。
 *
 * `spvQueueDir` 解析：显式参数 > `queueDirs({env})`（`SPV_QUEUE_DIR` 或
 * `WHEELCHAIR_SUBSPV_STATE_DIR` 下的 `spv/`）。解析不到时退回旧行为（用户收件箱）并 warn，
 * 不许静默。通知 id 是确定性的（同一任务同一类事件只有一个 id），重复调用不会投递两封。
 * 这里从不抛错：通知失败只记一行日志，不能挡住关单/提升。
 */
async function notify({ taskId = '', kind = 'subspv-failure', body, thread, spvQueueDir, at, logger }) {
  const wantedThread = typeof thread === 'string' && thread.trim() !== '' ? thread : 'main'
  let dir = String(spvQueueDir ?? '').trim()
  if (dir === '') {
    try {
      dir = String(queueDirs({ env: process.env }).spvQueueDir ?? '').trim()
    } catch {
      dir = ''
    }
  }
  if (dir !== '') {
    try {
      const delivered = await deliverNotice({
        dispatcher: 'spv',
        id: noticeId(kind, taskId === '' ? wantedThread : taskId),
        thread: wantedThread,
        text: body,
        source: kind,
        spvQueueDir: dir,
        ...(typeof at === 'string' ? { at } : {}),
      })
      if (!delivered.delivered && !delivered.already) {
        warn(logger, `the failure notice for ${taskId || wantedThread} was not delivered to ${dir}`)
      }
      return delivered
    } catch (error) {
      warn(logger, `cannot write the subspv notification to ${dir}: ${error.message}`)
      return null
    }
  }
  warn(
    logger,
    'no SPV queue directory resolved for the subspv failure notice (set SPV_QUEUE_DIR or ' +
      'WHEELCHAIR_SUBSPV_STATE_DIR); falling back to the user inbox, which the SPV session does not read',
  )
  try {
    await createSubspvMessage(resolveInboxRoot(), { body, thread: wantedThread })
  } catch (error) {
    warn(logger, `cannot write the subspv notification: ${error.message}`)
  }
  return null
}

/** 这单有没有真的回过 `report`：synthetic 占位不算，outbox/read 里已消费的算。 */
async function reportArrived(root, taskId) {
  try {
    return await hasRealReport(root, taskId)
  } catch {
    // 读不动 outbox 时无法证明有真 report；`writeSyntheticReport` 写之前会再查一次，仍然读不动就不写占位。
    return false
  }
}

/**
 * 喂一单：claim → ask → 结束 → 提升 → 没回话就把一条 synthetic report 写进 outbox。
 *
 * 返回这一轮发生了什么，测试直接断言；宿主不关心返回值。
 */
export async function runTask({ task, root, watch, logger = console, now = new Date().toISOString(), refeed = false, spvQueueDir } = {}) {
  // `now` (the caller's clock, or the real clock) stamps the CLAIM; the evidence timestamps that follow
  // must be the moment they happened, otherwise `doneAt`/`failedAt` equal `claimedAt` and a long task
  // looks instantaneous in the ledger.
  const stamp = () => new Date().toISOString()
  let claimed = task
  if (refeed) {
    // 重喂走"已经在 done/ 里的文件"：没有 pending 文件可 claim，直接打标记再喂。
    await stampRefeed(root, claimed, now, logger)
  } else {
    try {
      claimed = await claimSubspvTask(root, task.id, { now })
    } catch (error) {
      // claim 失败通常意味着另一个进程刚拿走它：跳过这单，下一轮再说。
      warn(logger, `cannot claim task ${task.id}: ${error.message}`)
      return { id: task.id, status: 'claim-failed', error: error.message }
    }
  }
  let failed = null
  let outcome = null
  try {
    outcome = await watch.ask(renderTaskPrompt(claimed, { reopen: refeed }), {
      timeoutMs: Number.isFinite(claimed.timeoutMs) && claimed.timeoutMs > 0 ? claimed.timeoutMs : DEFAULT_ASK_TIMEOUT_MS,
      // So `dispatch_worker` called during this turn can record the worker's `parent_id` as this task.
      taskId: claimed.id,
    })
  } catch (error) {
    failed = error
    warn(logger, `task ${claimed.id} failed: ${error.message}`)
  }
  const closedAt = stamp()
  const reported = failed === null && (await reportArrived(root, claimed.id))
  let reportFound = reported
  let synthetic = false
  const syntheticBody = renderSyntheticReportNotice({
    lastText: outcome?.lastText,
    timedOut: outcome?.timedOut === true,
  })
  if (failed === null && !reported) {
    try {
      const written = await writeSyntheticReport(root, {
        taskId: claimed.id,
        // 任务自己的 thread，而不是写死的 main：SPV 的回信要落回它发起的那条线程。
        thread: claimed.thread,
        body: syntheticBody,
        now: closedAt,
      })
      // `null` 表示检查之后、写入之前真的 report 落了盘；那就不再造一条占位。
      if (written === null) reportFound = true
      else synthetic = true
    } catch (error) {
      warn(logger, `cannot write the synthetic report for ${claimed.id}: ${error.message}`)
      // 兜底通道本身写不进去时不能再静默：把这条失败交给 SPV 会话真正监听的通道（SPV 队列
      // outbox 的 reply 通知），否则账本没有 reportAt，SPV 完全不知道这一单结束了。通知本身
      // 也写不进去时只记日志，不能让通知失败挡住下面的关单。
      await notify({
        taskId: claimed.id,
        kind: 'subspv-fallback-failure',
        body: `subspv 无法写入兜底 report：${error.message}\n\n${syntheticBody}`,
        thread: claimed.thread,
        spvQueueDir,
        at: closedAt,
        logger,
      }).catch(notifyError => {
        warn(logger, `cannot write the fallback failure notice for ${claimed.id}: ${notifyError.message}`)
      })
    }
  }
  await markSubspvTaskDone(root, claimed.id, { now: closedAt, report: reportFound, synthetic }).catch(error => {
    warn(logger, `cannot close task ${claimed.id}: ${error.message}`)
  })
  if (failed !== null) await stampTask(root, claimed.id, { error: failed.message, failedAt: closedAt }, logger)
  await promoteNext(root, { now: closedAt, logger, claimed })
  if (failed !== null) {
    await notify({
      taskId: claimed.id,
      kind: 'subspv-failure',
      body: renderTaskFailureNotice(claimed, failed),
      thread: claimed.thread,
      spvQueueDir,
      at: closedAt,
      logger,
    })
    return { id: claimed.id, status: 'failed', error: failed.message }
  }
  // A synthetic report closes the round but is not an answer: keep the status honest so a caller can
  // tell "subspv reported" from "the host filled the gap".
  if (!reportFound) return { id: claimed.id, status: 'missing-report' }
  return { id: claimed.id, status: 'done' }
}

/**
 * 一单结束后提升下一个 `waiting-slot`。`spvProject` 从共享账本里读，因为 promotion 的并发上限
 * （≤2）是 SPV 项目级的；账本里没有项目 id 就退回队列目录名。
 *
 * 账本和队列不是同一个目录：队列是 `<deployment stateDir>/subspv`，账本是
 * `<SPV stateDir>/subspv/state.json`，只有 `migrate` 出来的部署两者重合。任务文件在 dispatch 时
 * 用 `spvStateFile` 记下了真正的账本；拿队列根当账本读会读不到、一个都不提，还会在队列目录里
 * 静默写出第二个 `state.json`。所以 ledger 取 `claimed.spvStateFile`，队列单独作为 `queueRoot`。
 */
async function promoteNext(root, { now, logger, claimed } = {}) {
  try {
    const ledgerFile = typeof claimed?.spvStateFile === 'string' && claimed.spvStateFile !== '' ? claimed.spvStateFile : statePathOf(root)
    const ledger = await readState(ledgerFile, { logger })
    const spvProject = String(ledger?.spvProject ?? '')
    const promoted = await promoteWaitingTasks(spvProject === '' ? null : spvProject, now, {
      root: dirname(ledgerFile),
      queueRoot: root,
    })
    if (promoted.length > 0) info(logger, `promoted the next task ${promoted[0].id}`)
    return promoted
  } catch (error) {
    warn(logger, `cannot promote the next task: ${error.message}`)
    return []
  }
}

/** 重喂标记：`refedAt` 让"重启后最多重喂一次"可验证，且留在 `done/` 的 JSON 里。 */
async function stampRefeed(root, task, now, logger) {
  await stampTask(root, task.id, { refedAt: now }, logger)
  info(logger, `re-feeding task ${task.id} (claimed at ${task.claimedAt ?? 'unknown'})`)
}

/**
 * 给 `done/` 里的任务补一个字段（`refedAt`/`error`）。`markSubspvTaskDone` 只会写
 * `{state:'done',doneAt}`，失败原因和被丢掉的裸错误都得另外落盘，证据不能被覆盖掉。
 */
async function stampTask(root, taskId, patch, logger) {
  const file = join(root, 'done', `${taskId}.json`)
  try {
    const current = JSON.parse(await readFile(file, 'utf8'))
    const next = `${file}.stamp`
    await writeFile(next, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`, 'utf8')
    await rename(next, file)
  } catch (error) {
    warn(logger, `cannot stamp task ${taskId}: ${error.message}`)
  }
}

/**
 * 扫描一轮：先把本项目的待办喂完，再催到期问题。
 *
 * 没有启动 timer，测试可以直接跑一轮；返回值列出这一轮喂了哪些任务、催了哪些问题。
 */
export async function pollOnce({ root, project, watch, logger = console, now = Date.now(), refeedMs = DEFAULT_ASK_TIMEOUT_MS, dataRoot, staleMs, spvQueueDir } = {}) {
  if (typeof root !== 'string' || root === '') throw new Error('pollOnce needs a queue root')
  const stamp = new Date(now).toISOString()
  const queueRoot = root.replace(/\/+$/, '')
  const tasks = await readPendingTasks(queueRoot, { logger })
  const results = []
  for (const task of tasks) {
    if (task.state === TASK_STATES.waiting) continue
    if (mine(task, project) !== true) continue
    results.push(await runTask({ task, root: queueRoot, watch, logger, now: stamp, spvQueueDir }))
  }
  for (const orphan of await orphanedClaims(queueRoot, logger)) {
    if (crashedClaim(orphan, now, refeedMs) !== true) continue
    if (mine(orphan, project) !== true) continue
    results.push(await runTask({ task: orphan, root: queueRoot, watch, logger, now: stamp, refeed: true, spvQueueDir }))
  }
  const nudged = await nudgeOverdueQuestions({ root: queueRoot, watch, logger, now: stamp })
  // 最后才递 `inbox/`：结束通知不该排在正在跑的任务前面抢走会话的注意力。
  const inbox = await deliverSpvInbox({ root: queueRoot, watch, logger, now: stamp })
  // A task that has been pending for 30 minutes and was not consumed above is stuck, not queued.
  // `dataRoot` is absent for a hand-started host; the box check is then a no-op, never an error.
  const stale = await reportStalePending({
    root: queueRoot,
    project,
    dataRoot,
    now,
    staleMs,
    triggeredBy: 'consumer-poll',
    logger,
  }).catch(error => {
    warn(logger, `cannot report the stale pending tasks: ${error.message}`)
    return null
  })
  return { tasks: results, nudged, inbox, stale }
}

/**
 * `<root>/inbox/*.json` 是 `spv_subspv_message` 与结束/空回复/挂起/等待审查通知（`src/spv/inbox/ends.js`、
 * `silent.js`、`idle.js`、`ready.js`）共用的通道：写进来的
 * 是一句普通的话，由宿主交给 subspv 会话。以前没有消费者，消息只能躺在那里等 `subspvStatus()` 显示；
 * 这里补上投递，并按消息文件里的 `deliveredAt` 保证「每条只说一次」——投递失败不打标记，下一轮重试。
 */
async function deliverSpvInbox({ root, watch, logger, now }) {
  const messages = await readSpvMessages(root).catch(error => {
    warn(logger, `cannot read the subspv inbox: ${error.message}`)
    return []
  })
  const delivered = []
  for (const message of messages) {
    if (typeof message?.body !== 'string' || message.body.trim() === '') continue
    if (message[DELIVERED_FIELD] !== undefined) continue
    try {
      await watch.prompt(message.body)
    } catch (error) {
      warn(logger, `cannot deliver subspv inbox message ${message.id}: ${error.message}`)
      continue
    }
    try {
      await markDelivered(root, message, now)
    } catch (error) {
      // 标记写不进去只意味着下一轮可能再说一次；投递本身已经发生。
      warn(logger, `cannot mark subspv inbox message ${message.id} delivered: ${error.message}`)
    }
    delivered.push(message.id)
  }
  return delivered
}

/**
 * 投递标记写回消息文件（队列 op 的 update-task：同一个原子写路径，文件名仍是数字，`readSpvMessages()`
 * 照常读得到，`subspvStatus().inbox` 也会显示它已经递过）。
 */
async function markDelivered(root, message, now) {
  const file = message.file
  if (typeof file !== 'string' || file === '') throw new Error('the message has no file')
  await subspvQueueOp({ op: 'update-task', file, patch: { [DELIVERED_FIELD]: now } })
}

/** `done/` 里所有停在 `processing` 的任务：只可能是崩溃遗留，正常路径结束时会写 `doneAt`。 */
async function orphanedClaims(root, logger) {
  const dir = join(root, 'done')
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const tasks = []
  for (const name of names.filter(item => item.endsWith('.json') && !item.startsWith('.')).sort()) {
    try {
      const task = await readTask(join(dir, name))
      if (task !== null && typeof task === 'object' && task.state === TASK_STATES.processing) tasks.push(task)
    } catch (error) {
      warn(logger, `ignoring unreadable done task ${name}: ${error.message}`)
    }
  }
  return tasks
}

/** 催办到期问题：`deadlineAt` 已过、没解决、没催过，就 `prompt()` 一次并打标记。 */
async function nudgeOverdueQuestions({ root, watch, logger, now }) {
  const questions = await readQuestions(root, { logger }).catch(() => [])
  const nudged = []
  for (const question of questions) {
    if (question.resolvedAt !== null && question.resolvedAt !== undefined) continue
    if (question[NUDGED_FIELD] !== undefined) continue
    const deadline = Date.parse(question.deadlineAt ?? '')
    if (!Number.isFinite(deadline) || Date.parse(now) < deadline) continue
    try {
      await watch.prompt(renderQuestionPrompt(question, { now }))
      await markNudged(root, question, now)
      nudged.push(question.id)
    } catch (error) {
      warn(logger, `cannot nudge question ${question.id}: ${error.message}`)
    }
  }
  return nudged
}

/** `questions/<id>.json` 是纯文件（没有队列 op）；催办标记合并回原文件。 */
async function markNudged(root, question, now) {
  const file = question.file ?? join(root, 'questions', `${question.id}.json`)
  const current = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(`${file}.nudge`, `${JSON.stringify({ ...current, [NUDGED_FIELD]: now }, null, 2)}\n`, 'utf8')
  await rename(`${file}.nudge`, file)
}

/** 插件入口：起一个 unref 的 timer，插件卸载时清掉；首轮立刻跑一次。 */
export function apply(ctx, config = {}) {
  const project = String(config.project ?? process.env.WHEELCHAIR_SUBSPV_PROJECT ?? '').trim()
  if (project === '') {
    throw new Error('subspv-consumer needs a project: set WHEELCHAIR_SUBSPV_PROJECT or config.project')
  }
  const stateDir = String(config.stateDir ?? process.env.WHEELCHAIR_SUBSPV_STATE_DIR ?? '').trim()
  const root = queueRootOf({ project, stateDir })
  // 失败通知走 SPV 会话真正监听的通道：`<stateDir>/spv` 的 outbox（`SPV_QUEUE_DIR` 或
  // `WHEELCHAIR_SUBSPV_STATE_DIR` 下的 `spv/`，与 `queueDirs()` 的推导一致）。解析不到时
  // `notify()` 会 warn 并退回用户收件箱——不静默。
  const spvQueueDir = String(config.spvQueueDir ?? '').trim() || (stateDir !== '' ? join(stateDir, 'spv') : '')
  const logger = ctx?.logger ?? console
  const watch = ctx?.subspvWatch
  if (watch === undefined || typeof watch.ask !== 'function' || typeof watch.prompt !== 'function') {
    throw new Error('subspv-consumer needs the subspv-watch plugin (`ctx.subspvWatch`)')
  }
  const interval = pollMsOf(process.env)
  // The staleness threshold is read once (`WHEELCHAIR_SUBSPV_PENDING_STALE_MS`); a malformed value is the
  // default, never an error. Resolve the box data root LAZILY, because `box.js` owns that derivation and
  // may (correctly) refuse a path resolved from a ticket clone: a refusal must cost the check, not pollOnce.
  let dataRoot = null
  const boxRoot = () => {
    if (dataRoot === null) {
      dataRoot = String(config.dataRoot ?? '').trim()
      if (dataRoot === '') {
        try {
          dataRoot = resolveBoxRoot({ env: process.env }).root
        } catch (error) {
          warn(logger, `stale pending check disabled: cannot resolve the wca-box root (${error.message})`)
          dataRoot = ''
        }
      }
    }
    return dataRoot
  }
  const staleMs = stalePendingMsOf(process.env)
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      await pollOnce({ root, project, watch, logger, dataRoot: boxRoot(), staleMs, spvQueueDir })
    } catch (error) {
      warn(logger, `poll failed: ${error.message}`)
    } finally {
      busy = false
    }
  }
  // The heartbeat is written here, by the plugin whose `apply()` just proved `project`/`stateDir`/
  // `ctx.subspvWatch` are all present: that is the evidence `subspv status` needs to tell a mounted host
  // from a live process whose plugins never came up. It has its OWN timer, not `pollOnce`: `pollOnce`
  // awaits `ask` for a whole task, so a tick-driven heartbeat would go stale during any long task and
  // report a healthy host as crippled. `Math.min(interval*2, 5_000)` keeps a default 2 s host at 4 s and
  // a slow one at 5 s, both well inside `HEARTBEAT_STALE_MS` (15 s). A failed write is one warning: the
  // host keeps working, and `status` will say what it cannot see.
  const beat = () => {
    writeHeartbeat(root, { pid: process.pid, project, stateDir }).catch(error => {
      warn(logger, `cannot write the heartbeat: ${error.message}`)
    })
  }
  ctx.effect(() => {
    const timer = setInterval(tick, interval)
    timer.unref?.()
    void tick()
    return () => clearInterval(timer)
  }, 'subspv-consumer interval')
  const heartbeatMs = Math.min(interval * 2, 5_000)
  ctx.effect(() => {
    const timer = setInterval(beat, heartbeatMs)
    timer.unref?.()
    beat()
    return () => clearInterval(timer)
  }, 'subspv-consumer heartbeat')
  return { project, root, interval, heartbeatMs, tick, beat, heartbeatStaleMs: HEARTBEAT_STALE_MS }
}
