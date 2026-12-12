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
import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { readHeartbeat } from '../shared/subspv/heartbeat.js'
import { overlayPort, processAlive, processStartTime, readHostRecord, subspvLifecycle } from '../shared/subspv/lifecycle.js'
import { subspvRootOf, withStateLock, writeState } from '../shared/subspv/state.js'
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
                               left by a dead host is cleared instead of reported as running, and
                               the assignments this project still holds in the ledger are released
                               (only ids the ledger attributes to this project; an id with no
                               ledger record is left alone and named as a note)
  status                       print the lifecycle (running, stale, stopped or unknown), the port
                               (unconfigured, free or occupied), pid, token URL, liveness check,
                               the session id, the ledger, its host record and the log; also
                               records (once) a wca-box anomaly for a pending task nobody has
                               consumed for 30 minutes (WHEELCHAIR_SUBSPV_PENDING_STALE_MS)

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
    // The pid's kernel start time: a bare pid is not identity (the kernel reuses numbers), so `status`
    // compares this to the live process before calling a reused number "running". Null when unreadable.
    value.pidStart = processStartTime(pid)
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

/** The shared lifecycle module also owns `readHostRecord`/`subspvLifecycle` so the liveness patrol
 * reuses the exact words the operator sees here (and does not import this CLI module). */
