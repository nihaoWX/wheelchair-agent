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
import { readFile, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'

import { withStateLock, writeState } from '../shared/subspv/state.js'
import { UsageError, load, DSH_HOME, PRESET_DIR, STATE_DIR } from './io.js'
import { runServiceManager } from './service.js'

/** The `subspv` command's own help; kept here so `src/cli/usage.js` stays inside its export budget. */
export const SUBSPV_USAGE = `usage: wheelchair-agent subspv [start|stop|status] [--project <p>] [--port <n>] [--foreground]

The SUBSPV host of one project. A subspv is our own layer, one session per project, woken only by
"dispatch_subspv"; this host is the process that owns that session. It runs in tmux session
"wca-subspv-<slug>" with the "wca-subspv" profile and the overlay
<data root>/deployments/subspv-<slug>.yml, and keeps its session id in the ledger
<SPV stateDir>/subspv/state.json — the same file "dispatch_subspv" keeps its slots in, where the
host only adds the "session" field. The host's own lifecycle record is
<SPV stateDir>/subspv/host.json (the ledger drops fields it does not know).

It is not a deployment: it never enters deployments.json and "service start/stop --all" never touches
it. The SPV side starts it on demand when a task is dispatched (queue wiring is batch 3b); this command
is the manual door to the same process.

commands:
  start (default)              render the overlay, pick a free port in 3100-3199, start in tmux
  stop                         stop this project's host (SIGINT, like every instance); a record
                               left by a dead host is cleared instead of reported as running
  status                       print the lifecycle (running, stale, stopped or unknown), the port
                               (unconfigured, free or occupied), pid, token URL, liveness check,
                               the session id, the ledger, its host record and the log

lifecycle (status):
  running                      the recorded pid is alive AND the HTTP check answers
  stale                        the record says running, but a fact disagrees (pid gone, no
                               answer, another pid on the port, or a record for another port)
  stopped                      no host record, or its host was stopped
  unknown                      cannot verify (unreadable ledger, unchecked pid): never guessed
  exit codes:                  0 running or stopped, 1 stale or occupied, 2 unknown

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

/** A reason fits on one line: a parser error message may carry newlines of its own. */
function oneLine(value) {
  return String(value).replace(/\s+/g, ' ').trim()
}

/** `true` when the pid exists (EPERM still means it exists), `null` when that cannot be told. */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'EPERM') return true
    if (error?.code === 'ESRCH') return false
    return null
  }
}

/**
 * Read the host record (`<subspvRoot>/host.json`, its own file because the slot ledger drops unknown
 * keys on every write). `unknown` is a real answer: a corrupt record is never treated as "no host",
 * because guessing either way is how the record turned into a lie.
 */
export async function readHostRecord(paths) {
  const file = paths?.hostPath
  if (file === undefined || file === null) return { kind: 'unknown', record: null, reason: 'the host record path is missing' }
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'absent', record: null }
    return { kind: 'unknown', record: null, reason: `cannot read ${file}: ${oneLine(error?.message ?? error)}` }
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { kind: 'unknown', record: null, reason: `${file} is not valid JSON: ${oneLine(error?.message ?? error)}` }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'unknown', record: null, reason: `${file} is not a JSON object` }
  }
  const port = Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 ? value.port : null
  const pid = Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null
  return { kind: 'record', record: { pid, port, startedAt: typeof value.startedAt === 'string' ? value.startedAt : null } }
}

/** Read-modify-write the record under its lock; a torn write would be a lie again. */
async function editHostRecord(paths, edit) {
  const file = paths?.hostPath
  if (file === undefined || file === null) throw new Error('subspvPaths() returned no hostPath')
  return withStateLock(file, async () => {
    let value = {}
    try {
      value = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error(`cannot update the host record in ${file}: ${error?.message ?? error}`)
      value = {}
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) value = {}
    if (edit(value) === false) return false
    await writeState(file, value)
    return true
  })
}

/** Record that this project's host runs on `port`; `pid` is null when it cannot be read yet. */
export function recordSubspvHost(paths, { pid, port }) {
  return editHostRecord(paths, value => {
    value.state = 'running'
    value.pid = pid ?? null
    value.port = port
    value.startedAt = new Date().toISOString()
    return true
  })
}

/** Remove the record (a stopped or stale host): after this, status has nothing stale to report. */
export async function clearSubspvHost(paths) {
  const file = paths?.hostPath
  if (file === undefined || file === null) throw new Error('subspvPaths() returned no hostPath')
  return withStateLock(file, async () => {
    try {
      await unlink(file)
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw new Error(`cannot clear the host record ${file}: ${error?.message ?? error}`)
    }
  })
}

/**
 * The four-word lifecycle `subspv status` promises. `portState` is `subspvHostState`'s facts.
 *
 * `running` needs two facts: the recorded pid is alive AND the HTTP check answers. A token in the
 * log, a slot in the ledger, or a live pid alone is never enough — the old report called a dead host
 * "running" precisely because the startup token outlived the process. `stale` means the record says
 * running but a fact disagrees; `unknown` means the ledger or the pid cannot be checked, and the
 * report says "cannot verify" instead of picking an answer.
 */
export function subspvLifecycle({ project, portState, record, alive = processAlive }) {
  const configured = portState?.configured === true
  const saved = record?.kind === 'record' ? record.record : null
  const base = {
    project,
    port: configured ? portState.port : saved?.port ?? 0,
    configured,
    pid: portState?.pid ?? null,
    url: portState?.url ?? null,
    check: portState?.check ?? null,
    holder: portState?.holder ?? null,
    portState: portState?.state ?? 'unconfigured',
    mine: portState?.mine === true,
    record: saved,
    reason: null,
  }
  if (record?.kind === 'unknown') {
    return { ...base, state: 'unknown', reason: record.reason ?? 'the host record could not be read' }
  }
  if (saved === null) {
    // No record: only positive evidence of a live, answering host of ours may say "running".
    if (base.mine && base.check !== null) return { ...base, state: 'running' }
    if (base.mine) return { ...base, state: 'stale', reason: `our listener pid ${base.pid} answers nothing on port ${base.port}` }
    return { ...base, state: 'stopped' }
  }
  if (configured && saved.port !== null && saved.port !== base.port) {
    return { ...base, state: 'stale', reason: `the record is for port ${saved.port}, but this project now uses ${base.port}` }
  }
  if (saved.pid === null) {
    // A record written by `start` may lack a pid (`ss` was unreadable). The HTTP answer on the recorded
    // port is then the only fact left, and it is enough to keep calling the host running.
    if (base.portState === 'occupied' && !base.mine) {
      return { ...base, state: 'stale', reason: `pid ${base.pid} holds port ${base.port}, but the record names no pid` }
    }
    if (base.check !== null) return { ...base, state: 'running' }
    return { ...base, state: 'stale', reason: `the record names no pid, and nothing answers on port ${base.port}` }
  }
  const aliveAnswer = alive(saved.pid)
  if (aliveAnswer === null) {
    return { ...base, state: 'unknown', reason: `cannot check whether the recorded pid ${saved.pid} is alive` }
  }
  if (aliveAnswer === false) {
    return { ...base, state: 'stale', reason: `the recorded pid ${saved.pid} is gone on port ${base.port}` }
  }
  if (base.check === null) {
    return { ...base, state: 'stale', reason: `the recorded pid ${saved.pid ?? '(unknown)'} is alive, but nothing answers on port ${base.port}` }
  }
  if (base.pid !== null && saved.pid !== null && base.pid !== saved.pid) {
    return { ...base, state: 'stale', reason: `pid ${saved.pid} is alive, but pid ${base.pid} holds port ${base.port}` }
  }
  return { ...base, state: 'running' }
}

/**
 * The status lines: the lifecycle state plus the port's own three states, each with its own sentence.
 * "unconfigured" is normal (never "somebody else holds port 0"), "free" means the port is ours to
 * take, and only "occupied" is a port error with a `fix:` line. A stale or unknown host gets the
 * fact that disagrees and the command that repairs it, so nobody is told to stop a process that is not
 * there.
 */
function portLabel(state) {
  if (state.configured) return String(state.port)
  return state.port > 0 ? `${state.port} (from the record)` : '(auto)'
}

function holderLine(holder) {
  if (holder === null || holder === undefined) return 'holder: cannot read the holder process (no permission?)'
  const command = holder.cmdline === null || holder.cmdline === undefined || holder.cmdline === ''
    ? 'cannot read the holder command line'
    : holder.cmdline
  return `holder: pid ${holder.pid} ${command}`
}

function printStatus(state, paths, sessionId) {
  const where =
    state.state === 'running'
      ? 'running'
      : state.state === 'stale'
        ? 'stale'
        : state.state === 'unknown'
          ? 'unknown'
          : state.portState === 'occupied'
            ? 'occupied by another process'
            : state.portState === 'unconfigured'
              ? 'unconfigured'
              : state.record === null
                ? 'free'
                : 'stopped'
  const pid = state.pid === null || state.pid === undefined ? '' : ` (pid ${state.pid})`
  process.stdout.write(`subspv: ${state.project} port ${portLabel(state)} ${where}${pid}\n`)
  if (state.state === 'running') {
    process.stdout.write(`url: ${state.url ?? '(no token in the log)'}\n`)
    process.stdout.write(`check: http ${state.check}\n`)
  } else if (state.state === 'stale') {
    process.stdout.write(`check: ${state.check === null ? 'unreachable' : `http ${state.check}`}\n`)
    process.stdout.write(`note: ${state.reason}\n`)
    process.stdout.write(`fix: "subspv start --project ${state.project}" restarts it, "subspv stop --project ${state.project}" clears the stale record\n`)
  } else if (state.state === 'unknown') {
    process.stdout.write(`note: cannot verify whether this host runs: ${state.reason}\n`)
    process.stdout.write(`fix: inspect or remove ${paths.hostPath} by hand; nothing was changed\n`)
  } else if (state.portState === 'occupied') {
    process.stdout.write(`note: port ${state.port} belongs to another process, not to ${state.project}\n`)
    process.stdout.write(`${holderLine(state.holder)}\n`)
    process.stdout.write('fix: stop that process, or pass --port with a free port\n')
  } else if (state.portState === 'unconfigured') {
    process.stdout.write('note: "subspv start" picks a free port from 3100-3199 and records it\n')
  }
  process.stdout.write(`session: ${sessionId ?? '(none yet)'}\n`)
  process.stdout.write(`state: ${paths.statePath}\n`)
  process.stdout.write(`record: ${paths.hostPath}\n`)
  process.stdout.write(`overlay: ${paths.overlay}\n`)
  process.stdout.write(`log: ${paths.log}\n`)
}

/** The `--json` view: `state` is one of the four words; `port` keeps its three-state object. */
function statusJson(state, paths, sessionId) {
  const configured = state.configured === true
  const portField = configured
    ? {
        configured: true,
        port: state.port,
        free: state.portState === 'free',
        ...(state.portState === 'occupied' ? { holder: state.holder ?? { pid: state.pid ?? null, cmdline: null } } : {}),
      }
    : { configured: false }
  return {
    project: state.project,
    state: state.state,
    port: portField,
    pid: state.pid ?? null,
    url: state.url ?? null,
    check: state.check ?? null,
    holder: state.holder ?? null,
    record: state.record ?? null,
    reason: state.reason ?? null,
    sessionId: sessionId ?? null,
    statePath: paths.statePath,
    hostPath: paths.hostPath,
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

  const record = await readHostRecord(paths)
  // A port from the record is still probed (it is where the host would listen), but it is not "configured":
  // the overlay is the record of the choice, and only an overlay or --port can make one.
  const chosen = port ?? record.record?.port ?? 0
  const configured = port !== undefined || overlayPort(paths.overlay) !== null
  const sessionId = subspvHost.subspvSessionIdOf(paths)
  const panel = await load('src', 'spv', 'panel-instance.js')
  const facts = async candidate => subspvHost.subspvHostState({
    project,
    paths,
    port: candidate,
    configured: candidate === 0 ? false : configured,
    probe: value => panel.probePanelHttp(value, { timeoutMs: 800 }),
    listenerPid: value => panel.portListenerPid(value, process.env),
    cmdline: pid => panel.cmdlineOfProcess(pid),
    sessionId,
  })

  if (parsed.action === 'status') {
    const state = subspvLifecycle({ project, portState: await facts(chosen), record })
    if (parsed.json === true) {
      process.stdout.write(`${JSON.stringify(statusJson(state, paths, sessionId), null, 2)}\n`)
    } else {
      printStatus(state, paths, sessionId)
    }
    // running 0, stale or an occupied port 1, unknown 2: the order matters when both fit.
    process.exitCode = state.state === 'unknown' ? 2 : state.state === 'stale' || state.portState === 'occupied' ? 1 : 0
    return
  }

  if (parsed.action === 'stop') {
    const hasOverlay = existsSync(paths.overlay)
    if (!hasOverlay && record.kind === 'absent') {
      process.stdout.write(`subspv: ${project} has no overlay at ${paths.overlay}; nothing to stop\n`)
      return
    }
    // Judge first: a dead pid has no tmux session left, but its record must still be cleared, and an
    // unverifiable record must be left alone rather than "stopped" on a guess.
    const state = chosen > 0 ? subspvLifecycle({ project, portState: await facts(chosen), record }) : null
    if (record.kind === 'unknown' || state?.state === 'unknown') {
      process.stdout.write(`subspv: ${project} cannot verify its host: ${state?.reason ?? record.reason}\n`)
      process.stdout.write('note: the host record was left untouched\n')
      process.exitCode = 1
      return
    }
    if (hasOverlay) {
      const code = runServiceManager(
        subspvHost.subspvServiceArgs({
          action: 'stop',
          overlay: paths.overlay,
          port: chosen,
          stateDir: STATE_DIR,
          log: paths.log,
          project,
        }),
      )
      if (code !== 0) {
        process.exitCode = code
        return
      }
    }
    if (record.kind === 'record') {
      try {
        await clearSubspvHost(paths)
      } catch (error) {
        process.stdout.write(`note: the record of ${project} could not be cleared: ${error.message}\n`)
        process.exitCode = 1
        return
      }
      const pid = record.record?.pid
      process.stdout.write(
        state?.state === 'stale'
          ? `OK: cleared a stale record (${pid === null || pid === undefined ? 'no pid recorded' : `pid ${pid}`})\n`
          : `OK: stopped the subspv host of ${project} and cleared its record\n`,
      )
    }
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
  // A record is evidence, not a command. A stale record must not make start refuse: stop a host that is
  // alive but silent, clear the record, and fall back to a free port when the old one is still held. This
  // is the operator's recovery path after a crash, when nothing listens but the ledger still says running.
  let recorded = overlayPort(paths.overlay)
  if (record.kind !== 'absent') {
    const state = subspvLifecycle({ project, portState: chosen > 0 ? await facts(chosen) : null, record })
    if (state.state === 'stale') {
      const stalePid = record.record?.pid
      if (stalePid !== null && stalePid !== undefined && processAlive(stalePid) && existsSync(paths.overlay)) {
        const code = runServiceManager(
          subspvHost.subspvServiceArgs({
            action: 'stop',
            overlay: paths.overlay,
            port: chosen,
            stateDir: STATE_DIR,
            log: paths.log,
            project,
          }),
        )
        if (code !== 0) {
          process.exitCode = code
          return
        }
        process.stdout.write(`note: stopped the stale host (pid ${stalePid})\n`)
      } else {
        process.stdout.write(`note: ${state.reason}\n`)
      }
      try {
        await clearSubspvHost(paths)
      } catch (error) {
        process.stderr.write(`${error.message}\n`)
        process.exitCode = 1
        return
      }
      if (recorded !== null && panel.portListenerPid(recorded, process.env) !== null) recorded = null
    }
  }
  // The overlay is the record of the choice: an explicit --port wins, then the port it already recorded,
  // then the first free one in the reserved block. Once chosen, the port is written down literally so it
  // survives a restart and `status` can call it configured, not "auto".
  const chosenPort =
    parsed.port ??
    recorded ??
    subspvHost.subspvPort(project, { inUse: candidate => panel.portListenerPid(candidate, process.env) !== null })
  if (parsed.port !== undefined) {
    process.stdout.write(`note: using the port from --port: ${chosenPort}\n`)
  } else if (recorded !== null && recorded !== undefined) {
    process.stdout.write(`note: reusing the recorded port ${chosenPort}\n`)
  } else {
    process.stdout.write(`picked port ${chosenPort} (3100-3199)\n`)
  }
  const overlay = subspvHost.writeSubspvOverlay(project, { dshHome: DSH_HOME, port: chosenPort })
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
      `note: starting the subspv host of ${project} on http://127.0.0.1:${chosenPort}/ in the foreground\n`,
    )
    // No pid yet: the foreground process is this one, and its record exists so `status` can report it
    // while it runs. It is cleared again on the way out, whatever the exit code, so a stop leaves no lie.
    try {
      await recordSubspvHost(paths, { pid: null, port: chosenPort })
    } catch (error) {
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
      return
    }
    try {
      process.exitCode = await spvHost.runSpvWebForeground({
        profile: subspvHost.SUBSPV_PROFILE_ID,
        portEnv: subspvHost.SUBSPV_ENV.port,
        overlay,
        port: chosenPort,
        stateDir: STATE_DIR,
        log: paths.log,
        env,
      })
    } finally {
      await clearSubspvHost(paths).catch(() => {})
    }
    return
  }
  const status = runServiceManager(
    subspvHost.subspvServiceArgs({
      action: 'start',
      overlay,
      port: chosenPort,
      stateDir: STATE_DIR,
      log: paths.log,
      project,
    }),
    // The manager spawns python3, which builds the tmux command; only variables already in its own
    // environment reach the host. Without `{ env }` the overlay's `!!js process.env.*` rows are undefined
    // inside the host, so `subspv-watch` mounts with no project and the queue is never consumed.
    { env },
  )
  process.exitCode = status
  if (status !== 0) return
  // The manager settles only after the host answers, so the listener pid is usually already visible; one
  // short retry covers a slow `ss`. A null pid is still recorded: the next status checks the port as well.
  let hostPid = panel.portListenerPid(chosenPort, process.env)
  if (hostPid === null) {
    await new Promise(done => setTimeout(done, 250))
    hostPid = panel.portListenerPid(chosenPort, process.env)
  }
  try {
    await recordSubspvHost(paths, { pid: hostPid, port: chosenPort })
  } catch (error) {
    // The host is up but unrecorded: saying "started" would make the next status say "stopped".
    process.stderr.write(`note: the host runs, but its record could not be written: ${error.message}\n`)
    process.exitCode = 1
  }
}

export { commandSubspv }
