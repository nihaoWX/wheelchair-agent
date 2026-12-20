/**
 * 往 `<queue>/pending/` 写一个任务文件：SPV agent 让 superagent 侧开始干活的唯一方式。
 *
 * 记录形状就是 `src/superagent/spv.js:triggerOf` 读的那个；`spv_dispatch` 工具与 `wheelchair-agent dispatch` 都走这里，
 * 所以队列格式只有一份实现。
 * `project` 会进入 Trigger 的 meta，并在派发前用来把该部署的 `executor.prepare` 补成
 * `wheelchair-agent prepare --project <project>`；prepare 的项目身份来自部署，不再经过执行环境变量。
 * 可选的 `preset` 同样随 spread 进入 meta（`trigger.meta.preset`），由 superagent 决定 worker 跑哪个 dsh
 * agent preset；省略时 superagent 用自己的默认值。
 *
 * 同一个队列也承载 `message_worker`：给**已经活着**的 ticket 发一条消息。消息任务带 `kind: 'message'`，由
 * `src/superagent/spv.js` 的 `triggerOf` 标成 `liveOnly: true`（仍然 `human: true`，所以既有的 worker 能把它当人的
 * 消息收下）；dsh-superagent 的 intake 靠这个标记保证：它只投给该线程上活着的 ticket，绝不 resume 已结束的
 * ticket，没有活 ticket 时也不会进 Eval 凭空造新票。消息和派活任务共用 `pending/` 与同一种原子写入，但消息用
 * 独占 link 创建、带 attempt 锁，写入前先查 open tickets，没有活 ticket 就一个字节都不写。消息的 id 由线程/票据 +
 * attemptKey 决定，判重与写入在同一把 attempt 锁里完成，所以重试同一 attemptKey 天然只送达一次；dsh-superagent 对同
 * id 不同正文是静默丢弃，这里则读到已存在的那条并比较正文，不同就报错。消息写入不产生新的 hook 事件：它不是一次
 * 派活，hook 消费者不该被它触发。
 */
