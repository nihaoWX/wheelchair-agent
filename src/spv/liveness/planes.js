/**
 * The four liveness planes of one deployment.
 *
 *   1. service      — the deployment's process/socket on `entry.port` is there;
 *   2. session      — the SPV session still has activity evidence in `~/.dsh/.artifacts/*.log`;
 *   3. orchestrator — `health.probe()` says running AND the pid holding the port is alive;
 *   4. subspv       — the project's subspv host record + HTTP check, read through the same
 *                     `readHostRecord`/`spvLifecycle` rules `wheelchair-agent subspv status` prints.
 *
 * Every plane answers `running | stale | unknown` with a one-line reason and the facts behind it.
 * "unknown" is a real answer: a missing pid or an unreadable ledger is never guessed into "stale".
 * The planes are read-only; they never start, stop or probe anything that is not the deployment's
 * own port and log.
 */
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { readHeartbeat } from '../../shared/subspv/heartbeat.js'
import { readHostRecord, processAlive, processStartTime, subspvLifecycle } from '../../shared/subspv/lifecycle.js'
import { subspvRootOf } from '../../shared/subspv/state.js'
import { livenessOp } from '../../shared/queue.js'
import { probe } from '../health.js'
import { cmdlineOfProcess, portListenerPid, probePanelHttp } from '../panel-instance.js'
import { subspvHostState, subspvPaths } from '../subspv-host.js'

/** Defaults; every one can be overridden by env for an operator or a test. */
export const LIVENESS_DEFAULTS = Object.freeze({
  /** A `running` assignment older than this (no report/update) is stale. */
  staleMs: 30 * 60 * 1000,
  /** A session log untouched for this long is stale evidence. */
  sessionIdleMs: 24 * 60 * 60 * 1000,
})

/** Read the knobs once; a malformed number falls back to the default instead of throwing. */
export function livenessConfig({ env = process.env } = {}) {
  return {
    staleMs: positive(env.SPV_LIVENESS_STALE_MS, LIVENESS_DEFAULTS.staleMs),
    sessionIdleMs: positive(env.SPV_LIVENESS_SESSION_IDLE_MS, LIVENESS_DEFAULTS.sessionIdleMs),
    sessionLog: typeof env.SPV_LIVENESS_LOG === 'string' && env.SPV_LIVENESS_LOG.trim() !== ''
      ? env.SPV_LIVENESS_LOG.trim()
      : null,
  }
}

/**
 * The newest `*.log` under `<dshHome>/.artifacts`, preferring the requested name when it is the
 * newest. The deployment host names its log after the profile, so hard-coding one name would make
 * a healthy session look silent; "the newest artefact log" is the same evidence a human uses.
 */
export function resolveSessionLog({ dshHome, configured, readdir = readdirSync, stat = statSync } = {}) {
  if (configured !== null && configured !== undefined && configured !== '') return { path: configured, picked: 'configured' }
  const dir = join(dshHome ?? '', '.artifacts')
  let names
  try {
    names = readdir(dir).filter(name => name.endsWith('.log')).sort()
  } catch {
    return { path: join(dir, 'superagent.log'), picked: 'default-missing' }
  }
  if (names.length === 0) return { path: join(dir, 'superagent.log'), picked: 'default-empty' }
  let best = null
  for (const name of names) {
    const path = join(dir, name)
    try {
      const info = stat(path)
      if (best === null || info.mtimeMs > best.mtimeMs) best = { path, mtimeMs: info.mtimeMs, name }
    } catch {
      // A log that vanished mid-scan is simply not evidence.
    }
  }
  return best === null
    ? { path: join(dir, 'superagent.log'), picked: 'default-unreadable' }
    : { path: best.path, picked: best.name }
}

/** One plane's answer. */
function plane(state, reason, facts = {}) {
  return { state, reason, facts }
}

/**
 * Plane 1: the service's port has a listener, and an HTTP answer comes back. A listener whose pid is
 * gone is stale even if the socket still accepts connections (a restarting server's backlog).
 */