export { overlayPort, processAlive, processStartTime, readHostRecord, subspvLifecycle } from '../shared/subspv/lifecycle.js'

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
    if (state.crippled === true) {
      // The process answers, so `start` cannot take the port: the repair is an explicit stop first.
      process.stdout.write(
        `fix: "subspv stop --project ${state.project}" then "subspv start --project ${state.project}"; ` +
          `a second host cannot take port ${state.port}\n`,
      )
    } else {
      process.stdout.write(`fix: "subspv start --project ${state.project}" restarts it, "subspv stop --project ${state.project}" clears the stale record\n`)
    }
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
    // The heartbeat is the evidence for "the plugins mounted"; `crippled` says the host answers but
    // nobody is consuming its queue, which is a different repair from an ordinary stale record.
    heartbeat: state.heartbeat ?? null,
    crippled: state.crippled === true,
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
  // The queue is `<entry.stateDir>/subspv`; `paths.subspvRoot` is the host's LEDGER dir. They coincide
  // only on a `migrate`-style registration, so every reader of task files resolves the entry first. An
  // unregistered project falls back to the ledger dir, which keeps `status`/`stop` working (and is the
  // only honest guess) instead of failing on a project the CLI was explicitly pointed at.
  const queueRootOfProject = () => {
    try {
      return subspvRootOf({ project, entry: subspvHost.resolveSubspvProject(project) })
    } catch {
      return paths.subspvRoot
    }
  }
  // The heartbeat is written by the host's consumer plugin into its own queue root
  // (`<deployment stateDir>/subspv`), which is what `queueRootOfProject()` resolves. It is deliberately
  // NOT `paths.subspvRoot` (the SPV instance's shared ledger dir): on a `deployment add`-style
  // registration the two differ, and reading the ledger dir would call every healthy host crippled.
  // `stateDir` is the deployment's, matching what the consumer had in `WHEELCHAIR_SUBSPV_STATE_DIR`.
  const heartbeatOf = pid => readHeartbeat(queueRootOfProject(), {
    pid: pid ?? undefined,
    project,
    stateDir: dirname(queueRootOfProject()),
  })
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
    const state = subspvLifecycle({
      project,
      portState: await facts(chosen),
      record,
      heartbeat: await heartbeatOf(record.record?.pid),
    })
    if (parsed.json === true) {
      process.stdout.write(`${JSON.stringify(statusJson(state, paths, sessionId), null, 2)}\n`)
    } else {
      printStatus(state, paths, sessionId)
    }
    // A human asking is the natural moment to notice a pending task nobody consumed. Same check the
    // consumer poll and the inbox liveness round run; its anomaly names this trigger as `subspv-status`.
    // A broken mailbox must never break `status`, so a failure here is one note and the lifecycle report
    // still prints. With `--json` every note goes to stderr: stdout carries the JSON document and nothing
    // else, or the whole command is unusable from a script.
    const note = parsed.json === true
      ? line => process.stderr.write(line)
      : line => process.stdout.write(line)
    try {
      const { reportStalePending } = await load('src', 'shared', 'subspv', 'pending-stale.js')
      const { resolveBoxRoot } = await load('src', 'shared', 'box.js')
      const stale = await reportStalePending({
        // The queue, not the ledger: `paths.subspvRoot` is `<stateDir>/subspv` and the queue is
        // `<entry.stateDir>/subspv`, which differ on every `deployment add`-style registration.
        root: queueRootOfProject(),
        project,
        dataRoot: resolveBoxRoot().root,
        triggeredBy: 'subspv-status',
        logger: parsed.json === true ? { info: () => {}, warn: line => process.stderr.write('note: ' + line + '\n') } : console,
      })
      const threshold = Math.round(stale.thresholdMs / 60_000)
      if (stale.unreadable === true) {
        note(`note: the pending queue of ${project} is unreadable; nothing was reported or resolved\n`)
      }
      for (const id of stale.reported) {
        note(`note: pending task ${id} has waited over ${threshold}m; recorded a wca-box anomaly\n`)
      }
      for (const id of stale.reopened) {
        note(`note: pending task ${id} is stuck again; reopened its wca-box anomaly\n`)
      }
      for (const id of stale.resolved) {
        note(`note: resolved the stale anomaly of ${id}: it is no longer pending\n`)
      }
    } catch (error) {
      note(`note: the stale-pending check of ${project} failed: ${error.message}\n`)
    }
    // running 0, stale or an occupied port 1, unknown 2: the order matters when both fit.
    process.exitCode = state.state === 'unknown' ? 2 : state.state === 'stale' || state.portState === 'occupied' ? 1 : 0
    return
  }

  if (parsed.action === 'stop') {
    const hasOverlay = existsSync(paths.overlay)
    // Judge the record first: a dead pid has no tmux session left, but its record must still be cleared,
    // and an unverifiable record must be left alone rather than "stopped" on a guess.
    const state = chosen > 0
      ? subspvLifecycle({ project, portState: await facts(chosen), record, heartbeat: await heartbeatOf(record.record?.pid) })
      : null
    const unknown = record.kind === 'unknown' || state?.state === 'unknown'
    // Freeing the slots is part of stopping, not part of clearing a record: a host that died before its
    // report left its assignment in `running`, and MAX_RUNNING then stalls the whole SPV project. It runs
    // on the paths where no host of this project can still be holding them — the normal stop, the stale
    // record, and "nothing to stop" — but never on the unverifiable one, where a live host may still own
    // the slot, and only for ids the ledger attributes to THIS project (see `releaseStoppedProjectTasks`).
    const release = async () => {
      const { releaseStoppedProjectTasks } = await load('src', 'shared', 'subspv', 'release.js')
      let result
      try {
        result = await releaseStoppedProjectTasks(paths.subspvRoot, { project, queueRoot: queueRootOfProject() })
      } catch (error) {
        process.stdout.write(`note: the slots of ${project} could not be released: ${error.message}\n`)
        return
      }
      for (const id of result.released) process.stdout.write(`OK: released assignment ${id} (project ${project})\n`)
      for (const id of result.unattributed) {
        process.stdout.write(`note: ${id} is in running but has no ledger record naming a project; left alone (not provably ${project}'s)\n`)
      }
      for (const item of result.failed ?? []) {
        process.stdout.write(`note: the pending file of ${item.id} could not be consumed (${item.error}); check it by hand\n`)
      }
      for (const item of result.promoted) {
        process.stdout.write(`OK: promoted the waiting task ${item.id} into the freed slot\n`)
      }
    }
    if (unknown) {
      process.stdout.write(`subspv: ${project} cannot verify its host: ${state?.reason ?? record.reason}\n`)
      process.stdout.write('note: the host record was left untouched\n')
      process.exitCode = 1
      return
    }
    if (!hasOverlay && record.kind === 'absent') {
      process.stdout.write(`subspv: ${project} has no overlay at ${paths.overlay}; nothing to stop\n`)
      // An absent record is proof no host of this project owns a slot, so a `running` entry is a leftover
      // and is released. The unverifiable record was refused above; there is nothing else to weigh here.
      await release()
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
    await release()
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
    const state = subspvLifecycle({
      project,
      portState: chosen > 0 ? await facts(chosen) : null,
      record,
      heartbeat: await heartbeatOf(record.record?.pid),
    })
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
