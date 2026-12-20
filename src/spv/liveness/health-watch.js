/**
 * superagent 健康条目 → wca-box anomaly。
 *
 * 之前巡检只看 `health.alive`（orchestrator 探活），部署 `/orchestrator/api/state` 的 `health`
 * 记录（`worker`、`models` 等）没人读：worker 后台事件出错（例如 `AggregateError: Stopping the
 * background work of worker-<ticketId> failed`）在 webui 上可见，box 里却没有 anomaly。
 *
 * 这里在每轮巡检里读那份 `health`：
 *   - 只处理 `state === 'error'`；`starting`/`paused`/`ready` 不是异常（启动/暂停不刷屏）；
 *   - **去抖**：同一 entry 的同一错误指纹（entry 名 + detail）要连续存在超过 `SPV_HEALTH_GRACE_MS`
 *     （默认 5 分钟），才写一条 `wca-box anomaly`，30s 级抖动或两次 tick 之间恢复的不报；
 *   - **去重**：游标 `<dataRoot>/records/health-watch.json` 记每个 entry 的 `{fingerprint, firstSeenAt,
 *     lastSeenAt, recorded}`；同一指纹只记一次（恢复后清掉 entry，下一场错误重新计时/记录）；
 *   - **归因**：`worker`/`models` 的 detail 里出现 `worker-<ticketId>` 或 `subspv-<slug>` 时，用本轮已知
 *     工单/部署 slug 把 project/thread/ticket 对上；否则记部署 project + 合成 ticket；正文保留 `detail` 原文。
 *
 * 重试失败（写库失败）不推进 `recorded`，下一轮再试；永不抛到巡检之外。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { KIND_ANOMALY, addEntry } from '../../shared/box.js'
import { deploymentSlug } from '../../shared/deployments.js'
import { ticketDirectory } from '../../shared/tickets.js'

/** 游标文件名，与 failure-notices / liveness 同级。 */
export const HEALTH_WATCH_CURSOR = 'health-watch.json'
/** 默认去抖窗口：错误要持续这么久才值得写 anomaly（30s 级抖动不报）。 */
export const HEALTH_GRACE_MS = 5 * 60 * 1000
/** 详情里 worker 会话名的最大识别次数（models 的 detail 最多列 5 个 session）。 */
const WORKER_SESSION = /\b(worker|subspv)-([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g

/** 从环境读去抖窗口；非法值回落默认。 */
export function healthGraceMs(env = process.env) {
  const value = Number(env?.SPV_HEALTH_GRACE_MS)
  return Number.isFinite(value) && value > 0 ? value : HEALTH_GRACE_MS
}

/** 错误指纹：entry 名 + 原文 detail；用 sha256 避免长文本进游标。 */
export function healthFingerprint(name, detail) {
  return createHash('sha256').update(`${name}\0${String(detail ?? '')}`).digest('hex').slice(0, 24)
}

/** 从一条 health 记录里取需要观察的 error entry：`{[name]: {state, detail, at}}`。 */
export function healthErrors(health) {
  if (health === null || typeof health !== 'object' || Array.isArray(health)) return {}
  const errors = {}
  for (const [name, value] of Object.entries(health)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    if (value.state !== 'error') continue
    errors[name] = {
      name,
      state: 'error',
      detail: String(value.detail ?? ''),
      at: typeof value.at === 'string' ? value.at : '',
    }
  }
  return errors
}

/** detail 里提到的 worker/subspv 会话后缀（ticket 或 subspv slug）。 */
export function sessionIdsIn(detail) {
  return sessionRefsIn(detail).map(ref => ref.id)
}

/** detail 里提到的 worker/subspv 会话：`[{kind, id}]`（kind 是 worker 或 subspv）。 */
function sessionRefsIn(detail) {
  const found = []
  const text = String(detail ?? '')
  WORKER_SESSION.lastIndex = 0
  let match
  while ((match = WORKER_SESSION.exec(text)) !== null) {
    const ref = { kind: match[1], id: match[2] }
    if (!found.some(item => item.kind === ref.kind && item.id === ref.id)) found.push(ref)
    if (found.length >= 5) break
  }
  return found
}

async function readCursor(file, log = () => {}) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? { version: 1, entries: value.entries !== null && typeof value.entries === 'object' ? value.entries : {} }
      : { version: 1, entries: {} }
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`warning: health watch: ${file} is unreadable (${messageOf(error)}); starting empty`)
    return { version: 1, entries: {} }
  }
}

