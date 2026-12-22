/**
 * 「这条工单的回信有没有真的到过 SPV」的本地记录：`<数据根>/records/spv-replies.json`。
 *
 * 写的一方现在是 Rust `inject` 子命令（`crates/wca-core/src/inject.rs` 的 `mount` 播种、
 * `delivered` 记账）；这里只保留读侧给结束扫描/沉默检测用：`readReplies()`、`replyReached()` 与
 * `repliesFileExists()`。文件形状不变：`{version: 1, replies: {ticketId: {at, thread, kind}}, seededAt}`。
 *
 * 不变量不变：一条消息只有在**真正注入会话之后**才算到达；注入失败不记。合成出来的系统通知
 * （id 以 `end-` 或 `ready-` 开头）是系统替 worker 写的提醒，不是 worker 的回信，不记入本记录。
 */
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 记录文件名；与 `failure-notices.json` 同级，便于备份和排查。 */
export const REPLIES_FILE = 'spv-replies.json'

/** 合成结束通知的 id 前缀：这类消息不是 worker 的回信。 */
export const END_NOTICE_PREFIX = 'end-'
/** 合成等待审查通知的 id 前缀：同样不是 worker 的回信（Rust `inject.rs` 有同名常量）。 */
export const READY_NOTICE_PREFIX = 'ready-'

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
