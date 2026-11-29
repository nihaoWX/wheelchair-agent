/**
 * hook 执行面：串行跑脚本、白名单环境、超时 SIGTERM→SIGKILL、有界输出尾部、逐条写记录。
 *
 * 契约是永不 reject：脚本不存在、cwd 不存在、shell 起不来，都变成一条带 `error` 的记录。
 */
import { spawn } from 'node:child_process'

import { eventById } from '../hook-events.js'
import { claimEvent } from './cursor.js'
import { eventIdFor, hookCwd, hookEnv, messageOf, nonEmpty, resolveHookTimeout } from './payload.js'
import { hookRecord, readHooks, stderrWarn } from './records.js'

/** 一次运行在记录里保留的 stdout / stderr **尾部**字节数。 */
const OUTPUT_LIMIT = 8 * 1024
/** 超时后先 SIGTERM，宽限这么久再 SIGKILL（见 `ARCHITECTURE/hooks/execution.md`）。 */
const KILL_GRACE_MS = 500
// -------------------------------------------------------------- execution

/** 有界的输出尾部：内存只保留最后 `limit` 字节，同时记下总共来了多少字节。 */
function tailBuffer(limit) {
  const state = { buffer: Buffer.alloc(0), total: 0 }
  return {
    push(chunk) {
      state.total += chunk.length
      state.buffer = Buffer.concat([state.buffer, chunk])
      if (state.buffer.length > limit) state.buffer = state.buffer.subarray(state.buffer.length - limit)
    },
    get total() {
      return state.total
    },
    get truncated() {
      return state.total > limit
    },
    text() {
      return state.buffer.toString('utf8')
    },
  }
}

/**
 * 跑**一个** hook 行并返回记录。两个调用方：`runHooksFor`（`record` 默认 true）与 `hook test`
 * （`record: false`，不认领 cursor，也不写 `hooks.jsonl`）。
 *
 * 契约：永不 reject。脚本不存在、cwd 不存在、sh 起不来，都变成一条带 `error` 的记录。
 */
async function runOneHook(item, event, payload = {}, opts = {}) {
  const model = opts.hooks ?? readHooks(opts)
  const timeoutMs = resolveHookTimeout(item, model)
  const cwd = hookCwd(event, payload, opts)
  const eventId = opts.eventId === undefined ? eventIdFor(event, payload) : nonEmpty(opts.eventId)
  const env = hookEnv({ event, eventId, payload, opts, home: model.home, cwd })
  const startedAt = Date.now()
  const record = {
    ts: new Date(startedAt).toISOString(),
    event: String(event),
    eventId: eventId ?? null,
    hookId: String(item?.id ?? ''),
    name: String(item?.name ?? ''),
    exit: null,
    signal: null,
    durationMs: 0,
    timedOut: false,
    stdout: '',
    stderr: '',
    truncated: { stdout: false, stderr: false },
  }
  const script = typeof item?.script === 'string' ? item.script : ''
  if (script.trim() === '') {
    record.error = `hook ${JSON.stringify(record.hookId)} has no script to run.`
    record.durationMs = Date.now() - startedAt
    if (opts.record !== false) hookRecord(record, opts)
    return record
  }
  const stdout = tailBuffer(OUTPUT_LIMIT)
  const stderr = tailBuffer(OUTPUT_LIMIT)

  await new Promise(resolve => {
    let settled = false
    let child
    let timer
    let killTimer
    let bailTimer
    let timedOut = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      clearTimeout(bailTimer)
      record.durationMs = Date.now() - startedAt
      record.timedOut = timedOut
      record.stdout = stdout.text()
      record.stderr = stderr.text()
      record.truncated = { stdout: stdout.truncated, stderr: stderr.truncated }
      // A grandchild that inherited the pipes can keep 'close' from ever firing. We already have the
      // tail we promised; drop the handles so this process can exit.
      try {
        child?.stdout?.destroy()
        child?.stderr?.destroy()
        child?.stdin?.destroy()
      } catch {
        // Nothing to clean up.
      }
      resolve()
    }
    timer = setTimeout(() => {
      timedOut = true
      record.timedOut = true
      try {
        child?.kill('SIGTERM')
      } catch {
        // 进程可能刚好自己退出了。
      }
      killTimer = setTimeout(() => {
        try {
          child?.kill('SIGKILL')
        } catch {
          // 同上。
        }
        // SIGKILL 之后还不 'close'：说明有孙进程继承了管道。记录已有的尾部，然后放手。
        bailTimer = setTimeout(finish, KILL_GRACE_MS * 4)
      }, KILL_GRACE_MS)
      if (typeof killTimer.unref === 'function') killTimer.unref()
    }, timeoutMs)

    try {
      child = spawn('sh', ['-c', script], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      record.error = messageOf(error)
      finish()
      return
    }
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    // 脚本可能根本不读 stdin 就退出：EPIPE 不是错误。
    child.stdin.on('error', () => {})
    child.on('error', error => {
      record.error = `cannot run the hook in ${cwd}: ${messageOf(error)}`
      finish()
    })
    child.on('close', (code, signal) => {
      record.exit = code
      record.signal = signal ?? null
      finish()
    })
    try {
      child.stdin.end(`${JSON.stringify(payload ?? {})}\n`)
    } catch {
      // 子进程已经退出：记录里仍然有 exit/signal。
    }
  })

  if (opts.record !== false) hookRecord(record, opts)
  return record
}

