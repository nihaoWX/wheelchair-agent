/**
 * `wheelchair-agent subspv start|stop|status [--project <p>]` — the SUBSPV host of one project.
 *
 * A subspv host is not a deployment: it never enters `deployments.json` and `service start|stop --all`
 * never touches it. The SPV side starts it on demand when a task for that project is dispatched (batch
 * 3b), and it keeps one long-lived session per project; this command is the operator's manual door to
 * the same process, plus the status report needed to debug it.
 *
 * The process itself runs through `commands/superagent-service.py` — the same tmux/token/liveness path
 * as the panel and the SPV host — with `--mode spv`, `--profile wca-subspv`, and this project's overlay.
 * The overlay is rendered per project because it carries the project checkout and its subspv data dir.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { UsageError, load, DSH_HOME, PRESET_DIR, STATE_DIR } from './io.js'
import { runServiceManager } from './service.js'

/** The `subspv` command's own help; kept here so `src/cli/usage.js` stays inside its export budget. */
export const SUBSPV_USAGE = `usage: wheelchair-agent subspv [start|stop|status] [--project <p>] [--port <n>] [--foreground]

The SUBSPV host of one project. A subspv is our own layer, one session per project, woken only by
"dispatch_subspv"; this host is the process that owns that session. It runs in tmux session
"wca-subspv-<slug>" with the "wca-subspv" profile and the overlay
<data root>/deployments/subspv-<slug>.yml, and keeps its session id in the ledger
<SPV stateDir>/subspv/state.json — the same file "dispatch_subspv" keeps its slots in, where the
host only adds the "session" field.

It is not a deployment: it never enters deployments.json and "service start/stop --all" never touches
it. The SPV side starts it on demand when a task is dispatched (queue wiring is batch 3b); this command
is the manual door to the same process.

commands:
  start (default)              render the overlay, pick a free port in 3100-3199, start in tmux
  stop                         stop this project's host (SIGINT, like every instance)
  status                       print the port (unconfigured, free or occupied), pid, token URL, a
                               liveness check, the session id, the ledger and the log; says so when
                               nothing runs

options:
  --project <p>                the registered deployment to serve, e.g. tools/<name>; required unless
                               the cwd is inside that project's checkout
  --port <n>                   override the port (default: the overlay's, else the first free one)
  --foreground                 run in this terminal instead of tmux (tests and debugging)
  --json                       with "status": one JSON object instead of the lines (the port is
                               {configured: false} / {configured: true, port, free} / ...)
  --help                       this text
`

/** The port recorded in a rendered overlay, or null when it has none (or does not exist). */
export function overlayPort(file) {
  if (!existsSync(file)) return null
  try {
    const match = readFileSync(file, 'utf8').match(/port:\s*(?:!!js[^\n]*?)?(\d{2,5})/)
    return match === null ? null : Number(match[1])
  } catch {
    return null
  }
}

/** Parse `subspv [start|stop|status] [--project <p>] [--port <n>] [--foreground] [-h]`. */
export function parseSubspvArgv(argv) {
  let action = 'start'
  let project
  let port
  let foreground = false
  let json = false
  const words = []
  const takeValue = (word, index) => {
    const inline = word.includes('=') ? word.slice(word.indexOf('=') + 1) : undefined
    if (inline !== undefined) {
      if (inline === '') throw new UsageError(`${word.split('=')[0]} needs a value`)
      return { value: inline, next: index }
    }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('-')) throw new UsageError(`${word} needs a value`)
    return { value, next: index + 1 }
  }
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '-h' || word === '--help') return { help: true }
    if (word === '--foreground') {
      foreground = true
      continue
    }
    if (word === '--json') {
      json = true
      continue
    }
    if (word === '--project' || word.startsWith('--project=')) {
      const { value, next } = takeValue(word, index)
      project = value
      index = next
      continue
    }
    if (word === '--port' || word.startsWith('--port=')) {
      const { value, next } = takeValue(word, index)
      const number = Number(value)
      if (!Number.isInteger(number) || number < 1 || number > 65535) {
        throw new UsageError(`invalid --port ${JSON.stringify(value)}`)
      }
      port = number
      index = next
      continue
    }
    if (word.startsWith('-')) throw new UsageError(`unknown subspv option ${JSON.stringify(word)}`)
    words.push(word)
  }
  if (words.length > 1) throw new UsageError('subspv takes one of start|stop|status')
  if (words.length === 1) {
    if (!['start', 'stop', 'status'].includes(words[0])) {
      throw new UsageError(`unknown subspv command ${JSON.stringify(words[0])}`)
    }
    action = words[0]
  }
  return { action, project, port, foreground, json }
}

