/**
 * Held dispatch: when the provider is out of credit or rate limited, a dispatch is not thrown away —
 * it is written to `<dataRoot>/records/held.json` with everything needed to run it later, and released
 * automatically once the preflight says the provider is usable again (or immediately with `--force`).
 *
 * The key is derived from the kind + project + thread + task text, so re-issuing the same dispatch
 * while it is still held returns the same record instead of queueing the work twice.
 *
 * Release is cross-process (the inbox watcher and `wheelchair-agent retry --force` are different
 * processes), so it is exactly-once: under `<records>/held.lock` a due record is *claimed* (state
 * `releasing`) and persisted before the dispatch runs. A crash after the claim therefore leaves a
 * record that is never auto-redispatched — at-most-once on crash is deliberate, double dispatch is not.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { addEntry, KIND_ANOMALY } from '../../shared/box.js'
import { appendEntryDetail, updateEntry } from './box-update.js'
import { CAUSE_LABELS } from './cause.js'
import { preflight as runPreflight } from './preflight.js'

export const HELD_FILE = 'held.json'
/** Re-probe a held task every 15 minutes, per the spec. */
export const HELD_PROBE_MS = 15 * 60 * 1000
export const HELD_REMIND_MS = 24 * 60 * 60 * 1000

const LOCK_DIR = 'held.lock'
const LOCK_STALE_MS = 30_000
const LOCK_TIMEOUT_MS = 10_000
const LOCK_RETRY_MS = 20
/** How long another process may hold `releasing` before it is treated as a crash, not in-flight. */
const RELEASE_GRACE_MS = 5 * 60 * 1000

function emptyLedger() {
  return { version: 1, tasks: {} }
}

export async function readHeld(dataRoot, log = () => {}) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return emptyLedger()
  const file = join(dataRoot, 'records', HELD_FILE)
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return emptyLedger()
    if (value.tasks === null || typeof value.tasks !== 'object' || Array.isArray(value.tasks)) value.tasks = {}
    return value
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`warning: held ledger ${file} is unreadable (${error?.message ?? error}); starting empty`)
    return emptyLedger()
  }
}

/** Atomic, unique temp name: a crash cannot leave two writers sharing `…<pid>.<ms>.tmp`. */
export async function writeHeld(dataRoot, ledger) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return
  const file = join(dataRoot, 'records', HELD_FILE)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

/**
 * The cross-process lock: a directory (`mkdir` is atomic on every supported filesystem). A lock left
 * by a crashed process is reaped after 30s; a lock that cannot be taken within 10s throws `busy`.
 */
async function withHeldLock(dataRoot, work) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return work()
  const records = join(dataRoot, 'records')
  await mkdir(records, { recursive: true })
  const path = join(records, LOCK_DIR)
  const started = Date.now()
  for (;;) {
    try {
      await mkdir(path)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(path)
        if (Date.now() - info.mtimeMs >= LOCK_STALE_MS) await rmdir(path)
      } catch {
        // The holder may have released between EEXIST and stat; retry immediately.
      }
      if (Date.now() - started >= LOCK_TIMEOUT_MS) {
        const busy = new Error(`timed out after ${LOCK_TIMEOUT_MS}ms waiting for the held lock ${path}`)
        busy.code = 'busy'
        throw busy
      }
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  try {
    return await work()
  } finally {
    await rmdir(path).catch(() => {})
  }
}

/** Stable id: same task held twice is the same record, so a retried dispatch cannot duplicate work. */
export function heldId({ kind, project, thread, task }) {
  const digest = createHash('sha256')
    .update([kind, project, thread, task].join('\u0000'))
    .digest('hex')
    .slice(0, 12)
  return `held-${shape(kind)}-${digest}`
}

function shape(kind) {
  return kind === 'subspv' ? 'subspv' : 'worker'
}

/** The mailbox title, short enough for the box list and unique per task. */
export function heldTitle(record) {
  const text = String(record.payload?.task ?? record.payload?.goal ?? '').replace(/\s+/g, ' ').trim()
  return `已挂起（${record.reason}）：${text.slice(0, 120) || record.id}`
}

/**
 * Persist a held dispatch. Returns `{record, fresh}`; `fresh` is false when this exact task was
 * already held, which is how the dispatch tools stay idempotent.
 */
