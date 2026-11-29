/** The execution book: run the five-order restart in this process, detached, or as the --run child. */

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { dataPaths } from '../../shared/home.js'
import { listDeployments, missingDeploymentError, missingRegistryError } from '../../shared/deployments.js'
import { githubRemote, projectForRepo } from '../ownership.js'
import { claimExists, claimHeldByLiveTerminal, clearRestartState, markFallback, readArmed, restartPaths, resumeDetail, writeArmed } from '../restart-ux.js'
import { DEFAULT_CLAIM_MS, DEFAULT_PARENT_MS, DEFAULT_TERM_MS, DEFAULT_KILL_MS, POLL_MS, TMUX_SESSION, envMs, sleep, resolveRestartLog, resolveStateDir, resolveCheckout, preflight, planService, stepPlan, PARENT_POLL_MS } from './plan.js'
import { DEFAULT_LEASE_MS, occupiedSessionNotice, sessionHolders } from '../session.js'
import { appendLog, display, planLines } from './narrate.js'
import { leaseBlockedBy, waitForLease } from './lease.js'
import { childEnvironment, closeStaleTmux, exitCodeOf, exitText, runArgv, signalPids, waitGone, waitForReparent } from './spawn.js'
import { runAllRestart } from './all.js'

/**
 * Execute the restart steps in this process.
 *
 * Both `--run` (the detached child) and the foreground command use this; the only difference is the mode
 * label in the start line. Every message also goes to the log, because an operator who ran the detach path
 * has no console left when it finishes.
 */
