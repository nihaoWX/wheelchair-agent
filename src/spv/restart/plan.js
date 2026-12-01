/**
 * The pure planning book of the restart: resolve the target, read the process table, guard, and decide the five
 * steps. Nothing here spawns a command, signals a process or writes a file.
 */

import { accessSync, constants as fsConstants, existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { RESTART_LOG_FILE, resolveData } from '../../shared/home.js'
import { readArmed, resolveResume, resumeDetail } from '../restart-ux.js'
import { DEFAULT_LEASE_MS, holderInRestartChain, resolveSession, sessionHolders, sessionsRoot } from '../session.js'

const LOG_NAME = RESTART_LOG_FILE
/** tmux session the detached orchestrator falls back to; the terminal normally brings the TUI back. */
const TMUX_SESSION = 'dsh-spv'
/** Default management API base URL, the same one superagent itself uses. */
const DEFAULT_URL = 'http://127.0.0.1:3082'

const STATE_PATH = '/orchestrator/api/state'

/* Timeouts, overridable through the test seams documented at the bottom of this file. */
const DEFAULT_TERM_MS = 10_000
const DEFAULT_KILL_MS = 5_000
const DEFAULT_PARENT_MS = 5_000
/** How long step 5 waits for the narrating terminal to claim the relaunch before it takes tmux. */
const DEFAULT_CLAIM_MS = 5_000
const POLL_MS = 100
const PARENT_POLL_MS = 50

const sleep = ms => new Promise(done => setTimeout(done, ms))

function realPath(file) {
  try {
    return realpathSync(file)
  } catch {
    return resolve(file)
  }
}

function envMs(env, name, fallback) {
  const value = Number.parseInt(String(env?.[name] ?? ''), 10)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function cmdlineOf(procRoot, pid) {
  try {
    return readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8')
      .split('\0')
      .filter(word => word !== '')
  } catch {
    return []
  }
}

function ppidOf(procRoot, pid) {
  try {
    const text = readFileSync(join(procRoot, String(pid), 'status'), 'utf8')
    const match = /^PPid:\s*(\d+)\s*$/m.exec(text)
    return match === null ? 0 : Number(match[1])
  } catch {
    return 0
  }
}

function pidAlive(pid) {
  try {
    const stat = readFileSync(`/proc/${Number(pid)}/stat`, 'utf8')
    // The comm field is parenthesised and may contain spaces or parentheses; the state is right after it.
    const state = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[0]
    return state !== 'Z' && state !== 'X'
  } catch {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error?.code === 'EPERM'
    }
  }
}

function isExecutable(file) {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function which(name, env = process.env) {
  if (name.includes('/')) return isExecutable(name) ? name : undefined
  for (const dir of String(env.PATH ?? '').split(':')) {
    if (dir === '') continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * The restart log: `<root>/logs/restart-all.log` by default (`$WHEELCHAIR_AGENT_HOME` moves the root), or
 * the old `<stateDir>/restart-all.log` when the first-run move could not happen yet.
 *
 * The superagent state directory is only the migration source; the log is ours.
 */
function resolveRestartLog({ env = process.env, home, stateDir } = {}) {
  return resolveData({ env, home, stateDir }).restartLog
}

/**
 * The state directory: `DSH_SUPERAGENT_STATE_DIR`, or `<DSH_HOME|~/.dsh>/state/superagent`.
 *
 * This deliberately honours `DSH_HOME` because the CLI's own `STATE_DIR` does the same; `src/spv/paths.js`
 * only reads `DSH_SUPERAGENT_STATE_DIR` (plus `SPV_QUEUE_DIR`), so the two are not a mirror of each other.
 */
function resolveStateDir({ env = process.env } = {}) {
  const configured = String(env.DSH_SUPERAGENT_STATE_DIR ?? '').trim()
  if (configured) return configured
  const home = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(home, 'state', 'superagent')
}

/**
 * The management API base URL: `DSH_SUPERAGENT_URL`, then `SPV_SUPERAGENT_URL`, then a port override,
 * then the default. A trailing slash is stripped so paths concatenate exactly once.
 */
function resolveServiceUrl({ env = process.env } = {}) {
  const configured = String(env.DSH_SUPERAGENT_URL ?? '').trim() ||
    String(env.SPV_SUPERAGENT_URL ?? '').trim()
  if (configured) return configured.replace(/\/+$/, '')
  const port = String(env.DSH_SUPERAGENT_PORT ?? env.SPV_SUPERAGENT_PORT ?? '').trim() || '3082'
  return `http://127.0.0.1:${port}`.replace(/\/+$/, '')
}

/** The dsh profile that runs the service. */
function resolveProfile({ env = process.env } = {}) {
  return String(env.DSH_SUPERAGENT_PROFILE ?? '').trim() || 'wca'
}

/**
 * Whether these argv launch a dsh session with `presetPatch`.
 *
 * This is the same runtime fact `commands/superagent-service.py probe` uses: the installed launcher execs
 * `dsh --profile wca-spv-tui --patch <preset>/preset-default.patch.yml` (or the `dsh-tui` fallback, whose
 * dsh child keeps the same argument), so that path in argv is what identifies the session. Symlinks are
 * compared through their targets.
 */
function presetPatchUsed(argv, presetPatch) {
  if (!presetPatch) return false
  const target = realPath(presetPatch)
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    let value
    if (word === '--patch' && index + 1 < argv.length) value = argv[index + 1]
    else if (word.startsWith('--patch=')) value = word.slice('--patch='.length)
    if (value && realPath(value) === target) return true
  }
  return false
}

/**
 * Whether these argv are the main dsh service process for `profile`.
 *
 * Mirrors `serves()` in `commands/superagent-service.py`: a `--profile <name>` (or `--profile=<name>`)
 * anywhere, and no `plugin` subcommand (`dsh plugin ...` is the installer, not the service).
 */
function servesProfile(argv, profile) {
  let matched = false
  let valueExpected = false
  const words = []
  for (const word of argv.slice(1)) {
    if (valueExpected) {
      matched = matched || word === profile
      valueExpected = false
    } else if (word === '--profile') {
      valueExpected = true
    } else if (word === `--profile=${profile}`) {
      matched = true
    } else if (!word.startsWith('-')) {
      words.push(word)
    }
  }
  return matched && !words.includes('plugin')
}


/** Every `/proc` entry as `{ pid, argv, ppid }`; unreadable entries are skipped, the list is sorted by pid. */
function readProcTable({ procRoot = process.env.WHEELCHAIR_PROC_ROOT || '/proc' } = {}) {
  let names
  try {
    names = readdirSync(procRoot)
  } catch {
    return []
  }
  const table = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    table.push({ pid, argv: cmdlineOf(procRoot, pid), ppid: ppidOf(procRoot, pid) })
  }
  return table.sort((left, right) => left.pid - right.pid)
}

/**
 * The pid chain above `pid`, nearest parent first.
 *
 * Always the real `/proc`: this describes the orchestrator itself, not the deployment it is inspecting.
 */
function ancestorPids(pid, { procRoot = '/proc' } = {}) {
  const ancestors = []
  const seen = new Set([Number(pid)])
  let current = Number(pid)
  while (Number.isInteger(current) && current > 1) {
    const parent = ppidOf(procRoot, current)
    if (!Number.isInteger(parent) || parent <= 1 || seen.has(parent)) break
    ancestors.push(parent)
    seen.add(parent)
    current = parent
  }
  return ancestors
}

/**
 * The pids the orchestrator may signal: the chain plus the session's fd holders, minus itself, its
 * ancestors and the service.
 *
 * Safety is a set subtraction, not a filter on process names: the chain is what carries the `--patch`, the
 * holders are what the kernel names through `/proc/<pid>/fd`, and the service is never ours to stop.
 */
function killTargets({ chain = [], holders = [], selfPid, ancestors = [], servicePids = [] } = {}) {
  const excluded = new Set([
    Number(selfPid),
    ...ancestors.map(Number),
    ...servicePids.map(Number),
  ])
  const seen = new Set()
  const targets = []
  for (const value of [...chain, ...holders]) {
    const pid = Number(value)
    if (!Number.isInteger(pid) || pid <= 0 || excluded.has(pid) || seen.has(pid)) continue
    seen.add(pid)
    targets.push(pid)
  }
  return targets.sort((left, right) => left - right)
}

/**
 * Read the service's load from the management API.
 *
 * Three outcomes, and the guard treats the middle one as dangerous:
 *   - unreachable (`reachable:false`): a network error, a timeout, a reset or a truncated body. Nothing
 *     answers, so nothing can be working; the guard counts this as idle, as the spec requires;
 *   - answered but unreadable (`reachable:true, readable:false`): HTTP >=400, a body that is not JSON, or a
 *     JSON body without a `load` object. The service is alive and may be running work whose size we cannot
 *     see, so `preflight` refuses unless `--force`;
 *   - readable (`reachable:true, readable:true`): the counts are authoritative.
 *
 * The promise always settles: the response error/aborted events and an overall deadline cover a socket that
 * dies mid-body, and the deadline timer is cleared and unref'd so it cannot keep the process alive.
 */
function readLoad({ url = DEFAULT_URL, timeoutMs = 3000 } = {}) {
  return new Promise(done => {
    let settled = false
    let deadline
    const finish = value => {
      if (settled) return
      settled = true
      if (deadline !== undefined) clearTimeout(deadline)
      done(value)
    }
    const unreachable = reason =>
      finish({ reachable: false, readable: false, running: 0, queued: 0, reason })
    const unreadable = reason =>
      finish({ reachable: true, readable: false, running: 0, queued: 0, reason })

    let req
    try {
      req = request(
        `${String(url).replace(/\/+$/, '')}${STATE_PATH}`,
        { method: 'GET', headers: { 'x-orchestrator-request': '1' }, timeout: timeoutMs },
        response => {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', chunk => {
            body += chunk
          })
          // A reset or a truncated body never reaches 'end'; without these listeners the promise would hang.
          response.on('error', error => {
            unreachable(`reading the response from ${url} failed: ${error.message}`)
          })
          response.on('aborted', () => {
            unreachable(`the response from ${url} was aborted before it finished`)
          })
          response.on('end', () => {
            if (settled) return
            const status = response.statusCode
            if (status !== undefined && status >= 400) {
              unreadable(`the service answered HTTP ${status} at ${url}, so its load could not be read`)
              return
            }
            let value
            try {
              value = JSON.parse(body)
            } catch {
              unreadable(`the service answered at ${url} but did not return JSON, so its load could not be read`)
              return
            }
            if (value === null || typeof value !== 'object' || value.load === null || typeof value.load !== 'object') {
              unreadable(`the service answered at ${url} but the response has no load object`)
              return
            }
            const load = value.load
            finish({
              reachable: true,
              readable: true,
              running: Number.isFinite(Number(load.running)) ? Number(load.running) : 0,
              queued: Number.isFinite(Number(load.queued)) ? Number(load.queued) : 0,
              maxWorkers: Number.isFinite(Number(load.maxWorkers)) ? Number(load.maxWorkers) : undefined,
            })
          })
        },
      )
    } catch (error) {
      unreachable(`probing ${url} failed: ${error.message}`)
      return
    }
    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
    })
    req.on('error', error => {
      const reason = error.code === 'ECONNREFUSED'
        ? `nothing is listening on ${url}`
        : error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN'
          ? `the host in ${url} cannot be resolved`
          : error.message === 'timeout'
            ? `${url} did not answer within ${timeoutMs}ms`
            : `probing ${url} failed: ${error.message}`
      unreachable(reason)
    })
    req.end()

    // `timeout` only covers socket inactivity; a server that trickles bytes forever needs a wall-clock cap.
    const slack = 500
    deadline = setTimeout(() => {
      unreachable(`${url} did not finish answering within ${timeoutMs + slack}ms`)
      try {
        req.destroy(new Error('deadline'))
      } catch {
        // The promise is already settled; the destroyed request has nowhere left to report.
      }
    }, timeoutMs + slack)
    deadline.unref?.()
  })
}

