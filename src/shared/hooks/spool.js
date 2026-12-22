/**
 * hook spool（`records/hook-events/*.json`）与队列事件读取：服务外的调用方写文件，服务侧 drain。
 *
 * 写 spool 是 best effort 且永不抛；读队列只读 `outbox`、`outbox/read` 与 `outbox/acknowledged`，永不消费消息。
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import { eventById } from '../hook-events.js'
import { assertNotTicketClone } from '../home.js'
import { dirsOf, runCore } from '../queue.js'
import { readCursor } from './cursor.js'
import { has, eventIdFor, hooksOp, isPlainObject, messageOf, nonEmpty } from './payload.js'
import { pathsOf, stderrWarn } from './records.js'

/** 插口 spool 的目录名，位于 `<数据根>/records/` 下；一个文件一次 occurrence。 */
const HOOK_SPOOL_DIR = 'hook-events'

/** spool 文件格式版本；不认识的版本按坏文件隔离（不猜怎么执行）。 */
const HOOK_SPOOL_VERSION = 1

/** 队列事件负载里 `text` 的上限（Unicode code point）。超过时截断并带 `textTruncated`。 */
const QUEUE_TEXT_LIMIT = 12_000
/** 队列消息种类 → 事件 id。只映射这三种；`ticket.started` / `inbox.*` / `spv.dispatch` 不来自队列。 */
const QUEUE_EVENT_KINDS = Object.freeze({
  acknowledgement: 'ticket.acknowledged',
  reply: 'ticket.delivered',
  notice: 'ticket.attention',
})

/**
 * 合成系统通知的消息 id 前缀：这些消息复用 `kind:"reply"`（或 notice）只是为了注入，
 * 它们不是 worker 回信，不能产生 `ticket.delivered` / `ticket.acknowledged` / `ticket.attention`，
 * 也不该触发 `builtin:archiveSession`（会把仍在等待审查的 worker 会话提前归档）。
 * 与各生产方保持一致：src/spv/replies.js（end-/ready-）、src/spv/inbox/{silent,idle,notify}.js、
 * src/spv/liveness/{patrol,interrupt,retry}.js、src/spv/llm-retry-always.js、src/spv/subspv-consumer.js。
 * `inbox-*` 的 notice 是操作者/系统信号，保留 `ticket.attention`，不在此列。
 */
const SYNTHETIC_NOTICE_PREFIXES = Object.freeze([
  'end-',
  'ready-',
  'silent-',
  'idle-',
  'failure-',
  'liveness-',
  'attempt-',
  'interruption-',
  'retry-',
  'llm-retry-',
  'llm-notretryable-',
  'subspv-failure-',
  'subspv-fallback-failure-',
])

/** 这条消息 id 是不是合成系统通知（不是 worker 的真实回信）。 */
function isSyntheticNoticeId(id) {
  const text = String(id ?? '')
  return SYNTHETIC_NOTICE_PREFIXES.some(prefix => text.startsWith(prefix))
}
// ---------------------------------------------------------------------- spool

/**
 * 插口 spool 目录：`<数据根>/records/hook-events/`。数据根不可用时 `undefined`。
 *
 * 为什么需要它：`ticket.started` 与 `spv.dispatch` 发生在任何服务 tick 之外（worker 启动前的
 * `prepare.sh`、SPV 派活），而执行脚本的 runner 只在服务侧 webui host 里跑（一个读者，见 ARCHITECTURE/hooks/runtime.md）。
 * 写一个文件是微秒级、不需要 node/python、也不会阻塞调用方；服务活着就由它在同一轮 drain 里执行，服务
 * 关着就等着。重建执行目录是懒的：`hookSpoolDir()` 只算路径，`writeHookSpoolEvent()` 才 mkdir。
 */
function hookSpoolDir({ env = process.env, home, stateDir } = {}) {
  const records = pathsOf({ env, home, stateDir }).records
  return records === undefined ? undefined : join(records, HOOK_SPOOL_DIR)
}

/** 文件名里安全的一段：只留字母、数字、点、下划线、连字符。 */
function spoolFilePart(value, limit = 80) {
  const text = String(value ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+/, '')
  return (text === '' ? 'occurrence' : text).slice(0, limit)
}

