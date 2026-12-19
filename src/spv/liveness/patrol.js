/**
 * One liveness patrol round: read the four planes, find `running` assignments whose owner is not
 * running, and report each one exactly once.
 *
 * Report-once is a cursor (`<dataRoot>/records/liveness.json`) keyed by
 * `ticketId:assignmentId:liveness`, so a still-stale ticket is not re-reported on the next poll, and a
 * recovered ticket never re-enters the report set. The report itself is the same path as a worker
 * failure: one `anomaly` in `wca-box` plus one notice to the dispatcher's own queue channel
 * (`inbox/notify.js`: SPV outbox or subspv inbox — not the operator inbox).
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { safeSummary } from '../inbox/failures.js'
import { deliverNotice, noticeId, queueDirs } from '../inbox/notify.js'
import { addEntry, KIND_ANOMALY } from '../../shared/box.js'
import { listDispatches } from '../../shared/dispatch-ledger.js'
import { causeAction, CAUSE_LABELS } from './cause.js'
import { findCard } from './interrupt.js'
import { watchHealth } from './health-watch.js'
import { deploymentPlanes, livenessConfig, staleAssignments } from './planes.js'
import { openTickets } from './tickets.js'

/** The cursor file, next to the failure/end cursors. */
export const LIVENESS_CURSOR = 'liveness.json'

/**
 * How old the dispatch ledger may be before the patrol stops treating it as "everything is
 * indexed". `wca-tools advance` appends `event_log.cursor` to the ledger's `kv` on every tick that
 * consumes events; nothing else writes the ledger, and its file mtime moves with every register,
 * transition, advance or event cursor. An mtime older than this (default 24h, `SPV_LIVENESS_LEDGER_STALE_MS`)
 * means the ledger is very likely not being advanced, so patrol output marks it stale rather than
 * letting "ledger did not keep up" look like "everything is normal".
 */
export const LEDGER_STALE_MS = 24 * 60 * 60 * 1000

/** Read the ledger freshness threshold; a malformed env value falls back to the default. */
export function ledgerStaleMs(env = process.env) {
  const number = Number(env?.SPV_LIVENESS_LEDGER_STALE_MS)
  return Number.isFinite(number) && number > 0 ? number : LEDGER_STALE_MS
}

/** Read the cursor; a corrupt file is treated as empty (no reports were lost that a re-report helps). */
export async function readLivenessCursor(file, log = () => {}) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`warning: liveness cursor ${file} is unreadable (${messageOf(error)}); starting empty`)
    return {}
  }
}

