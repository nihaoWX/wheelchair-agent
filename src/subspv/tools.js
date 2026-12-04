/**
 * Batch-2 subspv-side tools: three thin warps around the pure file functions.
 *
 * They are not registered anywhere yet — batch 2 ships the library layer, and keeping the tool
 * objects free of a dsh context is what lets `tests/test-subspv-queue.mjs` call them directly.
 */
import { resolveInboxRoot } from '../spv/inbox.js'
import { subspvMessageSpv, subspvStatus } from '../shared/subspv/messages.js'
import { createSubspvMessage } from './notify.js'

function text(value) {
  return String(value ?? '').trim()
}

/**
 * Tools bound to one subspv root.
 *
 * `subspv_status` never exposes `running`/`≤2`: the two-slot budget belongs to the SPV project, so
 * this queue only knows whether it is busy.
 */
export function defineSubspvTools({ root, inboxRoot } = {}) {
  if (text(root) === '') throw new Error('defineSubspvTools needs the subspv queue root')
  return [
    {
      name: 'subspv_message_spv',
      description: '给 SPV 留一个 question（需要决策，1 小时超时后自决）或 report（本次派工的收尾报告，只允许一次）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'body'],
        properties: {
          kind: { type: 'string', enum: ['question', 'report'] },
          body: { type: 'string', description: '消息正文' },
          taskId: { type: 'string', description: 'report 必填：这次派工的任务 id' },
          questionTimeoutMs: { type: 'integer', minimum: 60000, maximum: 86400000 },
        },
      },
      async execute(args) {
        return subspvMessageSpv(root, { kind: args?.kind, body: args?.body, taskId: args?.taskId, questionTimeoutMs: args?.questionTimeoutMs })
      },
    },
    {
      name: 'subspv_status',
      description: '当前 subspv 队列：排队数、是否 busy、最近一次 report、未决 question、缓冲的 SPV 消息。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      async execute() {
        return subspvStatus(root)
      },
    },
    {
      name: 'subspv_notify',
      description: '把一条消息写进用户收件箱（kind=subspv_message）；由 subspv 合并的分支/PR 传 mergedBySubspv。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'body'],
        properties: {
          type: { type: 'string', enum: ['subspv_message'] },
          body: { type: 'string' },
          mergedBySubspv: { type: 'boolean' },
          thread: { type: 'string' },
        },
      },
      async execute(args) {
        if (text(args?.type) !== 'subspv_message') throw new Error('subspv_notify only supports type "subspv_message"')
        return createSubspvMessage(inboxRoot ?? resolveInboxRoot(), {
          body: args?.body,
          thread: args?.thread,
          mergedBySubspv: args?.mergedBySubspv === true,
        })
      },
    },
  ]
}