export async function holdTask({
  dataRoot,
  kind = 'worker',
  project = '',
  thread = 'main',
  payload = {},
  reason,
  cause,
  now = new Date().toISOString(),
  log = () => {},
}) {
  const taskText = String(payload.task ?? payload.goal ?? '')
  const id = heldId({ kind, project, thread, task: taskText })
  return withHeldLock(dataRoot, async () => {
    const ledger = await readHeld(dataRoot, log)
    const existing = ledger.tasks[id]
    if (existing !== undefined && (existing.state === 'held' || existing.state === 'releasing')) {
      return { record: existing, fresh: false }
    }
    const record = {
      id,
      kind: shape(kind),
      project,
      thread,
      payload,
      reason,
      cause: cause ?? reason,
      state: 'held',
      createdAt: now,
      updatedAt: now,
      nextAt: iso(Date.parse(now) + HELD_PROBE_MS),
      reminderAt: now,
      history: [{ at: now, event: 'held', reason }],
    }
    try {
      const entry = await addEntry(dataRoot, {
        kind: KIND_ANOMALY,
        title: heldTitle(record),
        detail: `provider 不可用（${CAUSE_LABELS[record.cause] ?? record.cause}），任务已挂起而不是丢弃；恢复后自动释放，或 \`wheelchair-agent retry --force\` 立即放行。`,
        ...(project === '' ? {} : { project }),
        thread,
        source: 'held',
        now,
      })
      record.boxId = entry.id
    } catch (error) {
      log(`warning: held ${id}: could not create anomaly (${error?.message ?? error})`)
    }
    ledger.tasks[id] = record
    await writeHeld(dataRoot, ledger)
    log(`held ${id}: ${reason}; next probe ${record.nextAt}`)
    return { record, fresh: true }
  })
}

/** Operator override: mark a held task for immediate release on the next tick (`--force`). */
export async function releaseHeld({ dataRoot, id, now = new Date().toISOString(), by = 'operator --force', log = () => {} }) {
  return withHeldLock(dataRoot, async () => {
    const ledger = await readHeld(dataRoot, log)
    const record = ledger.tasks[id]
    if (record === undefined) return { record: null, released: false }
    if (record.state !== 'held') return { record, released: false }
    record.nextAt = now
    record.force = true
    record.updatedAt = now
    record.history.push({ at: now, event: 'force', by })
    await writeHeld(dataRoot, ledger)
    return { record, released: true }
  })
}

/**
 * One held tick. `release(record)` performs the real dispatch and returns
 * `{ok:true, id}` or `{ok:false, reason}`; tests inject it, production uses `releaseHeldTask`.
 *
 * Each record is claimed (`releasing`) and persisted before `release()` runs; the dispatch itself
 * happens outside the lock. A second tick — in this process or another — sees `releasing` and skips
 * it, so exactly one dispatch wins. A record left `releasing` by a crash is never retried: the tick
 * counts it as abandoned and says so once, because "at most once" is the safe side of a crash.
 */
