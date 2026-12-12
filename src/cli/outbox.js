/**
 * `wheelchair-agent outbox prune`：把永远投不出去的陈旧结果归档出 `outbox/`。
 *
 * 与注入器基线归档的关系：注入器只处理「本会话挂载时已经在盘上」的结果，且只在本会话运行期间生效；
 * 关闭的会话、已删除的部署、或者注入器还没再跑过的机器，仍然需要操作者的显式出口。本命令默认 dry-run，
 * 让操作者先看清 `--older-than` 选中的是哪些文件，再决定 `--apply`。
 *
 * 命令不创建队列、不改工单库、不写 `read/` 顶层（那会让回信种子把归档误当成已投递）；只调用
 * `archiveSuperseded()` 搬进 `outbox/read/superseded/`。
 */
import { UsageError, load } from './io.js'

const USAGE = `wheelchair-agent outbox prune — archive undelivered results that can never be delivered

Usage:
  wheelchair-agent outbox prune [--older-than 7d] [--project <project>] [--apply] [--json]

Only results older than the cutoff whose ticket has ended — or whose thread no longer belongs to
any open ticket — are eligible. Results with an open ticket, a missing ticket record on a live
thread, an unreadable timestamp, or an unavailable ticket database are kept and listed with the
reason. The default is a dry run: nothing is moved. --apply moves each eligible message to
outbox/read/superseded/ (original filename kept) with a small marker recording who, when and why.

Options:
  --older-than <span>  relative (7d, 24h, 30m, 2w) or an ISO timestamp; default 7d
  --project <p>        only this deployment (default: every registered deployment)
  --apply              move the eligible messages instead of only listing them
  --dry-run            explicit no-op (the default)
  --json               print the plan as JSON`

function parse(argv) {
  const parsed = { olderThan: '7d', project: undefined, apply: false, json: false }
  let dryRun = false
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${USAGE}\n`)
      return undefined
    }
    if (word === '--apply') {
      parsed.apply = true
      continue
    }
    if (word === '--dry-run') {
      dryRun = true
      continue
    }
    if (word === '--json') {
      parsed.json = true
      continue
    }
    if (word === '--older-than' || word === '--project') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${word} needs a value`)
      parsed[word === '--older-than' ? 'olderThan' : 'project'] = value
      index += 1
      continue
    }
    throw new UsageError(`unknown option ${JSON.stringify(word)} for "outbox prune"`)
  }
  if (parsed.apply && dryRun) throw new UsageError('--apply and --dry-run contradict each other')
  return parsed
}

function line(entry) {
  const ticket = entry.ticketId === undefined ? '' : ` ticket=${entry.ticketId}`
  return `  ${entry.action.padEnd(7)} ${entry.name}  [${entry.kind}] thread=${entry.thread}${ticket}  ${entry.reason}`
}

export async function commandOutbox(argv) {
  const [subcommand, ...rest] = argv
  if (subcommand !== 'prune') {
    if (subcommand === '--help' || subcommand === '-h' || subcommand === undefined) {
      process.stdout.write(`${USAGE}\n`)
      return
    }
    throw new UsageError(`unknown outbox subcommand ${JSON.stringify(subcommand)}: only "outbox prune" exists`)
  }
  const args = parse(rest)
  if (args === undefined) return

  const { resolveRoots } = await load('src', 'spv', 'paths.js')
  const { listDeployments } = await load('src', 'shared', 'deployments.js')
  const prune = await load('src', 'spv', 'outbox-prune.js')

  let cutoff
  try {
    cutoff = prune.olderThanCutoff(args.olderThan)
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }

  const roots = resolveRoots()
  const registry = listDeployments()
  let targets = prune.pruneTargets({ roots, deployments: registry.deployments })
  if (args.project !== undefined) {
    targets = targets.filter(target => target.project === args.project)
    if (targets.length === 0) {
      throw new UsageError(`no registered deployment named ${JSON.stringify(args.project)}; run "wheelchair-agent deployment list"`)
    }
  }
  if (targets.length === 0) {
    process.stdout.write('outbox prune: no deployments are registered, so there is no outbox to clean\n')
    return
  }

  const plan = await prune.planOutboxPrune({ targets, cutoff })
  const eligible = plan.entries.filter(entry => entry.action === 'archive')
  const at = new Date().toISOString()
  const archived = args.apply ? await prune.applyOutboxPrune(eligible, { at }) : 0

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          dryRun: !args.apply,
          olderThan: args.olderThan,
          cutoff: new Date(cutoff).toISOString(),
          entries: plan.entries,
          ...(args.apply ? { archived } : {}),
        },
        null,
        2,
      )}\n`,
    )
    return
  }

  process.stdout.write(
    `outbox prune: ${eligible.length} eligible, ${plan.entries.length - eligible.length} kept, ` +
      `cutoff ${new Date(cutoff).toISOString()}${args.apply ? '' : ' (dry run; nothing moved)'}\n`,
  )
  for (const entry of plan.entries) process.stdout.write(`${line(entry)}\n`)
  if (args.apply) {
    process.stdout.write(`moved ${archived} message(s) to outbox/read/superseded/\n`)
  } else if (eligible.length > 0) {
    process.stdout.write('run with --apply to move the eligible messages\n')
  }
}
