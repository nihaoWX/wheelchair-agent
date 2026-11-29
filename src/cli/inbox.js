import { readFileSync } from 'node:fs'

import { UsageError, options, load } from './io.js'
import { INBOX_USAGE, INBOX_ADD_USAGE, INBOX_WATCH_USAGE } from './usage.js'

/**
 * `inbox add`：写一封 SPV 决策信。
 *
 * 与 `spv_notify` 工具共用 `createSpvMessage()`，所以 CLI 与模型写出的信件字段完全一致。`--body @file`
 * 让长正文走文件，避免命令行引号与长度限制；读文件失败时在写任何东西之前报错。
 */
async function commandInboxAdd(argv) {
  const parsed = options(argv, {
    command: 'inbox add',
    usage: INBOX_ADD_USAGE,
    flags: { '--title': 'title', '--body': 'body', '--thread': 'thread' },
  })
  if (parsed.title === undefined) throw new UsageError('inbox add needs --title <text>')
  if (parsed.body === undefined) throw new UsageError('inbox add needs --body <markdown|@file>')
  let body = parsed.body
  if (body.startsWith('@')) {
    const file = body.slice(1)
    if (file === '') throw new UsageError('--body @ needs a file path after "@"')
    try {
      body = readFileSync(file, 'utf8')
    } catch (error) {
      throw new Error(`cannot read the body file ${JSON.stringify(file)}: ${error.message}`)
    }
  }
  const { createSpvMessage, resolveInboxRoot } = await load('src', 'spv', 'inbox.js')
  const item = await createSpvMessage(resolveInboxRoot(), {
    title: parsed.title,
    body,
    thread: parsed.thread,
  })
  process.stdout.write(`${item.id}\n`)
}

/** `inbox watch`：先立刻轮询一轮，然后按间隔循环；`--once` 只跑一轮。 */
async function commandInboxWatch(argv) {
  let once = false
  let intervalText = '60'
  let intervalSeconds = 60
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${INBOX_WATCH_USAGE}\n`)
      process.exit(0)
    }
    if (word === '--once') {
      once = true
      continue
    }
    if (word === '--interval') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError('--interval needs a value')
      intervalText = value
      intervalSeconds = Number(value)
      index += 1
      continue
    }
    throw new UsageError(`unknown option ${JSON.stringify(word)} for "inbox watch"`)
  }
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    throw new UsageError(
      `--interval must be a positive number of seconds, got ${JSON.stringify(intervalText)}`,
    )
  }
  // setTimeout overflows above 2^31-1 ms and fires roughly every 1 ms: refuse rather than busy-loop.
  if (intervalSeconds * 1000 > 2_147_483_647) {
    throw new UsageError(
      `--interval is too large for one timer (at most 2147483 seconds), got ${JSON.stringify(intervalText)}`,
    )
  }
  const { resolveInboxRoot, watch } = await load('src', 'spv', 'inbox.js')
  const root = resolveInboxRoot()
  process.stdout.write(`inbox watch: ${root} (every ${intervalSeconds}s${once ? ', once' : ''})\n`)
  const stop = () => {
    process.stdout.write(`inbox watch: stopped ${root}\n`)
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  await watch({
    root,
    rootOf: () => resolveInboxRoot(),
    intervalSeconds,
    once,
    log: message => process.stdout.write(`${message}\n`),
  })
  process.stdout.write(`inbox watch: stopped ${root}\n`)
  process.exit(0)
}

/**
 * `inbox`：`inbox watch ...` 仍是轮询；其余形态只说明面板在哪里。
 *
 * 面板现在是 dsh Web UI 里的 Client React 页面（`webui/lib/client.js`），Host 不再发 HTML，
 * 所以独立页与 `--port` 都已移除。
 */
async function commandInbox(argv) {
  if (argv[0] === 'add') {
    await commandInboxAdd(argv.slice(1))
    return
  }
  if (argv[0] === 'watch') {
    await commandInboxWatch(argv.slice(1))
    return
  }
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(`${INBOX_USAGE}\n`)
    return
  }
  throw new UsageError(`unknown option ${JSON.stringify(argv[0])} for "inbox"`)
}

export { commandInbox }