export async function tickHeld({
  dataRoot,
  now = new Date().toISOString(),
  preflight = () => runPreflight(),
  release,
  only,
  log = () => {},
} = {}) {
  const counts = { probed: 0, released: 0, waiting: 0, reminders: 0, failed: 0, abandoned: 0 }
  const at = new Date(now).toISOString()
  const nowMs = Date.parse(at)
  const claimed = []
  const abandoned = []
  const due = []
  const releasedCards = []
  const stoppedCards = []
  // Phase one: classify `releasing` records and collect the due ones. The provider probe is slow
  // (up to 8s per slot) and must not hold the ledger lock, or `retry --force` would block behind it.
  await withHeldLock(dataRoot, async () => {
    const ledger = await readHeld(dataRoot, log)
    let dirty = false
    for (const record of Object.values(ledger.tasks)) {
      if (record === null || typeof record !== 'object') continue
      if (only !== undefined && record.id !== only) continue
      if (record.state === 'releasing') {
        const releasingMs = Date.parse(record.releasingAt ?? '')
        if (Number.isFinite(releasingMs) && nowMs - releasingMs < RELEASE_GRACE_MS) {
          // Another process claimed it moments ago and is dispatching right now: wait, do not call
          // it a crash (that would page on a healthy concurrent release).
          counts.waiting += 1
          continue
        }
        if (record.abandonedNoted !== true) {
          record.abandonedNoted = true
          record.history.push({ at, event: 'abandoned', reason: 'crash after claim; never auto-redispatched' })
          dirty = true
          counts.abandoned += 1
          abandoned.push(record)
        }
        continue
      }
      if (record.state !== 'held') continue
      if (Date.parse(record.nextAt) > nowMs) continue
      due.push({ id: record.id, nextAt: record.nextAt, forced: record.force === true })
    }
    if (dirty) await writeHeld(dataRoot, ledger)
  })
  // Phase two: probe outside the lock. A forced record needs no probe; a probe that throws means
  // "cannot confirm the provider", which is a wait, never a release.
  const verdicts = new Map()
  for (const item of due) {
    if (item.forced) {
      verdicts.set(item.id, { result: 'ok', reason: 'operator --force：不等 provider' })
      continue
    }
    counts.probed += 1
    try {
      verdicts.set(item.id, await preflight())
    } catch (error) {
      verdicts.set(item.id, { result: 'network', reason: `preflight threw: ${messageOf(error)}` })
    }
  }
  // Phase three: settle under the lock. Only the state observed in phase one can be claimed; if a
  // concurrent tick already moved/released it, this tick leaves it alone (exactly-once dispatch).
  await withHeldLock(dataRoot, async () => {
    const ledger = await readHeld(dataRoot, log)
    let dirty = false
    for (const item of due) {
      const record = ledger.tasks[item.id]
      if (record === undefined || record.state !== 'held') continue
      if (record.nextAt !== item.nextAt) continue
      const forced = item.forced === true
      const verdict = verdicts.get(item.id) ?? { result: 'network', reason: 'probe missing' }
      record.lastPreflight = { at, result: verdict.result, reason: verdict.reason }
      if (verdict.result !== 'ok') {
        record.nextAt = iso(nowMs + HELD_PROBE_MS)
        record.updatedAt = at
        record.history.push({ at, event: 'wait', cause: verdict.result, nextAt: record.nextAt })
        dirty = true
        counts.waiting += 1
        log(`held ${record.id}: still ${verdict.result}; next probe ${record.nextAt}`)
      } else if (typeof release !== 'function') {
        record.nextAt = iso(nowMs + HELD_PROBE_MS)
        record.updatedAt = at
        record.history.push({ at, event: 'wait', cause: 'no-releaser', nextAt: record.nextAt })
        dirty = true
        counts.waiting += 1
        log(`held ${record.id}: provider ok, but no releaser is wired; retried next tick`)
      } else {
        // Claim before dispatch: persisted under the lock, so a concurrent tick cannot also claim it.
        record.state = 'releasing'
        record.releasingAt = at
        record.releaseBy = forced ? 'operator --force' : 'provider recovery'
        record.updatedAt = at
        record.history.push({ at, event: 'releasing', by: record.releaseBy })
        claimed.push(record)
        dirty = true
      }
    }
    if (dirty) await writeHeld(dataRoot, ledger)
  })
  for (const record of abandoned) {
    await noteHeld({
      dataRoot,
      record,
      line: `释放中断：上一个进程在 dispatch 前后退出。为避免重复派单，本记录不会自动重试；请检查工单，必要时重新派单或用 --force 重新挂起。`,
      now: at,
      log,
    })
  }
  for (const record of claimed) {
    let result
    try {
      result = await release(record)
    } catch (error) {
      result = { ok: false, reason: messageOf(error) }
    }
    await withHeldLock(dataRoot, async () => {
      const ledger = await readHeld(dataRoot, log)
      const current = ledger.tasks[record.id]
      if (current === undefined || current.state !== 'releasing') return
      if (result?.ok === true) {
        current.state = 'released'
        current.nextAt = null
        current.releasedAt = at
        current.releasedBy = record.releaseBy
        current.releasedId = result.id ?? null
        current.updatedAt = at
        current.history.push({ at, event: 'released', id: result.id ?? null })
        counts.released += 1
        releasedCards.push({ id: result.id ?? null, record: current })
        log(`held ${record.id}: released as ${result.id ?? '?'}`)
      } else if (current.stopRequested === true) {
        // The operator asked to stop while this release was in flight; it failed, so honour the stop
        // instead of reverting to another 15m probe the operator would never see resolved.
        current.state = 'stopped'
        current.stopReason = 'operator stop'
        current.nextAt = null
        current.updatedAt = at
        current.history.push({ at, event: 'stop', by: 'operator stop', reason: result?.reason ?? 'release failed' })
        counts.failed += 1
        stoppedCards.push(current)
        log(`held ${record.id}: release failed after operator stop; stopped`)
      } else {
        current.state = 'held'
        current.force = false
        current.nextAt = iso(nowMs + HELD_PROBE_MS)
        current.updatedAt = at
        current.history.push({ at, event: 'error', reason: result?.reason ?? 'release failed', nextAt: current.nextAt })
        counts.failed += 1
        log(`held ${record.id}: release failed (${result?.reason ?? 'unknown'}); next probe ${current.nextAt}`)
      }
      await writeHeld(dataRoot, ledger)
      if (current.state === 'held') {
        record.state = 'held'
        record.nextAt = current.nextAt
        record.history = current.history
      }
    })
    if (record.state === 'held') {
      // Reminders for a record whose release just failed are handled on its next due tick.
    }
  }
  for (const item of releasedCards) {
    await releasedCard(dataRoot, item.record, item.id, at, log)
  }
  for (const record of stoppedCards) {
    await stopHeldCard(dataRoot, record, at, log)
  }
  for (const record of Object.values((await readHeld(dataRoot, log)).tasks)) {
    if (record?.state !== 'held') continue
    if (only !== undefined && record.id !== only) continue
    // This pass only records the 24h reminder for records that stayed held because the provider is
    // still down; their `nextAt` has just been pushed out by the tick above, so it is not the gate.
    if (Date.parse(record.reminderAt ?? '') > nowMs - HELD_REMIND_MS) continue
    await withHeldLock(dataRoot, async () => {
      const ledger = await readHeld(dataRoot, log)
      const current = ledger.tasks[record.id]
      if (current === undefined || current.state !== 'held') return
      if (Date.parse(current.reminderAt ?? '') > nowMs - HELD_REMIND_MS) return
      current.reminderAt = at
      current.updatedAt = at
      current.history.push({ at, event: 'reminder' })
      counts.reminders += 1
      await writeHeld(dataRoot, ledger)
    })
    await noteHeld({
      dataRoot,
      record,
      line: `仍在挂起：${record.reason}（${CAUSE_LABELS[record.cause] ?? record.cause}），已等待 ${Math.round((nowMs - Date.parse(record.createdAt)) / 3_600_000)} 小时，下次探测 ${record.nextAt}。`,
      now: at,
      log,
    })
  }
  return counts
}

