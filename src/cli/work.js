import { UsageError, options, load, STATE_DIR } from './io.js'
import { WORK_USAGE, WORK_GC_USAGE, WORK_RESTORED_USAGE } from './usage.js'

const PRUNE_USAGE = `usage: wheelchair-agent work prune [--dry-run] [--older-than <span>] [--apply]

Reclaim the clones of ended tickets with the same safety gates as "work gc": nothing may have its
cwd inside the clone, the working tree is clean, every commit is published to a remote branch (or
merged into origin/main), and no open ticket owns the directory. A clone that fails any gate is kept
and printed with the reason; incomplete work is never deleted to make the disk look clean.

The default is a dry run: it prints every clone, the decision and the reason, and deletes nothing.
Pass --apply to delete the eligible clones.

options:
  --older-than <span>  keep passing clones modified less than this span ago (7d, 24h, 30m, 2w, or
                       an ISO timestamp); the default has no age floor
  --apply              delete the eligible clones
  --dry-run            the explicit no-op, which is also the default

environment:
  WHEELCHAIR_AGENT_HOME     our data root for records and logs (default ~/.wheelchair-agent)
  DSH_SUPERAGENT_STATE_DIR  superagent state dir; still owns the queue and the work root
  DSH_SUPERAGENT_WORK_DIR   settings.executor.directory, when it is not <stateDir>/work
  SPV_SUPERAGENT_URL        management API base URL (default http://127.0.0.1:3082)
  DSH_SUPERAGENT_URL        service-manager fallback base URL
  SPV_SUPERAGENT_PORT       management API port when no URL is set (default 3082)`

/**
 * `work gc`：解析 argv，然后交给 `src/shared/work.js`（挂载时的自动回收走同一个实现）。
 *
 * `--dry-run` 是布尔开关，`options()` 只处理「带值」选项，所以这里自己解析；非法值在任何文件系统操作
 * 之前就报错。
 */
