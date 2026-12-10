/**
 * The two mailbox writes the Rust core does not expose: append a line to an entry's body, and update
 * an entry's title/detail/status in place.
 *
 * The mailbox itself lives in Rust (`crates/wca-core/src/mailbox.rs`) and its operation set has no
 * "update" verb — `add`/`resolve`/`reopen`/`remind` cannot rewrite `detail` or `title`. An interruption
 * is one anomaly whose title carries the next retry time and whose body grows by one line per attempt,
 * so the supervisor needs exactly those two writes. This module performs them by read-modify-writing
 * `box.jsonl` under the same `box.lock` the core uses, with the same stale-reap and timeout rules, and
 * the same 1 KB clamp/truncation note.
 *
 * It is deliberately tiny: add/list/search/get/resolve/reopen/remind stay in `src/shared/box.js`.
 */
import { randomUUID } from 'node:crypto'
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { resolveBoxRoot } from '../../shared/box.js'

const LOCK_FILE = 'box.lock'
const BOX_FILE = 'box.jsonl'
const CURSOR_FILE = 'cursor.json'
const LOCK_STALE_MS = 30_000
const LOCK_TIMEOUT_MS = 10_000
const LOCK_RETRY_MS = 10
/** Same byte cap the Rust side enforces; the appended line must not silently push it over. */
export const DETAIL_LIMIT = 1024

/**
 * Append `line` to entry `id`'s detail. Returns `false` when the entry is gone (the caller may then
 * re-create it); a lock that cannot be taken within the timeout throws with `code: 'busy'`.
 */
export async function appendEntryDetail(root, { id, line, now = new Date().toISOString() } = {}) {
  const box = typeof root === 'string' && root !== '' ? resolveBoxRoot({ home: root }) : resolveBoxRoot({})
  const dir = box.dir
  const file = join(dir, BOX_FILE)
  const text = String(line ?? '').trim()
  if (id === undefined || id === null || String(id) === '' || text === '') return false
  return withBoxLock(dir, async () => {
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
    const lines = raw.split('\n')
    let found = false
    const changedAt = now
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const body = lines[index].trim()
      if (body === '') continue
      let entry
      try {
        entry = JSON.parse(body)
      } catch {
        continue
      }
      if (String(entry?.id ?? '') !== String(id)) continue
      const before = typeof entry.detail === 'string' ? entry.detail : ''
      entry.detail = clampDetail(before === '' ? text : `${before}\n${text}`)
      entry.updatedAt = changedAt
      lines[index] = JSON.stringify(entry)
      found = true
      break
    }
    if (!found) return false
    await writeEntries(dir, file, lines)
    return true
  })
}

/**
 * Rewrite one entry's title / detail / status in place. Omitted fields keep their stored value; the
 * status may be `open`, `read` or `resolved` (the manual states; `auto` is system-only and is
 * rejected); `by`/`note` are recorded on an `open` transition as `reopenedBy`/`reopenNote`, and the
 * id is dropped from the reminder cursor, matching the core's reopen. A transition to the state the
 * entry already has is a no-op (no `reopenedAt` bump, no rewrite), also matching the core. Returns
 * `false` for an unknown id so the caller can re-create the entry instead of silently dropping the
 * update.
 */
