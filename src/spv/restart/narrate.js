/** The pure narration book: the dry-run plan blocks and the append-only restart log. */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dataPaths } from '../../shared/home.js'
import { resumeDetail } from '../restart-ux.js'
import { DEFAULT_LEASE_MS } from '../session.js'
import { DEFAULT_KILL_MS, DEFAULT_TERM_MS, DEFAULT_URL, TMUX_SESSION, pidOf, resolveStateDir } from './plan.js'

function display(argv) {
  return argv.join(' ')
}

/**
 * Append one `[timestamp] text` line per entry, creating parent directories.
 *
 * Append-only on purpose: the operator's console has usually gone away by the time a detached run
 * finishes, so the log is the only record of what happened.
 */
function appendLog(file, lines, { now = () => new Date() } = {}) {
  const entries = Array.isArray(lines) ? lines : [lines]
  mkdirSync(dirname(file), { recursive: true })
  const text = entries.map(line => `[${now().toISOString()}] ${line}\n`).join('')
  appendFileSync(file, text, 'utf8')
}

/**
 * The plan the dry run prints: every step and every command, in order, with the pids and paths involved.
 *
 * No side effect: this function only formats. `chain` is the kill set; `service` carries the load and the
 * resolved cwd/agent used by the tmux relaunch. Both are deliberately plain objects so tests can call this
 * with a tiny fixture.
 */
function planLines({
  service = {},
  chain = [],
  checkout,
  stateDir,
  logFile,
  tmuxSession = TMUX_SESSION,
  noInstall = false,
  install,
  resume,
  sessionId,
  sessionDir,
  holders = [],
  foreign = [],
  leaseMs = DEFAULT_LEASE_MS,
} = {}) {
  const pids = chain.map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  const holderPids = holders.map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  const foreignPids = foreign.map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  const servicePids = (service.pids ?? []).map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  const agent = service.agent ?? ['wheelchair-agent']
  const launch = service.launch ?? [...agent, 'spv']
  const launchArgv = resume?.ok ? [...launch, '--resume', resume.id] : launch
  const cwd = service.cwd ?? process.cwd()
  const termMs = service.termMs ?? DEFAULT_TERM_MS
  const killMs = service.killMs ?? DEFAULT_KILL_MS
  const installCommand = install ?? (checkout ? `bash ${join(checkout, 'install.sh')}` : 'bash <checkout>/install.sh')
  const lines = ['restart-all plan (dry run; nothing is changed)']
  lines.push(`  service:   ${service.url ?? DEFAULT_URL}${servicePids.length > 0 ? ` (pid ${servicePids.join(', ')})` : ' (no process found)'}`)
  const slots = service.maxWorkers === undefined ? '' : `, ${service.maxWorkers} slots`
  lines.push(`  load:      ${service.running ?? 0} running, ${service.queued ?? 0} queued${slots}${service.reachable === false ? ' (service unreachable)' : service.readable === false ? ' (load unreadable; the amount of work is unknown)' : ''}`)
  lines.push(`  spv pids:  ${pids.length > 0 ? pids.join(' ') : '(none identified)'}`)
  lines.push(
    `  session:   ${
      sessionId !== undefined && sessionId !== null
        ? `${sessionId} (${sessionDir ?? '(dir not found)'})`
        : sessionDir !== undefined
          ? `(id not resolved) ${sessionDir}`
          : resume?.ok
            ? `(directory not found for ${resume.id})`
            : '(not resolved; no usable ~/.dsh-tui/resume.txt)'
    }`,
  )
  lines.push(
    `  holders:   ${holderPids.length > 0 ? holderPids.join(' ') : '(none)'}` +
      (holderPids.length > 0 ? ' (fd holders of session.lock / session.v4.jsonl.zstd)' : ''),
  )
  if (foreignPids.length > 0) {
    lines.push(`  other:     ${foreignPids.join(' ')} (another terminal; not signalled)`)
  }
  lines.push(`  checkout:  ${checkout ?? '(not resolved)'}`)
  lines.push(`  state dir: ${stateDir ?? resolveStateDir()}`)
  lines.push(`  log:       ${logFile ?? dataPaths({ stateDir }).restartLog.current}`)
  lines.push(`  tmux:      ${tmuxSession}`)
  lines.push('steps:')
  lines.push(`  1. ${display([...agent, 'service', 'stop'])}`)
  lines.push(
    `  2. close a stale tmux session ${tmuxSession} when present; SIGTERM ` +
      `${pids.length > 0 ? pids.join(' ') : '(none)'}; wait up to ${termMs}ms for them to exit; ` +
      `SIGKILL survivors; wait up to ${killMs}ms; then wait up to ${leaseMs}ms for the session lease`,
  )
  lines.push(`  3. ${noInstall ? 'skipped (--no-install)' : installCommand}`)
  lines.push(`  4. ${display([...agent, 'service', 'start'])}`)
  lines.push(
    `  5. wait for the "wheelchair-agent spv" terminal to claim the relaunch; if it does not, relaunch the ` +
      `TUI in tmux session ${tmuxSession} (cwd ${cwd}), resumed into the same SPV conversation:`,
  )
  const resumeSource = resume?.source === 'session'
    ? 'invoking session'
    : '~/.dsh-tui/resume.txt fallback'
  lines.push(
    resume?.ok
      ? `       resume: --resume ${resume.id} (${resumeSource})`
      : `       resume: --resume unavailable (${resumeDetail(resume)}); the fallback starts a fresh session`,
  )
  if (resume?.ok) {
    lines.push(
      '       lease:  if the old session is still mounted when the wait ends, the launch starts without ' +
        '--resume (fresh session) and says so',
    )
  }
  lines.push(`       tmux has-session -t =${tmuxSession}`)
  lines.push(`       tmux new-window -t =${tmuxSession}: -n spv -c ${cwd} ${display(launchArgv)}`)
  lines.push(`       tmux new-session -d -s ${tmuxSession} -n spv -c ${cwd} ${display(launchArgv)}`)
  lines.push(
    `  last:      ${display([...agent, 'service', 'open'])} (the panel, on the token the start above ` +
      'wrote; a failure is one note and never changes the restart result)',
  )
  return lines
}

