/**
 * The SUBSPV host: one dsh process (and one long-lived session) per subspv project.
 *
 * It is not a deployment and never enters `deployments.json`: the SPV side starts it on demand when a
 * task for that project is dispatched. Batch 3a only does "can start, stop, report status"; the queue
 * consumer that wakes the session is batch 3b, which calls the `prompt` entry `subspv-watch` exposes
 * inside the host process.
 *
 * Everything here mirrors `src/spv/spv-host.js` and `src/spv/panel-instance.js`, so there is one
 * process-management path (`commands/superagent-service.py`), one token printer and one status
 * contract. The differences are the ones the subspace needs:
 *
 *   - the profile is `wca-subspv` and there is one session per project, not one global session;
 *   - the identity is the project, so the tmux session, overlay, log and state dir all carry its slug;
 *   - the overlay is rendered per project (it carries the project path and the state dir the plugin
 *     reads) instead of installed once next to the profiles;
 *   - there is no settings-driven port: each project gets its own port in a reserved block, chosen by
 *     probing, because two hosts on one port is the normal case here.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { dataPaths, resolveLegacyStateDir } from '../shared/home.js'
import { deploymentSlug, listDeployments } from '../shared/deployments.js'

/** The profile that bundles `dsh-web-app` (session controller) plus `wheelchair-agent/subspv-watch`. */
export const SUBSPV_PROFILE_ID = 'wca-subspv'
/** tmux session prefix; the full name is `wca-subspv-<slug>`. */
export const SUBSPV_SESSION_PREFIX = 'wca-subspv'
/**
 * Names of the three values the per-project overlay reads from the host environment.
 *
 * `stateDir` is the deployment's SPV state dir (`entry.stateDir`), i.e. the PARENT of the
 * `<stateDir>/subspv` ledger/queue: the overlay's consumer/tools join `subspv` onto it and
 * `subspv-watch` appends `subspv`; dispatch writes the queue from the same entry. Do not pass
 * `subspvPaths().subspvRoot` (the ledger root) here, or every reader appends a second `subspv`.
 */
export const SUBSPV_ENV = Object.freeze({
  project: 'WHEELCHAIR_SUBSPV_PROJECT',
  stateDir: 'WHEELCHAIR_SUBSPV_STATE_DIR',
  port: 'WHEELCHAIR_SUBSPV_PORT',
  prompt: 'WHEELCHAIR_SUBSPV_SYS_PROMPT',
})

/** The appended prompt file for each project kind, exactly as `docs/sys_prompts/` names them. */
const SUBSPV_PROMPT_FILES = Object.freeze({
  'proj-dev': 'proj-dev-subspv-sys-prompts.md',
  'research-task': 'research-task-subspv-sys-prompts.md',
})

/**
 * Which appended prompt a subspv project gets. `INSTRUCTIONS/4_agent.md` splits subspv by project type:
 * `tools/<name>` is project development, `research/<name>` is research. There is deliberately no default:
 * an unknown project must fail at start, not run with the other role's prompt.
 */
export function subspvPromptKind(project) {
  const wanted = String(project ?? '').trim().replace(/\/+$/, '')
  if (wanted.startsWith('tools/')) return 'proj-dev'
  if (wanted.startsWith('research/')) return 'research-task'
  throw new Error(
    `cannot choose a subspv system prompt for ${JSON.stringify(project)}: expected a project under ` +
      'tools/ (project development) or research/ (research task)',
  )
}

/**
 * Absolute path of the prompt file this project's host appends, under the install directory.
 *
 * The CLI reads this before starting the host and exports it as `WHEELCHAIR_SUBSPV_SYS_PROMPT`; the
 * overlay row passes it to `wheelchair-agent/sys-prompt`. The filename choice is pure so it can be tested
 * without starting a host.
 */
export function subspvSysPromptFile(project, { presetDir } = {}) {
  const directory = String(presetDir ?? '').trim()
  if (directory === '') {
    throw new Error('subspvSysPromptFile needs the preset directory that holds sys-prompts/')
  }
  return join(directory, 'sys-prompts', SUBSPV_PROMPT_FILES[subspvPromptKind(project)])
}
/** Where the host listens; one loopback port per project. */
const SUBSPV_HOST = '127.0.0.1'
/** Ports handed out to subspv hosts; 3080-3082 belong to the panel, the SPV host and deployments. */
const SUBSPV_PORT_BASE = 3100
const SUBSPV_PORT_SPAN = 100

/** `tools/alpha` -> `wca-subspv-alpha`; `research/beta-one` -> `wca-subspv-beta-one`. */
export function subspvSessionName(project) {
  const slug = deploymentSlug(project)
  if (slug === '') throw new Error(`cannot derive a subspv host name from project ${JSON.stringify(project)}`)
  return `${SUBSPV_SESSION_PREFIX}-${slug}`
}