async function noteHeld({ dataRoot, record, line, now, log }) {
  if (typeof record.boxId === 'string' && record.boxId !== '') {
    try {
      if (await appendEntryDetail(dataRoot, { id: record.boxId, line, now })) return
    } catch (error) {
      log(`warning: held ${record.id}: append failed (${error?.message ?? error})`)
    }
  }
  try {
    const entry = await addEntry(dataRoot, {
      kind: KIND_ANOMALY,
      title: heldTitle(record),
      detail: line,
      ...(record.project === '' ? {} : { project: record.project }),
      thread: record.thread,
      source: 'held',
      now,
    })
    record.boxId = entry.id
  } catch (error) {
    log(`warning: held ${record.id}: could not create anomaly (${error?.message ?? error})`)
  }
}

/** The title of a stopped dispatch: no longer "已挂起", so it cannot promise an auto-release. */
function stoppedTitle(record) {
  const text = String(record.payload?.task ?? record.payload?.goal ?? '').replace(/\s+/g, ' ').trim()
  return `已停止（operator stop）：${text.slice(0, 120) || record.id}`
}

function releasedTitle(record, id) {
  const text = String(record.payload?.task ?? record.payload?.goal ?? '').replace(/\s+/g, ' ').trim()
  return `已释放（${id ?? 'unknown'}）：${text.slice(0, 120) || record.id}`
}

/**
 * A successful release closes the held card: it must not stay open saying "已挂起…恢复后自动释放".
 * Best-effort — the dispatch already happened, so a box failure is logged, not retried.
 */
