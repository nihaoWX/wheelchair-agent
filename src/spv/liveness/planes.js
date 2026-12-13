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
import { ticketDirectory } from '../../shared/tickets.js'
import { causeOfStale } from './cause.js'
import { cmdlineOfProcess, portListenerPid, probePanelHttp } from '../panel-instance.js'
import { subspvHostState, subspvPaths } from '../subspv-host.js'
import { probe } from '../health.js'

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
  if (!answers) {
    return plane('stale', `端口 ${port} 没有应答（服务进程/套接字不在）`, { port, pid, http: false })
  }
  if (pid === null) {
    return plane('stale', `HTTP 有应答，但找不到持有端口 ${port} 的进程（旧 socket/backlog）`, { port, pid, http: true })
  }
  if (alive(pid) === false) {
    return plane('stale', `HTTP 有应答，但持有端口 ${port} 的进程 ${pid} 已退出（旧 socket/backlog）`, { port, pid, http: true })
  }
  return plane('running', `端口 ${port} 有监听且有 HTTP 应答`, { port, pid, http: true })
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
  try {
    info = stat(chosen.path)
  } catch {
    return plane('unknown', `找不到 spv 会话日志 ${chosen.path}，无法确认会话`, { path: chosen.path, picked: chosen.picked })
  }
  if (!info.isFile()) return plane('unknown', `会话日志 ${chosen.path} 不是普通文件`, { path: chosen.path })
  if (info.size === 0) return plane('stale', `会话日志 ${chosen.path} 是 0 字节（没有启动证据）`, { path: chosen.path, size: 0 })
  const ageMs = Math.max(0, now - info.mtimeMs)
  if (ageMs > idleMs) {
    return plane('stale', `会话日志 ${chosen.path} 已 ${Math.round(ageMs / 60000)} 分钟没有更新（阈值 ${Math.round(idleMs / 60000)} 分钟）`, {
      path: chosen.path,
      ageMs,
      mtimeMs: info.mtimeMs,
    })
  }
  return plane('running', `会话日志 ${chosen.path} 最近有更新`, { path: chosen.path, ageMs, mtimeMs: info.mtimeMs })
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
  try {
    health = await probeImpl(`http://127.0.0.1:${numeric}`)
  } catch (error) {
    return plane('unknown', `orchestrator 探活失败：${messageOf(error)}`, { port: numeric, pid })
  }
  if (health?.alive !== true) {
    return plane('stale', `orchestrator HTTP 不答：${health?.reason ?? 'unknown'}`, { port: numeric, pid, http: false })
  }
  if (pid === null) {
    return plane('stale', `orchestrator HTTP 说 running，但找不到持有端口 ${numeric} 的 pid（无法确认宿主）`, { port: numeric, pid: null, http: true })
  }
  const pidAlive = alive(pid)
  if (pidAlive === false) {
    return plane('stale', `orchestrator HTTP 说 running，但 pid ${pid} 已死`, { port: numeric, pid, http: true, pidAlive: false })
  }
  if (pidAlive === null) {
    return plane('unknown', `orchestrator HTTP 有应答，但无法确认 pid ${pid} 是否存活`, { port: numeric, pid, http: true })
  }
  return plane('running', `orchestrator HTTP 正常，pid ${pid} 存活`, { port: numeric, pid, http: true, pidAlive: true })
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
export function staleAssignments({ tickets = [], planes, now = Date.now(), staleMs = LIVENESS_DEFAULTS.staleMs, logText = '' } = {}) {
  const stale = []
  for (const ticket of tickets) {
    if (ticket?.ended !== undefined && ticket?.ended !== null) continue
    const assignments = Array.isArray(ticket?.assignments) ? ticket.assignments : []
    for (const assignment of assignments) {
      if (assignment?.state !== 'running') continue
      const last = lastActivity(ticket, assignment)
      if (last === null) continue
      const ageMs = Math.max(0, now - last)
      if (ageMs <= staleMs) continue
      const owner = ownerOf(ticket)
      const ownerPlane = owner === 'subspv' ? planes?.subspv : planes?.orchestrator
      if (ownerPlane?.state === 'running') continue
      stale.push({
        ticketId: String(ticket.id ?? ''),
        ticketTitle: String(ticket.title ?? ''),
        assignmentId: String(assignment.id ?? ''),
        project: projectOf(ticket),
        thread: threadOf(ticket),
        queue: owner,
        queueId: queueIdOf(ticket),
        ageMs,
        lastAt: new Date(last).toISOString(),
        cause: causeOfStale({ logText }),
        plane: ownerPlane?.state ?? 'unknown',
        planeReason: ownerPlane?.reason ?? '没有该平面的结论',
      })
    }
  }
  return stale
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

function projectOf(ticket) {
  const scope = ticket?.mandate?.basis?.scope
  return String(scope?.project ?? '').trim() || ticketDirectory(ticket)
}

function threadOf(ticket) {
  const thread = ticket?.mandate?.basis?.scope?.thread ?? ticket?.channels?.[0]?.thread
  return typeof thread === 'string' && thread !== '' ? thread : 'main'
}

function queueIdOf(ticket) {
  const queueId = ticket?.mandate?.basis?.scope?.queueId
  return typeof queueId === 'string' ? queueId : ''
}

function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
