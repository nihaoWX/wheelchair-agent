/**
 * 事件负载与执行模型的原语：示例负载、occurrence id、cwd、白名单环境。
 *
 * 这些函数只做参数整形，真正的判定（负载、超时、环境构造）仍交给 core（`runCore(['hooks'], ...)`）；
 * 这里不读盘、不起子进程。
 */
import { EVENTS, eventById } from '../hook-events.js'
import { runCore } from '../queue.js'

/**
 * 环境变量白名单：最小、非秘密的一组。`LC_*` 是前缀规则，其余按名字精确匹配。
 * 凭证类变量即使命中白名单也不会传（见 `isCredentialName`）。
 */
const ENV_ALLOWED = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TZ',
  'TERM',
  'TMPDIR',
])

/** 名字里出现这些词就当作凭证：宁可少传，不可泄漏。 */
const CREDENTIAL_WORDS = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|KEY)/i
// ------------------------------------------------------------------- helpers

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 默认的 warning 出口：stderr。库函数不抛，但"cursor 坏了、锁拿不到"必须让操作者看得见。 */
function stderrWarn(line) {
  try {
    process.stderr.write(`wheelchair-agent: ${line}\n`)
  } catch {
    // stderr 也写不了就只能放弃。
  }
}

/** 非空字符串，否则 `undefined`（空串在负载里等于"没有这个字段"）。 */
function nonEmpty(value) {
  const text = String(value ?? '').trim()
  return text === '' ? undefined : text
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function has(object, key) {
  return Object.hasOwn(object, key)
}
/** 数据面的一次 core 调用；执行面（spawn/流式/信号）仍在下面。 */
const hooksOp = request => runCore(['hooks'], JSON.stringify(request))

const knownEventIds = () => EVENTS.map(item => item.id)

/**
 * 一个事件的展示条目；未知名抛错（调用方要给操作者一个能照抄的清单）。
 * 事件表本身仍在 `hook-events.js`，这里只把未知事件的报错交给 core。
 */
function requireEvent(eventId) {
  const entry = eventById(eventId)
  if (entry !== undefined) return entry
  if (eventId === undefined) {
    const error = new Error(
      `unknown hook event undefined; known ids are ${knownEventIds().join(', ')}.`,
    )
    error.code = 'UNKNOWN_EVENT'
    throw error
  }
  hooksOp({ op: 'eventId', event: eventId, known: false, knownEvents: knownEventIds(), require: true })
  return entry
}

/**
 * 事件的文档示例负载；`now` 给定时覆盖 `at`（`hook test` 用真实时间），`workspace` 给定时覆盖
 * `ticket.started` 的示例目录（`hook test` 必须有一个真实存在的 cwd，否则 spawn 会失败）。
 */
function samplePayload(eventId, { now, workspace } = {}) {
  const entry = eventById(eventId)
  if (entry === undefined) return requireEvent(eventId)
  return hooksOp({
    op: 'payload',
    event: entry.id,
    sample: entry.sample ?? {},
    knownEvents: knownEventIds(),
    ...(now === undefined ? {} : { now }),
    ...(workspace === undefined ? {} : { workspace }),
  }).payload
}

/**
 * 一次 occurrence 的稳定 id：优先显式 `eventId`，否则从负载里按事件的**事实字段**派生。
 *
 * 派生规则（stage 2 的 runner 可以直接用，也可以自己传 eventId）：
 *   - 队列事件 → 消息 id；
 *   - 收件箱 review → `inbox.approved:<itemId>:<reviewIndex>` / `inbox.issue:<itemId>:<reviewIndex>`；
 *     **不要**用 notice 的 message id——队列读取器会用同一个 id 派生 `ticket.attention`，全局 cursor
 *     会把队列那次 occurrence 吞掉；
 *   - 合并 → `merge:<itemId>:<mergeCommit|pulledSha|at>`；
 *   - worker 启动 → `<ticketId>:<at>`（**必须带 at**，否则同一张工单的两次启动会被当成一次）；
 *   - 派活 → `dispatch:<taskId>`。
 *
 * 返回 `undefined` 表示"这次没有可用的 id"：此时不写 cursor，事件不会被去重。宁可重放，不可静默丢失。
 */
function eventIdFor(eventId, payload = {}) {
  return hooksOp({
    op: 'eventId',
    event: eventId ?? null,
    payload,
    known: eventById(eventId) !== undefined,
    knownEvents: knownEventIds(),
  }).eventId ?? undefined
}

/**
 * 超时解析：行内 `timeoutMs` → `hooks.scriptTimeoutMs` → 10000，最后夹到硬上限 300000。
 * 非法值（非数字、<1）在这一层退回上一层默认，而不是让一次运行永远挂着。
 */
function resolveHookTimeout(item, hooks) {
  return hooksOp({ op: 'timeout', item: item ?? {}, hooks: hooks ?? {} }).timeoutMs
}

/**
 * cwd 优先级（设计决定，文档里也写同一句）：
 *   - `ticket.*` 事件：`opts.workspace` → `payload.workspace` → `opts.cwd`（CLI 传 checkout 根）；
 *   - 其他事件：`opts.cwd`。
 * 目录不存在时不在这里抛：子进程会以 ENOENT 失败，那一条记进记录，下一个 hook 照常跑。
 */
function hookCwd(eventId, payload = {}, opts = {}) {
  return hooksOp({ op: 'cwd', event: String(eventId), payload, opts }).cwd
}

/**
 * 脚本的环境：白名单 + 凭证过滤 + `WCA_*`。
 * `WCA_HOME` 是数据根；`WCA_TICKET` 只在负载真的有 `ticketId` 时出现。
 */
function hookEnv({ event, eventId, payload = {}, opts = {}, home, cwd } = {}) {
  const source = isPlainObject(opts.env) ? opts.env : undefined
  return hooksOp({
    op: 'env',
    event: String(event),
    payload,
    ...(source === undefined ? {} : { optsEnv: source }),
    fallbackEnv: process.env,
    ...(eventId === undefined ? {} : { eventId }),
    ...(home === undefined ? {} : { home }),
    ...(cwd === undefined ? {} : { cwd }),
  }).env
}

export { ENV_ALLOWED, CREDENTIAL_WORDS, messageOf, stderrWarn, nonEmpty, isPlainObject, has, hooksOp, knownEventIds, requireEvent, samplePayload, eventIdFor, resolveHookTimeout, hookCwd, hookEnv }