async function writeCursor(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

/**
 * The ledger degraded/stale note the operator sees in every patrol anomaly body: the ledger state,
 * whether the file is older than the freshness threshold, and the one direct command to inspect it.
 * Empty when `ledger` is null/undefined (the unit-level stale body used without a patrol read).
 */
export function ledgerNote(ledger) {
  if (ledger === null || ledger === undefined) return null
  const state = String(ledger.state ?? 'unknown')
  if (state === 'ok' && ledger.fresh !== false) return null
  const age = Number.isFinite(ledger.ageMs) ? `，mtime ${Math.round(ledger.ageMs / 60000)} 分钟前` : ''
  const reason = typeof ledger.reason === 'string' && ledger.reason !== '' ? `：${ledger.reason}` : ''
  if (state === 'ok') {
    return `账本：ok${age}${reason}（warning：账本未跟上；仍以账本行作索引，巡检结果可能滞后；运行 wheelchair-agent doctor 检查账本与 wca-tools）`
  }
  return `账本：${state}${age}${reason}（warning：wca-tools list 读不到，巡检按旧票字段启发式判定；运行 wheelchair-agent doctor 检查账本与 wca-tools）`
}

/** The body the operator sees; it names the fact that disagrees, not just the word "stale". */
export function staleBody(stale, entryId) {
  const cause = stale.cause ?? 'interrupt'
  return [
    `工单 ${stale.ticketTitle === '' ? stale.ticketId : `${stale.ticketTitle}（${stale.ticketId}）`} 的 assignment ${stale.assignmentId} 仍是 running，但没有活动。`,
    `最后活动：${stale.lastAt}（${Math.round(stale.ageMs / 60000)} 分钟前）。`,
    `派单方：${stale.queue}${stale.queueId === '' ? '' : `（${stale.queueId}）`}；判定：${stale.plane}（${stale.planeReason}）。`,
    ...(stale.project === '' ? [] : [`项目：${stale.project}`]),
    `原因分类：${cause}（${CAUSE_LABELS[cause] ?? cause}）。`,
    `处置：${causeAction(cause, stale.ticketId)}`,
    `已记入 wca-box：${entryId}（anomaly 保持 open，直到被 resolve）。`,
  ].join('\n')
}

function noticeTitle(stale) {
  const title = safeSummary(stale.ticketTitle) || '(无标题)'
  const short = stale.assignmentId.slice(0, 8)
  // The acceptance contract: the classification name and the raw (safeSummary-truncated) summary
  // both live in the title, so the operator sees "why" without opening the detail.
  return `worker 掉了（${stale.cause ?? 'interrupt'}）：${title} / ${short}`
}

/**
 * The patrol. `deps` carries the plane/fetch seams the tests inject; `now` is a Date or ISO string.
 * Returns counts plus the plane snapshot and the stale list (the retry ladder consumes the latter).
 */
export async function scanLiveness({
  entry,
  dataRoot,
  spvQueueDir,
  subspvQueueDir,
  tickets,
  now = new Date().toISOString(),
  config = livenessConfig(),
  deps = {},
  log = () => {},
} = {}) {
  const counts = { recorded: 0, injected: 0, injectionFailed: 0, duplicates: 0, stale: [] }
  const dirs = queueDirs({ entry, spvQueueDir, subspvQueueDir })
  const at = typeof now === 'string' ? now : new Date(now).toISOString()
  if (entry === null || entry === undefined) {
    return { ...counts, planes: null, health: null, tickets: [] }
  }
  const planes = await deploymentPlanes(entry, { now: Date.parse(at), dshHome: deps.dshHome, config, deps })
  // The dispatch ledger is the authoritative index for a dispatch's identity, owner, project,
  // thread and state. Reading it is best-effort: a missing ledger, an old wca-tools binary or an
  // unreadable database degrades to the ticket-scope heuristic, never to a failed patrol.
  const ledger = await readLedger({ dataRoot, deps, nowMs: Date.parse(at), staleMs: ledgerStaleMs(deps.ledgerEnv ?? process.env) })
  // Every degraded state warns: `unavailable` (old binary/unreadable/corrupt), `absent` (no ledger
  // or no `dispatch` table yet, so the patrol is on the ticket-scope heuristic) and `fresh:false`
  // (the ledger exists but has stopped moving). All of them also show in the result, the anomaly
  // detail and `lastPatrol.ledger`. An ok-but-stale ledger is still the index (it is not falling
  // back), so its warning names freshness, not the heuristic fallback.
  if (ledger.state === 'unavailable') {
    log(`warning: liveness patrol: dispatch ledger ${ledger.state}${ledger.reason ? ` (${ledger.reason})` : ''}; falling back to the ticket-scope heuristic`)
  } else if (ledger.state === 'absent') {
    log(`warning: liveness patrol: dispatch ledger is absent (${ledger.reason ?? 'no ledger yet'}); falling back to the ticket-scope heuristic`)
  } else if (ledger.fresh === false) {
    const age = Number.isFinite(ledger.ageMs) ? `, mtime ${Math.round(ledger.ageMs / 60000)}m ago` : ''
    log(`warning: liveness patrol: dispatch ledger is stale (fresh=false${age}); the index may not have kept up`)
  }
  // Read the log hint whenever the log is readable, not only when the session plane is stale: a fresh
  // log can already contain the provider error that killed the worker, and stale assignments fire at
  // 30m while a healthy session log may idle for a day.
  const logText = await readTail(planes.session.facts?.path, deps.readFile)
  const cursorPath = typeof dataRoot === 'string' && dataRoot !== '' ? join(dataRoot, 'records', LIVENESS_CURSOR) : null
  const cursor = cursorPath === null ? {} : await readLivenessCursor(cursorPath, log)
  const known = cursor.tickets ?? {}
  // The watcher already fetched the open tickets for the failure/end scans this round, so `tickets` is
  // authoritative when it is an array (possibly empty). Assignment details of unchanged tickets are
  // cached in the cursor: the scans only refetch a ticket whose `updatedAt` moved, but staleness is a
  // function of time, so every poll re-evaluates the known assignments without a second request.
  //
  // Exception: a cold patrol (fresh `liveness.json`) behind a warm failure cursor gets `tickets: []`
  // from `failedTickets()` — it only returns changed tickets. Treating that empty array as
  // authoritative would never see the stale assignments the patrol exists for, so fetch once when both
  // the argument and the cache are empty. Steady state keeps the no-extra-request property.
  const fromScan = Array.isArray(tickets)
  const authoritative = fromScan && !(tickets.length === 0 && Object.keys(known).length === 0)
  const fetched = authoritative ? { tickets } : await openTickets({ port: entry.port, fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs })
  if (fetched.error !== undefined) log(`warning: liveness patrol: cannot read tickets (${fetched.error})`)
  const merged = new Map()
  for (const [id, value] of Object.entries(known)) {
    if (value === null || typeof value !== 'object') continue
    const seen = Date.parse(value.seenAt ?? '')
    if (Number.isFinite(seen) && Date.parse(at) - seen > 7 * 24 * 60 * 60 * 1000) continue
    merged.set(id, value)
  }
  for (const ticket of fetched.tickets ?? []) {
    if (ticket === null || typeof ticket !== 'object') continue
    merged.set(String(ticket.id ?? ''), {
      id: String(ticket.id ?? ''),
      title: String(ticket.title ?? ''),
      ended: ticket.ended ?? null,
      updatedAt: ticket.updatedAt ?? null,
      mandate: ticket.mandate ?? null,
      assignments: Array.isArray(ticket.assignments) ? ticket.assignments : [],
      seenAt: at,
    })
  }
  const evaluated = [...merged.values()]
  const stale = staleAssignments({
    tickets: evaluated,
    planes,
    ledger: ledger.rows,
    now: Date.parse(at),
    staleMs: config.staleMs,
    logText,
  })
  counts.stale = stale
  // superagent 的 health 非 ready 条目（worker/models）进 wca-box：只对持续超过去抖窗口的 error 记录，
  // 同一指纹只记一次，恢复不刷屏。与四平面同轮读到的状态，不额外发请求。
  let health = { observed: 0, errors: 0, recorded: 0, duplicates: 0, pending: 0 }
  try {
    health = await watchHealth({
      health: planes.orchestrator?.health === undefined || planes.orchestrator?.health === null
        ? null
        : { ...planes.orchestrator.health },
      dataRoot,
      tickets: evaluated,
      entry,
      config: { env: deps.env ?? process.env },
      now: at,
      log,
    })
  } catch (error) {
    log(`warning: health watch failed: ${messageOf(error)}; retried next poll`)
  }
  if (cursorPath === null) return { ...counts, planes, ledger, health, tickets: evaluated }
  const reported = cursor.reported ?? {}
  const persist = async () => {
    cursor.reported = reported
    cursor.tickets = Object.fromEntries(merged)
    cursor.lastPatrol = {
      at,
      ledger: {
        state: ledger.state,
        present: ledger.present,
        dispatches: ledger.dispatches,
        fresh: ledger.fresh,
        ageMs: ledger.ageMs ?? null,
        ...(ledger.reason ? { reason: ledger.reason } : {}),
      },
      planes: Object.fromEntries(Object.entries(planes).map(([name, value]) => [name, { state: value.state, reason: value.reason }])),
    }
    await writeCursor(cursorPath, cursor)
  }
  for (const item of stale) {
    const key = `${item.ticketId}:${item.assignmentId}:liveness`
    const previous = reported[key]
    if (previous !== undefined && previous.injected === true) {
      counts.duplicates += 1
      continue
    }
    let boxId = previous?.boxId ?? null
    try {
      if (boxId === null) {
        // Adopt the anomaly already on record for this assignment (the failure notice or an earlier
        // patrol) instead of adding a second one; create it only when there is none.
        const existing = await findCard({ dataRoot, ticketId: item.ticketId, assignmentId: item.assignmentId, now: at, log })
        // A stale snapshot cannot prove the card is absent; retry this item next round instead of
        // creating a duplicate.
        if (existing?.stale === true) continue
        let created = false
        if (existing?.id !== undefined && existing.id !== null) {
          boxId = existing.id
        } else {
          const note = ledgerNote(ledger)
          const boxEntry = await addEntry(dataRoot, {
            kind: KIND_ANOMALY,
            title: noticeTitle(item),
            detail: note === null ? staleBody(item, '本条目') : `${staleBody(item, '本条目')}\n${note}`,
            ...(item.project === '' ? {} : { project: item.project }),
            thread: item.thread,
            ticket: item.ticketId,
            assignment: item.assignmentId,
            source: 'liveness',
            now: at,
          })
          boxId = boxEntry?.id ?? null
          created = true
        }
        if (boxId === null) throw new Error('wca-box returned no entry id')
        reported[key] = { at, ticket: item.ticketId, assignment: item.assignmentId, cause: item.cause, plane: item.plane, boxId, injected: false }
        if (created) counts.recorded += 1
        // Persist `{id, injected:false}` *before* injecting: a crash here leaves one card that the next
        // poll injects, never a second anomaly.
        await persist()
        if (typeof deps.afterBox === 'function') await deps.afterBox({ key, boxId })
      }
    } catch (error) {
      log(`warning: liveness patrol: ${item.ticketId}/${item.assignmentId}: could not enter wca-box (${messageOf(error)}); retried next poll`)
      continue
    }
    try {
      const note = ledgerNote(ledger)
      const body = note === null ? staleBody(item, boxId) : `${staleBody(item, boxId)}\n${note}`
      const delivered = await deliverNotice({
        dispatcher: item.queue === 'subspv' ? 'subspv' : 'spv',
        id: noticeId('liveness', item.ticketId, item.assignmentId),
        ticketId: item.ticketId,
        assignmentId: item.assignmentId,
        thread: item.thread,
        text: `${noticeTitle(item)}\n\n${body}`,
        source: 'liveness',
        spvQueueDir: dirs.spvQueueDir,
        subspvQueueDir: dirs.subspvQueueDir,
        at,
      })
      if (delivered.delivered) counts.injected += 1
      log(`liveness ${item.ticketId}/${item.assignmentId}: recorded ${boxId} and injected to ${item.queue}${delivered.already ? ' (already delivered)' : ''}`)
      if (typeof deps.afterInject === 'function') await deps.afterInject({ key, boxId })
      reported[key].injected = true
      await persist()
    } catch (error) {
      // The card stays recorded with `injected:false`, so the next poll retries the notice instead of
      // adding another anomaly. Notices are at-least-once; the box entry is exactly-once.
      counts.injectionFailed += 1
      log(`warning: liveness patrol: ${item.ticketId}/${item.assignmentId}: anomaly ${boxId} stays open, injection failed (${messageOf(error)})`)
    }
  }
  try {
    await persist()
  } catch (error) {
    log(`warning: liveness patrol: could not write ${cursorPath} (${messageOf(error)})`)
  }
  return { ...counts, planes, ledger, health, tickets: evaluated }
}

/**
 * Read the ledger index for the patrol: `ok` (a present ledger), `absent` (no ledger/table yet),
 * `unavailable` (old binary, unreadable/corrupt database) or `skipped` (no data root to anchor the
 * default database). `ok` also carries `fresh`: whether the newest `dispatch.db`/`-wal`/`-shm`
 * mtime is within the freshness threshold (`fresh === false` is the ledger stale criterion; `null`
 * means the mtime could not be read). The patrol never throws from this read; the ticket-scope
 * heuristic is the fallback and `degraded` marks every state except fresh `ok`.
 */
async function readLedger({ dataRoot, deps, nowMs = Date.now(), staleMs = LEDGER_STALE_MS }) {
  if (typeof dataRoot !== 'string' || dataRoot === '') {
    return { state: 'skipped', present: false, dispatches: 0, rows: [], fresh: null, ageMs: null, degraded: true }
  }
  const env = deps.ledgerEnv ?? process.env
  const options = { dataRoot, env }
  if (typeof deps.ledgerBinary === 'string' && deps.ledgerBinary !== '') options.binary = deps.ledgerBinary
  let ageMs = null
  try {
    const stat = deps.statLedger ?? statSync
    // WAL writes (advance's event cursor, state transitions) land in `-wal` before a checkpoint
    // touches the main database; the newest of the three files is the ledger's real activity time.
    const newest = Math.max(
      ...[
        join(dataRoot, 'dispatch.db'),
        join(dataRoot, 'dispatch.db-wal'),
        join(dataRoot, 'dispatch.db-shm'),
      ]
        .map(path => {
          try {
            return Number(stat(path).mtimeMs)
          } catch {
            return Number.NaN
          }
        })
        .filter(Number.isFinite),
    )
    ageMs = Number.isFinite(newest) ? Math.max(0, nowMs - newest) : null
  } catch {
    ageMs = null
  }
  try {
    const result = await listDispatches(options)
    if (result.ok !== true) {
      return {
        state: 'unavailable',
        present: false,
        dispatches: 0,
        rows: [],
        fresh: null,
        ageMs,
        degraded: true,
        reason: result.message ?? result.code ?? 'ledger query failed',
      }
    }
    const rows = Array.isArray(result.dispatches) ? result.dispatches : []
    const present = result.present === true
    if (!present) {
      return {
        state: 'absent',
        present: false,
        dispatches: 0,
        rows,
        fresh: null,
        ageMs,
        degraded: true,
        reason: 'dispatch.db 不存在或没有 dispatch 表',
      }
    }
    const fresh = ageMs === null ? null : ageMs <= staleMs
    return {
      state: 'ok',
      present: true,
      dispatches: rows.length,
      rows,
      fresh,
      ageMs,
      degraded: fresh !== true,
      ...(fresh === false ? { reason: '账本超过新鲜度阈值未更新' } : {}),
      ...(fresh === null ? { reason: '无法读取 dispatch.db 的 mtime' } : {}),
    }
  } catch (error) {
    return { state: 'unavailable', present: false, dispatches: 0, rows: [], fresh: null, ageMs, degraded: true, reason: messageOf(error) }
  }
}

/** Last few KB of a log, for a cause hint; a missing log is simply no hint. */
async function readTail(path, readFileImpl) {
  if (typeof path !== 'string' || path === '') return ''
  const reader = readFileImpl ?? readFile
  try {
    const text = await reader(path, 'utf8')
    return String(text).slice(-4000)
  } catch {
    return ''
  }
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
