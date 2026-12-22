/**
 * 派单方通知通道：把「worker 失败 / 中断不会自动重试」这类系统通知交给**派它的人**。
 *
 * 不再写操作者的用户收件箱（`~/.wheelchair-agent/inbox`，那是给人看的 PR/决策信）；派单方只有两种：
 *
 *   - `spv`    → 写进 SPV 队列 `outbox/<id>.json`（`kind: "reply"`），由注入器交进 SPV 会话；
 *   - `subspv` → 写进 `<stateDir>/subspv/inbox/` 的数字文件，由 `subspv-consumer` 交进 subspv 会话。
 *
 * 两个通道的那个旧「结束通知」实现（`ends.js`）与此同形，所以这里只保留这一份最小写入；通知 id 由调用方
 * 按语义定成确定性字符串（`noticeId()`），同一条中断重试时**按 id 去重**（SPV 看 `outbox/` 与
 * `outbox/read/`，subspv 看 `inbox/` 中的消息 id）。
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { dirsOf, subspvQueueOp, writeMessage } from '../../shared/queue.js'
import { readSpvMessages } from '../../shared/subspv/messages.js'

const SAFE_THREAD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_ID = 180

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 线程名要能当消息字段/文件名：`spv:ops` 这类带前缀的键只取后半段，非法值回落 `main`。 */
export function safeThread(value) {
  const raw = text(value)
  if (raw === '') return 'main'
  const tail = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  return SAFE_THREAD.test(tail) ? tail : 'main'
}

