/**
 * subspv → 用户收件箱。
 *
 * subspv 不能直接和用户说话（INSTRUCTIONS），所以它的通知只有一条路：写用户收件箱。存储本身在
 * `src/spv/inbox/items.js`（同一个存储、同一个锁、同一个 id 规则），本文件只负责 subspv 这一侧的
 * 文案约定：kind 固定 `subspv_message`，让操作者在收件箱里一眼看出消息来自 subspv。
 */
import { createSubspvMessage as writeSubspvMessage } from '../spv/inbox/messages.js'

const MAX_BODY = 20000

/** 写一条 user inbox 的 subspv_message；`mergedBySubspv` 时正文必须带"由 subspv 合并"。 */
export async function createSubspvMessage(root, { body, thread = 'main', mergedBySubspv = false } = {}) {
  let text = String(body ?? '').trim()
  if (text === '') throw new Error('a subspv notification needs a body')
  if (mergedBySubspv === true) {
    if (!text.includes('由 subspv 合并')) text = `${text}\n\n由 subspv 合并`
  }
  if (text.length > MAX_BODY) throw new Error(`a subspv notification body must be at most ${MAX_BODY} characters`)
  const value = String(thread ?? '').trim()
  return writeSubspvMessage(root, { body: text, thread: value === '' ? 'main' : value })
}