/** The project this command acts on: `--project`, else the registered checkout the cwd is inside. */
function projectFromCwd(deployments) {
  const cwd = resolve(process.cwd())
  let match = null
  for (const entry of deployments.listDeployments({}).deployments) {
    let checkout
    try {
      checkout = deployments.canonicalProjectPath(entry.project, {})
    } catch {
      continue
    }
    if (cwd !== checkout && !cwd.startsWith(`${checkout}/`)) continue
    if (match === null || entry.project.length > match.length) match = entry.project
  }
  return match ?? undefined
}

/**
 * The status lines. The port has three states and each gets its own sentence: "unconfigured" is the
 * normal initial state (0 / missing says "no choice yet", never "somebody else holds port 0"), "free"
 * means the configured port is ours to take, and only "occupied" is an error with a `fix:` line. The
 * occupant's pid and command line are printed when they can be read; when they cannot, say so instead of
 * guessing — the old wording told the operator to stop a process that did not exist.
 */
function portLabel(port) {
  return Number.isInteger(port) && port > 0 ? String(port) : '(auto)'
}

function holderLine(holder) {
  if (holder === null || holder === undefined) return 'holder: cannot read the holder process (no permission?)'
  const command = holder.cmdline === null || holder.cmdline === undefined || holder.cmdline === ''
    ? 'cannot read the holder command line'
    : holder.cmdline
  return `holder: pid ${holder.pid} ${command}`
}

function printStatus(state, paths, port) {
  const where =
    state.state === 'running'
      ? 'running'
      : state.state === 'occupied'
        ? 'occupied by another process'
        : state.state === 'unconfigured'
          ? 'unconfigured'
          : 'free'
  const pid = state.pid === null || state.pid === undefined ? '' : ` (pid ${state.pid})`
  process.stdout.write(`subspv: ${state.project} port ${portLabel(port)} ${where}${pid}\n`)
  if (state.state === 'unconfigured') {
    process.stdout.write('note: "subspv start" picks a free port from 3100-3199 and records it\n')
  } else if (state.state === 'occupied') {
    process.stdout.write(`note: port ${port} belongs to another process, not to ${state.project}\n`)
    process.stdout.write(`${holderLine(state.holder)}\n`)
    process.stdout.write('fix: stop that process, or pass --port with a free port\n')
  } else if (state.state === 'running') {
    process.stdout.write(`url: ${state.url}\n`)
    const check = state.check === null || state.check === undefined ? 'unreachable' : `http ${state.check}`
    process.stdout.write(`check: ${check}\n`)
  }
  process.stdout.write(`session: ${state.sessionId ?? '(none yet)'}\n`)
  process.stdout.write(`state: ${paths.statePath}\n`)
  process.stdout.write(`overlay: ${paths.overlay}\n`)
  process.stdout.write(`log: ${paths.log}\n`)
}

/** The `--json` view: `port` is the three-state object; the rest is what identifies the host. */
function statusJson(state, paths, port) {
  const configured = state.configured === true
  const portField = configured
    ? {
        configured: true,
        port,
        free: state.state === 'free',
        ...(state.state === 'occupied' ? { holder: state.holder ?? { pid: state.pid ?? null, cmdline: null } } : {}),
      }
    : { configured: false }
  return {
    project: state.project,
    state: state.state,
    port: portField,
    pid: state.pid ?? null,
    url: state.url ?? null,
    check: state.check ?? null,
    sessionId: state.sessionId ?? null,
    statePath: paths.statePath,
    overlay: paths.overlay,
    log: paths.log,
  }
}

/**
 * `subspv` runs one project's host. `--project` is required unless the cwd is a registered deployment;
 * `status` and `stop` tolerate having nothing running, because that is the common answer.
 */
