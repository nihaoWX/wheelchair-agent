import { UsageError, load, DSH_HOME } from './io.js'
import { SESSION_USAGE } from './usage.js'

/**
 * `session release`：按内核 fd 找出 session.lock / session.v4.jsonl.zstd 的持有者并释放。
 *
 * 会话目录由 `--session <id>` 指定；否则取 `~/.dsh-tui/resume.txt` 里的 id（与 restart-all 一样可跨项目目录解析），
 * 该 id 缺失/解析不到时才退回当前 workspace 最新的会话目录。root 是
 * `DSH_TUI_SESSION_ROOT` 或 `DSH_HOME/sessions`。`--dry-run` 只列目录与 `pid <pid>  <cmdline>`，不发信号。
 * 全部持有者都是本进程或祖先时拒绝：杀它们等于杀 CLI 自己，且救不了锁。任何持有者是 superagent 服务时
 * 也整体拒绝：服务不是我们该停的，跳过它又会留下锁；`--dry-run` 会标记该持有者。
 */
async function commandSessionRelease(argv) {
  const parsed = { dryRun: false, session: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${SESSION_USAGE}\n`)
      return
    }
    if (word === '--dry-run') {
      parsed.dryRun = true
      continue
    }
    if (word === '--session') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError('--session needs a value')
      if (value.trim() === '') throw new UsageError('--session needs a non-empty session id')
      parsed.session = value
      index += 1
      continue
    }
    throw new UsageError(`unknown option ${JSON.stringify(word)} for "session release"`)
  }
  const {
    ancestorPids,
    leaseTimeoutMs,
    releaseSession,
    resolveSession,
    sessionHolders,
    sessionsRoot,
  } = await load('src', 'spv', 'session.js')
  const { resolveResume } = await load('src', 'spv', 'restart-ux.js')
  const { readProcTable, resolveProfile, servesProfile } = await load('src', 'spv', 'restart.js')

  // Default resolution follows restart-all's source: the operator's SPV conversation from resume.txt,
  // cross-project. A resume id that is present but has no directory is an error, not a reason to pick some
  // other (possibly service/worker) session; the newest workspace session is only the fallback when
  // resume.txt is absent/invalid/unreadable.
  let session
  let resume
  if (parsed.session !== undefined) {
    session = resolveSession({ env: process.env, cwd: process.cwd(), id: parsed.session })
  } else {
    resume = resolveResume()
    if (resume.ok) {
      session = resolveSession({ env: process.env, cwd: process.cwd(), id: resume.id })
      if (session === undefined) {
        process.stderr.write(
          `FAIL: cannot find the session ${resume.id} named by ~/.dsh-tui/resume.txt under ` +
            `${sessionsRoot({ env: process.env })}\n`,
        )
        process.stderr.write(
          'fix: pass --session <id>, or check DSH_HOME / DSH_TUI_SESSION_ROOT; the newest workspace ' +
            'session is not used while resume.txt names an id\n',
        )
        process.exitCode = 1
        return
      }
    } else {
      session = resolveSession({ env: process.env, cwd: process.cwd() })
    }
  }
  if (session === undefined) {
    const what = parsed.session === undefined
      ? `the newest session of this workspace (${process.cwd()})`
      : `the session ${JSON.stringify(parsed.session)}`
    process.stderr.write(`FAIL: cannot find ${what} under ${sessionsRoot({ env: process.env })}\n`)
    process.stderr.write(
      'fix: pass --session <id>, set DSH_HOME / DSH_TUI_SESSION_ROOT to the deployment, or check ' +
        '"wheelchair-agent where" for the data root\n',
    )
    process.exitCode = 1
    return
  }
  const ancestors = ancestorPids(process.pid)
  const own = new Set([process.pid, ...ancestors])
  const holders = sessionHolders({ sessionDir: session.dir, selfPid: process.pid })
  // The service is never ours to stop. Its pids are the same `/proc` facts the service manager and
  // restart-all use (`--profile <profile>`, no `plugin` subcommand).
  const profile = resolveProfile({ env: process.env })
  const servicePids = readProcTable()
    .filter(entry => servesProfile(entry.argv, profile))
    .map(entry => entry.pid)
  const service = new Set(servicePids)
  const serviceHolders = holders.filter(holder => service.has(holder.pid))
  if (parsed.dryRun) {
    process.stdout.write(`session: ${session.id}\n`)
    process.stdout.write(`dir: ${session.dir}\n`)
    if (holders.length === 0) process.stdout.write('(no fd holder)\n')
    for (const holder of holders) {
      const cmdline = (holder.cmdline ?? []).join(' ') || '(no cmdline)'
      const mark = service.has(holder.pid)
        ? ' (superagent service; not released)'
        : own.has(holder.pid)
          ? ' (this process or an ancestor; not signalled)'
          : ''
      process.stdout.write(`pid ${holder.pid}  ${cmdline}${mark}\n`)
    }
    if (serviceHolders.length > 0) {
      const pids = serviceHolders.map(holder => holder.pid).join(' ')
      process.stdout.write(
        `note: release would refuse: the session is held by the superagent service (pid ${pids}); ` +
          'nothing would be signalled\n',
      )
    }
    return
  }
  if (holders.length === 0) {
    process.stdout.write(`no process holds the session lease of ${session.id}; nothing to release\n`)
    return
  }
  const result = await releaseSession({
    sessionDir: session.dir,
    holders,
    selfPid: process.pid,
    ancestors,
    servicePids,
    timeoutMs: leaseTimeoutMs(process.env),
    say: line => process.stdout.write(`${line}\n`),
  })
  if (result.failed) {
    process.exitCode = 1
    return
  }
  if (result.released) process.stdout.write(`released session ${session.id}\n`)
}

/** `session`：目前只有 `release`；未知子命令是用法错误。 */
async function commandSession(argv) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(`${SESSION_USAGE}\n`)
    return
  }
  if (argv[0] === 'release') {
    await commandSessionRelease(argv.slice(1))
    return
  }
  throw new UsageError(`unknown option ${JSON.stringify(argv[0])} for "session"`)
}

export { commandSession }
