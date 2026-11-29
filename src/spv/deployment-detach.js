/**
 * Moving one deployment instance out of the caller's session process tree, and remembering that choice.
 *
 * A deployment instance started by `wheelchair-agent service start` runs in the tmux pane of the shell
 * that asked for it, so it inherits that shell's systemd scope. On a host whose user manager ties the
 * scope to the terminal session (logind, WSL, `dsh-terminal-<pid>.scope`), closing or restarting the
 * SPV session takes every instance down with it — including the tmux server, and with no log line.
 *
 * The escape is a transient user unit: `systemd-run --user --unit=…` puts the manager and the tmux server
 * it forks into a unit cgroup that belongs to the user manager, not to the calling terminal. Two
 * properties make that stick:
 *   - `RemainAfterExit=yes` keeps the unit active after the manager exits (the manager exits once the
 *     instance answers), so the cgroup is not torn down under the tmux server;
 *   - `KillMode=none` keeps systemd from signalling the tmux server and the dsh process when the unit is
 *     stopped or restarted.
 *
 * The tmux server matters as much as the unit: a pane forked by an ALREADY RUNNING tmux server inherits
 * that server's cgroup, no matter which unit the client runs in. A detached launch therefore gives the
 * instance its own socket (`tmux -L wca-<slug>`), so the server itself is created inside the unit.
 *
 * The choice is stored in `<data root>/detach.json` instead of being unconditional: `service start`
 * keeps its old (attached) launch unless the operator ran `service detach`, and a host where
 * `systemd-run --user` does not work never changes its launch path because of this module.
 *
 * This module has no `process.exit` and no side channel: the caller passes the runner
 * (`startInstance(entry, { run })`), and only the CLI layer hands it a real one. Tests use a recorder.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { deploymentSlug } from '../shared/deployments.js'
import { dataPaths } from '../shared/home.js'
import { SERVICE_MANAGER, deploymentServiceArgs } from './service-instance.js'

/** The record file name inside the data root. */
export const DETACH_RECORD = 'detach.json'
const RECORD_VERSION = 1
/** A probe that has not answered in this many milliseconds is a "no" (never hang a start on it). */
export const PROBE_TIMEOUT_MS = 5000
const UNIT_STOP_TIMEOUT_MS = 30_000
/** A unit launch that has not returned in this long is reported as failed; the unit itself may survive. */
const LAUNCH_TIMEOUT_MS = 180_000
/** The environment names the manager re-exports to the dsh process; a unit does not inherit ours. */
const UNIT_ENV = ['PATH', 'HOME', 'DSH_HOME', 'WHEELCHAIR_AGENT_HOME', 'SPV_PROJECTS_ROOT']

/** The transient unit that owns one deployment's instance. Stable, so a restart reuses and re-arms it. */
export function detachUnit(entry) {
  return `wca-detach-${deploymentSlug(entry.project)}`
}

/** The private tmux socket a detached instance uses; the default socket's server keeps its old cgroup. */
export function detachTmuxSocket(entry) {
  return `wca-${deploymentSlug(entry.project)}`
}

/** `<data root>/detach.json`. */
function detachRecordPath({ env = process.env, home, stateDir } = {}) {
  return join(dataPaths({ env, home, stateDir }).root, DETACH_RECORD)
}

/** The whole record; a missing or unreadable file means "nothing was ever detached here". */
function readDetachRecord({ env = process.env, home, stateDir } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(detachRecordPath({ env, home, stateDir }), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.instances !== null && typeof parsed.instances === 'object') {
      return { version: RECORD_VERSION, instances: { ...parsed.instances } }
    }
  } catch {
    // No record (or a corrupted one): the attached launch stays the default.
  }
  return { version: RECORD_VERSION, instances: {} }
}

/** One deployment's record entry, or null when it was never detached. */
function detachedEntry(entry, options = {}) {
  return readDetachRecord(options).instances[deploymentSlug(entry.project)] ?? null
}

/**
 * Remember that this deployment is launched detached. Written before the start so a start that fails
 * half-way does not silently fall back to the attached launch on the next run.
 */
function recordDetached(entry, { env = process.env, home, stateDir, at = new Date().toISOString() } = {}) {
  const record = readDetachRecord({ env, home, stateDir })
  record.instances[deploymentSlug(entry.project)] = {
    project: entry.project,
    unit: detachUnit(entry),
    socket: detachTmuxSocket(entry),
    since: at,
  }
  const file = detachRecordPath({ env, home, stateDir })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
  return record.instances[deploymentSlug(entry.project)]
}

/** Forget the detached launch for one deployment (used by `service detach --off`). */
function forgetDetached(entry, { env = process.env, home, stateDir } = {}) {
  const record = readDetachRecord({ env, home, stateDir })
  const slug = deploymentSlug(entry.project)
  const existed = record.instances[slug] !== undefined
  delete record.instances[slug]
  const file = detachRecordPath({ env, home, stateDir })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
  return existed
}