/**
 * Every path one subspv host owns. They all live under the data root, never under a deployment:
 * a subspv belongs to the SPV project, so its state survives a deployment being re-registered.
 *
 * `statePath` is the ledger batch 2 already writes (`<stateDir>/subspv/state.json`, the sibling of the
 * SPV queue's `spv/`); the host adds the `session` field to it so a restart resumes the same
 * conversation, and `dispatch_subspv` keeps writing its slots into the same file.
 */
export function subspvPaths(project, { env = process.env, home, stateDir, dshHome } = {}) {
  const slug = deploymentSlug(project)
  if (slug === '') throw new Error(`cannot derive subspv paths from project ${JSON.stringify(project)}`)
  const root = dataPaths({ env, home, stateDir }).root
  // The ledger directory is batch 2's: `<stateDir>/subspv`, one per SPV project, next to `spv/`. Its
  // parent is also where the deployment registry lives, which is how `resolveSubspvProject` finds the
  // project's deployment entry.
  const subspvRoot = join(resolveLegacyStateDir({ env, stateDir }), 'subspv')
  const dsh = String(dshHome ?? '').trim() || String(env.DSH_HOME ?? '').trim() || join(env.HOME || homedir(), '.dsh')
  return {
    root,
    subspvRoot,
    statePath: join(subspvRoot, 'state.json'),
    overlay: join(root, 'deployments', `subspv-${slug}.yml`),
    log: join(dsh, '.artifacts', `${subspvSessionName(project)}.log`),
    session: `${SUBSPV_SESSION_PREFIX}-${slug}`,
  }
}

/** The port this project tries first: stable in the project name, so a restart usually keeps its URL. */
function preferredPort(project) {
  const digest = createHash('sha256').update(`subspv:${deploymentSlug(project)}`).digest()
  return SUBSPV_PORT_BASE + (digest.readUInt32BE(0) % SUBSPV_PORT_SPAN)
}

/**
 * Pick a free port in the reserved block. `inUse(port)` is injected (the CLI passes a probe over `ss`);
 * the tests pass a set, so they never touch a real port.
 */
export function subspvPort(project, { inUse = () => false } = {}) {
  const start = preferredPort(project) - SUBSPV_PORT_BASE
  for (let offset = 0; offset < SUBSPV_PORT_SPAN; offset += 1) {
    const port = SUBSPV_PORT_BASE + ((start + offset) % SUBSPV_PORT_SPAN)
    if (!inUse(port)) return port
  }
  throw new Error(
    `no free port in [${SUBSPV_PORT_BASE}, ${SUBSPV_PORT_BASE + SUBSPV_PORT_SPAN - 1}] for subspv project ` +
      `${JSON.stringify(project)}; stop an unused subspv host and retry`,
  )
}

/**
 * The overlay text for one project. The profile rows carry everything static; this overlay adds only what
 * follows the running project: the port, the project checkout and the ledger directory the plugin reads.
 *
 * `port` is written literally once `subspv start` picked one: a configured port is a fact about this
 * project, not something to re-derive on every boot, and `subspv status` can then say "configured" instead
 * of "unconfigured" for the rest of the host's life (and after a restart). Without a chosen port the
 * `!!js` default stays, so a hand-rendered overlay still boots from `WHEELCHAIR_SUBSPV_PORT`.
 */
export function renderSubspvOverlay(project, { port } = {}) {
  const slug = deploymentSlug(project)
  const chosen = Number.isInteger(port) && port > 0 && port <= 65535
  const portLine = chosen
    ? `    port: ${port}`
    : `    port: !!js Number(process.env.${SUBSPV_ENV.port} ?? ${preferredPort(project)})`
  return `# Instance overlay for subspv project ${project}, generated by "wheelchair-agent subspv start".
#
# It carries only the values that follow the running project: the port, the project checkout the
# session is bound to, and the ledger dir (shared with "dispatch_subspv") the plugin records its id in.
- id: webserver
  config:
    host: 127.0.0.1
${portLine}
- id: subspv-watch
  config:
    project: !!js process.env.${SUBSPV_ENV.project}
    stateDir: !!js process.env.${SUBSPV_ENV.stateDir}
# ${project} (slug ${slug}) keeps its ledger and session in the SPV project's subspv dir (state.json).
`
}

/**
 * Write this project's overlay and return its path.
 *
 * `options.port` records a chosen port literally (see `renderSubspvOverlay`); omit it and the overlay keeps
 * the environment-driven default. Rewriting is deliberate: the overlay is regenerated on every start, so a
 * stale project path never survives a start.
 */
export function writeSubspvOverlay(project, options = {}) {
  const file = subspvPaths(project, options).overlay
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, renderSubspvOverlay(project, { port: options.port }), { mode: 0o644 })
  return file
}

/**
 * The registered deployment a subspv project names, or a one-line error.
 *
 * `dispatch_subspv` only accepts registered deployments, so a host started for an unregistered
 * project would serve a queue nobody writes to. Refuse it at start instead of at the first task.
 */
