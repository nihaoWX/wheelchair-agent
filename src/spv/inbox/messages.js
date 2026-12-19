/**
 * 收件箱里由 subspv 通知路径写的信件（`kind: "subspv_message"`）。
 *
 * 旧版本这里还写 `kind: "failure"` 的失败通知；现在失败/中断通知只进 `wca-box` anomaly 与派单方的
 * 队列通道（`inbox/notify.js`），用户收件箱不再新增 failure 信。磁盘上既有 failure 信仍按 legacy kind
 * 可读（`items.js` 的 KINDS 保留这个名字，面板也保留渲染）。
 *
 * 放在 items.js 之外是为了让 `items.js` 的体量与导出面保持不变（G1 预算只许缩）；存储、id 校验与
 * 原子写仍然复用 `items.js` 的 `writeItem()`，这里只负责正文字段与 id 前缀。
 */
import { randomUUID } from 'node:crypto'

import { checkThread } from '../dispatch.js'
import { invalid, messageOf, writeItem } from './items.js'

/** 与 `createSpvMessage()` 共用同一组上限：面板和工具的输出预算不因来路不同而变。 */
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

/**
 * 写入一条 subspv 消息（`kind: "subspv_message"`）。`mergedBySubspv` 的文案仍由
 * `src/subspv/notify.js` 负责；这里只接受最终正文。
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
