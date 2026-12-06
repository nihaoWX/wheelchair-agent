/**
 * The operator's stop marker for the request-layer retry plugin (`llm-retry-always`).
 *
 * `wheelchair-agent retry --stop-all` has to stop live sessions too, and a mounted plugin cannot be
 * reconfigured from another process. One file is the contract: the CLI writes
 * `<data root>/records/llm-retry-always.stop` and every plugin instance checks it before scheduling
 * the next retry, so a session that is already waiting out a 15m rung stops at its next failure
 * instead of at its next restart. Deleting the file (or `retry --resume-all`) re-enables retries.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** The marker, relative to the data root. */
export const LLM_RETRY_STOP_FILE = join('records', 'llm-retry-always.stop')

/** Absolute marker path for one data root. */
export function stopMarkerPath(dataRoot) {
  return join(dataRoot, LLM_RETRY_STOP_FILE)
}

/**
 * Read the marker. A missing file is `null`; an unreadable/corrupt one still counts as a stop (the
 * operator asked for it and a half-written file must not silently re-enable retries).
 */
export function readStopMarker({ dataRoot, path, readFile = readFileSync } = {}) {
  const file = path ?? stopMarkerPath(dataRoot)
  let text
  try {
    text = readFile(file, 'utf8')
  } catch (error) {
    return existsSync(file) ? { at: null, by: null, corrupt: true } : null
  }
  try {
    const parsed = JSON.parse(text)
    return {
      at: typeof parsed?.at === 'string' ? parsed.at : null,
      by: typeof parsed?.by === 'string' ? parsed.by : null,
    }
  } catch {
    return { at: null, by: null, corrupt: true }
  }
}

/** Write `{at, by}` atomically; returns the record the CLI printed. */
export function writeStopMarker({ dataRoot, by = 'retry --stop-all', now = new Date().toISOString() } = {}) {
  const file = stopMarkerPath(dataRoot)
  const record = { at: now, by }
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o644 })
  renameSync(temporary, file)
  return record
}

/** Remove the marker; `true` when one was present. */
export function clearStopMarker({ dataRoot } = {}) {
  const file = stopMarkerPath(dataRoot)
  if (!existsSync(file)) return false
  rmSync(file, { force: true })
  return true
}