export function resolveSubspvProject(project, { env = process.env } = {}) {
  const wanted = String(project ?? '').trim()
  if (wanted === '') throw new Error('a subspv host needs a project, e.g. --project tools/<name>')
  const registry = listDeployments({ env })
  const entry = registry.deployments.find(item => item.project === wanted)
  if (entry === undefined) {
    throw new Error(
      `no registered deployment ${JSON.stringify(wanted)}: subspv hosts only serve deployments listed in ` +
        `${registry.file}. Registered: ${registry.deployments.map(item => item.project).join(', ') || '(none)'}`,
    )
  }
  return entry
}

/**
 * Arguments that select one subspv host in the shared service manager. Pure; the tests assert it.
 *
 * `--mode spv` is the closest instance mode the manager already knows: it prints `spv: port N running
 * PID`, requires the dsh page marker and stops with SIGINT — exactly the contract wanted here. The
 * instance identity is the `--patch` file, so two subspv hosts never collide in the manager's view.
 */
export function subspvServiceArgs({ action, overlay, port, stateDir, log, project }) {
  return [
    action,
    '--mode', 'spv',
    '--profile', SUBSPV_PROFILE_ID,
    '--patch', overlay,
    '--session', subspvSessionName(project),
    '--state-dir', stateDir,
    '--log', log,
    '--url', `http://${SUBSPV_HOST}:${port}/`,
    '--port', String(port),
  ]
}

/** The tokenised URL the host printed at startup, or null. */
function tokenUrlOf(log) {
  if (log === undefined || log === null) return null
  let text
  try {
    text = readFileSync(log, 'utf8')
  } catch {
    return null
  }
  const found = String(text).match(/https?:\/\/[^\s]*[?&]token=[A-Za-z0-9._-]+/g)
  return found === null || found.length === 0 ? null : found[found.length - 1]
}

/**
 * What `wheelchair-agent subspv status` prints, as data: port, pid, session id and the liveness answer.
 *
 * "ours" needs positive evidence, exactly like `spvHostState`: the startup token in this project's log,
 * and either no listener pid (the log is proof enough) or a listener whose command line names this
 * profile and this project's overlay. A foreign process on the port is `occupied`, never `running`.
 *
 * No configured port is `unconfigured`: the caller must not probe port 0, which an HTTP client treats
 * as port 80 and would report as somebody else's listener. Three port states, three answers:
 *
 *   - `unconfigured` — `configured: false`, no probe, no pid, no `fix:` line (nothing is wrong);
 *   - `free` — `configured: true`, `free: true`, nobody listens;
 *   - `occupied` — `configured: true`, `free: false`, `holder: { pid, cmdline }` so the operator can see
 *     what holds the port (`cmdline: null` when it cannot be read; never guessed).
 *
 * `running` is the configured-and-held-by-us state: same port, ours.
 */
export async function subspvHostState({
  project,
  paths,
  port,
  probe = () => null,
  listenerPid = () => null,
  cmdline = () => '',
  sessionId = null,
}) {
  // Port 0 means "not chosen yet", not a port to probe. Passing it to the HTTP probe is especially
  // wrong: Node's http client treats port 0 as port 80, so a machine with anything on :80 would make
  // an unconfigured host look occupied by a foreign listener. Report the missing choice as its own
  // state; `subspv start` picks a concrete port in the reserved block.
  const knownPort = Number.isInteger(port) && port > 0 && port <= 65535
  const base = {
    project,
    port: knownPort ? port : 0,
    configured: knownPort,
    path: paths?.statePath ?? null,
    sessionId,
    log: null,
  }
  if (!knownPort) return { ...base, state: 'unconfigured', free: false, holder: null }
  const pid = listenerPid(port)
  const log = tokenUrlOf(paths?.log)
  const status = await probe(port)
  base.log = log
  if (log === null && pid === null && status === null) return { ...base, state: 'free', free: true, holder: null }
  const words = Array.isArray(cmdline) ? cmdline : pid === null ? [] : cmdline(pid)
  const line = Array.isArray(words) ? words.join(' ') : String(words ?? '')
  if (log === null) {
    return { ...base, state: 'occupied', free: false, pid, holder: { pid, cmdline: line === '' ? null : line } }
  }
  if (pid !== null) {
    const owns =
      line.includes(`--profile ${SUBSPV_PROFILE_ID}`) || line.includes(`--profile=${SUBSPV_PROFILE_ID}`)
    const overlay = paths?.overlay === undefined ? '' : String(paths.overlay)
    const patch = overlay === '' ? true : line.includes(overlay)
    if (!owns || !patch) {
      return { ...base, state: 'occupied', free: false, pid, holder: { pid, cmdline: line === '' ? null : line } }
    }
  }
  return { ...base, state: 'running', free: false, pid, url: log, check: status }
}

/** Read the recorded session id; a missing or unreadable ledger simply has none. */
export function subspvSessionIdOf(paths, { readFile = readFileSync } = {}) {
  const file = paths?.statePath
  if (file === undefined || !existsSync(file)) return null
  try {
    const value = JSON.parse(readFile(file, 'utf8'))
    const id = String(value?.session?.id ?? '').trim()
    return id === '' ? null : id
  } catch {
    return null
  }
}
