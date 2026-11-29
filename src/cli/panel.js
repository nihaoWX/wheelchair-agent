import { existsSync } from 'node:fs'

import { UsageError, load, DSH_HOME, STATE_DIR, DATA_ROOT } from './io.js'
import { panelOverlayPath, panelArgs, runServiceManager } from './service.js'
import { PANEL_USAGE } from './usage.js'

/** Read-only profile/registry/overlay drift; never throws, so `panel status` still reports the process. */
async function panelProfileStatus(profiles) {
  try {
    return {
      report: profiles.checkProfiles({ dshHome: DSH_HOME, dataRoot: DATA_ROOT, stateDir: STATE_DIR }),
      error: null,
    }
  } catch (error) {
    return { report: null, error }
  }
}

function printPanelProfileStatus(status) {
  process.stdout.write('profile: wca\n')
  if (status.report === null) {
    process.stdout.write(`drift:   unknown (${status.error.message})\n`)
    return
  }
  const problem = status.report.problems[0]
  process.stdout.write(problem === undefined ? 'drift:   none\n' : `drift:   ${problem.problem} (fix: ${problem.fix})\n`)
}

/** `panel start` syncs once before binding the port: a missing or legacy profile must not block it forever. */
async function syncProfilesBeforeStart(profiles) {
  const report = profiles.syncProfiles({ dshHome: DSH_HOME, dataRoot: DATA_ROOT, stateDir: STATE_DIR })
  if (report.problems.length > 0) {
    process.stdout.write(`${profiles.formatSyncReport(report)}\n`)
    return report
  }
  if (report.changed) {
    process.stdout.write('note: synced the wca and wca-spv-tui profiles, the deployment registry and the panel overlay\n')
  }
  return report
}

/**
 * `panel`：独立面板，不属于任何部署。默认像部署一样在 tmux 里启动（幂等）；`--foreground` 在当前终端
 * 运行（测试和调试），`stop` 停掉，`status` 看端口、pid、token URL 与一次活性检查。
 * 端口来自 settings.json 的 `panel.port`（默认 3080），`--port` 只覆盖本次运行。
 */
async function commandPanel(argv) {
  const panel = await load('src', 'spv', 'panel-instance.js')
  const profiles = await load('src', 'spv', 'profiles.js')
  let action = 'start'
  let foreground = false
  let port
  const words = []
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--detach') foreground = false
    else if (word === '--foreground') foreground = true
    else if (word === '--port') {
      const value = argv[index + 1]
      if (value === undefined) throw new UsageError('panel --port needs a number')
      index += 1
      port = Number(value)
      if (!panel.validPort(port)) throw new UsageError(`invalid --port ${JSON.stringify(value)}`)
    } else if (word.startsWith('--port=')) {
      port = Number(word.slice('--port='.length))
      if (!panel.validPort(port)) throw new UsageError(`invalid --port ${JSON.stringify(word.slice(7))}`)
    } else if (word === '-h' || word === '--help') {
      process.stdout.write(PANEL_USAGE)
      return
    } else if (word.startsWith('-')) throw new UsageError(`unknown panel option ${JSON.stringify(word)}`)
    else words.push(word)
  }
  if (words.length > 1) throw new UsageError('panel takes one of start|stop|status|sync')
  if (words[0] === 'stop') action = 'stop'
  else if (words[0] === 'status') action = 'status'
  else if (words[0] === 'sync') action = 'sync'
  else if (words[0] === 'start') action = 'start'
  else if (words[0] !== undefined) throw new UsageError(`unknown panel command ${JSON.stringify(words[0])}`)

  if (action === 'sync') {
    const report = profiles.syncProfiles({ dshHome: DSH_HOME, dataRoot: DATA_ROOT, stateDir: STATE_DIR })
    process.stdout.write(`${profiles.formatSyncReport(report)}\n`)
    process.exit(report.problems.length === 0 ? 0 : 1)
  }

  const chosen = port ?? panel.panelPort()
  if (action === 'stop') {
    process.exit(runServiceManager(await panelArgs('stop', { port: chosen })))
  }
  if (action === 'status') {
    // The profile lines come first: they are about the profiles, not the live process the manager
    // reports below, and they are read-only.
    printPanelProfileStatus(await panelProfileStatus(profiles))
    process.exit(runServiceManager(await panelArgs('status', { port: chosen })))
  }
  const report = await syncProfilesBeforeStart(profiles)
  if (report.problems.length > 0) process.exit(1)
  const overlay = panelOverlayPath()
  if (!existsSync(overlay)) {
    throw new Error(
      `the panel overlay is missing at ${overlay}: run "wheelchair-agent profiles sync" (or ` +
        '"bash install.sh --project <project>") to install the wca profile and its overlay.',
    )
  }
  // An instance from before this refactor keeps the same port under the old profile/overlay; the
  // service manager only knows the current one, so it would refuse the port instead of replacing it.
  const legacy = await panel.stopLegacyPanelHost({ port: chosen })
  if (legacy !== null) {
    process.stdout.write(
      legacy.stopped
        ? `note: stopped the older panel instance (pid ${legacy.pid})\n`
        : `note: the older panel instance (pid ${legacy.pid}) still holds the port\n`,
    )
  }
  if (foreground) {
    process.exit(await panel.runPanelForeground({
      overlay,
      port: chosen,
      stateDir: panel.panelStateDir(),
      log: panel.panelLogPath({ dshHome: DSH_HOME }),
    }))
  }
  process.exit(runServiceManager(await panelArgs('start', { port: chosen })))
}

export { commandPanel }