/**
 * 在某个事件上跑**全部**启用的自定义 hook：按 `items` 顺序、串行、一个失败不影响下一个，**永不 reject**。
 *
 * `opts`：`{home, stateDir, env, cwd, workspace, eventId, eventAt, record, cursor, hooks, warn}`。
 *   - `eventId` 缺省时按 `eventIdFor()` 从负载派生；两者都没有就不写 cursor（不去重）；
 *   - `record: false` 不写 `hooks.jsonl`；
 *   - `cursor: false` 不读也不写 cursor（只跑一次的工具用）；
 *   - `warn` 覆盖 warning 出口（默认 stderr）。
 *
 * 返回值（便于 CLI/测试断言，不是错误通道）：
 *   `{event, eventId, ran, skipped, paused, derived, records, error?}`
 *   `skipped`: `"cursor"`（这次已经跑过）、`"paused"`（总开关关着）、`"empty"`（没有启用的行）。
 */
async function runHooksFor(event, payload = {}, opts = {}) {
  const summary = {
    event: String(event),
    eventId: undefined,
    ran: 0,
    skipped: undefined,
    paused: false,
    derived: false,
    records: [],
  }
  try {
    const entry = eventById(event)
    if (entry === undefined) {
      summary.error = `unknown hook event ${JSON.stringify(event)}`
      return summary
    }
    const model = opts.hooks ?? readHooks(opts)
    const explicit = nonEmpty(opts.eventId)
    const eventId = explicit ?? eventIdFor(event, payload)
    summary.eventId = eventId
    summary.derived = explicit === undefined && eventId !== undefined
    const usingCursor = opts.cursor !== false && eventId !== undefined
    const warn = typeof opts.warn === 'function' ? opts.warn : stderrWarn
    // cursor 的 warning 不能静默：cursor 坏了/锁拿不到时脚本会照常跑（可能重复），操作者必须知道。
    const claim = () => claimEvent(eventId, { ...opts, warn })

    if (model.enabled === false) {
      summary.paused = true
      summary.skipped = 'paused'
      // 暂停也算一次 occurrence：认领之后，重新打开时不会把暂停期间的旧消息全部补跑一遍。
      if (usingCursor && !claim()) {
        summary.skipped = 'cursor'
        return summary
      }
      const record = {
        ts: new Date().toISOString(),
        event: String(event),
        eventId: eventId ?? null,
        skipped: 'paused',
      }
      if (opts.record !== false) hookRecord(record, opts)
      summary.records.push(record)
      return summary
    }

    const items = model.items.filter(item => item.event === entry.id && item.enabled !== false)
    if (items.length === 0) {
      // 没有可跑的行：不写记录、不跑脚本——但**认领这次 occurrence**。否则以后加上第一个 hook 时，
      // `outbox/read/` 里所有历史消息会被当成新事件补跑一遍。认领没有可观察的副作用，只是"这次看过"。
      if (usingCursor && !claim()) {
        summary.skipped = 'cursor'
        return summary
      }
      summary.skipped = 'empty'
      return summary
    }

    if (usingCursor && !claim()) {
      summary.skipped = 'cursor'
      return summary
    }

    for (const item of items) {
      // 每一行再包一层：`runOneHook` 本身承诺不抛，但一个意外的内部错误也绝不能带走后面的行。
      try {
        const record = await runOneHook(item, entry.id, payload, { ...opts, hooks: model, eventId })
        summary.ran += 1
        summary.records.push(record)
      } catch (error) {
        const record = {
          ts: new Date().toISOString(),
          event: entry.id,
          eventId: eventId ?? null,
          hookId: String(item?.id ?? ''),
          name: String(item?.name ?? ''),
          exit: null,
          signal: null,
          durationMs: 0,
          timedOut: false,
          stdout: '',
          stderr: '',
          truncated: { stdout: false, stderr: false },
          error: messageOf(error),
        }
        summary.ran += 1
        if (opts.record !== false) hookRecord(record, opts)
        summary.records.push(record)
      }
    }
  } catch (error) {
    summary.error = messageOf(error)
    try {
      process.stderr.write(`wheelchair-agent: hook run for ${JSON.stringify(String(event))} failed: ${messageOf(error)}\n`)
    } catch {
      // 不能再做什么了；runHooksFor 的契约是永不 reject。
    }
  }
  return summary
}

export { OUTPUT_LIMIT, KILL_GRACE_MS, runOneHook, runHooksFor, tailBuffer }
