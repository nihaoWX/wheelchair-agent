/** The --all book: one restart over every registered deployment, with one install. */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { dataPaths } from '../../shared/home.js'
import { listDeployments, missingDeploymentError, missingRegistryError } from '../../shared/deployments.js'
import { githubRemote, projectForRepo } from '../ownership.js'
import { DEFAULT_CLAIM_MS, DEFAULT_KILL_MS, DEFAULT_TERM_MS, POLL_MS, TMUX_SESSION, envMs, realPath, resolveCheckout, resolveRestartLog, resolveStateDir, preflight, sleep, stepPlan } from './plan.js'
import { claimExists, claimHeldByLiveTerminal, markFallback, resumeDetail } from '../restart-ux.js'
import { DEFAULT_LEASE_MS, occupiedSessionNotice, sessionHolders } from '../session.js'
import { allPlanLines, appendLog } from './narrate.js'
import { leaseBlockedBy, waitForLease } from './lease.js'
import { childEnvironment, closeStaleTmux, exitCodeOf, exitText, runArgv, signalPids, waitGone } from './spawn.js'

/** The default projects root, the same one `bin/wheelchair-agent.mjs` and `prepare.sh` use. */
function projectsRootOf(env) {
  const configured = String(env.SPV_PROJECTS_ROOT ?? '').trim()
  return configured !== '' ? resolve(configured) : join(homedir(), 'bioagentforge')
}

/** The checkout's GitHub origin, normalized, or undefined when it is not a GitHub remote. */
function checkoutRepo(dir, env) {
  const result = runArgv(['git', '-C', dir, 'config', '--get', 'remote.origin.url'], {
    env,
    cwd: dir,
    timeout: 20_000,
  })
  if (exitCodeOf(result) !== 0) return undefined
  return githubRemote(String(result.stdout ?? '').trim())
}

/**
 * The deployment whose checkout installs once during `restart-all --all`.
 *
 * The checkout the command runs from decides: a normalized GitHub origin that maps to one registered
 * project wins, then the registered checkout path itself. If neither identifies exactly one deployment the
 * caller must pass `--project`; `--all` never runs install.sh without one.
 */
function resolveAllInstallProject(context, entries, env = context.env ?? process.env) {
  const checkout = resolveCheckout({
    env,
    root: context.root,
    presetDir: context.presetDir,
    cwd: context.cwd,
    installed: context.installed,
  })
  if (context.allProject !== undefined && context.allProject !== '') {
    return { project: context.allProject, checkout: checkout ?? null }
  }
  if (checkout === undefined) return { project: null, checkout: null }
  const here = realPath(checkout)
  const repo = checkoutRepo(checkout, env)
  if (repo !== undefined) {
    const project = projectForRepo(repo, { projectsRoot: projectsRootOf(env), deployments: entries })
    if (project !== null && project !== undefined && entries.some(entry => entry.project === project)) {
      return { project, checkout }
    }
  }
  let match
  for (const entry of entries) {
    if (realPath(join(projectsRootOf(env), entry.project)) === here) match = entry.project
  }
  return { project: match ?? null, checkout }
}

/** Fail before anything is stopped when `--all` cannot name the deployment whose checkout installs. */
function allInstallFailure(entries, checkout, registryFile) {
  const lines = []
  if (checkout === undefined || checkout === null) {
    lines.push('FAIL: cannot find the wheelchair-agent checkout that holds install.sh; nothing was stopped.')
    lines.push(
      'fix: run restart-all from the checkout, set WHEELCHAIR_AGENT_CHECKOUT, or pass --project <p> to choose ' +
        'the deployment whose checkout installs.',
    )
  } else {
    lines.push(
      `FAIL: cannot tell which deployment this checkout installs: ${checkout} does not uniquely match a ` +
        'registered deployment, and restart-all --all never runs install.sh without a project.',
    )
    lines.push(
      'fix: pass --project <p> to choose the deployment whose checkout installs, or run the command from that ' +
        `deployment's checkout. Registered deployments: ${entries.map(entry => entry.project).join(', ')}.`,
    )
    if (registryFile !== undefined) lines.push(`registry: ${registryFile}`)
  }
  return lines
}

