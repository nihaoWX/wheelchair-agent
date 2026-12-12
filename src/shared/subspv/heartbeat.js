/**
 * The host's own heartbeat: proof that its subspv PLUGINS mounted, not just that the process lives.
 *
 * 12-05: the host process lived and the port answered, but the plugins never mounted
 * (`subspv-watch needs a project`, `subspv-tools needs stateDir`). `status` said `running`, so nobody
 * restarted it, and the queue was consumed by nobody. The lifecycle's other facts cannot see this: the
 * pid is alive and the HTTP check answers, because the web server is dsh's, not the plugins'.
 *
 * Only the consumer plugin can produce this evidence: its `apply()` throws when `project`/`stateDir`/
 * `ctx.subspvWatch` are missing — the exact accident's failure mode — so a heartbeat file means those
 * checks passed and the plugin is mounted. The consumer writes it on its OWN timer, not inside
 * `pollOnce`: `pollOnce` awaits a whole task (`ask`), so a tick-driven heartbeat would go stale during
 * any task longer than the threshold and report a healthy host as crippled.
 *
 * Location: `<stateDir>/subspv/heartbeat.json`, i.e. the same root the consumer polls
 * (`queueRootOf({project, stateDir})`) and the same root readers resolve from the deployment entry
 * (`subspvRootOf({project, entry})`). That is deliberately NOT `subspvPaths().subspvRoot` (the SPV
 * instance's ledger dir): on a `deployment add`-style registration the two differ, and reading the
 * shared ledger dir would look for a heartbeat the host never wrote there and call every host crippled.
 * On the single-directory layout they coincide.
 *
 * The file is small and self-describing, so a person can read it: `{pid, project, stateDir, at}`.
 * `readHeartbeat` answers `ok|stale|foreign|absent|corrupt`; `foreign` names which of pid/project/
 * stateDir disagrees, because "somebody's heartbeat" is not evidence for THIS host.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Three consumer write intervals (5 s) is the fuse: a mounted plugin cannot miss it by scheduling. */
export const HEARTBEAT_STALE_MS = 15_000

const FILE = 'heartbeat.json'

/** `<root>/heartbeat.json`; the caller owns `root` (see the location note above). */
export function heartbeatPathOf(root) {
  return join(String(root), FILE)
}

function text(value) {
  return String(value ?? '').trim()
}

/** A directory is the same directory with or without a trailing slash; compare it that way. */
function dirKey(value) {
  return text(value).replace(/\/+$/, '')
}

/** `8s` / `1m 05s`, for the reason sentence. */
function ageText(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

/**
 * Write the heartbeat atomically (temp + rename, like the ledger): a half-written file would read as
 * `corrupt` and turn a healthy host into a false alarm. `now` is injectable so tests never sleep.
 *
 * Throws when the write fails; the consumer turns that into one warning, never a crash.
 */
export async function writeHeartbeat(root, { pid, project, stateDir, now = new Date() } = {}) {
  const dir = text(root)
  if (dir === '') throw new Error('writeHeartbeat needs the subspv root directory')
  const at = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  if (!Number.isFinite(Date.parse(at))) throw new Error(`writeHeartbeat got an unusable timestamp ${JSON.stringify(now)}`)
  const record = { pid: Number.isInteger(pid) && pid > 0 ? pid : null, project: text(project), stateDir: text(stateDir), at }
  await mkdir(dir, { recursive: true })
  const file = heartbeatPathOf(dir)
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await rename(temp, file)
  return { file, record }
}

/**
 * Read and judge the heartbeat. `pid`/`project`/`stateDir` are the EXPECTED values when the caller
 * knows them; a known value that disagrees makes the heartbeat `foreign`, never `ok`.
 *
 * A heartbeat whose `at` is in the future beyond the threshold is `corrupt`, not fresh: a wrong clock
 * is not evidence that the plugins mounted now.
 */
export async function readHeartbeat(root, { now = Date.now(), staleMs = HEARTBEAT_STALE_MS, pid, project, stateDir } = {}) {
  const dir = text(root)
  const file = dir === '' ? '' : heartbeatPathOf(dir)
  const missing = path => ({ kind: 'absent', record: null, ageMs: null, path, reason: `no heartbeat at ${path}` })
  if (file === '') return missing('(no subspv root)')
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return missing(file)
    return { kind: 'corrupt', record: null, ageMs: null, path: file, reason: `cannot read ${file}: ${error?.message ?? error}` }
  }
  let value
  try {
    value = JSON.parse(raw)
  } catch (error) {
    return { kind: 'corrupt', record: null, ageMs: null, path: file, reason: `${file} is not valid JSON: ${error?.message ?? error}` }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'corrupt', record: null, ageMs: null, path: file, reason: `${file} is not a JSON object` }
  }
  const record = {
    pid: Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null,
    project: text(value.project),
    stateDir: text(value.stateDir),
    at: text(value.at),
  }
  const at = Date.parse(record.at)
  if (!Number.isFinite(at)) {
    return { kind: 'corrupt', record, ageMs: null, path: file, reason: `${file} has no usable "at" timestamp` }
  }
  const nowMs = now instanceof Date ? now.getTime() : Number(now)
  if (!Number.isFinite(nowMs)) return { kind: 'corrupt', record, ageMs: null, path: file, reason: `readHeartbeat got an unusable clock ${JSON.stringify(now)}` }
  const wide = Number.isFinite(staleMs) && staleMs > 0 ? staleMs : HEARTBEAT_STALE_MS
  const ageMs = nowMs - at
  if (ageMs > wide) {
    return { kind: 'stale', record, ageMs, path: file, reason: `its last heartbeat was ${ageText(ageMs)} ago (${file})` }
  }
  if (-ageMs > wide) {
    return { kind: 'corrupt', record, ageMs, path: file, reason: `${file} is dated ${ageText(-ageMs)} in the future` }
  }
  const expected = { pid, project, stateDir }
  if (expected.pid !== undefined && expected.pid !== null && record.pid !== null && record.pid !== expected.pid) {
    return { kind: 'foreign', record, ageMs, path: file, reason: `its heartbeat comes from pid ${record.pid}, not the recorded pid ${expected.pid}` }
  }
  if (text(expected.project) !== '' && record.project !== '' && dirKey(record.project) !== dirKey(expected.project)) {
    return { kind: 'foreign', record, ageMs, path: file, reason: `its heartbeat is for project ${record.project}, not ${text(expected.project)}` }
  }
  if (text(expected.stateDir) !== '' && record.stateDir !== '' && dirKey(record.stateDir) !== dirKey(expected.stateDir)) {
    return { kind: 'foreign', record, ageMs, path: file, reason: `its heartbeat is for stateDir ${record.stateDir}, not ${text(expected.stateDir)}` }
  }
  return { kind: 'ok', record, ageMs, path: file, reason: null }
}