/**
 * 写一个 spool occurrence：同目录临时文件（点开头，读者跳过）+ rename，所以读者永远看不到半写的 JSON。
 *
 * **best effort，永不抛**：spool 是额外的副作用，写不进去最多丢掉一次 hook 运行，绝不能让
 * `prepare.sh` 的工单或派活失败。返回落盘的文件路径；失败返回 `undefined`。
 */
function writeHookSpoolEvent(event, payload = {}, { eventId, at, env = process.env, home, stateDir } = {}) {
  let temporary
  try {
    const name = nonEmpty(event)
    if (name === undefined) return undefined
    const dir = hookSpoolDir({ env, home, stateDir })
    if (dir === undefined) return undefined
    mkdirSync(dir, { recursive: true })
    const id = nonEmpty(eventId) ?? eventIdFor(name, payload)
    const stamp = nonEmpty(at) ?? new Date().toISOString()
    const record = {
      version: HOOK_SPOOL_VERSION,
      event: name,
      ...(id === undefined ? {} : { eventId: String(id) }),
      at: stamp,
      payload: isPlainObject(payload) ? payload : {},
    }
    const file = join(
      dir,
      `${spoolFilePart(name)}-${spoolFilePart(id ?? stamp)}-${process.pid}-${randomBytes(4).toString('hex')}.json`,
    )
    temporary = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o644 })
    // writeFileSync's mode is filtered by the umask; pin 0644 before the atomic rename.
    chmodSync(temporary, 0o644)
    renameSync(temporary, file)
    temporary = undefined
    return file
  } catch {
    if (temporary !== undefined) {
      try {
        unlinkSync(temporary)
      } catch {
        // The temporary file may never have been created.
      }
    }
    return undefined
  }
}

/**
 * 读 spool 目录：跳过点开头的临时文件，坏 JSON / 不认识的事件 / 坏版本进 `bad`（由调用方隔离），
 * **不删除任何文件**——删除是负责任的 drain 的最后一步。
 *
 * 排序与队列读取同一套规则：`at` 可解析就按它，否则用文件 mtime 派生的 ISO，再按 mtime、文件名决出同刻
 * 顺序。返回 `{events, bad, error?}`，其中 `events` 是 `[{file, event, eventId?, at, payload, mtime}]`。
 */
async function readHookSpoolEvents({ env = process.env, home, stateDir } = {}) {
  const result = { events: [], bad: [] }
  const dir = hookSpoolDir({ env, home, stateDir })
  if (dir === undefined) return result
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return result
    return { ...result, error: messageOf(error) }
  }
  const entries = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const file = join(dir, name)
    let info
    try {
      info = await stat(file)
    } catch {
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      result.bad.push({ file, error: messageOf(error) })
      continue
    }
    if (!isPlainObject(parsed)) {
      result.bad.push({ file, error: 'the spool entry is not a JSON object' })
      continue
    }
    if (parsed.version !== HOOK_SPOOL_VERSION) {
      result.bad.push({ file, error: `unsupported spool version ${JSON.stringify(parsed.version)}` })
      continue
    }
    const event = nonEmpty(parsed.event)
    if (event === undefined || eventById(event) === undefined) {
      result.bad.push({ file, error: `unknown hook event ${JSON.stringify(parsed.event)}` })
      continue
    }
    if (!isPlainObject(parsed.payload)) {
      result.bad.push({ file, error: 'the spool entry has no payload object' })
      continue
    }
    const at = String(parsed.at ?? '')
    const parsedAt = at === '' ? Number.NaN : Date.parse(at)
    const mtime = info.mtimeMs ?? 0
    entries.push({
      file,
      event,
      eventId: nonEmpty(parsed.eventId),
      at,
      payload: parsed.payload,
      mtime,
      sortAt: Number.isFinite(parsedAt) ? new Date(parsedAt).toISOString() : new Date(mtime || 0).toISOString(),
    })
  }
  result.events = entries.sort((left, right) => {
    const byTime = left.sortAt.localeCompare(right.sortAt)
    if (byTime !== 0) return byTime
    if (left.mtime !== right.mtime) return left.mtime - right.mtime
    return left.file.localeCompare(right.file)
  })
  return result
}