async function releasedCard(dataRoot, record, id, now, log) {
  const line = `已释放：${id ?? 'unknown'}（worker 已派单）${record.stopRequested === true ? '；operator stop 请求时已释放' : ''}`
  if (typeof record.boxId === 'string' && record.boxId !== '') {
    try {
      // Close it, not just rename it: docs promise the released card stops being open.
      await updateEntry(dataRoot, { id: record.boxId, title: releasedTitle(record, id), status: 'resolved', now })
      await appendEntryDetail(dataRoot, { id: record.boxId, line, now })
    } catch (error) {
      log(`warning: held ${record.id}: could not close the released card (${messageOf(error)})`)
    }
    return
  }
  try {
    const created = await addEntry(dataRoot, {
      kind: KIND_ANOMALY,
      title: releasedTitle(record, id),
      detail: line,
      ...(record.project === '' ? {} : { project: record.project }),
      thread: record.thread,
      source: 'held',
      now,
    })
    if (typeof created?.id === 'string' && created.id !== '') {
      await updateEntry(dataRoot, { id: created.id, status: 'resolved', now })
    }
  } catch (error) {
    log(`warning: held ${record.id}: could not create the released card (${messageOf(error)})`)
  }
}

/**
 * A stopped dispatch must not leave a card saying "已挂起…恢复后自动释放": append the terminal
 * reason and replace the title with the stopped form. Best-effort — the ledger is already stopped.
 */
async function stopHeldCard(dataRoot, record, now, log) {
  const title = stoppedTitle(record)
  const detail = '不会自动重试：operator stop'
  if (typeof record.boxId === 'string' && record.boxId !== '') {
    try {
      await updateEntry(dataRoot, { id: record.boxId, title, now })
      await appendEntryDetail(dataRoot, { id: record.boxId, line: detail, now })
    } catch (error) {
      log(`warning: held ${record.id}: could not update the stopped card (${messageOf(error)})`)
    }
    return
  }
  try {
    await addEntry(dataRoot, {
      kind: KIND_ANOMALY,
      title,
      detail,
      ...(record.project === '' ? {} : { project: record.project }),
      thread: record.thread,
      source: 'held',
      now,
    })
  } catch (error) {
    log(`warning: held ${record.id}: could not create the stopped card (${messageOf(error)})`)
  }
}

/** Operator stop for held work, paired with `retry --stop` / `--stop-all`. */
export async function stopHeld({ dataRoot, id, all = false, now = new Date().toISOString(), log = () => {} } = {}) {
  const result = await withHeldLock(dataRoot, async () => {
    const ledger = await readHeld(dataRoot, log)
    const records = []
    let dirty = false
    for (const record of Object.values(ledger.tasks)) {
      if (record?.state === 'releasing') {
        if (all || String(record.id) === String(id)) {
          record.stopRequested = true
          record.stopReason = 'operator stop'
          record.updatedAt = now
          record.history.push({ at: now, event: 'stop-requested', by: all ? 'operator --stop-all' : 'operator --stop' })
          dirty = true
        }
        continue
      }
      if (record?.state !== 'held') continue
      if (!all && String(record.id) !== String(id)) continue
      record.state = 'stopped'
      record.stopReason = 'operator stop'
      record.nextAt = null
      record.updatedAt = now
      record.history.push({ at: now, event: 'stop', by: all ? 'operator --stop-all' : 'operator --stop' })
      records.push(record)
    }
    if (records.length > 0 || dirty) await writeHeld(dataRoot, ledger)
    return { stopped: records.length, records }
  })
  for (const record of result.records) await stopHeldCard(dataRoot, record, now, log)
  return { stopped: result.stopped }
}

export async function statusHeld({ dataRoot, log = () => {} } = {}) {
  const ledger = await readHeld(dataRoot, log)
  return Object.values(ledger.tasks)
    .filter(record => record !== null && typeof record === 'object')
    .sort((left, right) => (left.state === 'held' ? 0 : 1) - (right.state === 'held' ? 0 : 1) || String(left.createdAt).localeCompare(String(right.createdAt)))
}

function iso(ms) {
  return new Date(ms).toISOString()
}

function messageOf(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'unknown error'
}