/**
 * `restart-all --all`: one machine-wide round — stop every registered instance, stop the SPV session and
 * wait for its lease, install once (with the deployment whose checkout installs), start every instance,
 * then resume the TUI. It never falls back to the deleted single-deployment install/start commands.
 */
async function runAllRestart(context, options = {}) {
  const env = context.env ?? process.env
  const stateDir = context.stateDir || resolveStateDir({ env })
  const logFile = context.logFile || resolveRestartLog({ env, home: context.home, stateDir })
  const stepEnv = childEnvironment(env)
  const registry = listDeployments({ env, home: context.home, stateDir })
  const entries = registry.deployments
  if (!registry.exists) {
    process.stdout.write(`${missingRegistryError(registry.file).message}\n`)
    return 1
  }
  if (entries.length === 0) {
    process.stdout.write(
      `FAIL: no deployment is registered in ${registry.file}; --all has nothing to restart. ` +
        'Run "wheelchair-agent deployment migrate" (or "deployment add <project>") first.\n',
    )
    return 1
  }
  if (options.project !== undefined && !entries.some(entry => entry.project === options.project)) {
    process.stdout.write(`${missingDeploymentError(options.project, registry.file, true).message}\n`)
    return 1
  }
  const picked = options.noInstall
    ? { project: options.project ?? '(skipped)', checkout: null }
    : resolveAllInstallProject({ ...context, allProject: options.project }, entries, env)
  const installProject = picked.project
  if (
    !options.noInstall &&
    (installProject === null || picked.checkout === null || !entries.some(entry => entry.project === installProject))
  ) {
    process.stdout.write(`${allInstallFailure(entries, picked.checkout, registry.file).join('\n')}\n`)
    return 1
  }

  // A detached run is the parent of nothing: its `--run` child performs the restart. A dry run is read-only
  // for the same reason, so `--detach` must be honoured here too, otherwise a preview from inside the SPV
  // session always fails the ancestor check that only a real foreground restart deserves.
  const detached = Boolean(options.detach)
  const pre = await preflight({ ...context, stateDir }, { ...options, noInstall: true }, { detached })
  if (!pre.ok) {
    if (!options.dryRun) {
      try {
        appendLog(logFile, [...pre.lines, `restart-all --all: preflight failed, nothing was stopped (exit ${pre.code})`])
      } catch {
        // The printed lines are the primary diagnosis.
      }
    }
    const lines = [...pre.lines]
    if (options.dryRun && !detached && lines.some(line => line.includes('orchestrator is still a descendant'))) {
      lines.push(
        'note: a dry run is read-only; add --detach to preview the whole --all plan from inside this session ' +
          '(--detach only changes how the ancestor check sees this command, nothing is stopped).',
      )
    }
    process.stdout.write(`${lines.join('\n')}\n`)
    return pre.code
  }

  if (options.dryRun) {
    const lines = allPlanLines({
      entries,
      installProject,
      checkout: picked.checkout,
      logFile:
        context.logFile || dataPaths({ env, home: context.home, stateDir }).restartLog.current,
      pre,
      noInstall: options.noInstall === true,
    })
    process.stdout.write(`${pre.lines.join('\n')}\n${lines.join('\n')}\n`)
    return 0
  }

  const startLine =
    `restart-all --all: pid ${process.pid}, mode ${options.run ? 'detached' : 'foreground'}, ` +
    `force=${options.force ? 'yes' : 'no'}, install=${options.noInstall ? 'skipped (--no-install)' : 'yes'}, ` +
    `projects ${entries.map(entry => entry.project).join(' ')}, chain ${pre.targets.join(' ') || '(none)'}, ` +
    `service ${pre.servicePids.join(' ') || '(none)'}`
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

  const total = stepPlan(pre, { all: true }).length

  // 1. Stop every registered instance. A partial stop is recoverable: the remaining instances are still
  // running and the session/install steps are not started. `--all` means this step does not depend on the
  // invoking checkout; the per-deployment `== <project> ==` headers name any deployment that failed.
  const stop = runArgv([...pre.agent, 'service', 'stop', '--all'], {
    env: stepEnv,
    cwd: pre.cwd,
    timeout: 330_000,
  })
  record(`step 1/${total}: ${stop.command} -> exit ${exitText(stop)}`)
  if (exitCodeOf(stop) !== 0) {
    record(
      'restart-all --all aborted: at least one deployment did not stop (see the output above); the SPV ' +
        'session and the install were left alone (exit 1)',
    )
    return 1
  }

  // 2. Close the stale tmux fallback, stop the exact `/proc`-identified SPV chain and wait for its lease.
  closeStaleTmux({ pre, env, stepEnv, record })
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
        'Every deployment is left stopped (exit 1)',
    )
    return 1
  }
  const leaseBlockedPid = await waitForLease(pre, stateDir, record)

  // 3. Install once, naming the deployment whose checkout installs. There is no bare install.sh anymore.
  if (options.noInstall) {
    record(`step 3/${total}: install.sh skipped (--no-install)`)
  } else {
    const install = runArgv(['bash', join(picked.checkout, 'install.sh'), '--project', installProject], {
      env: stepEnv,
      cwd: picked.checkout,
      timeout: 600_000,
    })
    record(`step 3/${total}: ${install.command} -> exit ${exitText(install)}`)
    if (exitCodeOf(install) !== 0) {
      const detail = `${install.stdout ?? ''}${install.stderr ?? ''}`
        .split('\n')
        .filter(line => line.trim() !== '')
        .slice(-20)
      for (const line of detail) record(`install output: ${line}`)
      if (install.error === undefined && install.status === 3) {
        record('install.sh refused with exit 3 because a holder is still alive; nothing was installed; every deployment stays stopped')
      }
      record('install failed; every deployment is left stopped; not starting any of them back (exit 1)')
      record(
        `fix: recover by hand: bash ${join(picked.checkout, 'install.sh')} --project ${installProject} && ` +
          'wheelchair-agent service start --all',
      )
      return 1
    }
  }

  // 4. Start every registered instance back; the per-deployment `== <project> ==` headers name a failure.
  const start = runArgv([...pre.agent, 'service', 'start', '--all'], {
    env: stepEnv,
    cwd: pre.cwd,
    timeout: 180_000,
  })
  record(`step 4/${total}: ${start.command} -> exit ${exitText(start)}`)
  if (exitCodeOf(start) !== 0) {
    record(
      'FAIL: at least one superagent service did not start (see the output above); the TUI was not relaunched. ' +
        'Run "wheelchair-agent service start --all" after fixing the deployment named above.',
    )
    record('restart failed (exit 1)')
    return 1
  }

  // 5. The terminal that launched `wheelchair-agent spv` claims and narrates; tmux is the fallback.
  const claimMs = envMs(env, 'WHEELCHAIR_RESTART_CLAIM_MS', DEFAULT_CLAIM_MS)
  const claimDeadline = Date.now() + claimMs
  let claimed = false
  let staleClaim = false
  for (;;) {
    if (claimExists(stateDir)) {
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
    record('FAIL: tmux is not on PATH; the fallback TUI was not started')
    record('restart failed (exit 1)')
    return 1
  } else {
    try {
      markFallback(stateDir, { pid: process.pid, at: new Date().toISOString(), tmux: TMUX_SESSION })
    } catch {
      // The tmux launch is what matters.
    }
    record(
      staleClaim
        ? 'note: the terminal that claimed the restart is gone; taking the tmux fallback'
        : `note: no terminal claim within ${claimMs}ms; taking the tmux fallback`,
    )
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
    if (resume.ok && blockedPid !== undefined) record('note: the tmux fallback starts without --resume')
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
      if (present) record(`note: tmux session ${TMUX_SESSION} is present after the relaunch`)
      if (!present) {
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

export { projectsRootOf, checkoutRepo, resolveAllInstallProject, allInstallFailure, runAllRestart }