export function servicePlane(entry, {
  listenerPid = port => portListenerPid(port, process.env),
  alive = processAlive,
  reachable = port => probePanelHttp(port, { timeoutMs: 800 }) !== null,
} = {}) {
  const port = Number(entry?.port)
  if (!Number.isInteger(port) || port <= 0) return plane('unknown', 'registry 里的部署没有端口，无法确认服务进程')
  const pid = listenerPid(port)
  const answers = reachable(port)
  const pidAlive = pid === null ? null : alive(pid)
  return livenessOp({ op: 'service-plane', port, pid, answers, pidAlive })
}

/**
 * Plane 2: the session still writes evidence. A missing log is `unknown` (the deployment may log
 * elsewhere); an empty or long-idle log is `stale`. The threshold is deliberately generous — an
 * idle-but-healthy session is normal, and a false "stale" is worse than a late one.
 */
export function sessionPlane({
  dshHome,
  configured = null,
  now = Date.now(),
  idleMs = LIVENESS_DEFAULTS.sessionIdleMs,
  readdir = readdirSync,
  stat = statSync,
} = {}) {
  const chosen = resolveSessionLog({ dshHome, configured, readdir, stat })
  let info
  let infoKind = 'missing'
  try {
    info = stat(chosen.path)
    infoKind = info.isFile() ? 'file' : 'not-file'
  } catch {
    info = null
  }
  return livenessOp({
    op: 'session',
    path: chosen.path,
    picked: chosen.picked,
    infoKind,
    size: info?.size,
    mtimeMs: info?.mtimeMs,
    now,
    idleMs,
  })
}

/**
 * Plane 3: `health.probe()` and the owning pid together. This is the "HTTP says running but pid
 * dead" case: an HTTP answer alone is not enough; the pid that holds the port must also be alive.
 */
export async function orchestratorPlane(entry, {
  port = Number(entry?.port),
  probeImpl = probe,
  listenerPid = value => portListenerPid(value, process.env),
  alive = processAlive,
} = {}) {
  if (!Number.isInteger(Number(port)) || Number(port) <= 0) return plane('unknown', 'registry 里的部署没有端口，无法确认 orchestrator')
  const numeric = Number(port)
  const pid = listenerPid(numeric)
  let health
  let probeError
  try {
    health = await probeImpl(`http://127.0.0.1:${numeric}`)
  } catch (error) {
    probeError = messageOf(error)
  }
  const pidAlive = pid === null ? null : alive(pid)
  return livenessOp({ op: 'orchestrator-plane', port: numeric, pid, health: health ?? null, probeError, pidAlive })
}

/**
 * Plane 4: the subspv host, judged by the shared lifecycle words. `stopped`/`occupied`/unconfigured
 * are mapped to `stale` because a plane that is not running must not own a live assignment; the
 * original word stays in `facts.lifecycle` for the report.
 *
 * The heartbeat is read here too, from the deployment's own subspv root: `subspvLifecycle()` now
 * needs it to tell the recorded `running` from the 12-05 "alive but the plugins never mounted" case.
 * A plane that skipped it would call every healthy host stale and hand its assignments to the
 * liveness retry path, so this reader must stay in step with `subspv status`.
 */
