/**
 * subspv → 用户收件箱。
 *
 * subspv 不能直接和用户说话（INSTRUCTIONS），所以它的通知只有一条路：写用户收件箱。这里复用
 * `src/spv/inbox.js` 的 `writeItem()`（同一个存储、同一个锁、同一个 id 规则），只是把 kind 换成
 * `subspv_message`，让操作者在收件箱里一眼看出消息来自 subspv。
 */
import { writeItem } from '../spv/inbox.js'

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
  const item = {
    id: `subspv-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
    kind: 'subspv_message',
    title: 'subspv 消息',
    body: text,
    thread: value === '' ? 'main' : value,
    at: new Date().toISOString(),
    review: [],
  }
  await writeItem(root, item)
  return item
}