/** Print the plan block. Kept separate so callers can write a dry run without touching the log. */
function renderPlan(lines) {
  return lines.join('\n')
}

/** The dry-run plan for `restart-all --all`: every registered deployment, one install, no side effects. */
function allPlanLines({ entries, installProject, checkout, logFile, pre, noInstall = false }) {
  const servicePids = (pre?.servicePids ?? []).map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  const chainPids = (pre?.targets ?? []).map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  const resume = pre?.resume
  const session = pre?.session
  const lines = ['restart-all --all plan (dry run; nothing is changed)']
  lines.push(`  deployments: ${entries.map(entry => entry.project).join(', ')}`)
  lines.push(
    `  service:   ${pre?.serviceUrl ?? DEFAULT_URL}${
      servicePids.length > 0 ? ` (pid ${servicePids.join(', ')})` : ' (no process found)'
    }`,
  )
  const load = pre?.load
  lines.push(
    `  load:      ${load?.running ?? 0} running, ${load?.queued ?? 0} queued` +
      (load && load.reachable === false
        ? ' (service unreachable)'
        : load && load.readable === false
          ? ' (load unreadable; the amount of work is unknown)'
          : ''),
  )
  lines.push(`  spv pids:  ${chainPids.length > 0 ? chainPids.join(' ') : '(none identified)'}`)
  lines.push(
    `  session:   ${
      session?.id !== undefined
        ? `${session.id} (${session.dir ?? '(dir not found)'})`
        : resume?.ok
          ? `(directory not found for ${resume.id})`
          : '(not resolved; the TUI starts fresh)'
    }`,
  )
  lines.push(`  checkout:  ${checkout ?? '(not resolved)'}`)
  const holderPids = (pre?.holders ?? []).map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  const foreignPids = (pre?.foreign ?? []).map(pidOf).filter(pid => Number.isInteger(pid) && pid > 0)
  lines.push(`  holders:   ${holderPids.length > 0 ? holderPids.join(' ') : '(none)'}`)
  if (foreignPids.length > 0) lines.push(`  other:     ${foreignPids.join(' ')} (another terminal; not signalled)`)
  lines.push(
    `  install:   ${
      noInstall || installProject === '(skipped)'
        ? 'skipped (--no-install); every deployment is stopped and started back'
        : 'once, from this checkout; every deployment is stopped before it and started after it'
    }`,
  )
  lines.push(`  log:       ${logFile ?? '(not resolved)'}`)
  lines.push(`  tmux:      ${TMUX_SESSION}`)
  lines.push('steps:')
  lines.push('  1. stop:  wheelchair-agent service stop --all')
  lines.push(
    `  2. close a stale tmux session ${TMUX_SESSION} when present; SIGTERM ` +
      `${chainPids.length > 0 ? chainPids.join(' ') : '(none)'}; wait for the pids to exit, SIGKILL survivors, ` +
      'then wait for the session lease',
  )
  lines.push(
    noInstall || installProject === '(skipped)'
      ? '  3. skipped (--no-install)'
      : `  3. bash ${join(checkout ?? '<checkout>', 'install.sh')} --project ${installProject}`,
  )
  lines.push('  4. start: wheelchair-agent service start --all')
  const launch = pre?.launch ?? ['wheelchair-agent', 'spv']
  const agent = pre?.agent ?? ['wheelchair-agent']
  const launchArgv = resume?.ok ? [...launch, '--resume', resume.id] : launch
  const cwd = pre?.cwd ?? process.cwd()
  lines.push(
    `  5. wait for the "wheelchair-agent spv" terminal to claim the relaunch; if it does not, relaunch the TUI ` +
      `in tmux session ${TMUX_SESSION} (tmux new-session -d -s ${TMUX_SESSION} -c ${cwd}) with ` +
      `${display(launchArgv)}`,
  )
  lines.push(
    `  last:      ${display([...agent, 'service', 'open'])} (the panel, on the token the start above ` +
      'wrote; a failure is one note and never changes the restart result)',
  )
  const resumeSource = resume?.source === 'session'
    ? 'invoking session'
    : resume?.source === 'armed'
      ? 'armed marker'
      : '~/.dsh-tui/resume.txt fallback'
  lines.push(
    resume?.ok
      ? `  resume:    --resume ${resume.id} (${resumeSource})`
      : '  resume:    --resume unavailable (no ~/.dsh-tui/resume.txt); the fallback starts a fresh session',
  )
  return lines
}

export { display, appendLog, planLines, renderPlan, allPlanLines }