/** Whether `dir` holds the cold-install script. */
function hasInstall(dir) {
  return typeof dir === 'string' && dir !== '' && existsSync(join(dir, 'install.sh'))
}

/**
 * Resolve the checkout that owns `install.sh`.
 *
 * An installed CLI lives in `<preset>/cli.js` and cannot see the checkout that installed it, so
 * `render-preset.mjs` records `checkout` in the generated package.json. An explicit
 * `WHEELCHAIR_AGENT_CHECKOUT` (test seam / manual override) wins.
 */
function resolveCheckout({ env = process.env, root, presetDir, cwd = process.cwd(), installed } = {}) {
  const fromEnv = String(env.WHEELCHAIR_AGENT_CHECKOUT ?? '').trim()
  if (hasInstall(fromEnv)) return resolve(fromEnv)
  if (installed !== true && hasInstall(root)) {
    // In a checkout `root` is the repository; installed is undefined for direct callers/tests.
    if (installed === false || existsSync(join(root, 'bin', 'wheelchair-agent.mjs'))) return resolve(root)
  }
  if (presetDir) {
    try {
      const manifest = JSON.parse(readFileSync(join(presetDir, 'package.json'), 'utf8'))
      if (typeof manifest.checkout === 'string' && manifest.checkout !== '') {
        const candidate = resolve(presetDir, manifest.checkout)
        if (hasInstall(candidate)) return candidate
      }
    } catch {
      // No installed package.json; try the remaining candidates.
    }
  }
  let directory = resolve(cwd)
  for (;;) {
    if (hasInstall(directory) && existsSync(join(directory, 'bin', 'wheelchair-agent.mjs'))) {
      return directory
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  const projectsRoot = String(env.SPV_PROJECTS_ROOT ?? '').trim() || join(homedir(), 'bioagentforge')
  const fallback = join(projectsRoot, 'tools', 'wheelchair-agent')
  return hasInstall(fallback) ? fallback : undefined
}

/** One-line description of the load, used by both the refusal and the `--force` note. */
function describeLoad(running, queued) {
  const parts = []
  if (running > 0) parts.push(`${running} worker${running === 1 ? '' : 's'} running`)
  if (queued > 0) parts.push(`${queued} ticket${queued === 1 ? '' : 's'} queued`)
  return parts.join(' and ')
}

/** The pid of a plan chain entry, whether the caller passed numbers or `{ pid }` objects. */
function pidOf(entry) {
  if (typeof entry === 'number') return entry
  if (typeof entry === 'string' && /^\d+$/.test(entry)) return Number(entry)
  return Number(entry?.pid)
}

/**
 * The dsh profiles an SPV TUI chain can name: `wca-spv-tui` from the launcher's direct `dsh` boot, and
 * `dsh-tui` from the pre-install fallback and from older sessions that started before the fix.
 */
const SPV_TUI_PROFILES = new Set(['wca-spv-tui', 'dsh-tui'])

/** The pid whose argv selects one of {@link SPV_TUI_PROFILES}, preferring that one for the TUI's cwd. */
function tuiCwd({ chain, procRoot, fallback }) {
  const candidates = []
  for (const pid of chain) {
    const argv = cmdlineOf(procRoot, pid)
    const hasProfile = argv.some((word, index) =>
      word === '--profile'
        ? SPV_TUI_PROFILES.has(argv[index + 1])
        : word.startsWith('--profile=') && SPV_TUI_PROFILES.has(word.slice('--profile='.length)))
    candidates.push({ pid, hasProfile })
  }
  candidates.sort((left, right) => Number(right.hasProfile) - Number(left.hasProfile))
  for (const candidate of candidates) {
    try {
      return readlinkSync(join(procRoot, String(candidate.pid), 'cwd'))
    } catch {
      // Fall through to the next candidate or the caller's cwd.
    }
  }
  return fallback
}

/** The `wheelchair-agent` argv the orchestrator drives; `WHEELCHAIR_AGENT_BIN` is a test seam. */
function agentArgv(context, env) {
  const override = String(env.WHEELCHAIR_AGENT_BIN ?? '').trim()
  if (override) return [override]
  if (which('wheelchair-agent', env) !== undefined) return ['wheelchair-agent']
  if (context.cliPath) return [process.execPath, context.cliPath]
  return ['wheelchair-agent']
}

/** A failed preflight: the lines to print, and the exit code. */
function preflightFailure(lines, extra = {}) {
  return { ok: false, code: 1, lines, ...extra }
}

/**
 * Read-only inspection shared by dry-run, detach and the two executing modes.
 *
 * It performs the guard, finds the chain and service through `/proc`, resolves the checkout and tmux, and
 * computes the kill set. It never writes a file, spawns a command or signals a process.
 */
async function preflight(context, options, { detached = false } = {}) {
  const env = context.env ?? process.env
  // `armDetached` hands the armed chain and patch to the `--run` child through the environment. Those
  // overrides are meaningful only in that child: honoring them in a dry run, a foreground run or the
  // arming preflight would let a stale leaked environment bypass the real `/proc` scan.
  const armed = options.run === true
  const presetPatch = (armed ? String(env.WHEELCHAIR_RESTART_PRESET_PATCH ?? '').trim() : '') ||
    context.presetPatch
  const serviceUrl = resolveServiceUrl({ env })
  const profile = resolveProfile({ env })
  const lines = []

  const load = await readLoad({ url: serviceUrl })
  const running = load.reachable ? load.running : 0
  const queued = load.reachable ? load.queued : 0
  const what = describeLoad(running, queued)

  if (!load.reachable) {
    lines.push(
      `note: the superagent service is unreachable at ${serviceUrl} (${load.reason ?? 'no answer'}), ` +
        'so nothing can be running.',
    )
  }
  // An answered-but-unreadable response is not idle: the service is alive and may be running work we cannot
  // see, so this is a refusal unless the operator explicitly takes the unknown amount of work on.
  if (load.reachable && load.readable === false) {
    if (!options.force) {
      lines.push(
        `FAIL: refusing to restart: the superagent service answered at ${serviceUrl} but its load could not ` +
          `be read (${load.reason ?? 'unknown response'}), so it may be running work.`,
      )
      lines.push(
        'fix: pass --force to restart anyway; that interrupts an unknown amount of work, and the running ' +
          'worker Sessions and queued tickets will be stopped without being counted.',
      )
      return preflightFailure(lines, { serviceUrl, load })
    }
    lines.push(
      `note: --force: the service answered at ${serviceUrl} but its load could not be read ` +
        `(${load.reason ?? 'unknown response'}); the amount of running work is unknown, proceeding.`,
    )
  }
  if (!options.force && (running > 0 || queued > 0)) {
    lines.push(`FAIL: refusing to restart: the superagent service reports ${what}.`)
    lines.push(
      'fix: pass --force to interrupt them (the running worker Sessions and the queued tickets), ' +
        'or wait until the work finishes.',
    )
    return preflightFailure(lines, { serviceUrl, load })
  }
  if (options.force && (running > 0 || queued > 0)) {
    lines.push(`note: --force: interrupting ${what} now.`)
  }

  const procRoot = String(env.WHEELCHAIR_PROC_ROOT ?? '').trim() || '/proc'
  const table = readProcTable({ procRoot })
  const chainOverride = armed ? String(env.WHEELCHAIR_RESTART_CHAIN ?? '').trim() : ''
  const chainOverridePids = chainOverride
    ? [...new Set(chainOverride.split(/\s+/).map(Number).filter(pid => Number.isInteger(pid) && pid > 0))]
    : undefined
  // The armed child accepts a non-patch pid as a holder only for the session its *marker* names. The
  // environment is a transport detail an outer shell can forge or leak; if it is present it must agree with
  // the marker, otherwise holder acceptance is disabled and only the `--patch` check can vouch for a pid.
  const envSessionDir = armed ? String(env.WHEELCHAIR_RESTART_SESSION_DIR ?? '').trim() : ''
  let armedSessionDir = ''
  if (armed) {
    const marker = readArmed(context.stateDir || resolveStateDir({ env }))
    const markerSessionDir = typeof marker?.sessionDir === 'string' ? marker.sessionDir.trim() : ''
    if (markerSessionDir !== '' && (envSessionDir === '' || envSessionDir === markerSessionDir)) {
      armedSessionDir = markerSessionDir
    }
  }
  if (chainOverridePids !== undefined) {
    // Pid reuse or a stale environment must not turn into signalling an unrelated process: the armed chain
    // is only trustworthy if every pid still carries the same `--patch` right now, or is a current fd
    // holder of the session the marker armed for (a holder need not carry the patch).
    for (const pid of chainOverridePids) {
      const argv = cmdlineOf(procRoot, pid)
      const holdsSession = armedSessionDir !== '' &&
        sessionHolders({ sessionDir: armedSessionDir, procRoot }).some(holder => holder.pid === pid)
      if (!presetPatchUsed(argv, presetPatch) && !holdsSession) {
        lines.push(
          `FAIL: the armed SPV chain is stale or changed (pid ${pid} no longer carries ` +
            `--patch ${presetPatch ?? '(no preset patch)'}); nothing was stopped`,
        )
        lines.push(
          'fix: rerun /restart-wheelchair-agent from the live SPV session, which re-arms the chain; ' +
            'nothing was stopped.',
        )
        return preflightFailure(lines, { serviceUrl, load, presetPatch })
      }
    }
  }
  const chain = chainOverridePids ??
    table.filter(entry => presetPatchUsed(entry.argv, presetPatch)).map(entry => entry.pid)
  chain.sort((left, right) => left - right)
  const servicePids = table.filter(entry => servesProfile(entry.argv, profile)).map(entry => entry.pid)

  // The session whose lease the relaunch needs. The invoking Session is authoritative when the command
  // handler could pass it; `~/.dsh-tui/resume.txt` is dsh-tui's global last-opened pointer, so it is only a
  // fallback, and every fallback says why it was used.
  const requested = typeof options.session === 'string' ? options.session.trim() : ''
  const sessionCwd = context.cwd ?? process.cwd()
  let resume
  let session
  if (requested !== '') {
    session = resolveSession({ env, cwd: sessionCwd, id: requested })
    if (session !== undefined) {
      resume = { ok: true, id: session.id, source: 'session' }
    } else {
      resume = resolveResume()
      lines.push(
        `note: the invoking session ${requested} has no directory under ${sessionsRoot({ env })}; using ` +
          `${resume.ok ? `~/.dsh-tui/resume.txt (${resume.id})` : `the fallback (${resumeDetail(resume)})`} instead`,
      )
      session = resume.ok ? resolveSession({ env, cwd: sessionCwd, id: resume.id }) : undefined
    }
  } else {
    resume = resolveResume()
    lines.push(
      `note: no invoking session id was passed to restart-all; using ` +
        `${resume.ok ? `~/.dsh-tui/resume.txt (${resume.id})` : `the fallback (${resumeDetail(resume)})`} instead`,
    )
    session = resume.ok ? resolveSession({ env, cwd: sessionCwd, id: resume.id }) : undefined
  }
  if (resume.ok && session === undefined) {
    lines.push(
      `note: the session ${resume.id} named by ~/.dsh-tui/resume.txt has no directory under ` +
        `${sessionsRoot({ env })}; its lease holders cannot be identified before the relaunch.`,
    )
  }
  const holders = session === undefined
    ? []
    : sessionHolders({ sessionDir: session.dir, procRoot })
  // A holder is only ours when it is in the chain being restarted. A holder from another terminal is never
  // signalled: it may release the lease itself, and on timeout the relaunch starts a new session.
  const chainPids = chain
  const ours = holders.filter(holder => holderInRestartChain({ pid: holder.pid, chain: chainPids, procRoot }))
  const foreign = holders.filter(holder => !holderInRestartChain({ pid: holder.pid, chain: chainPids, procRoot }))
  if (ours.length > 0) {
    lines.push(
      `note: pid ${ours.map(holder => holder.pid).join(' ')} ` +
        `${ours.length === 1 ? 'holds' : 'hold'} the session ${session.id} lease; ` +
        `${ours.length === 1 ? 'it is' : 'they are'} added to the kill set`,
    )
  }
  if (foreign.length > 0) {
    lines.push(
      `note: pid ${foreign.map(holder => holder.pid).join(' ')} ` +
        `${foreign.length === 1 ? 'holds' : 'hold'} the session ${session.id} lease but ` +
        `${foreign.length === 1 ? 'is' : 'are'} not part of this restart chain (another terminal); ` +
        'not preempted',
    )
  }

  if (chain.length === 0) {
    lines.push(
      `FAIL: cannot identify the live SPV session: no process carries --patch ${presetPatch ?? '(no preset patch)'}.`,
    )
    lines.push(
      'fix: start the SPV session with "wheelchair-agent spv", then rerun; nothing was stopped. Do not pass ' +
        '--patch to that command: it would put the supervising CLI itself in the kill chain.',
    )
    return preflightFailure(lines, { serviceUrl, load, presetPatch })
  }

  let checkout
  if (!options.noInstall) {
    checkout = resolveCheckout({
      env,
      root: context.root,
      presetDir: context.presetDir,
      cwd: context.cwd,
      installed: context.installed,
    })
    if (checkout === undefined) {
      lines.push('FAIL: cannot find the wheelchair-agent checkout that holds install.sh.')
      lines.push(
        'fix: set WHEELCHAIR_AGENT_CHECKOUT to the checkout, or rerun with --no-install if the preset is ' +
          'already installed; nothing was stopped.',
      )
      return preflightFailure(lines, { serviceUrl, load, presetPatch })
    }
  }

  // tmux is only the fallback: the terminal that launched `wheelchair-agent spv` needs none. A missing tmux
  // is therefore a note, and only step 5 fails if no terminal claims and there is no way to launch the TUI.
  const tmuxAvailable = which('tmux', env) !== undefined
  if (!tmuxAvailable) {
    lines.push(
      'note: tmux is not on PATH; the terminal that launched "wheelchair-agent spv" can still bring the TUI ' +
        'back in place, but the fallback for a closed terminal is unavailable.',
    )
  }

  const ancestors = detached ? [] : ancestorPids(process.pid)
  if (!detached && chain.some(pid => pid === process.pid || ancestors.includes(pid))) {
    lines.push('FAIL: the orchestrator is still a descendant of the SPV session it must replace; nothing was stopped')
    lines.push(
      'fix: use --detach (or /restart-wheelchair-agent), which reparents the orchestrator before it stops the ' +
        'session it was started from.',
    )
    return preflightFailure(lines, { serviceUrl, load, presetPatch, checkout, chain, servicePids })
  }

  const targets = killTargets({
    chain,
    holders: ours.map(holder => holder.pid),
    selfPid: process.pid,
    ancestors,
    servicePids,
  })
  if (targets.length === 0) {
    lines.push(
      'FAIL: cannot identify an SPV process to stop (the matching pids are this process, its ancestors or ' +
        'the service); nothing was stopped',
    )
    lines.push('fix: rerun from outside the SPV session with --detach, or start the session with "wheelchair-agent spv".')
    return preflightFailure(lines, { serviceUrl, load, presetPatch, checkout, chain, servicePids })
  }

  const cwd = tuiCwd({
    chain,
    procRoot,
    fallback: context.cwd ?? process.cwd(),
  })
  const agent = agentArgv(context, env)
  // The tmux server has its own PATH (it may have been started from another shell), so the TUI launch uses
  // an absolute node + CLI argv. Prefer the *installed preset* CLI: a checkout CLI's `spv` command runs the
  // checkout's unrendered preset/spv-launcher.sh (@SPV_HOME@ placeholder), which cannot start the TUI. The
  // chain was identified through `<presetDir>/preset-default.patch.yml`, and after the cold install that
  // directory holds the newly installed cli.js. Fall back to the invoking CLI only when it is absent.
  const presetCli = typeof context.presetDir === 'string' && context.presetDir !== ''
    ? join(context.presetDir, 'cli.js')
    : undefined
  const launchCli = presetCli !== undefined && existsSync(presetCli)
    ? presetCli
    : typeof context.cliPath === 'string' && existsSync(context.cliPath)
      ? context.cliPath
      : undefined
  const launch = launchCli === undefined ? [...agent, 'spv'] : [process.execPath, launchCli, 'spv']
  return {
    ok: true,
    code: 0,
    lines,
    presetPatch,
    profile,
    serviceUrl,
    servicePids,
    chain,
    targets,
    holders,
    ours,
    foreign,
    session,
    sessionId: session?.id,
    sessionDir: session?.dir,
    leaseMs: envMs(env, 'WHEELCHAIR_RESTART_LEASE_MS', DEFAULT_LEASE_MS),
    procRoot,
    resume,
    load,
    checkout,
    cwd,
    agent,
    launch,
    tmux: tmuxAvailable,
    termMs: envMs(env, 'WHEELCHAIR_RESTART_TERM_MS', DEFAULT_TERM_MS),
    killMs: envMs(env, 'WHEELCHAIR_RESTART_KILL_MS', DEFAULT_KILL_MS),
  }
}

/** The object `planLines` formats, built from one successful preflight. */
function planService(pre) {
  return {
    url: pre.serviceUrl,
    pids: pre.servicePids,
    reachable: pre.load.reachable,
    readable: pre.load.readable,
    running: pre.load.running,
    queued: pre.load.queued,
    maxWorkers: pre.load.maxWorkers,
    cwd: pre.cwd,
    agent: pre.agent,
    launch: pre.launch,
    termMs: pre.termMs,
    killMs: pre.killMs,
    sessionId: pre.sessionId,
    sessionDir: pre.sessionDir,
    holders: pre.holders,
    leaseMs: pre.leaseMs,
  }
}

/**
 * The five steps of one restart, in order: stop the service, stop the chain, install, start the service,
 * relaunch the terminal. Pure and numeric on purpose: the plan is data the golden serializes, not copy.
 */
function stepPlan(pre, { all = false, noInstall = false } = {}) {
  return [
    { n: 1, action: all ? 101 : 100, target: pre.serviceUrl, reason: 1 },
    { n: 2, action: 200, target: pre.targets, reason: 2 },
    { n: 3, action: noInstall ? 301 : 300, target: pre.checkout, reason: 3 },
    { n: 4, action: all ? 401 : 400, target: pre.serviceUrl, reason: 4 },
    { n: 5, action: pre.tmux ? 501 : 500, target: pre.launch, reason: 5 },
  ]
}

export { LOG_NAME, TMUX_SESSION, DEFAULT_URL, resolveRestartLog, resolveStateDir, resolveServiceUrl, resolveProfile, presetPatchUsed, servesProfile, readProcTable, ancestorPids, killTargets, readLoad, resolveCheckout, stepPlan, DEFAULT_TERM_MS, DEFAULT_KILL_MS, DEFAULT_PARENT_MS, DEFAULT_CLAIM_MS, sleep, pidAlive, realPath, envMs, pidOf, planService, preflight, PARENT_POLL_MS, POLL_MS, describeLoad }
