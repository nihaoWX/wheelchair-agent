/**
 * Held dispatch: when the provider is out of credit or rate limited, a dispatch is not thrown away —
 * it is written to `<dataRoot>/records/held.json` with everything needed to run it later, and released
 * automatically once the preflight says the provider is usable again (or immediately with `--force`).
 *
 * The key is derived from the kind + project + thread + task text, so re-issuing the same dispatch
 * while it is still held returns the same record instead of queueing the work twice.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { addEntry, KIND_ANOMALY } from '../../shared/box.js'
import { appendEntryDetail } from './box-update.js'
import { CAUSE_LABELS } from './cause.js'
import { preflight as runPreflight } from './preflight.js'

export const HELD_FILE = 'held.json'
/** Re-probe a held task every 15 minutes, per the spec. */
export const HELD_PROBE_MS = 15 * 60 * 1000
export const HELD_REMIND_MS = 24 * 60 * 60 * 1000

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

export async function writeHeld(dataRoot, ledger) {
  if (typeof dataRoot !== 'string' || dataRoot === '') return
  const file = join(dataRoot, 'records', HELD_FILE)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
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
  const ledger = await readHeld(dataRoot, log)
  const existing = ledger.tasks[id]
  if (existing !== undefined && existing.state === 'held') return { record: existing, fresh: false }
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
}

/** Operator override: mark a held task for immediate release on the next tick (`--force`). */
export async function releaseHeld({ dataRoot, id, now = new Date().toISOString(), by = 'operator --force', log = () => {} }) {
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
}

/**
 * One held tick. `release(record)` performs the real dispatch and returns
 * `{ok:true, id}` or `{ok:false, reason}`; tests inject it, production uses `releaseHeldTask`.
 */
export async function tickHeld({
  dataRoot,
  now = new Date().toISOString(),
  preflight = () => runPreflight(),
  release,
  only,
  log = () => {},
} = {}) {
  const counts = { probed: 0, released: 0, waiting: 0, reminders: 0, failed: 0 }
  const at = new Date(now).toISOString()
  const nowMs = Date.parse(at)
  const ledger = await readHeld(dataRoot, log)
  const records = Object.values(ledger.tasks).filter(
    record => record?.state === 'held' && (only === undefined || record.id === only),
  )
  if (records.length === 0) return counts
  let dirty = false
  for (const record of records) {
    if (Date.parse(record.nextAt) > nowMs) continue
    const forced = record.force === true
    if (!forced) counts.probed += 1
    const verdict = forced
      ? { result: 'ok', reason: 'operator --force：不等 provider' }
      : await preflight()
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
      dirty = true
      counts.waiting += 1
      log(`held ${record.id}: provider ok, but no releaser is wired; retried next tick`)
    } else {
      let result
      try {
        result = await release(record)
      } catch (error) {
        result = { ok: false, reason: error?.message ?? String(error) }
      }
      if (result?.ok === true) {
        record.state = 'released'
        record.nextAt = null
        record.releasedAt = at
        record.releasedBy = record.force === true ? 'operator --force' : 'provider recovery'
        record.releasedId = result.id ?? null
        record.history.push({ at, event: 'released', id: result.id ?? null })
        dirty = true
        counts.released += 1
        log(`held ${record.id}: released as ${result.id ?? '?'}`)
      } else {
        record.nextAt = iso(nowMs + HELD_PROBE_MS)
        record.updatedAt = at
        record.history.push({ at, event: 'error', reason: result?.reason ?? 'release failed', nextAt: record.nextAt })
        dirty = true
        counts.failed += 1
        log(`held ${record.id}: release failed (${result?.reason ?? 'unknown'}); next probe ${record.nextAt}`)
      }
    }
    record.updatedAt = at
    if (record.state === 'held' && nowMs - Date.parse(record.reminderAt) >= HELD_REMIND_MS) {
      record.reminderAt = at
      record.history.push({ at, event: 'reminder' })
      dirty = true
      counts.reminders += 1
      const line = `仍在挂起：${record.reason}（${CAUSE_LABELS[record.cause] ?? record.cause}），已等待 ${Math.round((nowMs - Date.parse(record.createdAt)) / 3_600_000)} 小时，下次探测 ${record.nextAt}。`
      await noteHeld({ dataRoot, record, line, now: at, log })
    }
  }
  if (dirty) await writeHeld(dataRoot, ledger)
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

/** Operator stop for held work, paired with `retry --stop` / `--stop-all`. */
export async function stopHeld({ dataRoot, id, all = false, now = new Date().toISOString(), log = () => {} } = {}) {
  const ledger = await readHeld(dataRoot, log)
  let stopped = 0
  for (const record of Object.values(ledger.tasks)) {
    if (record?.state !== 'held') continue
    if (!all && String(record.id) !== String(id)) continue
    record.state = 'stopped'
    record.stopReason = 'operator stop'
    record.nextAt = null
    record.updatedAt = now
    record.history.push({ at: now, event: 'stop', by: all ? 'operator --stop-all' : 'operator --stop' })
    stopped += 1
  }
  if (stopped > 0) await writeHeld(dataRoot, ledger)
  return { stopped }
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
