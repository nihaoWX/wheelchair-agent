/**
 * 读 `<queue>/outbox/`：superagent 的 `spv` Channel 把回信一条一个 `.json` 写在这里。
 *
 * 关心三种 kind：`reply`（含工单结果）、`notice`，以及别的部署转来的 `review`。`acknowledgement` 不算结果，
 * 它是"接单了"：归档到 `outbox/acknowledged/`，既不计入未读，也不注入会话。
 *
 * 这里**没有**阻塞读取器：结果由 `src/spv/injector.js` 在后台消费并注入会话，本文件只提供读/消费的原语。
 * 消费标记沿用本包既有约定：`rename(outbox/x.json → outbox/read/x.json)` 是原子的"已读"，而 `consumeMessage`
 * 只在真正搬走文件时返回 id、被别的读者抢先时返回 undefined，所以同一条消息不会被读两次，跨进程也成立。
 */
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** 算作"结果"的消息种类。 */
export const RESULT_KINDS = new Set(['reply', 'notice', 'review', 'question', 'report'])

/**
 * 明确不会注入会话、也不该计入「未读」的消息种类。
 *
 * `acknowledgement` 只表示「接单了」，`injector` 永远不消费它；留在 `outbox/` 里只会让未读数只增不减。
 * 只搬这个已知集合里的 kind，未知 kind 仍留在原地，等代码认识它之后再决定怎么处理。
 */
export const NON_DELIVERABLE_KINDS = new Set(['acknowledgement'])

/** outbox 里尚未消费的消息文件，最旧的在前；临时文件与子目录跳过。 */
async function messageFiles(dirs) {
  const entries = await readdir(dirs.outbox).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = entries.filter(name => name.endsWith('.json') && !name.startsWith('.'))
  const stamped = await Promise.all(files.map(async name => {
    const info = await stat(join(dirs.outbox, name)).catch(() => undefined)
    return { name, mtime: info?.mtimeMs ?? 0 }
  }))
  return stamped.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name)).map(item => join(dirs.outbox, item.name))
}

/** 读一条消息；读不动或不是对象时返回 undefined（当作不存在，而不是让整轮失败）。 */
async function readMessage(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value, file } : undefined
  } catch {
    return undefined
  }
}

/** 消息所属的队列线程；`channel.address.thread` 是早期布局，也一并认。 */
export function threadOf(message) {
  return String(message.thread ?? message.address?.thread ?? 'main')
}

/**
 * 把明确不注入会话的消息（目前是 `acknowledgement`）移到 `outbox/acknowledged/`，返回本次搬走的条数。
 *
 * 与 `consumeMessage` 一样用 `rename` 做原子移动：崩溃只可能停在「已搬走」或「还在原地」两种状态，不会出现
 * 半个文件。目标文件已存在（别的进程先搬了）或源文件已经消失都当作已处理，不报错；真正的 I/O 错误只记一条
 * warn 并继续处理后面的文件，绝不因为归档失败挡住 `reply`/`notice` 的注入。读不动的坏文件留在原地，交给
 * `unreadMessages` 的使用者按原来的方式处理。
 */
export async function archiveNonDeliverable(dirs, { logger } = {}) {
  const target = join(dirs.outbox, 'acknowledged')
  let archived = 0
  let failed = 0
  let firstError
  for (const file of await messageFiles(dirs)) {
    const message = await readMessage(file)
    if (message === undefined) continue
    if (!NON_DELIVERABLE_KINDS.has(String(message.kind))) continue
    try {
      await mkdir(target, { recursive: true })
      await rename(file, join(target, basename(file)))
      archived += 1
    } catch (error) {
      if (error.code === 'ENOENT') continue
      failed += 1
      firstError ??= error
    }
  }
  // 一次扫描只报一条：积压 185 条时逐条 warn 会把真正的告警淹掉。
  if (failed > 0) {
    logger?.warn?.(
      `[spv] could not archive ${failed} non-deliverable message(s) from ${dirs.outbox}: ` +
        `${firstError?.message ?? firstError}`,
    )
  }
  return archived
}

