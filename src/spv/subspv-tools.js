/**
 * `/subspv-tools` — the three `subspv_*` tools, mounted in the SUBSPV host process.
 *
 * Batch 2 shipped them as plain objects (`src/subspv/tools.js`) so the queue tests could call them
 * without a dsh context. Without a plugin row they exist only in that library: the first real
 * end-to-end run proved it — the subspv session woke, did the work, and then spent its turns
 * searching the filesystem for `subspv_message_spv` because the tool was never in its tool table.
 *
 * The queue root is the same directory `subspv-consumer` reads: `<stateDir>/subspv`. Both values come
 * from the process environment the host was started with (`wheelchair-agent subspv start` exports
 * them), so one profile serves every project.
 *
 * These are tools, not commands: the model decides when to report or ask, exactly like `spv_*` in the
 * SPV host. The inbox is resolved inside the host, which is why the queue root alone is not enough.
 */
import { join } from 'node:path'

import { defineSubspvTools } from '../subspv/tools.js'

/**
 * dsh's tool registry requires an `output` descriptor with a `render` function on every tool
 * (`tool "x" must declare output { schema, render }`). Batch 2's objects predate that rule, so the
 * plugin adds the descriptors here instead of teaching the pure library about dsh's presentation model.
 */
function withOutput(tool) {
  return { ...tool, output: OUTPUTS[tool.name] }
}

/** One text line per tool: the model reads it, dsh shows it in the tool result. */
const OUTPUTS = {
  subspv_message_spv: {
    schema: {
      type: 'object',
      additionalProperties: true,
      required: ['id', 'kind', 'at', 'thread', 'body'],
      properties: {
        id: { type: 'string' },
        kind: { type: 'string' },
        at: { type: 'string' },
        thread: { type: 'string' },
        body: { type: 'string' },
        taskId: { type: 'string' },
        deadlineAt: { type: 'string' },
        released: { type: 'boolean' },
      },
    },
    render: (_args, value) => [{
      type: 'text',
      text: value?.kind === 'report'
        ? `Report ${value.id} sent for task ${value.taskId}; the dispatch is closed.`
        : `Question ${value.id} sent; the answer deadline is ${value.deadlineAt}. Keep working and decide yourself if it expires.`,
    }],
  },
  subspv_status: {
    schema: {
      type: 'object',
      additionalProperties: true,
      required: ['queued', 'busy'],
      properties: {
        queued: { type: 'number' },
        busy: { type: 'boolean' },
        lastReportAt: { type: 'string' },
      },
    },
    render: (_args, value) => [{
      type: 'text',
      text: `queued ${value?.queued ?? 0}, ${value?.busy === true ? 'busy' : 'idle'}` +
        (value?.lastReportAt ? `, last report ${value.lastReportAt}` : ''),
    }],
  },
  subspv_notify: {
    schema: {
      type: 'object',
      additionalProperties: true,
      required: ['id', 'kind', 'body'],
      properties: {
        id: { type: 'string' },
        kind: { type: 'string' },
        body: { type: 'string' },
        thread: { type: 'string' },
      },
    },
    render: (_args, value) => [{
      type: 'text',
      text: `Notification ${value.id} written to the operator inbox.`,
    }],
  },
}

/** Plugin name used by the profile's plugin row. */
export const name = 'subspv-tools'
/** The tool registry is the only service this plugin needs. */
export const inject = ['tools']

/**
 * Where this host's subspv queue lives: `<stateDir>/subspv`, the batch-2 layout that
 * `spv_dispatch_subspv` writes and `subspv-consumer` polls.
 */
export function queueRootOf({ stateDir = '' } = {}) {
  const dir = String(stateDir ?? '').trim()
  if (dir === '') throw new Error('subspv-tools needs the subspv state dir (`stateDir` or WHEELCHAIR_SUBSPV_STATE_DIR)')
  return join(dir, 'subspv')
}

/** Mount the tools; every failure here means the host cannot report, so fail loudly at startup. */
export function apply(ctx, config = {}) {
  const stateDir = String(config.stateDir ?? process.env.WHEELCHAIR_SUBSPV_STATE_DIR ?? '').trim()
  if (stateDir === '') {
    throw new Error('subspv-tools needs stateDir: set WHEELCHAIR_SUBSPV_STATE_DIR or the `stateDir` config')
  }
  const root = queueRootOf({ stateDir })
  const tools = defineSubspvTools({ root }).map(withOutput)
  for (const tool of tools) ctx.tools.register(tool)
  return { root, tools: tools.map(tool => tool.name) }
}
