/**
 * 「这条工单的回信有没有真的到过 SPV」的本地记录：`<数据根>/records/spv-replies.json`。
 *
 * 为什么需要它：worker 的 `reply` 工具是唯一会往 outbox 写 `kind: reply` 的东西。一次 assignment 以
 * `ready` / `dropped` / `blocked` 的 report 结束后，工单上只有证据、没有任何消息；SPV 只能从面板发现，
 * 这正是 `#113`（结束不许静默）要修的。判定「回信到过」不能重读队列：outbox 里的信会被注入器搬进
 * `outbox/read/`，而 SPV 可能同时监听多个部署的队列。所以注入器每次把一条结果交给会话后，在这里记下
 * `ticketId -> 最后一条结果的时间`，结束扫描拿它和 `assignment.startedAt` 比。
 *
 * 种子（`seededAt`）：升级后的第一次由注入器根据各队列 `outbox/read/` 里已经投递过的消息建立初始记录，
 * 不靠猜；`seedReplies()` 只在记录文件不存在时执行一次。历史工单因此不会被补发（结束扫描另有 `endsSince`
 * 门槛），也不会把「以前回过信」误判成「这次回过」。
 *
 * 不变量：一条消息只有在**真正注入会话之后**才算到达；注入失败不记。合成出来的结束通知（id 以 `end-`
 * 开头）是系统替 worker 写的结果，不是 worker 的回信，**不**记入本记录，否则同一工单下一个 assignment
 * 会被它错误地压掉。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { RESULT_KINDS } from './outbox.js'

/** 记录文件名；与 `failure-notices.json` 同级，便于备份和排查。 */
export const REPLIES_FILE = 'spv-replies.json'

/** 合成结束通知的 id 前缀：这类消息不是 worker 的回信。 */
export const END_NOTICE_PREFIX = 'end-'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function empty() {
  return { version: 1, replies: {}, seededAt: '' }
}

/** 读记录；不存在或坏掉都按空处理（结束扫描宁可多发一条，也不能把一次真实结束静默掉）。 */
export async function readReplies(dataRoot, log = () => {}) {
  // 老调用点（没有数据根）不该因为结束扫描而失败：没有记录就等于「没看到过回信」，结束扫描会因此多发
  // 一条通知而不是漏发——宁可多一条噪音，也不静默掉一次真实结束。
  if (typeof dataRoot !== 'string' || dataRoot === '') return empty()
  const file = join(dataRoot, 'records', REPLIES_FILE)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return empty()
    log(`warning: reply record: ${file}: ${error.message}`)
    return empty()
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && parsed.replies !== null && typeof parsed.replies === 'object') {
      return { version: 1, replies: parsed.replies, seededAt: text(parsed.seededAt) }
    }
  } catch {
    // 落到下面的告警。
  }
  log(`warning: reply record: ${file} is not a reply record; treating it as empty`)
  return empty()
}

async function writeReplies(dataRoot, record) {
  const file = join(dataRoot, 'records', REPLIES_FILE)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify({ version: 1, replies: record.replies, seededAt: record.seededAt }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, file)
}

/**
 * 注入器在把一条结果交给会话之后调用。只记 `ticketId` 已知、时间可解析、且不是合成结束通知的消息；
 * 同一工单保留最新的时间（乱序注入时也不会把「更早的回信」覆盖成「更晚」再被压掉）。
 */
export async function recordReply(dataRoot, message, { now = new Date().toISOString(), log = () => {} } = {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return
  const ticketId = text(message?.ticketId)
  if (ticketId === '') return
  if (text(message?.id).startsWith(END_NOTICE_PREFIX)) return
  const at = text(message?.at) || now
  if (!Number.isFinite(Date.parse(at))) return
  try {
    const record = await readReplies(dataRoot, log)
    const previous = record.replies[ticketId]
    if (previous !== undefined && Date.parse(text(previous.at) || '') >= Date.parse(at)) return
    record.replies[ticketId] = { at, thread: text(message?.thread ?? message?.address?.thread), kind: text(message?.kind) }
    await writeReplies(dataRoot, record)
  } catch (error) {
    // 记不下来只意味着「下一轮可能再发一条结束通知」，不能影响注入本身；下一轮读记录仍是旧值。
    log(`warning: reply record: could not record ${ticketId}: ${error.message}`)
  }
}

/** 一条消息文件的内容；读不动按不存在（它可能正被另一个读者搬走）。 */
async function readMessage(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 一个根的**已投递**消息：`outbox/read/` 里的文件（真的注入过才会被搬进去）。outbox 里还躺着的不算——
 * 它们可能因为会话关闭而从未投递，拿它们播种会把「回信没到」错记成「到过」。
 */
async function readDelivered(dirs) {
  let names
  try {
    names = await readdir(dirs.read)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const messages = []
  for (const name of names.filter(item => item.endsWith('.json') && !item.startsWith('.')).sort()) {
    const message = await readMessage(join(dirs.read, name))
    if (message !== undefined) messages.push(message)
  }
  return messages
}

/**
 * 第一次接线时用已经投递过的结果建立种子记录。只在记录文件不存在（或没有 `seededAt`）时执行；每个队列
 * 根从它自己的 `outbox/read/` 取，所以「以前回过信」的工单会带着真实时间进入记录，而不是被当成从未回过。
 */
export async function seedReplies(dataRoot, roots = [], { now = new Date().toISOString(), log = () => {} } = {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return undefined
  let record
  try {
    record = await readReplies(dataRoot, log)
  } catch (error) {
    log(`warning: reply record: ${error.message}`)
    return undefined
  }
  if (text(record.seededAt) !== '') return record
  let changed = false
  for (const root of Array.isArray(roots) ? roots : []) {
    if (root === null || root === undefined || root.dirs === undefined) continue
    let messages
    try {
      messages = await readDelivered(root.dirs)
    } catch (error) {
      log(`warning: reply record: seed from ${root.root}: ${error.message}`)
      continue
    }
    for (const message of messages) {
      const ticketId = text(message?.ticketId)
      if (ticketId === '') continue
      if (!RESULT_KINDS.has(String(message?.kind))) continue
      if (text(message?.id).startsWith(END_NOTICE_PREFIX)) continue
      const at = text(message?.at)
      if (!Number.isFinite(Date.parse(at))) continue
      const previous = record.replies[ticketId]
      if (previous !== undefined && Date.parse(text(previous.at) || '') >= Date.parse(at)) continue
      record.replies[ticketId] = { at, thread: text(message?.thread ?? message?.address?.thread), kind: text(message?.kind) }
      changed = true
    }
  }
  record.seededAt = now
  try {
    await writeReplies(dataRoot, record)
  } catch (error) {
    log(`warning: reply record: could not write the seed: ${error.message}`)
  }
  return changed ? record : { ...record, seededAt: now }
}

/** 这次 assignment 开始时之后，有没有一条结果真的到过会话。 */
export function replyReached(replies, { ticketId, startedAt } = {}) {
  const candidate = replies?.replies?.[text(ticketId)]
  if (candidate === undefined) return false
  const started = Date.parse(text(startedAt) || '')
  const at = Date.parse(text(candidate.at) || '')
  if (!Number.isFinite(started) || !Number.isFinite(at)) return false
  return at >= started
}

/** 测试与排查用：记录文件是否存在过（种子是否已经建立）。 */
export async function repliesFileExists(dataRoot) {
  try {
    await stat(join(dataRoot, 'records', REPLIES_FILE))
    return true
  } catch {
    return false
  }
}
