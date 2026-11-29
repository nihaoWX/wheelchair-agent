/** The restart entry point: choose the dry run, the detached arming, the --run child or the foreground run. */

import { dataPaths } from '../../shared/home.js'
import { TMUX_SESSION, planService, preflight, resolveStateDir } from './plan.js'
import { planLines } from './narrate.js'
import { armDetached, orchestrate, runOrchestrator } from './execute.js'
import { runAllRestart } from './all.js'

/**
 * Entry point used by `bin/wheelchair-agent.mjs`.
 *
 * `--dry-run` prints the plan and writes nothing, even when combined with `--detach`. Otherwise `--run`
 * executes the steps, `--detach` arms the child, and the default runs the steps in this process.
 */
async function runRestart(context, options = {}) {
  if (options.all) {
    if (options.run && !options.dryRun) return runOrchestrator(context, options)
    if (options.dryRun || !options.detach) return runAllRestart(context, options)
    return armDetached(context, options)
  }
  if (options.dryRun) {
    const pre = await preflight(context, options, { detached: Boolean(options.detach) })
    const lines = [...pre.lines]
    if (pre.ok) {
      lines.push(
        ...planLines({
          service: planService(pre),
          chain: pre.targets,
          checkout: pre.checkout,
          stateDir: context.stateDir || resolveStateDir({ env: context.env ?? process.env }),
          // A dry run promises to change nothing, so it displays the configured log path without
          // triggering the one-shot migration that resolving the log normally performs.
          logFile: context.logFile ||
            dataPaths({
              env: context.env ?? process.env,
              home: context.home,
              stateDir: context.stateDir || resolveStateDir({ env: context.env ?? process.env }),
            }).restartLog.current,
          tmuxSession: TMUX_SESSION,
          noInstall: Boolean(options.noInstall),
          resume: pre.resume,
          sessionId: pre.sessionId,
          sessionDir: pre.sessionDir,
          holders: pre.ours,
          foreign: pre.foreign,
          leaseMs: pre.leaseMs,
        }),
      )
    }
    process.stdout.write(`${lines.join('\n')}\n`)
    return pre.ok ? 0 : pre.code
  }
  if (options.run) return runOrchestrator(context, options)
  if (options.detach) return armDetached(context, options)
  return orchestrate(context, options, 'foreground')
}

export { runRestart }