export async function subspvPlane(entry, {
  dshHome,
  readHost = readHostRecord,
  hostState = subspvHostState,
  lifecycle = subspvLifecycle,
  heartbeatOf = readHeartbeat,
  listenerPid = value => portListenerPid(value, process.env),
  cmdline = pid => cmdlineOfProcess(pid),
  probeImpl = value => probePanelHttp(value, { timeoutMs: 800 }),
  alive = processAlive,
  startTime = processStartTime,
} = {}) {
  const project = entry?.project
  if (typeof project !== 'string' || project === '') return plane('unknown', '部署条目没有 project，无法定位 subspv')
  let paths
  try {
    paths = subspvPaths(project, { stateDir: entry?.stateDir, dshHome })
  } catch (error) {
    return plane('unknown', `无法定位 subspv 路径：${messageOf(error)}`)
  }
  const record = await readHost(paths)
  const saved = record?.kind === 'record' ? record.record : null
  const port = saved?.port ?? 0
  let facts
  try {
    facts = await hostState({ project, paths, port, configured: port > 0, probe: probeImpl, listenerPid, cmdline })
  } catch (error) {
    return plane('unknown', `无法读取 subspv 宿主状态：${messageOf(error)}`, { path: paths.hostPath })
  }
  // A beat that cannot be read is the same "cannot tell" as any other unreadable fact: pass `undefined`
  // and let `subspvLifecycle` answer, never a guessed `ok` and never a fabricated `absent`.
  let heartbeat
  try {
    heartbeat = await heartbeatOf(subspvRootOf({ project, entry }), {
      pid: saved?.pid ?? undefined,
      project,
      stateDir: entry?.stateDir,
    })
  } catch {
    heartbeat = undefined
  }
  const word = lifecycle({ project, portState: facts, record, alive, startTime, heartbeat })
  const base = { port: word.port, pid: word.pid, lifecycle: word.state, reason: word.reason }
  if (word.state === 'running') return plane('running', `subspv 宿主 pid ${word.pid} 存活且有 HTTP 应答`, base)
  if (word.state === 'unknown') return plane('unknown', word.reason ?? 'subspv 宿主状态无法确认', base)
  if (word.state === 'stopped') return plane('stale', 'subspv 宿主未启动（没有 host.json）', base)
  return plane('stale', word.reason ?? `subspv 宿主状态为 ${word.state}`, base)
}

/** All four planes, concurrently, each isolated so one failure cannot hide the other three. */
export async function deploymentPlanes(entry, { now = Date.now(), dshHome, config = livenessConfig(), deps = {} } = {}) {
  const [service, session, orchestrator, subspv] = await Promise.all([
    Promise.resolve().then(() => servicePlane(entry, deps)).catch(error => plane('unknown', messageOf(error))),
    Promise.resolve().then(() => sessionPlane({ dshHome, configured: config.sessionLog, now, idleMs: config.sessionIdleMs, ...deps.session })).catch(error => plane('unknown', messageOf(error))),
    orchestratorPlane(entry, deps.orchestrator ?? {}).catch(error => plane('unknown', messageOf(error))),
    subspvPlane(entry, { dshHome, ...deps.subspv }).catch(error => plane('unknown', messageOf(error))),
  ])
  return { service, session, orchestrator, subspv }
}

/**
 * Stale assignments: `state === 'running'`, no activity for `staleMs`, and the owning plane is not
 * running. The owner comes from the mandate's queue: a subspv queue is owned by the subspv plane,
 * anything else by the orchestrator. `cause` is the log-hinted provider family or `interrupt`.
 */
export function staleAssignments({ tickets = [], planes, ledger = [], now = Date.now(), staleMs = LIVENESS_DEFAULTS.staleMs, logText = '' } = {}) {
  return livenessOp({
    op: 'stale',
    tickets,
    planes,
    ledger,
    now,
    staleMs,
    logText,
  }).stale
}

/** Latest of the assignment timestamps and the ticket's own `updatedAt`. */
export function lastActivity(ticket, assignment) {
  const values = [assignment?.startedAt, assignment?.deliveredAt, assignment?.report?.at, ticket?.updatedAt]
    .map(value => (typeof value === 'string' ? Date.parse(value) : Number.NaN))
    .filter(value => Number.isFinite(value))
  return values.length === 0 ? null : Math.max(...values)
}

/** `subspv` when the mandate says so, else `orchestrator`. */
export function ownerOf(ticket) {
  const scope = ticket?.mandate?.basis?.scope
  const queueId = String(scope?.queueId ?? '')
  const source = String(scope?.source ?? '')
  if (queueId.startsWith('subspv') || source.includes('subspv')) return 'subspv'
  return 'orchestrator'
}

function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