import { createHash, randomUUID } from 'node:crypto'
import { access, link, mkdir, open, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { markDispatchFailed, recordDispatch } from '../shared/dispatch-ledger.js'
import { writeHookSpoolEvent } from '../shared/hooks.js'
import { dirsOf } from '../shared/queue.js'
import { PROJECT_PATTERN } from '../shared/deployments.js'
import { DEFAULT_ACTOR_NAME, DEFAULT_SOURCE, ensureAllowed, ensureExecutorPrepare } from './deployment-policy.js'
import { deploymentState } from './health.js'
import { openTickets } from './liveness/tickets.js'
import { writeTaskRecord } from './queue-write.js'
import { deploymentUrl, runDeploymentService } from './service-instance.js'
import { deploymentForQueue, messageTargetsFor } from './targets.js'
import { stopTicketTool } from './ticket-command.js'

/**
 * 本工具写的任务固定携带的身份，以及它**不**作为参数接受的原因。
 *
 * `spv` 的 Source 策略只有在 `actor.id` 位于 `allowed` 名单（缺省 `operator`）时才把任务当作 explicit 请求直接接单。
 * 任务文件只是磁盘上的普通 JSON，任何能写队列的东西都可以声称任何身份——包括刚刚跑完上一个任务的 worker 的身份。
 * 让模型自己选 `actor`，就是把"谁下的令"变成 worker 可控制的值，策略随之失效。SPV preset 是操作者本人的对话入口，
 * 所以它的任务就是 operator 的任务；其他写入方必须走自己的 Source 和自己的许可名单。
 */
export const ACTOR = 'operator'

/** 队列线程名：短、可作文件名、可作 `spv:<id>` Thread key。 */
const THREAD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** dsh agent preset id 的形状（`standard` / `minimal` / `ptc` / `cordis` 都是小写字母、数字与连字符）。 */
const PRESET_PATTERN = /^[a-z0-9][a-z0-9-]*$/
/** 任务正文上限；远低于模型单次请求预算。 */
const TASK_LIMIT = 20000

/** 校验 `project` 并返回规范形式；非法时给出含可接受写法的错误。 */
export function checkProject(value) {
  const project = String(value ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (project === '') {
    throw new Error(
      'project is required: the superagent executor clones the named project before a worker starts, so it ' +
        'cannot be omitted. Pass "tools/<name>" or "research/<name>", for example "tools/wheelchair-agent".',
    )
  }
  if (!PROJECT_PATTERN.test(project)) {
    throw new Error(
      `invalid project ${JSON.stringify(project)}: expected "tools/<name>" or "research/<name>" with a plain ` +
        'name, because the executor clones exactly that directory of the bioagentforge workspace before a ' +
        'worker starts. Retry with a value like "tools/wheelchair-agent" or "research/<name>".',
    )
  }
  return project
}

/** 校验 `thread` 并返回规范形式；省略时为 `main`。 */
export function checkThread(value) {
  const thread = String(value ?? '').trim()
  if (thread === '') return 'main'
  if (!THREAD_PATTERN.test(thread)) {
    throw new Error(
      `invalid thread ${JSON.stringify(thread)}: use 1-64 characters from A-Z a-z 0-9 . _ -, starting with a ` +
        'letter or digit. The thread names a queue Thread (spv:<thread>) and a reply is read back by that same ' +
        'name, so it must be a single filename-safe word; "main", "parser" or "t-42" all work.',
    )
  }
  return thread
}

/**
 * 校验可选的 `preset` 并返回规范形式；省略/空串返回 `undefined`，表示让 superagent 用它的默认 worker preset。
 *
 * 只校验 id 的形状，**不校验 preset 是否存在**：registry 在 superagent 侧，本包不该耦合进去。
 */
export function checkPreset(value) {
  const preset = String(value ?? '').trim()
  if (preset === '') return undefined
  if (!PRESET_PATTERN.test(preset)) {
    throw new Error(
      `invalid preset ${JSON.stringify(preset)}: this is a dsh agent preset id, e.g. "cordis" / "ptc" / ` +
        '"standard", written as lowercase letters, digits and hyphens. Omit it to use the superagent default ' +
        'worker preset.',
    )
  }
  return preset
}

/** 校验 `task` 并返回去空白后的正文；空正文直接报错说明什么才算可用的任务。 */
export function checkTask(value) {
  const task = String(value ?? '').trim()
  if (task === '') {
    throw new Error(
      'task is required: describe in natural language what the superagent worker should do. It runs with its ' +
        'own file access and reports back once, so name the outcome and how to verify it, e.g. "add a test for ' +
        'the queue reader and run it".',
    )
  }
  if (task.length > TASK_LIMIT) {
    throw new Error(
      `task is ${task.length} characters, over the ${TASK_LIMIT} limit. A superagent task is one self-contained ` +
        'piece of work: split it into several dispatches on the same thread, or point the worker at a file that ' +
        'carries the detail.',
    )
  }
  return task
}

/**
 * 原子写入一个任务文件并返回 Source 将读到的记录。
 * 临时文件名以点开头，Source 扫描 `pending/` 时会跳过，因此半写的文件不可能被取走。
 */
export async function submitTask(
  dirs,
  { project, task, thread, preset, source = 'spv_tools', target = 'worker', ledgerActor, parentId = null, ledger = {} },
) {
  const id = randomUUID().replaceAll('-', '')
  const record = {
    id,
    thread,
    text: task,
    at: new Date().toISOString(),
    source,
    project,
    actor: ACTOR,
  }
  // 省略时不要留下 `preset: undefined`：下游按 `trigger.meta.preset` 取值，缺省即用 superagent 的默认 preset。
  if (preset !== undefined) record.preset = preset
  // The ledger row is the durable "this dispatch exists" record; write it BEFORE the pending file so
  // a refused ledger row cannot leave a task the Source would accept behind our back. A degraded
  // ledger (binary missing, storage error) deliberately falls through to the queue write.
  const ledgerInput = {
    id,
    parent_id: parentId ?? null,
    actor:
      ledgerActor ??
      (source === 'cli' ? 'operator' : source === 'subspv_tools' ? `subspv:${project}` : 'spv'),
    target,
    project,
    thread,
    ask: task,
  }
  await recordDispatch(ledgerInput, ledger ?? {})
  try {
    await writeTaskRecord(dirs, record)
  } catch (error) {
    // The row exists but the Source will never see the task. Mark it failed and leave an anomaly so
    // the ledger cannot keep a phantom `dispatched` row that only a manual `get` would reveal.
    await markDispatchFailed(
      ledgerInput,
      `cannot write pending/${id}.json: ${error?.message ?? error}`,
      ledger ?? {},
    )
    // The caller cannot otherwise name the row a failed queue write left behind; the id is the
    // handle `get` needs to show its state.
    if (error !== null && typeof error === 'object') error.dispatchId = id
    throw error
  }
  // 任务已经原子落盘（core path 完成），spool 只是额外副作用：写不进去也不影响派活，writer 永不抛。
  writeHookSpoolEvent(
    'spv.dispatch',
    {
      taskId: record.id,
      thread: record.thread,
      project: record.project,
      text: record.text,
      ...(record.preset === undefined ? {} : { preset: record.preset }),
      at: record.at,
    },
    { eventId: `dispatch:${record.id}` },
  )
  return record
}

/** 消息任务 id 的前缀；id 只由地址 + attemptKey 决定（正文不进 id），所以同一 attemptKey 永远对应同一个文件。 */
const MESSAGE_PREFIX = 'msg-'
/** 消息正文与任务正文同一上限。 */
const MESSAGE_TEXT_LIMIT = TASK_LIMIT
/** attemptKey 形状：可作文件名/日志键；允许调用方用业务键，不强制 UUID。 */
const ATTEMPT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
/** ticket id 形状：dsh-superagent 的 id 是 hex，这里只要求一个 URL/日志安全的短词。 */
const TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
/** 等 orchestrator 从 `pending/` 取走消息的上限；超时只报告状态，绝不重写文件。 */
const MESSAGE_CONSUME_TIMEOUT_MS = 5000
const MESSAGE_POLL_MS = 100
/** dsh-superagent 的 Thread key 形如 `spv:<thread>`，与 `src/superagent/spv.js` 的 `threadOf` 一致。 */
const THREAD_KEY_PREFIX = 'spv:'

/** 校验消息正文并返回去空白后的文本；空文本不是一条可投递的消息。 */
function checkMessageText(value) {
  const message = String(value ?? '').trim()
  if (message === '') {
    throw new Error(
      'text is required: message_worker delivers one message to a worker that is already live, so the text ' +
        'must say what the worker should know or do now. To start new work, use dispatch_worker or ' +
        'dispatch_subspv instead.',
    )
  }
  if (message.length > MESSAGE_TEXT_LIMIT) {
    throw new Error(
      `text is ${message.length} characters, over the ${MESSAGE_TEXT_LIMIT} limit. A message is a correction, ` +
        'constraint or decision for a live worker: keep it to the point, or point the worker at a file that ' +
        'carries the detail.',
    )
  }
  return message
}

/** 校验可选的 ticket 并返回规范形式；省略/空串返回 `undefined`。 */
function checkTicket(value) {
  const ticket = String(value ?? '').trim()
  if (ticket === '') return undefined
  if (!TICKET_PATTERN.test(ticket)) {
    throw new Error(
      `invalid ticket ${JSON.stringify(ticket)}: pass the exact id shown by queue_wca_status or the ticket ` +
        'list, e.g. "9cb9b595a9413290caa8385a91c3b9b9". Omit it to address every live ticket on the thread.',
    )
  }
  return ticket
}

/** 校验可选的 attemptKey 并返回规范形式；省略/空串返回 `undefined`（调用方会生成一次性键）。 */
function checkAttemptKey(value) {
  const attemptKey = String(value ?? '').trim()
  if (attemptKey === '') return undefined
  if (!ATTEMPT_KEY_PATTERN.test(attemptKey)) {
    throw new Error(
      `invalid attemptKey ${JSON.stringify(attemptKey)}: use 1-128 characters from A-Z a-z 0-9 . _ : -, ` +
        'starting with a letter or digit. Reuse the same value to retry the same message exactly once, or ' +
        'omit it and every call is a new message.',
    )
  }
  return attemptKey
}

function digestOf(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/**
 * 一次投递尝试的稳定摘要。它同时进文件名与返回的接受键：同一地址（thread/ticket）+ 同一 attemptKey
 * 永远得到同一摘要，重试因此能在写之前就发现。
 */
function attemptDigest({ thread, ticket, attemptKey }) {
  return digestOf('message-attempt', thread, ticket ?? null, attemptKey).slice(0, 16)
}

/**
 * 消息任务的 id：`msg-<attempt>`，每次 attempt 只有一个文件。
 *
 * dsh-superagent 以 Trigger id（`spv:<queueId>`，queueId 就是文件名去掉 `.json`）去重；同 id 换正文会被
 * **静默丢弃**（intake.ts:23 的 duplicate 分支）。这里靠**独占创建**保证同 id 永不换正文：文件只在不存在时
 * 创建，已存在就读取原文比较——同一 attemptKey 重试只会拿到同一条，改了正文则在写之前报错。
 * （正文摘要不进 id：它区分不了并发同 key 的两条不同正文，反而会让两条都入队；见 `submitMessage`。）
 */
function messageIdOf({ thread, ticket, attemptKey }) {
  return `${MESSAGE_PREFIX}${attemptDigest({ thread, ticket, attemptKey })}`
}

/**
 * 消息任务的独占写入：完整临时文件 + `link` 到 `pending/<id>.json`。
 *
 * `link` 是原子的「不存在才创建」；同 id 已存在时抛 EEXIST，调用方据此判断这条消息已经入过队。不能用
 * `rename`（`writeTaskRecord` 那种）：它会覆盖，两个并发写者就会把同一条消息的正文互相替换。
 * 临时文件名带随机后缀：同 id 的并发写者各写各的临时文件，只有一条能 link 成功。
 */
async function writeNewTaskRecord(dirs, record) {
  await mkdir(dirs.pending, { recursive: true })
  const temporary = join(dirs.pending, `.${record.id}.${randomUUID()}.tmp`)
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  let created = true
  try {
    await link(temporary, join(dirs.pending, `${record.id}.json`))
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    created = false
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
  return created
}

/** 读回同 id 的消息记录（pending、done、或被隔离的 `.bad`）；没有就是 null。 */
async function readMessageRecord(dirs, id) {
  const files = [
    join(dirs.pending, `${id}.json`),
    join(dirs.done, `${id}.json`),
    join(dirs.done, `${id}.json.bad`),
  ]
  for (const file of files) {
    let body
    try {
      body = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw new Error(
        `could not read the deployment queue to verify message ${id} (${error?.code ?? 'unknown error'}); ` +
          'use the same attemptKey to retry safely.',
      )
    }
    try {
      return JSON.parse(body)
    } catch {
      continue
    }
  }
  return null
}

/** 队列写入的系统错误不带内部路径：调用方只需要知道“没写进去”与错误类别。 */
function queueWriteFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : 'unknown error'
  return new Error(`could not write the message into the deployment queue (${code}). Nothing was queued.`)
}

/**
 * 每个 attempt 一把文件锁，序列化“判重 + 写入”这一整段。
 *
 * 只靠“写前扫描”有 TOCTOU：两个并发写者都扫到空目录，于是各写一条同 attemptKey 的消息。独占创建
 * （`writeNewTaskRecord`）只挡住“文件还在 pending/”的那一小段——文件被 orchestrator 取走进 done/ 之后，
 * 后来的写者又能创建同名文件。锁覆盖整段判定，所以同一 attemptKey 永远只有第一条被写入。
 *
 * 锁放在队列根的 `.message-locks/<attempt>`（watcher 只读 pending/，不会看见它）。锁只在写入期间持有，
 * 正常结束/抛错都在 finally 里删除；进程被杀留下的空锁超过 60s 视为废弃，下一次调用会先清掉这些过期锁，
 * 正常退出时如果目录已空就顺手删掉目录。正在写的锁最多等 2s 再报错。
 */
async function withAttemptLock(dirs, attempt, run) {
  const lockRoot = join(dirs.pending, '..', '.message-locks')
  await mkdir(lockRoot, { recursive: true })
  await pruneStaleAttemptLocks(lockRoot)
  const lock = join(lockRoot, attempt)
  const deadline = Date.now() + 2_000
  for (;;) {
    let handle
    try {
      handle = await open(lock, 'wx', 0o644)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // The previous holder removed the empty lock directory after its own lock; recreate it and retry.
        await mkdir(lockRoot, { recursive: true }).catch(() => {})
        continue
      }
      if (error?.code !== 'EEXIST') throw queueWriteFailure(error)
      if (await staleLock(lock)) {
        await rm(lock, { force: true })
        continue
      }
      if (Date.now() > deadline) {
        throw new Error(
          'another message_worker call with this attemptKey is still writing; retry shortly. Nothing was queued.',
        )
      }
      await new Promise(resolve => setTimeout(resolve, 5))
      continue
    }
    try {
      return await run()
    } finally {
      await handle.close().catch(() => {})
      await rm(lock, { force: true }).catch(() => {})
      await rmdir(lockRoot).catch(() => {})
    }
  }
}

/** Remove lock files a killed writer left behind (older than 60s); errors are left for the open path to report. */
async function pruneStaleAttemptLocks(lockRoot) {
  let entries
  try {
    entries = await readdir(lockRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw queueWriteFailure(error)
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const lock = join(lockRoot, entry.name)
    if (!(await staleLock(lock))) continue
    await rm(lock, { force: true }).catch(() => {})
  }
}

async function staleLock(lock) {
  try {
    return Date.now() - (await stat(lock)).mtimeMs > 60_000
  } catch (error) {
    // 锁刚被持有者删掉：下一轮重新抢，不算错误。
    if (error?.code === 'ENOENT') return true
    throw queueWriteFailure(error)
  }
}

async function fileExists(file) {
  try {
    await access(file)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/**
 * 写一条消息任务；同一次 attempt 只存在一个文件。
 *
 * 判重与写入在 `withAttemptLock` 里串行完成：同一 attemptKey 的并发调用，第二个进来时第一个的文件已经在
 * pending/ 或 done/ 里，读到后就按正文判断——相同 = duplicate，不同 = 直接报错。文件本身用独占 link 创建
 * （`writeNewTaskRecord`），所以即便有别的写者绕过锁，也不会覆盖已存在的那条。
 */
export async function submitMessage(dirs, { project, thread, ticket, text, attemptKey, source = 'spv_tools' }) {
  const id = messageIdOf({ thread, ticket, attemptKey })
  const record = {
    id,
    kind: 'message',
    thread,
    text,
    at: new Date().toISOString(),
    source,
    actor: ACTOR,
  }
  if (project !== undefined) record.project = project
  if (ticket !== undefined) record.ticket = ticket
  return withAttemptLock(dirs, attemptDigest({ thread, ticket, attemptKey }), async () => {
    const existing = await readMessageRecord(dirs, id)
    if (existing !== null) {
      if (existing.text === text) return { record: existing, duplicate: true }
      throw new Error(
        `attemptKey ${JSON.stringify(attemptKey)} was already used on thread "${thread}"` +
          `${ticket === undefined ? '' : ` for ticket ${ticket}`} with different text; retry the original ` +
          'message byte-for-byte, or use a new attemptKey for a new message. Nothing was queued.',
      )
    }
    let created
    try {
      created = await writeNewTaskRecord(dirs, record)
    } catch (error) {
      throw queueWriteFailure(error)
    }
    if (created) return { record, duplicate: false }
    // 锁外写者抢先创建了同一 id：读回它的记录再判断，不再重复投递。
    const raced = await readMessageRecord(dirs, id)
    if (raced === null) {
      throw new Error(
        `message ${id} was created and then vanished before it could be verified. Nothing new was queued; ` +
          'retry with a fresh attemptKey.',
      )
    }
    if (raced.text === text) return { record: raced, duplicate: true }
    throw new Error(
      `attemptKey ${JSON.stringify(attemptKey)} was already used on thread "${thread}" with different text; ` +
        'Nothing was queued.',
    )
  })
}

/**
 * `pending/` 里的文件被 orchestrator 改名进 `done/` 就是“它把文件取走了”的唯一可靠信号；被隔离的
 * `done/<id>.json.bad` 也算取走（不会再投递，但也不在 pending 里等）。文件凭空消失同样算取走（可能有别的
 * 清理者），但不把“还在 pending”说成成功。目录读失败（权限/IO）按“还不知道”处理：宁可报 queued，
 * 也不要把一个没被取走的文件说成 consumed。
 */
async function messageConsumption(dirs, id) {
  try {
    if (await fileExists(join(dirs.pending, `${id}.json`))) return 'pending'
    for (const file of [join(dirs.done, `${id}.json`), join(dirs.done, `${id}.json.bad`)]) {
      if (await fileExists(file)) return 'delivered'
    }
    return 'missing'
  } catch {
    return 'pending'
  }
}

async function waitForMessageConsumption(dirs, id, { timeoutMs, pollMs }) {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    const state = await messageConsumption(dirs, id)
    if (state !== 'pending') return state
    if (Date.now() >= deadline) return 'pending'
    await new Promise(resolve => setTimeout(resolve, Math.max(10, pollMs)))
  }
}

/** 一个 ticket 的 Thread key 列表；兼容 `threads: [{key}]` 与 `threads: ["spv:x"]` 两种投影。 */
function threadKeysOf(ticket) {
  const threads = Array.isArray(ticket?.threads) ? ticket.threads : []
  const keys = threads
    .map(thread => (typeof thread === 'string' ? thread : thread?.key))
    .filter(key => typeof key === 'string' && key !== '')
  if (keys.length === 0 && typeof ticket?.thread === 'string' && ticket.thread !== '') keys.push(ticket.thread)
  return keys
}

/** ticket 上的 spv 线程名（去掉 `spv:` 前缀）；没有则空列表。 */
function spvThreadsOf(ticket) {
  return threadKeysOf(ticket)
    .filter(key => key.startsWith(THREAD_KEY_PREFIX))
    .map(key => key.slice(THREAD_KEY_PREFIX.length))
}

/** 一份部署的 open tickets；HTTP 或注入实现失败都只记为 problem，让调用方报"没有活 ticket"的完整原因。 */
async function probeTarget(target, openTicketsImpl) {
  const list = typeof openTicketsImpl === 'function' ? openTicketsImpl : openTickets
  try {
    const listed = await list({ port: target.port, project: target.project })
    return {
      ...target,
      tickets: Array.isArray(listed?.tickets) ? listed.tickets : [],
      problem: typeof listed?.error === 'string' ? listed.error : undefined,
    }
  } catch (error) {
    return { ...target, tickets: [], problem: error?.message ?? String(error) }
  }
}

function targetName(target) {
  return target.project === undefined || target.project === '' ? target.root : target.project
}

function whereOf(probed) {
  return probed
    .map(target => {
      const port = target.port === null || target.port === undefined ? 'no port' : `port ${target.port}`
      return `${targetName(target)} (${port}${target.problem === undefined ? '' : `; ${target.problem}`})`
    })
    .join('; ')
}

function noLiveError({ thread, ticket, probed }) {
  const subject = ticket === undefined ? `thread "${thread}"` : `ticket ${ticket}`
  return new Error(
    `there is no live worker (没有在跑的 worker) for ${subject}: no live open ticket (running, queued, waiting, ` +
      `blocked or failed) matched in ${probed.length} deployment${probed.length === 1 ? '' : 's'} (${whereOf(probed)}). ` +
      'Nothing was queued: an ended ticket is never resumed by a message, and a message into an empty queue would ' +
      'create a ticket nobody asked for. Dispatch a worker on that thread first, or pass the id of a live ticket.',
  )
}

/**
 * 解析消息该投给哪份部署、哪些 ticket。
 *
 * 调用方没有任何 project 参数，所以唯一可信的来源是各部署 registry 条目 + 各自的 open tickets：
 *   - 给了 ticket：它必须活着，且只能属于一份部署；
 *   - 只给 thread：该线程上所有活 ticket 都收到（广播）；若同一线程在多份部署里都有活 ticket，则拒绝猜，
 *     要求用 ticket 指定（写错项目比报错代价高）。
 * 返回的 `thread` 是最终写进队列的线程名（ticket 模式未传 thread 时取自 ticket 自身）。
 */
async function routeMessage({ targets, thread, ticket, openTicketsImpl }) {
  const list = typeof targets === 'function' ? await targets() : targets
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(
      'message_worker found no deployment to deliver to: the deployment registry has no queue. Run ' +
        '"wheelchair-agent deployment list" and start the deployment that owns the worker, then retry. ' +
        'Nothing was queued.',
    )
  }
  const probed = await Promise.all(list.map(target => probeTarget(target, openTicketsImpl)))
  if (ticket !== undefined) {
    const found = []
    for (const target of probed) {
      const live = target.tickets.find(item => String(item?.id ?? '') === ticket)
      if (live !== undefined) found.push({ target, ticket: live })
    }
    if (found.length === 0) throw noLiveError({ ticket, probed })
    if (found.length > 1) {
      throw new Error(
        `ticket ${ticket} is live in ${found.length} deployments (${found.map(item => targetName(item.target)).join(', ')}); ` +
          'a ticket belongs to one orchestrator, so this is unexpected. Nothing was queued; retry after the ' +
          'duplicate deployment is removed.',
      )
    }
    const { target, ticket: live } = found[0]
    const threads = spvThreadsOf(live)
    if (thread !== undefined && !threads.includes(thread)) {
      throw new Error(
        `ticket ${ticket} is not subscribed to thread "${thread}" (its spv threads: ${threads.join(', ') || 'none'}); ` +
          'a message is delivered through a thread, so choose one the ticket actually watches. Nothing was queued.',
      )
    }
    if (thread === undefined && threads.length !== 1) {
      throw new Error(
        `ticket ${ticket} watches ${threads.length === 0 ? 'no spv thread' : `several spv threads (${threads.join(', ')})`}; ` +
          'pass "thread" to choose which one the message is written on. Nothing was queued.',
      )
    }
    return { target, thread: thread ?? threads[0], tickets: [String(live.id)] }
  }
  const matches = []
  for (const target of probed) {
    const live = target.tickets.filter(item => threadKeysOf(item).includes(`${THREAD_KEY_PREFIX}${thread}`))
    if (live.length > 0) matches.push({ target, tickets: live.map(item => String(item.id)) })
  }
  if (matches.length === 0) throw noLiveError({ thread, probed })
  if (matches.length > 1) {
    const listed = matches
      .map(match => `${targetName(match.target)} [${match.tickets.join(', ')}]`)
      .join('; ')
    throw new Error(
      `thread "${thread}" has live workers in ${matches.length} deployments (${listed}); pass "ticket" so the ` +
        'message goes to exactly one of them. Nothing was queued.',
    )
  }
  return { target: matches[0].target, thread, tickets: matches[0].tickets }
}

/**
 * 投递一条消息的完整流程：校验 → 解析活 ticket → （注册部署）补 deployment policy → 原子写入 → 等消费。
 *
 * `resolveTargets`/`openTickets` 可注入：测试用它绕开 socket；生产路径分别来自
 * `src/spv/tools.js`（registry 全量）与 `src/subspv/tools.js`（本部署的 sub-spv 项目）。
 */
async function deliverMessage({
  targets,
  thread,
  ticket,
  text,
  attemptKey,
  source,
  openTickets: openTicketsImpl,
  consumeTimeoutMs = MESSAGE_CONSUME_TIMEOUT_MS,
  pollMs = MESSAGE_POLL_MS,
}) {
  const message = checkMessageText(text)
  const routed = await routeMessage({ targets, thread, ticket, openTicketsImpl })
  const attempt = attemptKey ?? randomUUID().replaceAll('-', '')
  const dirs = dirsOf(routed.target.root)
  let note
  if (routed.target.entry !== null && routed.target.entry !== undefined) {
    const admitted = await ensureDispatchAllowed({ entry: routed.target.entry })
    note = admitted.note
  }
  const { record, duplicate } = await submitMessage(dirs, {
    project: routed.target.project === '' ? undefined : routed.target.project,
    thread: routed.thread,
    ticket,
    text: message,
    attemptKey: attempt,
    source,
  })
  const consumption = await waitForMessageConsumption(dirs, record.id, {
    timeoutMs: consumeTimeoutMs,
    pollMs,
  })
  const consumed = consumption !== 'pending'
  return {
    id: record.id,
    thread: routed.thread,
    project: routed.target.project ?? '',
    tickets: routed.tickets,
    dedupeKey: attempt,
    consumed,
    state: consumed ? 'consumed' : 'queued',
    duplicate,
    ...(note === undefined ? {} : { note }),
  }
}

/**
 * 一个宿主可直接放进工具表的 `message_worker`。
 *
 * `config` 与 dispatch_worker 用的是同一份（queueDir / env / registry），`project` 只有 subspv 传：
 * 它把可投递范围限定到本宿主绑定的 worker 部署。超时与 openTickets 也走 config，测试才能不碰 socket。
 */
export function messageWorker(config = {}, { project, source = 'spv_tools' } = {}) {
  return messageWorkerTool({
    resolveTargets: () => messageTargetsFor(config, { project }),
    openTickets: config.openTickets,
    consumeTimeoutMs: config.messageConsumeTimeoutMs,
    pollMs: config.messagePollMs,
    source,
  })
}

/**
 * One host's `stop_ticket`: the same registry targets as `message_worker`, because a stop command is
 * addressed to the ticket's own orchestrator. `stopTicketTool` owns the validation, record shape and
 * rate limit; this factory only binds the deployment list and the test seams (`openTickets`, clock).
 */
export function stopTicket(config = {}, { project } = {}) {
  return stopTicketTool({
    resolveTargets: () => messageTargetsFor(config, { project }),
    openTickets: config.openTickets,
    endedTickets: config.endedTickets,
    windowMs: config.stopWindowMs,
    ttlMs: config.stopDeferTtlMs,
    now: config.now,
  })
}
/**
 * `message_worker` 的工具定义，SPV 与 subspv 共用；两个宿主只负责给自己的部署列表。
 *
 * 这里的描述就是模型看到的接口说明：它必须讲清"只发给活着的 open ticket（含 blocked/failed）、已结束票拒绝且
 * 不会被 resume、没有活票就报错"与 attemptKey 的语义，否则模型会把消息当成一次异步派活，或者用空队列凭空造 ticket。
 */
export function messageWorkerTool({
  resolveTargets,
  source = 'spv_tools',
  openTickets: openTicketsImpl,
  consumeTimeoutMs,
  pollMs,
} = {}) {
  if (typeof resolveTargets !== 'function') throw new Error('messageWorkerTool needs resolveTargets()')
  return {
    name: 'message_worker',
    description:
      'Deliver one message to worker tickets that are already live on a thread. Use it for a correction, an ' +
      'extra constraint, a decision or a heads-up; use dispatch_worker / dispatch_subspv to start new work, ' +
      'and expect results to arrive by themselves instead of reporting them here.\n\n' +
      'The message is written as a task into the deployment queue and delivered by the orchestrator as a ' +
      'mentioned human message: every live open ticket (running, queued, waiting, blocked or failed) on the ' +
      'thread receives the same input in one broadcast. A running worker gets it as a steer; a queued or idle one ' +
      'gets it on its next round; a blocked or failed one gets it as a person reply. An ended ticket is never ' +
      'resumed by a message. Pass "ticket" to address exactly one ticket; pass only "thread" to broadcast, and the ' +
      'result lists the ticket ids it went to.\n\n' +
      'Nothing is written unless the orchestrator reports a live open ticket: with no live worker the call fails, ' +
      'because an ended ticket must not be resumed and a message into an empty queue would create a ticket nobody ' +
      'asked for. A thread that is live in more than one deployment also fails; pass "ticket" then.\n\n' +
      'For retries pass the same "attemptKey": the same queued message (same id) is not written again, and the ' +
      'original id is returned. Reusing an attemptKey with different text is rejected instead of being silently ' +
      'dropped by the duplicate-id check. Omitting attemptKey generates a fresh one per call, so two calls with ' +
      'the same text are two messages.\n\n' +
      'After writing, the call briefly waits to see the orchestrator take the file out of pending/ and says so; ' +
      '"queued" means it is still there, not that it was lost.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: {
          type: 'string',
          description: 'The message for the worker(s): what changed, what to do now, or which decision was made.',
        },
        thread: {
          type: 'string',
          description: 'Thread whose live worker(s) receive it; defaults to "main" when no ticket is given. Must be an spv thread the ticket watches.',
        },
        ticket: {
          type: 'string',
          description: 'Exact live ticket id. Prefer this over thread to address one worker; when given, thread may be omitted.',
        },
        attemptKey: {
          type: 'string',
          description: 'Stable retry key for this message; same key + same text delivers once, same key + different text is rejected. Omit for a new message each call.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'thread', 'tickets', 'dedupeKey', 'consumed', 'state'],
        properties: {
          id: { type: 'string' },
          thread: { type: 'string' },
          project: { type: 'string', description: 'Deployment project; empty when the queue root is an explicit override with no registry entry.' },
          tickets: { type: 'array', items: { type: 'string' }, description: 'Live ticket ids that received the message.' },
          dedupeKey: { type: 'string', description: 'The attemptKey used (generated when the caller omitted it).' },
          consumed: { type: 'boolean', description: 'True once the orchestrator moved the file out of pending/; this does not prove the ticket accepted it.' },
          state: { type: 'string', enum: ['consumed', 'queued'] },
          duplicate: { type: 'boolean', description: 'True when this attemptKey had already been queued and nothing new was written.' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const recipients = value.tickets.length === 1
          ? `ticket ${value.tickets[0]}`
          : `${value.tickets.length} tickets (${value.tickets.join(', ')})`
        const head = value.duplicate
          ? `Message ${value.id} was already queued with attemptKey "${value.dedupeKey}"; nothing new was written.`
          : `Queued message ${value.id} on thread "${value.thread}" for ${recipients}` +
            `${value.project === '' ? '' : ` in ${value.project}`}.`
        const tail = value.consumed
          ? 'The orchestrator took it out of the queue; delivery to the worker is its next step.'
          : 'It is still in pending/ after the wait, so the orchestrator has not taken it yet; do not resend ' +
            'it (the same attemptKey returns this same message).'
        return [{ type: 'text', text: `${head}${value.note === undefined ? '' : ` Note: ${value.note}.`} ${tail}` }]
      },
    },
    async execute(args = {}) {
      const ticket = checkTicket(args.ticket)
      const hasThread = String(args.thread ?? '').trim() !== ''
      const thread = hasThread ? checkThread(args.thread) : ticket === undefined ? 'main' : undefined
      return deliverMessage({
        targets: resolveTargets,
        thread,
        ticket,
        text: args.text,
        attemptKey: checkAttemptKey(args.attemptKey),
        source,
        openTickets: openTicketsImpl,
        consumeTimeoutMs,
        pollMs,
      })
    },
  }
}

/** How long a freshly started instance may take to answer its health endpoint. */
const START_TIMEOUT_MS = 60_000
const START_POLL_MS = 250

/** The manager output, both streams, for classifying a non-zero exit. */
function managerOutput(child) {
  return `${child.stdout ?? ''}${child.stderr ?? ''}`.trim()
}

/** The manager output tail that explains a failed start without flooding the caller. */
function outputTail(child) {
  const text = managerOutput(child)
  return text === '' ? '' : `: ${text.split('\n').slice(-5).join(' | ')}`
}

/**
 * The accurate paused error. `started` says whether this call is what brought the instance up, so the message
 * never claims a start that did not happen; both forms give the same next step.
 */
function pausedMessage(entry, { started, problem }) {
  const state = started ? 'started but is paused' : 'is paused'
  return (
    `the deployment instance for ${JSON.stringify(entry.project)} ${state}` +
    `${problem === null ? '' : ` (${problem})`}: its GitHub source has no repository yet, so setup is waiting. ` +
    'Nothing was queued. Configure the deployment with ' +
    `"wheelchair-agent deployment setup --project ${entry.project}", then dispatch again.`
  )
}

/**
 * Make sure the deployment reading `root` is running before a task is written into its queue.
 *
 * Dispatch must not write `pending/<id>.json` first and hope the instance catches it: the task is handed to
 * the instance only once it is up. So this starts a stopped deployment with exactly the argv of
 * `wheelchair-agent service start` (same `serviceArgsFor` implementation) and waits for its own URL to answer.
 *
 * A reachable instance is not automatically able to take work: a deployment whose GitHub source has no
 * repository (setup: waiting, `repositoryUnset`, …) keeps its instance running but paused, and its queue has no
 * consumer. The readiness check therefore runs before the start and again after it, so a second dispatch to an
 * already-paused deployment is refused instead of reporting success.
 *
 * A non-zero manager exit is not automatically a failed start, either. `service start` starts the instance and
 * then exits 3 when the deployment is paused; reachable means report the paused (or other reported-exit) reason
 * and queue nothing, unreachable means the start itself failed. A queue that belongs to no registered
 * deployment has no instance to start; the caller keeps its single-service health check for that legacy case.
 */
export async function ensureDeploymentStarted(root, { env = process.env, timeoutMs = START_TIMEOUT_MS } = {}) {
  const entry = deploymentForQueue(root, { env })
  if (entry === null) return { entry: null, started: false }
  const url = deploymentUrl(entry)
  const before = await deploymentState(url)
  if (before.paused) {
    throw new Error(pausedMessage(entry, { started: false, problem: before.problem }))
  }
  if (before.alive) return { entry, started: false, url, health: before }

  const started = runDeploymentService(entry, ['start'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const status = started.status ?? 1
  const output = managerOutput(started)
  const tail = outputTail(started)

  // Probe once before looking at the exit code: a paused deployment leaves its instance running and still
  // makes `service start` exit non-zero, which is not a failed start.
  let last = await deploymentState(url)
  if (!last.alive && status !== 0) {
    throw new Error(
      `could not start the deployment instance for ${JSON.stringify(entry.project)}${tail}. ` +
        `Run "wheelchair-agent service status" from that project's checkout (or "wheelchair-agent service ` +
        'status --all") to diagnose it.',
    )
  }
  const deadline = Date.now() + timeoutMs
  while (!last.alive && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, START_POLL_MS))
    last = await deploymentState(url)
  }
  if (!last.alive) {
    const reason = last.reason === undefined ? '' : ` (${last.reason})`
    throw new Error(
      `the deployment instance for ${JSON.stringify(entry.project)} started but ${url} did not answer within ` +
        `${Math.round(timeoutMs / 1000)}s${reason}${tail}. Run "wheelchair-agent service status" from that ` +
        'project\'s checkout (or "wheelchair-agent service status --all") to diagnose it.',
    )
  }
  // The manager's own output still explains a paused deployment when the state document is unavailable.
  if (last.paused || (status !== 0 && /setup:\s*waiting/.test(output))) {
    throw new Error(pausedMessage(entry, { started: true, problem: last.problem }))
  }
  if (status !== 0) {
    throw new Error(
      `the deployment instance for ${JSON.stringify(entry.project)} started but the manager reported exit ` +
        `${status}${tail}. Nothing was queued; run "wheelchair-agent service status" from that project's ` +
        'checkout (or "wheelchair-agent service status --all") to check it.',
    )
  }
  return { entry, started: true, url, health: last }
}

/**
 * 在写任务文件之前，确认这份部署的 spv Source 真的会接单、worker 也真的会先 clone。
 *
 * `ensureDeploymentStarted()` 只证明实例活着；策略是另一份每部署独立的配置。空 `policy.sources` 会让任务以
 * `not_a_member` 被 ignore，而派单方完全看不出来；空 `executor.prepare` 则会让 worker 在没 clone 的空目录里
 * 开跑。两者都让「派单成功」不等于「superagent 会处理」。这里补上 `operator`（或调用方给的身份）与默认
 * prepare，补不上就抛错，调用方因此不会写队列，也就不会报成功。
 *
 * 返回的 `note` 只在这次真的补了 allowed 或 prepare 时存在，供工具/CLI 告诉操作者配置被自动修好了。
 */
export async function ensureDispatchAllowed(target, {
  source = DEFAULT_SOURCE,
  id = ACTOR,
  name = DEFAULT_ACTOR_NAME,
  timeoutMs,
} = {}) {
  // 纯 SPV_QUEUE_DIR 覆盖的旧队列没有注册部署，也就没有面板可查；保留旧路径的行为。
  if (target === null || target === undefined || target.entry === null) return { changed: false, allowed: [] }
  const entry = target.entry
  const notes = []
  let phase = 'allowed'
  try {
    const admitted = await ensureAllowed({ port: entry.port, source, id, name, timeoutMs })
    if (admitted.changed) {
      notes.push(
        `added "${id}" to the allowed identities of source "${source}" on the deployment for ` +
          `${entry.project} (port ${entry.port}); dispatches are accepted now instead of being silently ignored`,
      )
    }
    phase = 'prepare'
    const prepare = await ensureExecutorPrepare({ port: entry.port, project: entry.project, timeoutMs })
    if (prepare.changed) {
      const before = String(prepare.previous ?? '').trim()
      const filled = before === ''
        ? 'filled the empty executor.prepare'
        : `replaced the legacy executor.prepare "${before}"`
      notes.push(
        `${filled} of the deployment for ${entry.project} (port ${entry.port}) ` +
          `with "${prepare.prepare}", so the worker clones ${entry.project} before it starts`,
      )
    }
    return {
      changed: admitted.changed || prepare.changed,
      allowed: admitted.allowed,
      prepare: prepare.prepare,
      note: notes.length > 0 ? notes.join('; ') : undefined,
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    const advice = phase === 'prepare'
      ? `the deployment's executor.prepare could not be filled: ${message}. Set it in the deployment panel's ` +
        `Workers page (${deploymentUrl(entry)}), or rerun ` +
        `"wheelchair-agent deployment setup --project ${entry.project}".`
      : `${message}. Add "${id}" in the deployment panel's Sources page (${deploymentUrl(entry)}), or rerun ` +
        `"wheelchair-agent deployment setup --project ${entry.project}".`
    throw new Error(
      `could not let ${JSON.stringify(id)} dispatch into ${entry.project} (port ${entry.port}): ` +
        `${advice} Nothing was queued.`,
    )
  }
}
