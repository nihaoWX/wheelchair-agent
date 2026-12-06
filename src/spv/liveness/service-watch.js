/**
 * The external service watchdog.
 *
 * The in-deployment watcher cannot notice its own host dying: when the service process is gone there
 * is nobody inside it to run a poll. This watcher runs in the SPV process (the terminal session that
 * `wheelchair-agent spv` supervises), probes each deployment over HTTP, and sends a message into the
 * SPV's own inbox — the injector delivers that with or without the deployment. It only alarms on a
 * *running -> down* transition (first observation of an already-down service is not an alarm, so a
 * cold start does not page the operator), waits `downAfterMs` so a restart does not page either, sends
 * one message per outage, and one recovery message when the service comes back. The ledger in
 * `<dataRoot>/records/service-watch.json` keeps a restart from repeating the notice.
 *
 * A truly always-on watchdog (launchd, systemd, ops monitoring) is out of scope: this covers exactly
 * the operator's "一次部署，宿主进程死了，SPV 会话能发现" while the SPV session is up.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { deploymentState } from '../health.js'
import { createSpvMessage, resolveInboxRoot } from '../inbox/items.js'

/** The ledger, next to the liveness/retry cursors. */
export const SERVICE_WATCH_FILE = 'service-watch.json'
/** Probe cadence, and how long a service must stay down before the first alarm. */
const DEFAULT_INTERVAL_MS = 60_000
const DEFAULT_DOWN_AFTER_MS = 60_000

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function iso(now) {
  const value = typeof now === 'function' ? now() : now
  if (typeof value === 'number') return new Date(value).toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value ?? new Date().toISOString())
}

/** Read the ledger; a missing or corrupt file means "no observation yet", never a crash. */
export async function readServiceWatch(dataRoot, log = () => {}) {
  const file = join(dataRoot, 'records', SERVICE_WATCH_FILE)
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.projects !== 'object' || parsed.projects === null) {
      return { version: 1, projects: {} }
    }
    return { version: 1, projects: parsed.projects }
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`warning: service watch: cannot read ${file} (${messageOf(error)})`)
    return { version: 1, projects: {} }
  }
}