/** 确定性消息 id：只保留文件名安全的字符，超长截断。同一语义每次得到同一个 id。 */
export function noticeId(prefix, ...parts) {
  const head = String(prefix ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'notice'
  const tail = parts
    .map(part => String(part ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(part => part !== '')
    .join('-')
  const value = tail === '' ? head : `${head}-${tail}`
  return value.length <= MAX_ID ? value : `${value.slice(0, MAX_ID - 9)}-${Math.abs(hash(value)).toString(16).slice(0, 8)}`
}

/** 同一 (ticket, assignment) 的失败/不会再重试通知共用一个 id：失败扫描与重试梯子不会各发一封。 */
export function failureNoticeId(ticketId, assignmentId) {
  return noticeId('failure', ticketId, assignmentId)
}

function hash(value) {
  let result = 0
  for (let index = 0; index < value.length; index += 1) result = ((result << 5) - result + value.charCodeAt(index)) | 0
  return result
}

/**
 * 两个派单方队列目录；显式参数 > `entry`（registry 条目）> 环境变量。空串表示无法解析。
 *
 * 部署状态目录的约定：`<stateDir>/spv` 与 `<stateDir>/subspv`。
 *   - 部署实例（superagent）：服务管理器导出 `SPV_QUEUE_DIR=<stateDir>/spv`；
 *   - subspv 宿主：`WHEELCHAIR_SUBSPV_STATE_DIR=<stateDir>`，SPV 队列是同一 stateDir 下的 `spv/`；
 *   - SPV 会话（`wheelchair-agent spv`）没有部署身份（`SPV_QUEUE_DIR` 被删除、
 *     `DSH_SUPERAGENT_STATE_DIR` 指向 `<dataRoot>/spv`），不猜队列，所以这里不看
 *     `DSH_SUPERAGENT_STATE_DIR`：猜错会把通知写进别人读不到的目录。
 */
export function queueDirs({ entry = null, spvQueueDir, subspvQueueDir, env = process.env } = {}) {
  let spv = text(spvQueueDir)
  let sub = text(subspvQueueDir)
  if (spv === '' && entry !== null && typeof entry === 'object') spv = text(entry.queueDir)
  if (sub === '' && entry !== null && typeof entry === 'object') {
    const stateDir = text(entry.stateDir)
    if (stateDir !== '') sub = join(stateDir, 'subspv')
  }
  const envSpv = text(env?.SPV_QUEUE_DIR)
  const envSubspvState = text(env?.WHEELCHAIR_SUBSPV_STATE_DIR)
  if (spv === '' && envSpv !== '') spv = envSpv
  if (spv === '' && envSubspvState !== '') spv = join(envSubspvState, 'spv')
  if (sub === '' && envSubspvState !== '') sub = join(envSubspvState, 'subspv')
  if (sub === '' && spv !== '') sub = join(dirname(spv), 'subspv')
  return { spvQueueDir: spv, subspvQueueDir: sub }
}

/**
 * 这条确定性通知是否已经写进派单方目录（SPV 看 outbox 与 outbox/read；subspv 按消息 id 找）。
 *
 * subspv 只按 id：`inbox/` 里的消息投递后不删除，按 assignmentId 查会让同一 assignment 的另一类
 * 通知（ready 与 failure 各有确定性 id）互相压住。`assignmentId` 参数保留只为 API 兼容，不参与判定。
 */
export async function alreadyDelivered({
  dispatcher = 'spv',
  id,
  assignmentId = '',
  spvQueueDir,
  subspvQueueDir,
} = {}) {
  void assignmentId
  const wanted = text(id)
  if (wanted === '') return false
  if (dispatcher === 'subspv') {
    if (text(subspvQueueDir) === '') return false
    const messages = await readSpvMessages(subspvQueueDir).catch(() => [])
    return messages.some(message => message?.id === wanted)
  }
  if (text(spvQueueDir) === '') return false
  const layout = dirsOf(spvQueueDir)
  return existsSync(join(layout.outbox, `${wanted}.json`)) || existsSync(join(layout.read, `${wanted}.json`))
}

/**
 * 写一条派单方通知。已存在（同 id）就不写第二封，返回 `{delivered:false, already:true}`；
 * 写成功返回 `{delivered:true, already:false, channel}`；解析不了通道或写入失败时抛错，由调用方记一行
 * 并保留 anomaly open（`wca_box_list` 的 remind 仍会再报）。
 */
export async function deliverNotice({
  dispatcher = 'spv',
  id,
  ticketId = '',
  assignmentId = '',
  thread = 'main',
  text: body,
  source = 'failure-notice',
  spvQueueDir,
  subspvQueueDir,
  at = new Date().toISOString(),
} = {}) {
  const wanted = text(id)
  if (wanted === '') throw new Error('a dispatcher notice needs a non-empty id')
  const message = text(body)
  if (message === '') throw new Error('a dispatcher notice needs a non-empty text')
  const channel = dispatcher === 'subspv' ? 'subspv' : 'spv'
  if (await alreadyDelivered({ dispatcher: channel, id: wanted, assignmentId, spvQueueDir, subspvQueueDir })) {
    return { delivered: false, already: true, channel }
  }
  const name = safeThread(thread)
  if (channel === 'subspv') {
    if (text(subspvQueueDir) === '') throw new Error('no subspv queue directory for a subspv notice')
    const layout = dirsOf(subspvQueueDir)
    await subspvQueueOp({ op: 'ensure-subspv-dirs', dirs: layout })
    const file = await subspvQueueOp({
      op: 'write-numbered',
      dir: layout.inbox,
      message: {
        id: wanted,
        at,
        thread: name,
        body: message,
        ...(text(ticketId) === '' ? {} : { ticketId: text(ticketId) }),
        ...(text(assignmentId) === '' ? {} : { assignmentId: text(assignmentId) }),
        source,
        dispatcher: 'subspv',
      },
    })
    return { delivered: true, already: false, channel, file: join(layout.inbox, file) }
  }
  if (text(spvQueueDir) === '') throw new Error('no spv queue directory for an spv notice')
  const layout = dirsOf(spvQueueDir)
  await writeMessage(layout, {
    id: wanted,
    source: 'spv',
    thread: name,
    kind: 'reply',
    text: message,
    at,
    address: { thread: name },
    ...(text(ticketId) === '' ? {} : { ticketId: text(ticketId) }),
  })
  return { delivered: true, already: false, channel, file: join(layout.outbox, `${wanted}.json`) }
}