async function writeCursor(file, cursor) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify({ version: 1, entries: cursor.entries }, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}

function ticketOf(tickets, id) {
  if (id === '' || !Array.isArray(tickets)) return null
  return tickets.find(ticket => String(ticket?.id ?? '') === id) ?? null
}

/** 把一条 health error 归因到 project/thread/ticket；找不到票时退到部署 project。 */
/**
 * 归因：detail 里出现 `worker-<ticketId>`（或 `subspv-<slug>`）且该 ticket 在本轮已知工单里，就用它的
 * project/thread/ticket；否则记部署 project + 满 `health-<entryName>` 的合成 ticket（同名 entry 的错误
 * 在 24h 合并窗口内合并成一条，不会每次轮询新建）。
 */
function attributionOf(name, detail, { tickets, entry }) {
  // Both session shapes use the same matcher (`sessionRefsIn`) as `sessionIdsIn`: a worker session
  // (`worker-<ticketId>`) names its ticket; a subspv session (`subspv-<slug>`) names the project whose
  // deployment slug matches. A known ticket supplies project/thread and its ticket id; an unknown
  // worker id still attributes to that ticket id, and an unmatched/other session falls back to the
  // deployment project + the synthetic health ticket.
  for (const ref of sessionRefsIn(detail)) {
    if (ref.kind === 'worker') {
      const ticket = ticketOf(tickets, ref.id)
      if (ticket === null) {
        return { project: String(entry?.project ?? ''), thread: 'main', ticket: ref.id }
      }
      const scope = ticket?.mandate?.basis?.scope ?? {}
      return {
        project: String(scope.project ?? '') || String(entry?.project ?? ''),
        thread: String(scope.thread ?? ticket?.threads?.[0]?.id ?? 'main') || 'main',
        ticket: String(ticket.id),
      }
    }
    const list = Array.isArray(tickets) ? tickets : []
    const match = list.find(ticket => {
      const scope = ticket?.mandate?.basis?.scope ?? {}
      const project = String(scope.project ?? '') || ticketDirectory(ticket)
      return project !== '' && deploymentSlug(project) === ref.id
    })
    if (match !== undefined) {
      const scope = match?.mandate?.basis?.scope ?? {}
      return {
        project: String(scope.project ?? '') || String(entry?.project ?? ''),
        thread: String(scope.thread ?? match?.threads?.[0]?.id ?? 'main') || 'main',
        ticket: String(match.id),
      }
    }
  }
  return {
    project: String(entry?.project ?? ''),
    thread: 'main',
    ticket: `superagent-health-${name}`,
  }
}


/** 标题：`superagent 健康异常：<entry>：<detail 首行（≤120 字）>`。 */
function titleOf(name, detail) {
  const summary = String(detail).split(/\r?\n/).map(line => line.trim()).filter(Boolean)[0] ?? ''
  const short = summary.length > 120 ? `${summary.slice(0, 117)}…` : summary
  return `superagent 健康异常：${name}${short === '' ? '' : `：${short}`}`
}