async function writeServiceWatch(dataRoot, ledger) {
  const file = join(dataRoot, 'records', SERVICE_WATCH_FILE)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

function baseUrl(entry) {
  if (typeof entry?.url === 'string' && entry.url !== '') return entry.url
  if (Number.isInteger(entry?.port) && entry.port > 0) return `http://127.0.0.1:${entry.port}`
  return null
}

function healthLine(health) {
  if (health?.problem !== undefined && health.problem !== null) return `部署报告问题：${health.problem}`
  if (health?.reason !== undefined && health.reason !== null) return String(health.reason)
  if (health?.statusCode !== undefined) return `HTTP ${health.statusCode}`
  return '没有响应'
}

/**
 * One probe pass. Pure enough to drive from a test: every side effect (probe, send, clock) is a
 * parameter, and the only file written is the ledger.
 */
export async function tickServiceWatch({
  roots = [],
  dataRoot,
  ledger,
  downAfterMs = DEFAULT_DOWN_AFTER_MS,
  probe = entry => deploymentState(baseUrl(entry)),
  send,
  now = () => new Date().toISOString(),
  log = () => {},
} = {}) {
  const state = ledger ?? (await readServiceWatch(dataRoot, log))
  const at = iso(now)
  const nowMs = Date.parse(at)
  const counts = { checked: 0, alarms: 0, recoveries: 0, down: 0, up: 0 }
  for (const root of roots) {
    const project = String(root?.project ?? '')
    const entry = root?.entry ?? {}
    if (project === '') continue
    counts.checked += 1
    let health
    try {
      health = await probe(entry)
    } catch (error) {
      health = { alive: false, reason: `probe failed: ${messageOf(error)}` }
    }
    const alive = health?.alive === true
    const previous = state.projects[project] ?? { state: 'unknown', lastUpAt: null, notified: false, alarmed: false }
    const next = { ...previous, lastSeenAt: at, port: entry.port ?? null }
    if (alive) {
      counts.up += 1
      next.state = 'up'
      next.lastUpAt = at
      next.downSince = null
      if (previous.state === 'down' && previous.alarmed === true) {
        next.notified = false
        next.alarmed = false
        counts.recoveries += 1
        const downSince = previous.downSince ?? previous.lastUpAt ?? '未知'
        log(`service watch: ${project} recovered (down since ${downSince})`)
        await send({
          title: `服务恢复：${project}`,
          body: [
            `- 项目：${project}`,
            `- 端口：${entry.port ?? '?'}`,
            `- 掉线开始：${downSince}`,
            `- 恢复时间：${at}`,
            '',
            '宿主重启后会用 `executor.resume()` 重新接管仍在 `running` 的 assignment；',
            '若某个 assignment 已 stale，liveness patrol 会在下一轮记录它。',
          ].join('\n'),
        })
      } else {
        next.notified = false
      }
    } else {
      counts.down += 1
      next.state = 'down'
      // The grace period starts when the outage was first observed, not at the last successful probe:
      // otherwise interval == downAfter makes the very first down probe page immediately.
      if (previous.state !== 'down' || next.downSince === null || next.downSince === undefined) next.downSince = at
      if (previous.lastUpAt === null || previous.lastUpAt === undefined) {
        // First observation is already down: record it, but do not page for an outage we did not see
        // start. `notified: true` also keeps a later recovery from claiming a recovery we never
        // announced.
        next.notified = true
        log(`service watch: ${project} is down at the first observation; not alarming`)
      } else if (next.notified !== true && nowMs - Date.parse(next.downSince) >= downAfterMs) {
        next.notified = true
        next.alarmed = true
        counts.alarms += 1
        log(`service watch: ${project} down since ${next.downSince}; alarming`)
        await send({
          title: `服务掉了：${project}`,
          body: [
            `- 项目：${project}`,
            `- 端口：${entry.port ?? '?'}`,
            `- 最后在线：${previous.lastUpAt}`,
            `- 掉线判定：${at}（持续 ${Math.round((nowMs - Date.parse(next.downSince)) / 1000)}s）`,
            `- 健康检查：${healthLine(health)}`,
            '',
            '宿主进程重启后会自动用 `executor.resume()` 重新接管仍在 `running` 的 assignment，',
            '不会重新派单；如果 assignment 已经 stale，liveness patrol 会在同一轮记入 wca-box。',
            '这次通知由 SPV 会话的外部 watchdog 发出：部署内的 watcher 无法报告自己的宿主死亡。',
          ].join('\n'),
        })
      }
    }
    state.projects[project] = next
  }
  if (state !== ledger || counts.checked > 0) await writeServiceWatch(dataRoot, state)
  return { ...counts, ledger: state }
}

/**
 * Start the watchdog. Returns `{ tick, stop }`: the timer is unref'd so it cannot hold the SPV
 * session open, and `stop()` is idempotent.
 */
export async function startServiceWatch({
  roots = [],
  dataRoot,
  intervalMs = Number(process.env.SPV_SERVICE_WATCH_INTERVAL_MS ?? 0) || DEFAULT_INTERVAL_MS,
  downAfterMs = Number(process.env.SPV_SERVICE_WATCH_DOWN_MS ?? 0) || DEFAULT_DOWN_AFTER_MS,
  probe,
  send,
  now = () => new Date().toISOString(),
  log = () => {},
} = {}) {
  const ledger = await readServiceWatch(dataRoot, log)
  const deliver = send ?? (async ({ title, body }) => createSpvMessage(resolveInboxRoot({}), { title, body, thread: 'main' }))
  let busy = false
  const tick = async () => {
    if (busy) return { checked: 0, skipped: true }
    busy = true
    try {
      return await tickServiceWatch({ roots, dataRoot, ledger, downAfterMs, probe, send: deliver, now, log })
    } catch (error) {
      log(`warning: service watch tick failed: ${messageOf(error)}`)
      return { checked: 0, error: messageOf(error) }
    } finally {
      busy = false
    }
  }
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  timer.unref?.()
  return {
    tick,
    stop() {
      clearInterval(timer)
    },
  }
}