async function commandWorkGc(argv) {
  const parsed = { dryRun: false, keep: undefined, keepDays: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${WORK_GC_USAGE}\n`)
      return
    }
    if (word === '--dry-run') {
      parsed.dryRun = true
      continue
    }
    const name = { '--keep': 'keep', '--keep-days': 'keepDays' }[word]
    if (name === undefined) throw new UsageError(`unknown option ${JSON.stringify(word)} for "work gc"`)
    const value = argv[index + 1]
    if (value === undefined || !/^\d+$/.test(value)) {
      throw new UsageError(`${word} needs a non-negative whole number`)
    }
    parsed[name] = Number(value)
    index += 1
  }
  const { KEEP_DEFAULT, KEEP_DAYS_DEFAULT, formatBytes, openTicketDirectories, reclaimWork, resolveWorkRoot } =
    await load('src', 'shared', 'work.js')
  // 面板设置的 `work.keep` / `work.keepDays` 是 `work gc` 的默认保留策略；显式 `--keep` / `--keep-days` 仍然优先。
  // 坏文件/读设置失败退回今天的默认（都是 0），**绝不**让 `work gc` 因为设置而失败。
  let settingsKeep = KEEP_DEFAULT
  let settingsKeepDays = KEEP_DAYS_DEFAULT
  try {
    const { resolveSettings } = await load('src', 'shared', 'settings.js')
    const effective = resolveSettings({ stateDir: STATE_DIR, migrate: !parsed.dryRun }).effective
    settingsKeep = effective['work.keep']
    settingsKeepDays = effective['work.keepDays']
  } catch {
    // The built-in defaults are exactly today's behaviour; the CLI must keep working without settings.
  }
  const { fetchOpenTickets } = await load('src', 'spv', 'health.js')
  const open = await openTicketDirectories(() => fetchOpenTickets())
  let skipDirectories = new Map()
  let blockedReason
  const notices = []
  if (open.ok) {
    skipDirectories = open.directories
    if (skipDirectories.size > 0) notices.push(`open tickets: ${skipDirectories.size} directory(s) in use`)
  } else if (open.down) {
    notices.push(`open-ticket check skipped: ${open.reason}`)
  } else {
    blockedReason = `cannot read open tickets: ${open.reason}`
    notices.push(`${blockedReason}; keeping everything`)
  }
  const root = resolveWorkRoot({ stateDir: STATE_DIR })
  const summary = await reclaimWork({
    root,
    stateDir: STATE_DIR,
    keep: parsed.keep ?? settingsKeep,
    keepDays: parsed.keepDays ?? settingsKeepDays,
    dryRun: parsed.dryRun,
    skipDirectories,
    blockedReason,
  })
  const lines = [`work root: ${root}${parsed.dryRun ? ' (dry run; nothing is deleted)' : ''}`, ...notices]
  if (summary.entries.length === 0) lines.push('  (no directories)')
  for (const entry of summary.entries) {
    const label = entry.action === 'reclaim' ? 'reclaim' : entry.action === 'unknown' ? 'unknown' : 'keep'
    const reason = entry.reason === undefined ? '' : ` (${entry.reason})`
    lines.push(`  ${label.padEnd(8)} ${formatBytes(entry.bytes).padStart(10)}  ${entry.name}${reason}`)
  }
  const verb = parsed.dryRun ? 'would reclaim' : 'reclaimed'
  const freedVerb = parsed.dryRun ? 'free' : 'freed'
  const unknown = summary.unknown > 0 ? ` (${summary.unknown} unknown)` : ''
  lines.push(
    `${verb} ${summary.reclaimed}, kept ${summary.kept}${unknown}, ${freedVerb} ${formatBytes(summary.freedBytes)}`,
  )
  process.stdout.write(`${lines.join('\n')}\n`)
  if (blockedReason !== undefined) process.exitCode = 1
}

/**
 * `work prune`：默认 dry-run，`--apply` 才删；安全闸与 `work gc` 完全相同，只是面向「已结束工单的克隆」的
 * 手动出口。`--older-than` 只是调度过滤（比闸门弱），不改变任何可重建性判断。
 */
async function commandWorkPrune(argv) {
  const parsed = { apply: false, dryRun: false, olderThan: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${PRUNE_USAGE}\n`)
      return
    }
    if (word === '--apply') {
      parsed.apply = true
      continue
    }
    if (word === '--dry-run') {
      parsed.dryRun = true
      continue
    }
    if (word === '--older-than') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError('--older-than needs a span such as 7d')
      parsed.olderThan = value
      index += 1
      continue
    }
    throw new UsageError(`unknown option ${JSON.stringify(word)} for "work prune"`)
  }
  if (parsed.apply && parsed.dryRun) throw new UsageError('--apply and --dry-run contradict each other')

  let olderThanMs = 0
  if (parsed.olderThan !== undefined) {
    const { olderThanCutoff } = await load('src', 'spv', 'outbox-prune.js')
    try {
      olderThanMs = Math.max(0, Date.now() - olderThanCutoff(parsed.olderThan))
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error))
    }
  }

  const { formatBytes, openTicketDirectories, reclaimWork, resolveWorkRoot } = await load('src', 'shared', 'work.js')
  const { fetchOpenTickets } = await load('src', 'spv', 'health.js')
  const open = await openTicketDirectories(() => fetchOpenTickets())
  let skipDirectories = new Map()
  let blockedReason
  const notices = []
  if (open.ok) {
    skipDirectories = open.directories
    if (skipDirectories.size > 0) notices.push(`open tickets: ${skipDirectories.size} directory(s) in use`)
  } else if (open.down) {
    notices.push(`open-ticket check skipped: ${open.reason}`)
  } else {
    blockedReason = `cannot read open tickets: ${open.reason}`
    notices.push(`${blockedReason}; keeping everything`)
  }
  if (olderThanMs > 0) notices.push(`age filter: older than ${parsed.olderThan}`)
  const root = resolveWorkRoot({ stateDir: STATE_DIR })
  const summary = await reclaimWork({
    root,
    stateDir: STATE_DIR,
    keep: 0,
    keepDays: 0,
    dryRun: !parsed.apply,
    skipDirectories,
    blockedReason,
    olderThanMs,
    olderThanLabel: parsed.olderThan,
  })
  const dryRun = !parsed.apply
  const lines = [`work root: ${root}${dryRun ? ' (dry run; nothing is deleted)' : ''}`, ...notices]
  if (summary.entries.length === 0) lines.push('  (no directories)')
  for (const entry of summary.entries) {
    const label = entry.action === 'reclaim' ? 'reclaim' : entry.action === 'unknown' ? 'unknown' : 'keep'
    const reason = entry.reason === undefined ? '' : ` (${entry.reason})`
    lines.push(`  ${label.padEnd(8)} ${formatBytes(entry.bytes).padStart(10)}  ${entry.name}${reason}`)
  }
  const verb = dryRun ? 'would reclaim' : 'reclaimed'
  const freedVerb = dryRun ? 'free' : 'freed'
  const unknown = summary.unknown > 0 ? ` (${summary.unknown} unknown)` : ''
  lines.push(`${verb} ${summary.reclaimed}, kept ${summary.kept}${unknown}, ${freedVerb} ${formatBytes(summary.freedBytes)}`)
  if (dryRun && summary.reclaimed > 0) lines.push('run with --apply to delete the eligible clones')
  process.stdout.write(`${lines.join('\n')}\n`)
  if (blockedReason !== undefined) process.exitCode = 1
}

/** `work restored <ticket>`：只读回收记录，打印可粘贴的重建命令。 */
async function commandWorkRestored(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${WORK_RESTORED_USAGE}\n`)
    return
  }
  if (argv.length !== 1 || argv[0].startsWith('-')) {
    throw new UsageError('work restored needs exactly one ticket directory name')
  }
  const { readReclaimed, restoreCommands, resolveWorkRoot } = await load('src', 'shared', 'work.js')
  const { record } = await readReclaimed({ stateDir: STATE_DIR, ticket: argv[0] })
  process.stdout.write(`${restoreCommands(record, { root: resolveWorkRoot({ stateDir: STATE_DIR }) })}\n`)
}

/** `work`：回收或重建记录；未知子命令是用法错误。 */
async function commandWork(argv) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(`${WORK_USAGE}\n`)
    return
  }
  if (argv[0] === 'gc') {
    await commandWorkGc(argv.slice(1))
    return
  }
  if (argv[0] === 'prune') {
    await commandWorkPrune(argv.slice(1))
    return
  }
  if (argv[0] === 'restored') {
    await commandWorkRestored(argv.slice(1))
    return
  }
  throw new UsageError(`unknown option ${JSON.stringify(argv[0])} for "work"`)
}

export { commandWork }