/** 删掉一个 spool 文件（drain 的最后一步）。best effort，返回是否真的删掉了。 */
function removeHookSpoolEvent(file) {
  try {
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

/**
 * 隔离一个坏 spool 文件：rename 成 `<file>.bad`（保留证据、不再重试）。rename 失败就删掉——
 * 一个永远读不了的文件不能被无限重试。
 */
function quarantineHookSpoolEvent(file) {
  try {
    renameSync(file, `${file}.bad`)
    return `${file}.bad`
  } catch {
    removeHookSpoolEvent(file)
    return undefined
  }
}
// --------------------------------------------------------------------- queue

/** 队列根：`$SPV_QUEUE_DIR` → `<stateDir>/spv`。与 `src/spv/paths.js` 同一条规则（那个模块属于 SPV 侧，
 * 共享库不 import 它；stage 2 也可以直接把 `resolveRoot()` 的结果传进来）。 */
function resolveQueueRoot({ env = process.env, stateDir } = {}) {
  const fromEnv = nonEmpty(env?.SPV_QUEUE_DIR)
  if (fromEnv !== undefined) return fromEnv
  const state =
    nonEmpty(stateDir) ??
    nonEmpty(env?.DSH_SUPERAGENT_STATE_DIR) ??
    join(homedir(), '.dsh', 'state', 'superagent')
  const root = join(state, 'spv')
  // 与 `src/spv/paths.js` 同一条守卫：默认队列属于正在跑的部署，一个 ticket clone 的读取器必须在这之前
  // 失败，而不是悄悄读到操作者的真实队列。显式 `SPV_QUEUE_DIR` / `dirs` / `root` 仍然优先，不触发守卫。
  assertNotTicketClone({
    env,
    stateDir,
    what: 'the default spv queue root',
    target: root,
  })
  return root
}

/** 一个目录里的 `.json` 文件与它们的 mtime；目录不存在读作空。 */
async function jsonFiles(dir) {
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const files = names
    .filter(name => name.endsWith('.json') && !name.startsWith('.'))
    .map(name => join(dir, name))
  return Promise.all(
    files.map(async file => {
      const info = await stat(file).catch(() => undefined)
      return { file, mtime: info?.mtimeMs ?? 0 }
    }),
  )
}

/** 消息所属 thread；与 `src/spv/outbox.js` 的 `threadOf()` 同一条规则（一行，不值得跨层 import）。 */
function threadOfMessage(message) {
  return String(message.thread ?? message.address?.thread ?? 'main')
}

/**
 * stage 2 的读取原语：把队列里的 acknowledgement / reply / notice 变成候选事件，**只读**。
 *
 * - 同时读 `outbox/*.json`（未消费）、`outbox/read/*.json`（已注入归档）与 `outbox/acknowledged/*.json`
 *   （不可注入的 acknowledgement 归档），所以 injector 先一步 rename 走的消息仍然会被看到；本函数不做任何
 *   rename、不调用 `consumeMessage`。
 * - 按消息 id 去重（同一条消息可能在两个目录里各有一份）。排序：`at` 可解析就用它，缺失或写坏时用文件
 *   mtime 派生的 ISO，再按 mtime、id 决出同刻顺序，所以一条没有 `at` 的消息不会排到所有日期之前。
 * - 用 `<root>/records/events-cursor.json` 过滤已经处理过的 id；同一个 id 只会返回一次。
 * - 只映射三种 kind；`ticket.started` / `inbox.*` / `spv.dispatch` 不来自队列，安排给 stage 2 的其它
 *   调用点（见 ARCHITECTURE/hooks/surfaces.md 的「stage 2 放在哪」）。
 *
 * 返回 `[{event, eventId, payload, message, file}]`；`payload` 就是脚本会从 stdin 收到的那份。负载里的
 * `file` 是这条消息在磁盘上的路径（`outbox/`、`outbox/read/` 或 `outbox/acknowledged/`），脚本可以自己读全文；`text` 在超过
 * `QUEUE_TEXT_LIMIT` 个 code point 时被截断并带 `textTruncated: true`。
 */
async function readQueueEvents({
  root,
  dirs,
  env = process.env,
  stateDir,
  home,
  cursor,
  limit,
  warn = stderrWarn,
} = {}) {
  const queueDirs = dirs ?? dirsOf(root ?? resolveQueueRoot({ env, stateDir }))
  const files = [
    ...(await jsonFiles(queueDirs.outbox)),
    ...(await jsonFiles(queueDirs.read)),
    // acknowledgement 由 injector 移到这个子目录；它仍然要触发 ticket.acknowledged 事件。
    ...(await jsonFiles(join(queueDirs.outbox, 'acknowledged'))),
  ]
  const seen = new Map()
  for (const { file, mtime } of files) {
    let message
    try {
      message = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      continue
    }
    if (!isPlainObject(message)) continue
    const id = nonEmpty(message.id) ?? basename(file, '.json')
    if (seen.has(id)) continue
    const at = String(message.at ?? '')
    // `at` 可解析就按它排序；缺失/写坏时用文件 mtime 派生的 ISO，而不是让空串排到所有日期之前。
    const parsedAt = at === '' ? Number.NaN : Date.parse(at)
    seen.set(id, {
      id,
      file,
      mtime,
      message,
      kind: String(message.kind ?? ''),
      at,
      atIsValid: Number.isFinite(parsedAt),
      sortAt: Number.isFinite(parsedAt) ? new Date(parsedAt).toISOString() : new Date(mtime || 0).toISOString(),
      event: QUEUE_EVENT_KINDS[String(message.kind ?? '')],
    })
  }
  const current = cursor ?? readCursor({ env, home, stateDir, warn })
  const events = [...seen.values()]
    .filter(entry => entry.event !== undefined)
    // 合成通知（end-/ready-/silent-/idle-/failure-/…）从来不是 worker 回信：读队列时直接跳过，
    // 不产生 ticket.delivered / 其它事件，也不推进游标（它们从不在返回结果里）。
    .filter(entry => !isSyntheticNoticeId(entry.id))
    .filter(entry => !has(current.ids, entry.id))
    .sort((left, right) => {
      const byTime = left.sortAt.localeCompare(right.sortAt)
      if (byTime !== 0) return byTime
      if (left.mtime !== right.mtime) return left.mtime - right.mtime
      return left.id.localeCompare(right.id)
    })
  const chosen = limit !== undefined && limit >= 0 ? events.slice(0, limit) : events
  // 按 Unicode code point 截断（不是 UTF-16 code unit）：代理对不会被切成半个字符，脚本仍能从 `file`
  // 读到完整正文。12000 已经远大于一条正常结果，截断只是防止一个输出洪水把 stdin 撑爆。
  const bodies = chosen.length === 0
    ? []
    : hooksOp({ op: 'texts', texts: chosen.map(entry => String(entry.message.text ?? '')), limit: QUEUE_TEXT_LIMIT }).items
  return chosen.map((entry, index) => {
    const body = bodies[index] ?? { text: '', truncated: false }
    const payload = {
      messageId: entry.id,
      kind: entry.kind,
      text: body.text,
      ...(body.truncated ? { textTruncated: true } : {}),
      thread: threadOfMessage(entry.message),
      file: entry.file,
      at: entry.atIsValid ? entry.at : entry.sortAt,
    }
    const ticketId = nonEmpty(entry.message.ticketId)
    if (ticketId !== undefined) payload.ticketId = ticketId
    return { event: entry.event, eventId: entry.id, payload, message: entry.message, file: entry.file }
  })
}

export { HOOK_SPOOL_DIR, HOOK_SPOOL_VERSION, QUEUE_TEXT_LIMIT, QUEUE_EVENT_KINDS, hookSpoolDir, writeHookSpoolEvent, readHookSpoolEvents, removeHookSpoolEvent, quarantineHookSpoolEvent, resolveQueueRoot, readQueueEvents }
