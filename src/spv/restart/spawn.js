/** The process book: spawn one command, signal and reap a pid set, close a stale tmux session. */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { DEFAULT_KILL_MS, DEFAULT_TERM_MS, PARENT_POLL_MS, POLL_MS, TMUX_SESSION, pidAlive, sleep } from './plan.js'
import { display } from './narrate.js'

/**
 * The environment for a step command: the detached child's private seams are removed.
 *
 * `WHEELCHAIR_RESTART_CHAIN`, `_PARENT_PID`, `_PRESET_PATCH` and `_SESSION_DIR` exist so `--run` can
 * re-verify the armed chain and wait for the session lease. They must not leak into the service/install/tmux
 * children, or a `restart-all` started from that tree later would trust a stale chain (a real dry run hit
 * exactly that).
 */
function childEnvironment(env) {
  const copy = { ...env }
  delete copy.WHEELCHAIR_RESTART_CHAIN
  delete copy.WHEELCHAIR_RESTART_PARENT_PID
  delete copy.WHEELCHAIR_RESTART_PRESET_PATCH
  delete copy.WHEELCHAIR_RESTART_SESSION_DIR
  // A supervised marker must describe the terminal tree, not a service that was started by one: the
  // service would otherwise pass it on to an unsupervised `wheelchair-agent spv`.
  delete copy.WHEELCHAIR_AGENT_SUPERVISED
  return copy
}

/** One external command; never throws for a nonzero exit, a missing binary or a timeout. */
function runArgv(argv, { cwd, env, timeout } = {}) {
  const command = display(argv)
  try {
    const result = spawnSync(argv[0], argv.slice(1), {
      cwd,
      env,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return {
      command,
      status: result.status,
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? ''),
      error: result.error,
    }
  } catch (error) {
    return { command, status: null, stdout: '', stderr: '', error }
  }
}

/** The exit code of one command; a spawn error or a signal counts as failure. */
function exitCodeOf(result) {
  if (result.error) return 1
  return result.status === 0 ? 0 : 1
}

/** A log-friendly exit description: a number, `signal <name>`, or the spawn error. */
function exitText(result) {
  if (result.error) return `error: ${result.error.code ?? result.error.message}`
  if (result.status === null) return `signal ${result.signal ?? 'unknown'}`
  return String(result.status)
}

/** Signal every pid, treating ESRCH as already gone. Returns what was sent and the real errors. */
function signalPids(pids, signal) {
  const sent = []
  const errors = []
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
      sent.push(pid)
    } catch (error) {
      if (error?.code !== 'ESRCH') errors.push(`${pid}: ${error.message}`)
    }
  }
  return { sent, errors }
}

/** Poll until every pid is gone or the timeout expires; returns the survivors. */
async function waitGone(pids, timeoutMs) {
  if (pids.length === 0) return []
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let alive = pids.filter(pidAlive)
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(POLL_MS)
    alive = pids.filter(pidAlive)
  }
  return alive
}

/** Read the orchestrator's own parent pid from the real `/proc`, with `process.ppid` as a fallback. */
function ownPpid() {
  try {
    const match = /^PPid:\s*(\d+)\s*$/m.exec(readFileSync('/proc/self/status', 'utf8'))
    if (match !== null) return Number(match[1])
  } catch {
    // Fall through to the runtime value.
  }
  return process.ppid
}

/** Wait until the arming process is no longer our parent (or is gone), so the session can be signalled. */
async function waitForReparent(parentPid, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    if (ownPpid() !== parentPid) return true
    if (!pidAlive(parentPid)) return true
    if (Date.now() >= deadline) return false
    await sleep(PARENT_POLL_MS)
  }
}

/**
 * Close a stale `dsh-spv` tmux session between the service stop and the chain kill.
 *
 * A previous fallback can leave that session behind with a TUI that is still holding the session lease; the
 * relaunch then has to wait for a process nothing else is going to stop. This is a `note:`, not a numbered
 * step, and every failure is a warning: the restart must not abort because tmux is unhappy.
 *
 * The safety rule is the operator's own terminal: when this CLI runs inside `dsh-spv` (env `TMUX` and the
 * name tmux reports), killing it would kill the process narrating the restart, so it only warns.
 */
function closeStaleTmux({ pre, env, stepEnv, record }) {
  if (pre.tmux !== true) return
  if (typeof env.TMUX === 'string' && env.TMUX !== '') {
    const current = runArgv(['tmux', 'display-message', '-p', '#S'], {
      env: stepEnv,
      cwd: pre.cwd,
      timeout: 10_000,
    })
    if (exitCodeOf(current) !== 0) {
      record(`note: could not determine the current tmux session; not closing ${TMUX_SESSION} before the restart`)
      return
    }
    if (current.stdout.trim() === TMUX_SESSION) {
      record(`warning: this CLI is inside tmux session ${TMUX_SESSION}; not closing it before the restart`)
      return
    }
  }
  const hasSession = runArgv(['tmux', 'has-session', '-t', `=${TMUX_SESSION}`], {
    env: stepEnv,
    cwd: pre.cwd,
    timeout: 10_000,
  })
  if (exitCodeOf(hasSession) !== 0) return
  const killed = runArgv(['tmux', 'kill-session', '-t', `=${TMUX_SESSION}`], {
    env: stepEnv,
    cwd: pre.cwd,
    timeout: 10_000,
  })
  if (exitCodeOf(killed) === 0) {
    record(`note: closed the stale tmux session ${TMUX_SESSION} before the restart`)
    return
  }
  const detail = `${killed.stdout ?? ''}${killed.stderr ?? ''}`.trim() || `exit ${exitText(killed)}`
  record(`note: could not close the stale tmux session ${TMUX_SESSION}: ${detail.split('\n')[0]}`)
}

export { childEnvironment, runArgv, exitCodeOf, exitText, signalPids, waitGone, ownPpid, waitForReparent, closeStaleTmux }