export async function updateEntry(root, { id, title, detail, status, by, note, now = new Date().toISOString() } = {}) {
  const box = typeof root === 'string' && root !== '' ? resolveBoxRoot({ home: root }) : resolveBoxRoot({})
  const dir = box.dir
  const file = join(dir, BOX_FILE)
  if (id === undefined || id === null || String(id) === '') return false
  if (status !== undefined && status !== 'open' && status !== 'read' && status !== 'resolved') return false
  return withBoxLock(dir, async () => {
    const lines = await readLines(file)
    if (lines === null) return false
    let found = false
    let reopened = false
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const body = lines[index].trim()
      if (body === '') continue
      let entry
      try {
        entry = JSON.parse(body)
      } catch {
        continue
      }
      if (String(entry?.id ?? '') !== String(id)) continue
      let changed = false
      if (title !== undefined) {
        entry.title = String(title)
        changed = true
      }
      if (detail !== undefined) {
        entry.detail = clampDetail(detail)
        changed = true
      }
      const previous = entry.status
      if (status !== undefined && status !== previous) {
        if (status === 'resolved') {
          entry.status = 'resolved'
          entry.resolvedAt = now
          delete entry.readAt
          delete entry.readBy
          delete entry.readNote
          delete entry.autoAt
          delete entry.autoReason
        } else if (status === 'read') {
          entry.status = 'read'
          entry.readAt = now
          delete entry.resolvedAt
          delete entry.resolvedBy
          delete entry.resolution
          delete entry.autoAt
          delete entry.autoReason
        } else if (status === 'open') {
          entry.status = 'open'
          delete entry.resolvedAt
          delete entry.resolvedBy
          delete entry.resolution
          delete entry.readAt
          delete entry.readBy
          delete entry.readNote
          delete entry.autoAt
          delete entry.autoReason
          // This writer bypasses the core, so it must carry the same reopen bookkeeping: expiry is
          // measured from the newest of createdAt/reopenedAt, and a reopen without it would be
          // expired again by the very next read.
          reopened = true
          entry.reopenedAt = now
          if (by !== undefined && String(by) !== '') entry.reopenedBy = String(by)
          if (note !== undefined && String(note) !== '') entry.reopenNote = String(note)
        }
        changed = true
      }
      if (!changed) {
        found = true
        return true
      }
      entry.updatedAt = now
      lines[index] = JSON.stringify(entry)
      found = true
      break
    }
    if (!found) return false
    await writeEntries(dir, file, lines)
    if (reopened) await forgetCursorId(dir, String(id), now)
    return true
  })
}

/**
 * Drop one id from `cursor.json` after a reopen. The core does this so a reopened entry is a new
 * reminder again; this direct writer must match, or a reopened card stays silent in `remind` until
 * the cursor is rebuilt.
 */
async function forgetCursorId(dir, id, now) {
  const file = join(dir, CURSOR_FILE)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    return
  }
  const ids = payload?.ids
  if (ids === null || typeof ids !== 'object' || !Object.prototype.hasOwnProperty.call(ids, id)) return
  delete ids[id]
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify({ ...payload, ids, updatedAt: now }, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

async function readLines(file) {
  try {
    return (await readFile(file, 'utf8')).split('\n')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/** Unique temp name: two writers in the same process must not share a temp path. */
async function writeEntries(dir, file, lines) {
  const temporary = join(dir, `${BOX_FILE}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`)
  await writeFile(temporary, `${lines.filter(item => item.trim() !== '').join('\n')}\n`, { mode: 0o644 })
  await rename(temporary, file)
}

/** Same truncation contract as `clamp_detail()` in the Rust core. */
export function clampDetail(detail) {
  const value = String(detail ?? '')
  if (Buffer.byteLength(value, 'utf8') <= DETAIL_LIMIT) return value
  let end = value.length
  while (end > 0 && Buffer.byteLength(value.slice(0, end), 'utf8') > DETAIL_LIMIT) end -= 1
  const dropped = Buffer.byteLength(value.slice(end), 'utf8')
  return `${value.slice(0, end)}\n…[truncated ${dropped} bytes of ${Buffer.byteLength(value, 'utf8')}]`
}

async function withBoxLock(dir, work) {
  const path = join(dir, LOCK_FILE)
  const started = Date.now()
  for (;;) {
    let handle
    try {
      handle = await openLock(path)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      await reapStale(path)
      if (Date.now() - started >= LOCK_TIMEOUT_MS) {
        const busy = new Error(`timed out after ${LOCK_TIMEOUT_MS}ms waiting for the wca-box lock ${path}`)
        busy.code = 'busy'
        throw busy
      }
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
      continue
    }
    try {
      return await work()
    } finally {
      await handle.close().catch(() => {})
      await unlink(path).catch(() => {})
    }
  }
}

async function openLock(path) {
  const handle = await open(path, 'wx', 0o644)
  await handle.write(`${process.pid}\n`)
  return handle
}

async function reapStale(path) {
  try {
    const info = await stat(path)
    if (Date.now() - info.mtimeMs >= LOCK_STALE_MS) await unlink(path)
  } catch {
    // A lock that vanished between EEXIST and stat is already free.
  }
}