/** 只写 detail 原文与归因；anomaly id 在 addEntry 后才知道，所以记在游标的 `boxId` 里。 */
function bodyOf(name, error, attribution, seenMs, graceMs = HEALTH_GRACE_MS) {
  return [
    `superagent health 条目 "${name}" 的状态是 error。`,
    `项目：${attribution.project === '' ? '(未记录)' : attribution.project}；线程：${attribution.thread}。`,
    `错误原文：${error.detail === '' ? '(空)' : error.detail}`,
    `开始时间：${new Date(seenMs).toISOString()}；去抖窗口 ${Math.round((graceMs / 60_000) * 10) / 10} 分钟后才记录。`,
    '恢复（state 变回 ready）后不会再新增 anomaly；本条目保持 open，直到被 resolve。',
  ].join('\n')
}

/**
 * Observe one round's health snapshot. Returns `{observed, errors, recorded, duplicates, pending}`.
 * `health` is the `health` object from `/orchestrator/api/state` (or null when the probe failed).
 */
export async function watchHealth({
  health = null,
  dataRoot,
  tickets = [],
  entry = null,
  config = {},
  now = new Date().toISOString(),
  log = () => {},
} = {}) {
  const counts = { observed: 0, errors: 0, recorded: 0, duplicates: 0, pending: 0 }
  if (typeof dataRoot !== 'string' || dataRoot === '') return counts
  if (health === null || typeof health !== 'object') return counts
  counts.observed = Object.keys(health).length
  const errors = healthErrors(health)
  counts.errors = Object.keys(errors).length
  const at = typeof now === 'string' ? now : new Date(now).toISOString()
  const nowMs = Date.parse(at)
  const graceMs = Number.isFinite(Number(config.graceMs))
    ? Number(config.graceMs)
    : healthGraceMs(config.env ?? process.env)
  const file = join(dataRoot, 'records', HEALTH_WATCH_CURSOR)
  let cursor
  try {
    cursor = await readCursor(file, log)
  } catch (error) {
    log(`warning: health watch: cannot read cursor (${messageOf(error)})`)
    return counts
  }
  const entries = cursor.entries
  const present = new Set(Object.keys(errors))
  // 恢复/消失的条目清掉：不新报，下一场错误重新计时。
  for (const name of Object.keys(entries)) {
    if (!present.has(name)) delete entries[name]
  }
  for (const [name, error] of Object.entries(errors)) {
    const fingerprint = healthFingerprint(name, error.detail)
    const previous = entries[name]
    if (previous === undefined || previous.fingerprint !== fingerprint) {
      entries[name] = { fingerprint, firstSeenAt: at, lastSeenAt: at, recorded: null }
      // 新指纹（含上一场已记录、这一场内容变了）：从现在重新计时，等去抖窗口过去再报。
      counts.pending += 1
      continue
    }
    previous.lastSeenAt = at
    if (previous.recorded !== null && previous.recorded !== undefined) {
      counts.duplicates += 1
      continue
    }
    const firstMs = Date.parse(previous.firstSeenAt)
    if (!Number.isFinite(firstMs) || nowMs - firstMs < graceMs) {
      counts.pending += 1
      continue
    }
    const attribution = attributionOf(name, error.detail, { tickets, entry })
    try {
      const boxed = await addEntry(dataRoot, {
        kind: KIND_ANOMALY,
        title: titleOf(name, error.detail),
        detail: bodyOf(name, error, attribution, firstMs, graceMs),
        ...(attribution.project === '' ? {} : { project: attribution.project }),
        thread: attribution.thread,
        ticket: attribution.ticket,
        assignment: `health-${name}`,
        source: 'superagent-health',
        now: at,
      })
      previous.recorded = { boxId: boxed?.id ?? null, at }
      counts.recorded += 1
      log(`health watch: ${name} error recorded as ${boxed?.id ?? '?'} (${attribution.ticket})`)
    } catch (error2) {
      log(`warning: health watch: ${name}: could not enter wca-box (${messageOf(error2)}); retried next poll`)
      counts.pending += 1
    }
  }
  try {
    await writeCursor(file, cursor)
  } catch (error) {
    log(`warning: health watch: cannot write cursor (${messageOf(error)}); anomalies may be re-evaluated next poll`)
  }
  return counts
}