/** The bounded "does a transient user unit work on this host" probe: a direct binary, no shell. */
function probeArgs() {
  return ['systemd-run', '--user', '--collect', '--quiet', '--pipe', '--', '/bin/true']
}

/** `systemctl --user is-active` for the unit; exit 0 means this deployment already runs detached. */
function unitActiveArgs(entry) {
  return ['systemctl', '--user', 'is-active', '--quiet', detachUnit(entry)]
}

/** Stop the previous transient unit before re-using its name (`RemainAfterExit` keeps it loaded). */
function stopUnitArgs(entry) {
  return ['systemctl', '--user', 'stop', detachUnit(entry)]
}

/**
 * The argv that starts one instance under its unit.
 *
 * `--pipe` forwards the manager's output and its exit code, so the caller still sees `OK: running`; the
 * launch must be a direct binary (the manager is python3), because a unit running `sh -c` on this host
 * does not reach its payload. The unit's environment is explicit: the user manager does not inherit the
 * shell that asked for the start.
 */
function detachLaunchArgs(entry, { env = process.env, python = 'python3' } = {}) {
  const argv = [
    'systemd-run',
    '--user',
    `--unit=${detachUnit(entry)}`,
    '--collect',
    '--quiet',
    '--pipe',
    '--property=RemainAfterExit=yes',
    '--property=KillMode=none',
  ]
  for (const name of UNIT_ENV) {
    const value = env[name]
    if (value !== undefined && value !== '') argv.push(`--setenv=${name}=${value}`)
  }
  argv.push(
    '--',
    python,
    SERVICE_MANAGER,
    ...deploymentServiceArgs(entry, ['start', '--tmux-socket', detachTmuxSocket(entry)], { env }),
  )
  return argv
}

/** The attached launch, byte-for-byte what `service start` used before detaching existed. */
function attachedStartArgs(entry, { env = process.env, python = 'python3' } = {}) {
  return [python, SERVICE_MANAGER, ...deploymentServiceArgs(entry, ['start'], { env })]
}

/**
 * The record behind the preference: `<data root>/detach.json`. Grouped into one export so the budget guard
 * sees this module's public surface as what it is — one door in, one door out — instead of ten helpers.
 */
export const detachRecord = {
  path: detachRecordPath,
  read: readDetachRecord,
  entry: detachedEntry,
  remember: recordDetached,
  forget: forgetDetached,
}

/** Whether `run` exited 0; the runner returns a node `spawnSync`-shaped result. */
function succeeded(result) {
  return result !== null && typeof result === 'object' && result.status === 0
}

/** Every argv this module launches or checks, in one place (tests pin these shapes). */
export const detachArgv = {
  probe: probeArgs,
  active: unitActiveArgs,
  stop: stopUnitArgs,
  launch: detachLaunchArgs,
  attached: attachedStartArgs,
}

/** Whether a transient user unit works here; bounded, because a hung probe must never hang a start. */
export function canDetach(run) {
  return succeeded(run(probeArgs(), { timeout: PROBE_TIMEOUT_MS, stdio: 'ignore' }))
}

/**
 * Start one deployment instance, optionally under its transient unit.
 *
 * The only injection point: `run(argv, { timeout, stdio })` must be supplied by the caller. In detached
 * mode a failed probe or a failed unit launch returns `mode: 'tmux'` with a note instead of throwing, so
 * the caller can fall back to the attached launch (degradation is a line of text, not a new failure).
 */
export function startInstance(
  entry,
  { run, env = process.env, detached = false, python = 'python3', probe = true } = {},
) {
  if (typeof run !== 'function') throw new Error('startInstance needs a run(argv) function')
  if (detached !== true) {
    return { mode: 'tmux', argv: attachedStartArgs(entry, { env, python }), status: null, note: null }
  }
  if (probe === true && !canDetach(run)) {
    return {
      mode: 'tmux',
      argv: attachedStartArgs(entry, { env, python }),
      status: null,
      note:
        'systemd-run --user is not usable on this host, so the instance stays in this session\'s ' +
        'process tree',
    }
  }
  // RemainAfterExit keeps the previous unit active, and systemd refuses a second --unit with the same
  // name; stopping it leaves the tmux server alone (KillMode=none).
  run(stopUnitArgs(entry), { timeout: UNIT_STOP_TIMEOUT_MS, stdio: 'ignore' })
  const argv = detachLaunchArgs(entry, { env, python })
  const result = run(argv, { stdio: 'inherit', timeout: LAUNCH_TIMEOUT_MS })
  return { mode: 'unit', argv, status: typeof result?.status === 'number' ? result.status : 1, note: null }
}

/** Whether this deployment's unit is active: the idempotence check `service detach` uses. */
export function unitIsActive(entry, run) {
  return succeeded(run(unitActiveArgs(entry), { timeout: PROBE_TIMEOUT_MS, stdio: 'ignore' }))
}