async function orchestrate(context, options, mode) {
  const env = context.env ?? process.env
  const stateDir = context.stateDir || resolveStateDir({ env })
  const logFile = context.logFile || resolveRestartLog({ env, home: context.home, stateDir })
  // The orchestrator's private seams must not reach the service it starts (see childEnvironment).
  const stepEnv = childEnvironment(env)
  const pre = await preflight(context, options, { detached: false })
  if (!pre.ok) {
    // A detached run whose re-guard refused will never narrate a completion; clear the marker so a later
    // normal TUI exit in the still-open terminal is not mistaken for this dead run.
    if (mode === 'detached') clearRestartState(stateDir)
    // The detached path has already promised a log to the operator, and the console may be gone by the time
    // the child's re-guard fails, so the reason must be in the log even though nothing was mutated.
    const failureLines = [
      ...pre.lines,
      `restart-all: preflight failed, nothing was stopped (exit ${pre.code})`,
    ]
    try {
      appendLog(logFile, failureLines)
    } catch (error) {
      process.stdout.write(`note: cannot append the preflight failure to ${logFile}: ${error.message}\n`)
    }
    process.stdout.write(`${pre.lines.join('\n')}\n`)
    return pre.code
  }

  const startLine =
    `restart-all: pid ${process.pid}, mode ${mode}, force=${options.force ? 'yes' : 'no'}, ` +
    `install=${options.noInstall ? 'skipped (--no-install)' : 'yes'}, ` +
    `chain ${pre.targets.join(' ') || '(none)'}, service ${pre.servicePids.join(' ') || '(none)'}`
  try {
    appendLog(logFile, [...pre.lines, startLine])
  } catch (error) {
    process.stdout.write(`FAIL: cannot write the restart log ${logFile}: ${error.message}\n`)
    process.stdout.write('fix: make the state directory writable, then rerun; nothing was stopped.\n')
    return 1
  }
  for (const line of pre.lines) process.stdout.write(`${line}\n`)

  const record = line => {
    process.stdout.write(`${line}\n`)
    try {
      appendLog(logFile, [line])
    } catch (error) {
      process.stdout.write(`FAIL: cannot append to the restart log ${logFile}: ${error.message}\n`)
    }
  }

  const total = stepPlan(pre, { noInstall: options.noInstall }).length

  // 1. Stop the service first: the guard requires it, and a stopped service cannot accept new work.
  const stop = runArgv([...pre.agent, 'service', 'stop'], { env: stepEnv, cwd: pre.cwd, timeout: 330_000 })
  record(`step 1/${total}: ${stop.command} -> exit ${exitText(stop)}`)
  if (exitCodeOf(stop) !== 0) {
    record('restart aborted: the superagent service did not stop; the SPV session was left alone (exit 1)')
    return 1
  }

  // A stale fallback session is closed here, after the service and before the kill: a TUI nobody narrates
  // would otherwise keep the session lease open across the install.
  closeStaleTmux({ pre, env, stepEnv, record })

  // 2. Stop the exact `/proc`-identified SPV chain. The kill set excludes self, ancestors and the service.
  const targets = pre.targets
  const term = signalPids(targets, 'SIGTERM')
  if (term.errors.length > 0) record(`note: SIGTERM errors: ${term.errors.join('; ')}`)
  let survivors = await waitGone(targets, pre.termMs)
  record(`step 2/${total}: SIGTERM ${targets.join(' ')} -> sent ${term.sent.length}, survivors ${survivors.length}`)
  if (survivors.length > 0) {
    const kill = signalPids(survivors, 'SIGKILL')
    if (kill.errors.length > 0) record(`note: SIGKILL errors: ${kill.errors.join('; ')}`)
    survivors = await waitGone(survivors, pre.killMs)
    record(`step 2/${total}: SIGKILL ${targets.join(' ')} -> sent ${kill.sent.length}, survivors ${survivors.length}`)
  }
  if (survivors.length > 0) {
    record(
      `FAIL: pids ${survivors.join(' ')} survived SIGKILL; install.sh would refuse, so it was not run. ` +
        'The superagent service is left stopped (exit 1)',
    )
    return 1
  }

  // The kill set is gone, but the kernel lease is what dsh-tui checks: a process that held session.lock
  // while not carrying the patch was only found by its descriptor. Wait (bounded) for the descriptors to
  // close before anything resumes the session; if they do not, the relaunch must start fresh.
  const leaseBlockedPid = await waitForLease(pre, stateDir, record)

  // 3. Cold install. Abort the whole restart if it fails: do NOT start a half-installed deployment.
  if (options.noInstall) {
    record(`step 3/${total}: install.sh skipped (--no-install)`)
  } else {
    const install = runArgv(['bash', join(pre.checkout, 'install.sh')], {
      env: stepEnv,
      cwd: pre.checkout,
      timeout: 600_000,
    })
    record(`step 3/${total}: ${install.command} -> exit ${exitText(install)}`)
    if (exitCodeOf(install) !== 0) {
      // The last lines are the only diagnosis the operator has once the console is gone.
      const detail = `${install.stdout ?? ''}${install.stderr ?? ''}`
        .split('\n')
        .filter(line => line.trim() !== '')
        .slice(-20)
      for (const line of detail) record(`install output: ${line}`)
      if (install.error === undefined && install.status === 3) {
        record(
          'install failed: install.sh refused with exit 3 because a holder is still alive; nothing was ' +
            'installed; the superagent service is left stopped; not starting it back (exit 1)',
        )
      } else {
        record('install failed; the superagent service is left stopped; not starting it back (exit 1)')
      }
      // A failed restart leaves no SPV session for `restart-all --force` to identify, so the recovery is
      // necessarily by hand, in the order the cold-install guard accepts.
      record(
        `fix: recover by hand: bash ${join(pre.checkout, 'install.sh')} && wheelchair-agent service start && ` +
          'wheelchair-agent spv',
      )
      return 1
    }
  }

  // 4. Start the service back. A failure here ends the restart: a TUI relaunched against a dead service
  // would only produce a backend-less session and hide the failure the operator has to fix.
  const start = runArgv([...pre.agent, 'service', 'start'], { env: stepEnv, cwd: pre.cwd, timeout: 180_000 })
  record(`step 4/${total}: ${start.command} -> exit ${exitText(start)}`)
  if (exitCodeOf(start) !== 0) {
    record(
      'FAIL: the superagent service did not start; the TUI was not relaunched; fix the service and run ' +
        '"wheelchair-agent spv"',
    )
    record('restart failed (exit 1)')
    return 1
  }

  // 5. The terminal that launched `wheelchair-agent spv` is normally still there: it saw the marker, narrates
  // this log and relaunches the TUI itself. It claims that job by writing restart-claimed.json. Only when no
  // claim arrives within the grace period is the terminal gone, and tmux becomes the fallback relaunch.
  const claimMs = envMs(env, 'WHEELCHAIR_RESTART_CLAIM_MS', DEFAULT_CLAIM_MS)
  const claimDeadline = Date.now() + claimMs
  let claimed = false
  let staleClaim = false
  for (;;) {
    if (claimExists(stateDir)) {
      // A claim only counts while its narrator is alive: if the CLI wrote it and then died with the
      // terminal, waiting would leave the operator with no TUI at all.
      if (claimHeldByLiveTerminal(stateDir)) claimed = true
      else staleClaim = true
      break
    }
    if (Date.now() >= claimDeadline) break
    await sleep(POLL_MS)
  }
  let tuiCode = 0
  if (claimed) {
    // The terminal relaunches the TUI itself; the panel open below still owes the operator its tab.
    record(`step 5/${total}: skipped; the terminal claimed the restart and relaunches the TUI here`)
  } else if (pre.tmux !== true) {
    // No terminal claimed and the fallback binary is missing: there is no way to bring the TUI back.
    record('FAIL: tmux is not on PATH; the fallback TUI was not started')
    record('restart failed (exit 1)')
    return 1
  } else {
    try {
      markFallback(stateDir, { pid: process.pid, at: new Date().toISOString(), tmux: TMUX_SESSION })
    } catch {
      // The tmux launch is what matters; without the file a still-open narrator learns the outcome from the
      // log line below instead.
    }
    record(
      staleClaim
        ? 'note: the terminal that claimed the restart is gone; taking the tmux fallback'
        : `note: no terminal claim within ${claimMs}ms; taking the tmux fallback`,
    )

    // The TUI is dead by now, and preflight already chose the target: the invoking session when it was passed,
    // otherwise `~/.dsh-tui/resume.txt`. If that target is unusable, log one note and start a fresh session.
    // When the lease is still held (or the marker says the wait already failed), a resume would race the old
    // holder and land in the safe-mode prompt, so the fallback starts fresh and says so instead.
    const resume = pre.resume
    if (!resume.ok) {
      record(
        `note: cannot resume the previous SPV session (${resumeDetail(resume)}); the tmux fallback starts a ` +
          'fresh SPV session',
      )
    }
    let blockedPid = leaseBlockedPid
    if (blockedPid === undefined && pre.sessionDir !== undefined) {
      blockedPid = leaseBlockedBy(
        sessionHolders({ sessionDir: pre.sessionDir, procRoot: pre.procRoot }),
        process.pid,
      )
      if (blockedPid !== undefined) {
        record(occupiedSessionNotice({ sessionId: pre.sessionId, pid: blockedPid }))
      }
    }
    const launch = resume.ok && blockedPid === undefined ? [...pre.launch, '--resume', resume.id] : pre.launch
    if (resume.ok && blockedPid !== undefined) {
      record('note: the tmux fallback starts without --resume')
    }
    // The fallback launch is an absolute node + CLI argv (pre.launch), so it does not depend on the tmux
    // server's PATH.
    const hasSession = runArgv(['tmux', 'has-session', '-t', `=${TMUX_SESSION}`], {
      env: stepEnv,
      cwd: pre.cwd,
      timeout: 30_000,
    })
    const relaunch = hasSession.status === 0
      ? ['tmux', 'new-window', '-t', `=${TMUX_SESSION}:`, '-n', 'spv', '-c', pre.cwd, ...launch]
      : ['tmux', 'new-session', '-d', '-s', TMUX_SESSION, '-n', 'spv', '-c', pre.cwd, ...launch]
    const tui = runArgv(relaunch, { env: stepEnv, cwd: pre.cwd, timeout: 30_000 })
    record(`step 5/${total}: ${tui.command} -> exit ${exitText(tui)}`)
    let tuiFailed = exitCodeOf(tui) !== 0
    if (tuiFailed) {
      record(`FAIL: could not relaunch the TUI in tmux session ${TMUX_SESSION}; start it by hand with "wheelchair-agent spv"`)
    } else {
      // `tmux new-session -d` exits 0 even when the command in the pane dies immediately, so verify the
      // session really exists instead of trusting the exit code.
      const deadline = Date.now() + 2000
      let present = false
      while (Date.now() < deadline) {
        const check = runArgv(['tmux', 'has-session', '-t', `=${TMUX_SESSION}`], {
          env: stepEnv,
          cwd: pre.cwd,
          timeout: 30_000,
        })
        if (check.status === 0) {
          present = true
          break
        }
        await sleep(POLL_MS)
      }
      if (present) {
        record(`note: tmux session ${TMUX_SESSION} is present after the relaunch`)
      } else {
        tuiFailed = true
        record(`FAIL: tmux session ${TMUX_SESSION} is not present 2s after the relaunch; the TUI did not come back`)
      }
    }

    tuiCode = tuiFailed ? 1 : 0
  }

  // The last act of the chain is the panel: `service open` reads the token the start above just wrote, so
  // the operator gets a usable tab without remembering a second command. It rides on step 5 instead of
  // becoming a sixth numbered step, because the five-step plan is an invariant pinned by
  // tests/golden/restart/*.json and by the operator's "step N/5" log lines; opening a tab is not worth
  // re-recording that. A headless box, a missing launcher or a browser that refuses is one note line and
  // never changes the restart result (the pitfall entry requires exactly that).
  const open = runArgv([...pre.agent, 'service', 'open'], { env: stepEnv, cwd: pre.cwd, timeout: 120_000 })
  record(`panel: ${open.command} -> exit ${exitText(open)}`)
  if (exitCodeOf(open) !== 0) record('note: the panel was not opened; the restart itself is unaffected')

  const code = tuiCode
  if (code === 0) record('restart complete (exit 0)')
  else record(`restart failed (exit ${code}); the log above says which step failed`)
  return code
}

