import { options, load } from './io.js'

/** `dispatch`：写一个任务进队列。与 `spv_dispatch` 工具共用 `src/spv/dispatch.js`。 */
async function commandDispatch(argv) {
  const parsed = options(argv, {
    command: 'dispatch',
    usage: 'usage: wheelchair-agent dispatch --project <tools/<name>|research/<name>> --task <text> ' +
      '[--thread <name>] [--preset <id>]',
    flags: { '--project': 'project', '--task': 'task', '--thread': 'thread', '--preset': 'preset' },
  })
  const { checkPreset, checkProject, checkTask, checkThread, ensureDeploymentStarted, ensureDispatchAllowed, submitTask } =
    await load('src', 'spv', 'dispatch.js')
  const { probe, serviceDown } = await load('src', 'spv', 'health.js')
  const { missingQueue, resolveRoot } = await load('src', 'spv', 'paths.js')
  const { dirsOf } = await load('src', 'shared', 'queue.js')
  const project = checkProject(parsed.project)
  // 项目决定部署，部署决定队列：没有注册条目时 resolveRoot 报错并给出 "deployment add"，不会回退到别人的队列。
  const root = resolveRoot({}, { project })
  const task = checkTask(parsed.task)
  const thread = checkThread(parsed.thread)
  const preset = checkPreset(parsed.preset)
  // 与 spv_dispatch 工具同样的顺序：先确保这份部署在跑，再写任务。停止的队列没有读者，先写会让
  // 一次失败的派活看起来成功。队列没有注册条目（纯 SPV_QUEUE_DIR 覆盖）时保留旧探活。
  const target = await ensureDeploymentStarted(root)
  if (target.entry === null) {
    const health = await probe()
    if (!health.alive) throw serviceDown(health)
  }
  // 与 spv_dispatch 工具一样：策略检查先于写队列。补不上允许身份就失败，不会留下一个必被 ignore 的任务。
  const admitted = await ensureDispatchAllowed(target)
  try {
    const record = await submitTask(dirsOf(root), { project, task, thread, preset, target: 'worker', ledgerActor: 'operator' })
    if (admitted.note !== undefined) process.stdout.write(`note: ${admitted.note}\n`)
    process.stdout.write(`dispatched ${record.id} on thread "${record.thread}" for project ${record.project}\n`)
  } catch (error) {
    if (error.code === 'ENOENT') throw missingQueue(root)
    throw error
  }
}

export { commandDispatch }