/**
 * 把永久投不出去的消息移入 `outbox/read/superseded/`，返回本次搬走的条数。
 *
 * 这些文件既不是“投递成功”（不能把它们伪装成放进 `read/` 顶层的已投递消息，否则回信种子会把它们当成真回信），
 * 也不是“待投递”。放在 `read/` 的子目录里，既保留在 `read/` 之下、便于人工按原文件名查找，又能让所有只扫
 * `read/*.json` 的读者（回信种子、hooks outbox、结束通知去重）自然忽略它们。
 *
 * 每条旁边写一个 `meta/<原文件名>.meta.json` 标记：谁（by）、何时（at）、为什么（reason）。标记写失败只记一条
 * warn，不把已经搬走的文件再搬回来，也不影响后面的文件。
 */
export async function archiveSuperseded(dirs, messages, { by, at, reason, logger } = {}) {
  const target = join(dirs.read, 'superseded')
  const meta = join(target, 'meta')
  let archived = 0
  let failed = 0
  let markerFailed = 0
  let firstError
  for (const message of messages) {
    if (message?.file === undefined) continue
    const name = basename(message.file)
    try {
      await mkdir(target, { recursive: true })
      await rename(message.file, join(target, name))
    } catch (error) {
      if (error.code === 'ENOENT') continue
      failed += 1
      firstError ??= error
      continue
    }
    archived += 1
    try {
      await mkdir(meta, { recursive: true })
      await writeFile(
        join(meta, `${name}.meta.json`),
        `${JSON.stringify({ file: name, by, at: at ?? new Date().toISOString(), reason }, null, 2)}\n`,
      )
    } catch (error) {
      markerFailed += 1
      firstError ??= error
    }
  }
  if (failed > 0) {
    logger?.warn?.(
      `[spv] could not archive ${failed} superseded message(s) from ${dirs.outbox}: ` +
        `${firstError?.message ?? firstError}`,
    )
  }
  if (markerFailed > 0) {
    logger?.warn?.(
      `[spv] archived ${markerFailed} superseded message(s) without a marker in ${meta}: ` +
        `${firstError?.message ?? firstError}`,
    )
  }
  return archived
}

/** outbox 里全部未消费消息，最旧的在前。`thread` 给定时只留该线程。 */
export async function unreadMessages(dirs, thread) {
  const messages = []
  for (const file of await messageFiles(dirs)) {
    const message = await readMessage(file)
    if (message === undefined) continue
    // 未读只表示“还没送到会话”。acknowledgement 永不投递，归档前也不该计入未读。
    if (NON_DELIVERABLE_KINDS.has(String(message.kind))) continue
    if (thread !== undefined && threadOf(message) !== thread) continue
    messages.push(message)
  }
  return messages
}

/**
 * 把一条消息移入 `outbox/read/`，返回**本次调用**真正搬走的那条消息的 id。
 *
 * 文件已经不在 outbox 里（另一个读者先搬走了）时返回 `undefined`：调用方必须靠这个返回值判断「这条是不是我
 * 消费的」，否则两个读者会各注入一次。重复消费同一个文件不是错误，只是这一次不再是消费方。
 */
export async function consumeMessage(dirs, message) {
  const id = String(message.id ?? basename(message.file))
  const target = join(dirs.read, basename(message.file))
  try {
    await mkdir(dirs.read, { recursive: true })
    await rename(message.file, target)
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  return id
}

/** `pending/` 里还没被 Source 取走的任务，最旧的在前。 */
export async function pendingTasks(dirs) {
  const entries = await readdir(dirs.pending).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = entries.filter(name => name.endsWith('.json') && !name.startsWith('.'))
  const stamped = await Promise.all(files.map(async name => {
    const info = await stat(join(dirs.pending, name)).catch(() => undefined)
    return { name, mtime: info?.mtimeMs ?? 0 }
  }))
  stamped.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name))
  const tasks = []
  for (const { name } of stamped) {
    const file = join(dirs.pending, name)
    let value
    try {
      value = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      continue
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    tasks.push({
      id: String(value.id ?? name.replace(/\.json$/, '')),
      thread: String(value.thread ?? 'main'),
      project: String(value.project ?? ''),
      at: String(value.at ?? ''),
      text: String(value.text ?? '').trim(),
    })
  }
  return tasks
}