/**
 * The `--run` orchestrator: wait until the arming process is gone, then perform the restart.
 *
 * `detached: true` gave this process its own process group, so the session's SIGTERM does not reach it; the
 * wait is for the parent link to break (a child started from the session is reparented when it exits), after
 * which the ancestor check in `preflight` is meaningful.
 */
async function runOrchestrator(context, options = {}) {
  const env = context.env ?? process.env
  const parentPid = Number.parseInt(String(env.WHEELCHAIR_RESTART_PARENT_PID ?? ''), 10)
  if (Number.isInteger(parentPid) && parentPid > 0) {
    const timeoutMs = envMs(env, 'WHEELCHAIR_RESTART_PARENT_MS', DEFAULT_PARENT_MS)
    const reparented = await waitForReparent(parentPid, timeoutMs)
    if (!reparented) {
      const stateDir = context.stateDir || resolveStateDir({ env })
      const logFile = context.logFile || resolveRestartLog({ env, home: context.home, stateDir })
      // Keep the marker: the still-open terminal narrates the FAIL line below and exits non-zero, which is
      // more useful than silently returning to a shell.
      const lines = [
        `FAIL: the arming process ${parentPid} is still alive after ${timeoutMs}ms; nothing was stopped.`,
        'fix: rerun /restart-wheelchair-agent, or run "wheelchair-agent restart-all --dry-run" to inspect the plan.',
      ]
      try {
        appendLog(logFile, lines)
      } catch {
        // The operator will see the printed line even if the log cannot be written.
      }
      process.stdout.write(`${lines.join('\n')}\n`)
      return 1
    }
  }
  // The marker was written before the spawn; now that this process owns the run, make its pid authoritative
  // so the narrator's death check watches the orchestrator, not the short-lived arming process.
  try {
    const stateDir = context.stateDir || resolveStateDir({ env })
    const marker = readArmed(stateDir)
    if (marker !== undefined) writeArmed(stateDir, { ...marker, pid: process.pid })
  } catch {
    // Best effort: the completion line is still the primary signal.
  }
  if (options.all) return runAllRestart(context, options)
  return orchestrate(context, options, 'detached')
}

