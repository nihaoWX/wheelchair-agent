/**
 * occurrence cursor（`records/events-cursor.json`）：跨进程、跨重启只跑一次的认领。
 *
 * 认领是原子的读-改-写，文件锁只覆盖这几毫秒；脚本本身在锁外串行执行。
 */
import { closeSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { has, hooksOp, messageOf, nonEmpty } from './payload.js'
import { pathsOf } from './records.js'

/** cursor 文件格式版本；不认识就当作空 cursor（重放一轮，而不是永远卡住）。 */
const CURSOR_VERSION = 1
/** cursor 锁：等待上限、重试间隔、过期时间（与 `src/shared/home.js` 的迁移锁同一套习惯）。 */
const LOCK_WAIT_MS = 2000
const LOCK_RETRY_MS = 25
const LOCK_STALE_MS = 30_000
/** 同步睡一小会儿；cursor 锁只持有毫秒级，阻塞是诚实的形状。 */
function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(buffer), 0, 0, ms)
}
// -------------------------------------------------------------------- cursor

/** `<root>/records/events-cursor.json`；数据根不可用时 `undefined`。 */
function eventsCursorPath({ env = process.env, home, stateDir } = {}) {
  const { root } = pathsOf({ env, home, stateDir })
  if (root === undefined) return undefined
  return hooksOp({ op: 'cursor-read', root, pathOnly: true }).path
}

/** 空 cursor（null 原型：消息 id 是不可信输入，`__proto__` 不能变成原型赋值）。 */
function emptyCursor() {
  return { version: CURSOR_VERSION, updatedAt: undefined, ids: Object.create(null) }
}

/** 读 cursor；坏文件/坏版本当作空 cursor 并给一条 warning（宁可重放一轮，也不要永远不跑）。 */
function readCursor({ env = process.env, home, stateDir, warn = () => {} } = {}) {
  const cursor = emptyCursor()
  const { root } = pathsOf({ env, home, stateDir })
  if (root === undefined) return cursor
  const data = hooksOp({ op: 'cursor-read', root })
  if (data.warning !== undefined) warn(data.warning)
  for (const [id, at] of Object.entries(data.cursor.ids ?? {})) cursor.ids[id] = at
  if (typeof data.cursor.updatedAt === 'string') cursor.updatedAt = data.cursor.updatedAt
  return cursor
}

/** 原子写 cursor：同目录临时文件 + rename（与设置存储同一手法）。 */
function writeCursor(cursor, { env = process.env, home, stateDir } = {}) {
  const { root } = pathsOf({ env, home, stateDir })
  if (root === undefined) throw new Error('the data root could not be resolved')
  return hooksOp({ op: 'cursor-write', root, cursor }).cursor
}

/** 这个 occurrence id 是否已经处理过。 */
function hasEvent(eventId, opts = {}) {
  const id = nonEmpty(eventId)
  if (id === undefined) return false
  return has(readCursor(opts).ids, id)
}

/** 在 cursor 锁内跑 `fn`；锁被别的进程持有超过 2 s 就抛错（调用方决定怎么退化）。 */
function withCursorLock(records, fn) {
  mkdirSync(records, { recursive: true })
  const lock = join(records, '.events-cursor.lock')
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      const handle = openSync(lock, 'wx', 0o644)
      try {
        writeSync(handle, `${process.pid} ${new Date().toISOString()}\n`)
      } finally {
        closeSync(handle)
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let info
      try {
        info = statSync(lock)
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue
        throw statError
      }
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        // 用 rename 收割：只有 rename 的赢家 unlink，才可能删到别人刚拿到的新锁。
        const reaped = `${lock}.reap.${process.pid}.${Date.now()}`
        try {
          renameSync(lock, reaped)
          unlinkSync(reaped)
        } catch (reapError) {
          if (reapError?.code !== 'ENOENT') throw reapError
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`the hook cursor lock ${lock} is held by another process`)
      }
      sleepSync(LOCK_RETRY_MS)
    }
  }
  try {
    return fn()
  } finally {
    try {
      unlinkSync(lock)
    } catch {
      // 已被别人当过期锁收割：没什么可清理的。
    }
  }
}

/**
 * 认领一次 occurrence：返回 `true` 表示"这次归我，可以跑"，`false` 表示"已经跑过，跳过"。
 *
 * 认领在**跑脚本之前**写入并落盘，所以一次崩溃最多丢掉那一次运行，绝不会在重启后补跑一遍。锁只覆盖
 * "读-改-写"这几毫秒，脚本运行在锁外（串行由 `runHooksFor` 保证，不是靠这把锁）。
 *
 * 数据根不可用或锁拿不到时返回 `true` 并在 stderr 说一句：宁可多跑一次（脚本应当用 `WCA_EVENT_ID`
 * 做到幂等），也不要静默丢掉一次事件。
 */
function claimEvent(eventId, { env = process.env, home, stateDir, warn } = {}) {
  const id = nonEmpty(eventId)
  if (id === undefined) return true
  const records = pathsOf({ env, home, stateDir }).records
  const say = warn ?? (() => {})
  if (records === undefined) {
    say(`cannot resolve the data root; running ${JSON.stringify(id)} without the cursor.`)
    return true
  }
  try {
    return withCursorLock(records, () => {
      const cursor = readCursor({ env, home, stateDir, warn: say })
      if (has(cursor.ids, id)) return false
      cursor.ids[id] = new Date().toISOString()
      writeCursor(cursor, { env, home, stateDir })
      return true
    })
  } catch (error) {
    say(`cannot claim ${JSON.stringify(id)} in the hook cursor (${messageOf(error)}); running it anyway.`)
    return true
  }
}

export { CURSOR_VERSION, eventsCursorPath, readCursor, writeCursor, hasEvent, claimEvent, sleepSync }
