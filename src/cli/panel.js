import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveSettings } from '../shared/settings.js'
import { UsageError, load, DSH_HOME, STATE_DIR, DATA_ROOT, PRESET_DIR, ROOT } from './io.js'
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
    process.stdout.write('note: synced the wca, wca-spv-tui and wca-subspv profiles, the deployment registry and the panel overlay\n')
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
  let ui = false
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
  if (words.length > 2) throw new UsageError('panel takes one of start|stop|status|sync, or ui start|stop|status')
  if (words[0] === 'ui') {
    ui = true
    action = words[1] ?? 'status'
    if (!['start', 'stop', 'status'].includes(action)) {
      throw new UsageError(`unknown panel ui command ${JSON.stringify(words[1])}`)
    }
  } else if (words[0] === 'stop') action = 'stop'
  else if (words[0] === 'status') action = 'status'
  else if (words[0] === 'sync') action = 'sync'
  else if (words[0] === 'start') action = 'start'
  else if (words[0] !== undefined) throw new UsageError(`unknown panel command ${JSON.stringify(words[0])}`)

  if (ui) {
    if (action === 'status') {
      for (const line of await panelUiStatus({ port })) process.stdout.write(`${line}\n`)
      process.exit(0)
    }
    if (action === 'stop') {
      const result = panelUiStop()
      process.stdout.write(`${result.message}\n`)
      process.exit(result.ok ? 0 : 1)
    }
    const result = await panelUiStart({ port })
    process.stdout.write(`${result.message}\n`)
    process.exit(result.ok ? 0 : 1)
  }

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


const UI_SESSION = process.env.SPV_PANEL_UI_SESSION || 'wca-panel-ui'
const UI_BINARY = 'wheelchair-agent-panel'

/** The installable location first, then the paths a development checkout and a manual install use. */
function uiBinary() {
  const binDir = process.env.SPV_BIN_DIR || join(homedir(), '.local', 'bin')
  for (const candidate of [
    join(PRESET_DIR, 'bin', UI_BINARY),
    join(binDir, UI_BINARY),
    join(ROOT, 'target', 'release', UI_BINARY),
    join(ROOT, 'target', 'debug', UI_BINARY),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return join(PRESET_DIR, 'bin', UI_BINARY)
}

function uiPort(override) {
  if (override !== undefined) {
    if (!Number.isInteger(override) || override < 1 || override > 65535) {
      throw new UsageError(`invalid --port ${JSON.stringify(override)}`)
    }
    return override
  }
  const settings = resolveSettings()
  const value = Number(settings.values['panel.uiPort'] ?? settings.effective['panel.uiPort'])
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new UsageError('panel.uiPort must be an integer between 1 and 65535')
  }
  return value
}

function uiTmux(args) {
  return execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

function uiRunning() {
  try {
    uiTmux(['has-session', '-t', UI_SESSION])
    return true
  } catch {
    return false
  }
}

function uiPid() {
  try {
    const pid = Number(uiTmux(['list-panes', '-t', UI_SESSION, '-F', '#{pane_pid}']).trim().split('\n')[0])
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function uiPortOpen(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const done = value => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(700)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function uiPortOwner(port) {
  try {
    return execFileSync('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0] || null
  } catch {
    return null
  }
}

export async function panelUiStart({ port: override } = {}) {
  const port = uiPort(override)
  const binary = uiBinary()
  if (!existsSync(binary)) return { ok: false, message: `panel ui: binary missing at ${binary} (place wheelchair-agent-panel beside the core)` }
  if (uiRunning()) return { ok: true, message: `panel ui: already running${uiPid() === null ? '' : ` (pid ${uiPid()})`}` }
  if (await uiPortOpen(port)) {
    const owner = uiPortOwner(port)
    return { ok: false, message: `panel ui: port ${port} is already owned${owner === null ? '' : ` by pid ${owner}`}; stop that process (kill -INT ${owner ?? '<pid>'}) or set panel.uiPort in settings` }
  }
  try {
    uiTmux(['new-session', '-d', '-s', UI_SESSION, binary, '--port', String(port), '--data-root', DATA_ROOT])
  } catch (error) {
    return { ok: false, message: `panel ui: could not start tmux session: ${error.message}` }
  }
  const pid = uiPid()
  return { ok: true, message: `panel ui: started on http://127.0.0.1:${port}/${pid === null ? '' : ` (pid ${pid})`}` }
}

export function panelUiStop() {
  if (!uiRunning()) return { ok: true, message: 'panel ui: not running' }
  const pid = uiPid()
  try {
    uiTmux(['kill-session', '-t', UI_SESSION])
  } catch (error) {
    return { ok: false, message: `panel ui: could not stop tmux session: ${error.message}` }
  }
  return { ok: true, message: `panel ui: stopped${pid === null ? '' : ` (pid ${pid})`}` }
}

export async function panelUiStatus({ port: override } = {}) {
  const port = uiPort(override)
  const lines = [`panel ui: port ${port}`]
  if (!uiRunning()) {
    lines.push('panel ui: not running')
    return lines
  }
  const pid = uiPid()
  lines.push(`panel ui: pid ${pid ?? 'unknown'} (tmux ${UI_SESSION})`)
  try {
    const mode = statSync(join(DATA_ROOT, 'panel-token')).mode & 0o777
    lines.push(`panel ui: token ${mode === 0o600 ? 'readable (0600)' : `mode 0${mode.toString(8)} (expected 0600)`}`)
  } catch {
    lines.push('panel ui: token missing')
  }
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
    lines.push(`panel ui: check http ${response.status}`)
  } catch {
    lines.push('panel ui: check http unreachable')
  }
  return lines
}

/** The note-only line for service start/stop --all. */
export async function panelUiAllLine(action) {
  try {
    return action === 'start' ? (await panelUiStart()).message : panelUiStop().message
  } catch (error) {
    return `panel ui: ${error.message}`
  }
}

export { commandPanel }