/**
 * Arm the detached orchestrator and return immediately.
 *
 * This process is inside the session it must replace, so it cannot do the work itself. It preflights,
 * writes the arming lines to the log, spawns `restart-all --run` in its own process group and exits. The
 * operator sees the session and the log path; the session then ends, and the child does the steps.
 */
async function armDetached(context, options = {}) {
  const env = context.env ?? process.env
  const pre = await preflight(context, options, { detached: true })
  if (!pre.ok) {
    process.stdout.write(`${pre.lines.join('\n')}\n`)
    return pre.code
  }

  const stateDir = context.stateDir || resolveStateDir({ env })
  const logFile = context.logFile || resolveRestartLog({ env, home: context.home, stateDir })
  const startLine =
    `restart-all: pid ${process.pid}, mode detach, force=${options.force ? 'yes' : 'no'}, ` +
    `install=${options.noInstall ? 'skipped (--no-install)' : 'yes'}, ` +
    `chain ${pre.targets.join(' ') || '(none)'}, service ${pre.servicePids.join(' ') || '(none)'}`
  try {
    appendLog(logFile, [...pre.lines, startLine])
  } catch (error) {
    process.stdout.write(`FAIL: cannot write the restart log ${logFile}: ${error.message}\n`)
    process.stdout.write('fix: make the state directory writable, then rerun; nothing was stopped.\n')
    return 1
  }

  // The arming line is written before the marker's offset is measured, so the narrator starts *after* it and
  // the operator never sees this internal line. Reworded around the normal path, because tmux is the fallback.
  try {
    appendLog(logFile, [
      'restart-all: arming a detached orchestrator; the "wheelchair-agent spv" terminal claims and narrates ' +
        `the restart in place, tmux session ${TMUX_SESSION} is the fallback, state dir ${stateDir}`,
    ])
  } catch (error) {
    process.stdout.write(`note: cannot append the arming line to ${logFile}: ${error.message}\n`)
  }

  // The marker is what turns the TUI's exit into a narrated restart: the terminal that launched
  // `wheelchair-agent spv` reads it, tails the log from `logOffset` and relaunches there. It is written
  // *after* preflight and the arming lines but *before* the spawn; a write failure aborts with nothing
  // stopped, and the child re-asserts its own pid at startup.
  const paths = restartPaths(stateDir)
  let logOffset = 0
  try {
    logOffset = statSync(logFile).size
  } catch {
    // The append above succeeded, so a failing stat is not worth aborting for; start the tail at 0.
  }
  try {
    clearRestartState(stateDir)
    writeArmed(stateDir, {
      pid: null,
      armedPid: process.pid,
      startedAt: new Date().toISOString(),
      log: logFile,
      logOffset,
      checkout: pre.checkout ?? null,
      tmux: TMUX_SESSION,
      service: pre.serviceUrl,
      sessionId: pre.sessionId ?? null,
      sessionDir: pre.sessionDir ?? null,
      leaseBlockedPid: null,
      force: Boolean(options.force),
      noInstall: Boolean(options.noInstall),
    })
  } catch (error) {
    process.stdout.write(`FAIL: cannot write the restart marker ${paths.armed}: ${error.message}\n`)
    process.stdout.write('fix: make the state directory writable, then rerun; nothing was stopped.\n')
    return 1
  }

  const args = [
    'restart-all',
    '--run',
    ...(options.all ? ['--all'] : []),
    ...(options.all && typeof options.project === 'string' && options.project !== ''
      ? ['--project', options.project]
      : []),
    ...(pre.sessionId !== undefined ? ['--session', pre.sessionId] : []),
    ...(options.force ? ['--force'] : []),
    ...(options.noInstall ? ['--no-install'] : []),
  ]
  let spawnError
  let child
  try {
    child = spawn(process.execPath, [context.cliPath, ...args], {
      detached: true,
      stdio: 'ignore',
      cwd: context.cwd ?? process.cwd(),
      env: {
        ...env,
        // Chain only: the patch-carrying pids are the stable re-verification facts. An fd holder seen at
        // arm time may exit before `--run` (exactly the straggler this restart is for), and `--run` rescans
        // the current holders itself; putting them here would only make the re-guard report a stale chain.
        WHEELCHAIR_RESTART_CHAIN: pre.chain.join(' '),
        WHEELCHAIR_RESTART_PARENT_PID: String(process.pid),
        WHEELCHAIR_RESTART_PRESET_PATCH: pre.presetPatch,
        WHEELCHAIR_RESTART_SESSION_DIR: pre.sessionDir ?? '',
      },
    })
  } catch (error) {
    spawnError = error
  }
  if (child !== undefined) {
    child.on('error', error => {
      spawnError = error
    })
    child.unref()
  }
  // Let an immediate spawn failure (ENOENT, EACCES) surface before claiming the run is armed.
  await new Promise(done => setImmediate(done))
  if (spawnError !== undefined) {
    // No child will ever complete this run; clear the marker so the still-open terminal does not narrate
    // a restart that never started.
    clearRestartState(stateDir)
    const failLine = `FAIL: cannot arm the detached orchestrator: ${spawnError.message}`
    try {
      appendLog(logFile, [failLine, 'restart-all: nothing was stopped'])
    } catch {
      // The printed failure below still reaches the operator when the console is still attached.
    }
    process.stdout.write(`${failLine}\n`)
    process.stdout.write('fix: check that node and the CLI path are usable, then rerun.\n')
    return 1
  }
  // The marker knows the orchestrator now; `--run` re-asserts the same pid after the reparent wait.
  try {
    const marker = readArmed(stateDir)
    if (marker !== undefined && child?.pid !== undefined) writeArmed(stateDir, { ...marker, pid: child.pid })
  } catch {
    // Best effort: the narrator then treats the run as pid-less and only the completion line ends it.
  }
  const installStep = options.noInstall ? 'skipped (--no-install)' : `bash ${join(pre.checkout, 'install.sh')}`
  const resume = pre.resume
  // A session started before this narrator existed has no supervising `wheelchair-agent spv`: its first
  // restart necessarily comes back in tmux. The marker is set by the launcher environment of a new CLI.
  const supervised = String(env.WHEELCHAIR_AGENT_SUPERVISED ?? '') === '1'
  const rollout = supervised
    ? []
    : [
      'note: this SPV session has no supervising "wheelchair-agent spv" (it was started before the',
      '      same-terminal narrator existed), so this restart comes back in tmux session "dsh-spv". After',
      '      it finishes, run "wheelchair-agent spv" in a terminal to get the in-place return.',
    ]
  process.stdout.write(
    [
      `${pre.lines.join('\n')}${pre.lines.length > 0 ? '\n' : ''}` +
        'restart-all: armed a detached orchestrator; it will restart the deployment after this session ends.',
      ...rollout,
      `  terminal:     the terminal that ran "wheelchair-agent spv" narrates the restart, brings the TUI ` +
        'back in that same terminal and resumes the same SPV conversation',
      `  resume:       ${
        resume.ok
          ? `--resume ${resume.id} (${resume.source === 'session' ? 'invoking session' : '~/.dsh-tui/resume.txt fallback'})`
          : `unavailable (${resumeDetail(resume)}); the TUI starts a fresh session`
      }`,
      `  session:      ${
        pre.sessionDir === undefined
          ? 'no session directory resolved, so no lease holders were added to the kill set'
          : `${pre.sessionDir} (our holders: ${pre.ours.map(holder => holder.pid).join(' ') || 'none'}; ` +
            `other terminals: ${pre.foreign.map(holder => holder.pid).join(' ') || 'none'})`
      }`,
      `  lease:        waits up to ${pre.leaseMs}ms for the old session to be released; if another ` +
        'terminal still holds it, the relaunch starts without --resume, says so and never kills it',
      `  fallback:     tmux session ${TMUX_SESSION} (only if that terminal is gone; attach with: ` +
        `tmux attach -t =${TMUX_SESSION})`,
      `  log:          ${logFile}`,
      `  service:      ${pre.serviceUrl}`,
      `  spv pids:     ${pre.targets.join(' ') || '(none)'}`,
      `  checkout:     ${pre.checkout ?? '(not resolved)'}`,
      `  plan:         service stop -> close a stale tmux session ${TMUX_SESSION} -> SIGTERM ` +
        `${pre.targets.join(' ')} -> wait for the session lease -> ${installStep} -> service start -> ` +
        'relaunch the TUI in the same terminal -> open the panel on the token that start wrote',
      'note: this command has not restarted anything itself. The SPV session you are in is about to end;',
      '      leave the terminal that launched "wheelchair-agent spv" open: it prints every step and starts',
      `      the TUI again there. If that terminal is gone, the TUI comes back in tmux session ` +
        `"${TMUX_SESSION}". If neither happens, read the log: ${logFile}`,
    ].join('\n') + '\n',
  )
  return 0
}

export { orchestrate, runOrchestrator, armDetached }
