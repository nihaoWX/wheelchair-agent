/**
 * The subspv host's lifecycle words, shared by `wheelchair-agent subspv status` and the liveness
 * patrol. They live in `shared/` rather than `cli/` because the patrol must not import the CLI (the
 * CLI owns `process.exit`, terminal formatting and the io globals); both callers read the same
 * `host.json` record and apply the same four-word rule, so there is exactly one definition of
 * "running" — the one the operator already sees in `subspv status`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

/**
 * The port recorded in a rendered overlay, or null when it has none (or does not exist). Shared for
 * the same reason as the lifecycle words: `subspv-ensure.js` is copied into the webui, where
 * `cli/subspv.js` is not installed.
 */
export function overlayPort(file) {
  if (!existsSync(file)) return null
  try {
    const match = readFileSync(file, 'utf8').match(/port:\s*(?:!!js[^\n]*?)?(\d{2,5})/)
    return match === null ? null : Number(match[1])
  } catch {
    return null
  }
}

/** A reason fits on one line: a parser error message may carry newlines of its own. */
export function oneLine(value) {
  return String(value).replace(/\s+/g, ' ').trim()
}

/** `true` when the pid exists (EPERM still means it exists), `null` when that cannot be told. */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'EPERM') return true
    if (error?.code === 'ESRCH') return false
    return null
  }
}

/**
 * Read the host record (`<subspvRoot>/host.json`, its own file because the slot ledger drops unknown
 * keys on every write). `unknown` is a real answer: a corrupt record is never treated as "no host",
 * because guessing either way is how the record turned into a lie.
 */
export async function readHostRecord(paths) {
  const file = paths?.hostPath
  if (file === undefined || file === null) return { kind: 'unknown', record: null, reason: 'the host record path is missing' }
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'absent', record: null }
    return { kind: 'unknown', record: null, reason: `cannot read ${file}: ${oneLine(error?.message ?? error)}` }
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { kind: 'unknown', record: null, reason: `${file} is not valid JSON: ${oneLine(error?.message ?? error)}` }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'unknown', record: null, reason: `${file} is not a JSON object` }
  }
  const port = Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 ? value.port : null
  const pid = Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null
  return { kind: 'record', record: { pid, port, startedAt: typeof value.startedAt === 'string' ? value.startedAt : null } }
}

/**
 * The four-word lifecycle `subspv status` promises. `portState` is `subspvHostState`'s facts.
 *
 * `running` needs two facts: the recorded pid is alive AND the HTTP check answers. A token in the
 * log, a slot in the ledger, or a live pid alone is never enough — the old report called a dead host
 * "running" precisely because the startup token outlived the process. `stale` means the record says
 * running but a fact disagrees; `unknown` means the ledger or the pid cannot be checked, and the
 * report says "cannot verify" instead of picking an answer.
 */
export function subspvLifecycle({ project, portState, record, alive = processAlive }) {
  const configured = portState?.configured === true
  const saved = record?.kind === 'record' ? record.record : null
  const base = {
    project,
    port: configured ? portState.port : saved?.port ?? 0,
    configured,
    pid: portState?.pid ?? null,
    url: portState?.url ?? null,
    check: portState?.check ?? null,
    holder: portState?.holder ?? null,
    portState: portState?.state ?? 'unconfigured',
    mine: portState?.mine === true,
    record: saved,
    reason: null,
  }
  if (record?.kind === 'unknown') {
    return { ...base, state: 'unknown', reason: record.reason ?? 'the host record could not be read' }
  }
  if (saved === null) {
    // No record: only positive evidence of a live, answering host of ours may say "running".
    if (base.mine && base.check !== null) return { ...base, state: 'running' }
    if (base.mine) return { ...base, state: 'stale', reason: `our listener pid ${base.pid} answers nothing on port ${base.port}` }
    return { ...base, state: 'stopped' }
  }
  if (configured && saved.port !== null && saved.port !== base.port) {
    return { ...base, state: 'stale', reason: `the record is for port ${saved.port}, but this project now uses ${base.port}` }
  }
  if (saved.pid === null) {
    // A record written by `start` may lack a pid (`ss` was unreadable). The HTTP answer on the recorded
    // port is then the only fact left, and it is enough to keep calling the host running.
    if (base.portState === 'occupied' && !base.mine) {
      return { ...base, state: 'stale', reason: `pid ${base.pid} holds port ${base.port}, but the record names no pid` }
    }
    if (base.check !== null) return { ...base, state: 'running' }
    return { ...base, state: 'stale', reason: `the record names no pid, and nothing answers on port ${base.port}` }
  }
  const aliveAnswer = alive(saved.pid)
  if (aliveAnswer === null) {
    return { ...base, state: 'unknown', reason: `cannot check whether the recorded pid ${saved.pid} is alive` }
  }
  if (aliveAnswer === false) {
    return { ...base, state: 'stale', reason: `the recorded pid ${saved.pid} is gone on port ${base.port}` }
  }
  if (base.check === null) {
    return { ...base, state: 'stale', reason: `the recorded pid ${saved.pid ?? '(unknown)'} is alive, but nothing answers on port ${base.port}` }
  }
  if (base.pid !== null && saved.pid !== null && base.pid !== saved.pid) {
    return { ...base, state: 'stale', reason: `pid ${saved.pid} is alive, but pid ${base.pid} holds port ${base.port}` }
  }
  return { ...base, state: 'running' }
}
