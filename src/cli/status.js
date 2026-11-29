import { options, load, preview } from './io.js'
import { takeServiceTarget } from './service.js'

/**
 * `status`：非阻塞看队列。注册表是唯一来源，所以默认逐个列出所有部署的队列；`--project` 只看一份。
 * 队列目录尚未建立（服务没启动）时报 `missingQueue`，与单部署时代一致。
 */
async function commandStatus(argv) {
  const { project, rest } = takeServiceTarget(argv, { allowProject: true })
  const parsed = options(rest, {
    command: 'status',
    usage: 'usage: wheelchair-agent status [--project <project>] [--thread <name>]',
    flags: { '--thread': 'thread' },
  })
  const { pendingTasks, unreadMessages } = await load('src', 'spv', 'outbox.js')
  const { checkThread } = await load('src', 'spv', 'dispatch.js')
  const { missingQueue, resolveRoot, resolveRoots } = await load('src', 'spv', 'paths.js')
  const { dirsOf } = await load('src', 'shared', 'queue.js')
  const thread = parsed.thread === undefined ? undefined : checkThread(parsed.thread)
  const { checkProject } = await load('src', 'spv', 'dispatch.js')
  const queues = project === undefined
    ? resolveRoots({})
    : [{ project: checkProject(project), root: resolveRoot({}, { project: checkProject(project) }) }]
  const blocks = []
  for (const queue of queues) {
    const dirs = dirsOf(queue.root)
    let tasks
    let messages
    try {
      tasks = await pendingTasks(dirs)
      messages = await unreadMessages(dirs, thread)
    } catch (error) {
      if (error.code === 'ENOENT') throw missingQueue(queue.root)
      throw error
    }
    const waiting = tasks.filter(task => thread === undefined || task.thread === thread)
    const lines = [`queue: ${queue.root}`]
    if (queue.project !== null && queues.length > 1) lines[0] = `${queue.project}  queue: ${queue.root}`
    lines.push(waiting.length === 0 ? 'waiting for pickup: none' : `waiting for pickup: ${waiting.length}`)
    for (const task of waiting) lines.push(`  ${task.id} ${task.thread} ${task.project}: ${preview(task.text, 120)}`)
    lines.push(messages.length === 0 ? 'unread messages: none' : `unread messages: ${messages.length}`)
    for (const message of messages) {
      lines.push(`  ${String(message.id ?? '')} [${String(message.kind ?? 'unknown')}] ${String(message.thread ?? 'main')}: ${preview(message.text, 120)}`)
    }
    blocks.push(lines.join('\n'))
  }
  process.stdout.write(`${blocks.join('\n\n')}\n`)
}

export { commandStatus }