async function commandSubspv(argv) {
  const parsed = parseSubspvArgv(argv)
  if (parsed.help === true) {
    process.stdout.write(SUBSPV_USAGE)
    return
  }
  const subspvHost = await load('src', 'spv', 'subspv-host.js')
  const deployments = await load('src', 'shared', 'deployments.js')
  const project = parsed.project ?? projectFromCwd(deployments)
  if (project === undefined) {
    throw new UsageError(
      'subspv needs --project <tools/name|research/name>: one subspv host serves one registered deployment',
    )
  }
  const paths = subspvHost.subspvPaths(project, { dshHome: DSH_HOME })
  const port = parsed.port ?? overlayPort(paths.overlay) ?? undefined

  if (parsed.action === 'status') {
    const chosen = port ?? 0
    const panel = await load('src', 'spv', 'panel-instance.js')
    const state = await subspvHost.subspvHostState({
      project,
      paths,
      port: chosen,
      probe: candidate => panel.probePanelHttp(candidate, { timeoutMs: 800 }),
      listenerPid: candidate => panel.portListenerPid(candidate, process.env),
      cmdline: pid => panel.cmdlineOfProcess(pid),
      sessionId: subspvHost.subspvSessionIdOf(paths),
    })
    if (parsed.json === true) {
      process.stdout.write(`${JSON.stringify(statusJson(state, paths, chosen), null, 2)}\n`)
    } else {
      printStatus(state, paths, chosen)
    }
    // Unconfigured is the normal initial state and free is the normal configured state; only a port that
    // is configured AND held by somebody else is an error worth a nonzero exit.
    if (state.state === 'occupied') process.exitCode = 1
    return
  }

  if (parsed.action === 'stop') {
    if (!existsSync(paths.overlay)) {
      process.stdout.write(`subspv: ${project} has no overlay at ${paths.overlay}; nothing to stop\n`)
      return
    }
    process.exitCode = runServiceManager(
      subspvHost.subspvServiceArgs({
        action: 'stop',
        overlay: paths.overlay,
        port: port ?? 0,
        stateDir: STATE_DIR,
        log: paths.log,
        project,
      }),
    )
    return
  }

  // start: refuse an unregistered project before rendering anything, then render the overlay and run.
  // Its registry entry also carries the SPV stateDir the overlay needs (see `env` below).
  const deployment = subspvHost.resolveSubspvProject(project, { env: process.env })
  // Pick the appended prompt before anything is rendered: an unregistered project type must stop the start
  // here, not launch a host that then runs with the wrong role prompt (or only dsh's native prompt).
  const promptFile = subspvHost.subspvSysPromptFile(project, { presetDir: PRESET_DIR })
  // The host is long-lived and dsh logs a bad plugin row as a warning, so fail the start here instead of
  // reporting success and serving the native prompt alone.
  const { loadPromptFile } = await load('src', 'spv', 'sys-prompt.js')
  try {
    loadPromptFile(promptFile)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
    return
  }
  const panel = await load('src', 'spv', 'panel-instance.js')
  // The overlay is the record of the choice: an explicit --port wins, then the port it already recorded,
  // then the first free one in the reserved block. Once chosen, the port is written down literally so it
  // survives a restart and `status` can call it configured, not "auto".
  const recorded = overlayPort(paths.overlay)
  const chosen =
    port ??
    recorded ??
    subspvHost.subspvPort(project, { inUse: candidate => panel.portListenerPid(candidate, process.env) !== null })
  if (parsed.port !== undefined) {
    process.stdout.write(`note: using the port from --port: ${chosen}\n`)
  } else if (recorded !== null && recorded !== undefined) {
    process.stdout.write(`note: reusing the recorded port ${chosen}\n`)
  } else {
    process.stdout.write(`picked port ${chosen} (3100-3199)\n`)
  }
  const overlay = subspvHost.writeSubspvOverlay(project, { dshHome: DSH_HOME, port: chosen })
  // The overlay's `stateDir` is the deployment's SPV stateDir, not the ledger root: `subspv-consumer` and
  // `subspv-tools` join `subspv` onto it, `subspv-watch` appends `subspv` for its ledger, and dispatch
  // writes the queue from the same entry's stateDir. Passing `paths.subspvRoot` here would make every
  // reader append a second `subspv` and poll a queue nobody writes.
  const env = {
    ...process.env,
    [subspvHost.SUBSPV_ENV.project]: project,
    [subspvHost.SUBSPV_ENV.stateDir]: deployment.stateDir,
    // The overlay's sys-prompt row reads this; the CLI owns the choice because PRESET_DIR is install layout.
    [subspvHost.SUBSPV_ENV.prompt]: promptFile,
  }
  if (parsed.foreground === true) {
    const spvHost = await load('src', 'spv', 'spv-host.js')
    process.stdout.write(
      `note: starting the subspv host of ${project} on http://127.0.0.1:${chosen}/ in the foreground\n`,
    )
    process.exitCode = await spvHost.runSpvWebForeground({
      profile: subspvHost.SUBSPV_PROFILE_ID,
      portEnv: subspvHost.SUBSPV_ENV.port,
      overlay,
      port: chosen,
      stateDir: STATE_DIR,
      log: paths.log,
      env,
    })
    return
  }
  process.exitCode = runServiceManager(
    subspvHost.subspvServiceArgs({
      action: 'start',
      overlay,
      port: chosen,
      stateDir: STATE_DIR,
      log: paths.log,
      project,
    }),
    // The manager spawns python3, which builds the tmux command; only variables already in its own
    // environment reach the host. Without `{ env }` the overlay's `!!js process.env.*` rows are undefined
    // inside the host, so `subspv-watch` mounts with no project and the queue is never consumed.
    { env },
  )
}

export { commandSubspv }
