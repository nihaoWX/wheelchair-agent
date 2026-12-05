/**
 * 收件箱里两种「由轮询器/通知路径写」的信件：失败通知与 subspv 消息。
 *
 * 放在 items.js 之外是为了让 `items.js` 的体量与导出面保持不变（G1 预算只许缩）；存储、id 校验与
 * 原子写仍然复用 `items.js` 的 `writeItem()`，这里只负责各自的正文字段与 id 前缀。
 */
import { randomUUID } from 'node:crypto'

import { checkThread } from '../dispatch.js'
import { invalid, messageOf, writeItem } from './items.js'

/** 与 `createSpvMessage()` 共用同一组上限：面板和工具的输出预算不因来路不同而变。 */
const TITLE_LIMIT = 500
const BODY_LIMIT = 20000

function checkedBody(value, label) {
  const text = String(value ?? '')
  if (text.trim() === '') throw invalid(`body is required for ${label}.`)
  if (text.length > BODY_LIMIT) throw invalid(`body is ${text.length} characters, over the ${BODY_LIMIT} limit.`)
  return text
}

function checkedThread(thread, label) {
  try {
    return checkThread(thread)
  } catch (error) {
    throw invalid(`cannot use this thread for ${label}: ${messageOf(error)}`)
  }
}

/** 写入一条失败通知（`kind: "failure"`）：worker 在 `wca-box` 入库后，由轮询器立即投给派单方。 */
export async function createFailureMessage(root, { title, body, thread } = {}) {
  const heading = String(title ?? '').trim()
  if (heading === '') throw invalid('title is required for a failure notice.')
  if (heading.length > TITLE_LIMIT) {
    throw invalid(`failure title is ${heading.length} characters, over the ${TITLE_LIMIT} limit.`)
  }
  const text = checkedBody(body, 'a failure notice')
  const name = checkedThread(thread, 'a failure notice')
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const item = {
    id: `failure-${stamp}-${randomUUID().slice(0, 8)}`,
    kind: 'failure',
    title: heading,
    body: text,
    thread: name,
    at: new Date().toISOString(),
    review: [],
  }
  await writeItem(root, item)
  return item
}

/**
 * 写入一条 subspv 消息（`kind: "subspv_message"`）。`mergedBySubspv` 的文案仍由
 * `src/subspv/notify.js` 负责；这里只接受最终正文，让失败通知也能投进同一个通道。
 */
export async function createSubspvMessage(root, { body, thread } = {}) {
  const text = checkedBody(body, 'a subspv message')
  const name = checkedThread(thread, 'a subspv message')
  const item = {
    id: `subspv-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
    kind: 'subspv_message',
    title: 'subspv 消息',
    body: text,
    thread: name,
    at: new Date().toISOString(),
    review: [],
  }
  await writeItem(root, item)
  return item
}
