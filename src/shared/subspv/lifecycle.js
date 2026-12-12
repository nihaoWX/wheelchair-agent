/**
 * The subspv host's lifecycle words, shared by `wheelchair-agent subspv status` and the liveness
 * patrol. They live in `shared/` rather than `cli/` because the patrol must not import the CLI (the
 * CLI owns `process.exit`, terminal formatting and the io globals); both callers read the same
 * `host.json` record and apply the same four-word rule, so there is exactly one definition of
 * "running" — the one the operator already sees in `subspv status`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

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

/**
 * The kernel start time of `pid` (field 22 of `/proc/<pid>/stat`, in clock ticks since boot), or `null`
 * when it cannot be read. A pid alone is not identity: the kernel reuses numbers, and a record whose pid
 * now belongs to an unrelated process would otherwise keep saying `running`. The start time is what
 * distinguishes "the recorded process" from "a process that happens to have the same number".
 *
 * `WHEELCHAIR_PROC_ROOT` moves the whole tree, exactly like `cmdlineOfProcess` in `panel-instance.js`,
 * so a test can hand a fixture in without a real host.
 */
export function processStartTime(pid, { procRoot } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const root = String(procRoot ?? process.env.WHEELCHAIR_PROC_ROOT ?? '').trim() || '/proc'
  let value
  try {
    value = readFileSync(join(root, String(pid), 'stat'), 'utf8')
  } catch {
    return null
  }
  // `comm` (field 2) is parenthesized and may itself contain spaces or ')', so only the fields after it
  // are safe to split: field 3 (state) is index 0 there, which makes field 22 index 19.
  const close = value.lastIndexOf(')')
  if (close < 0) return null
  const fields = value.slice(close + 1).trim().split(/\s+/)
  const raw = fields[19]
  if (raw === undefined || !/^\d+$/.test(raw)) return null
  const ticks = Number(raw)
  return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : null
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
  // The pid's kernel start time, recorded when the record was written: the only fact that tells the
  // recorded process from a later process the kernel gave the same number.
  const pidStart = Number.isSafeInteger(value.pidStart) && value.pidStart > 0 ? value.pidStart : null
  return { kind: 'record', record: { pid, port, pidStart, startedAt: typeof value.startedAt === 'string' ? value.startedAt : null } }
}

/**
 * The four-word lifecycle `subspv status` promises. `portState` is `subspvHostState`'s facts.
 *
 * `running` needs three facts: the recorded pid is alive, it is still the process the record describes
 * (same kernel start time, so the number was not reused), the HTTP check answers, and the subscriber's
 * own heartbeat says its plugins mounted. A token in the log, a slot in the ledger, a live pid or a
 * green HTTP check alone is never enough — the old report called a dead host "running" precisely
 * because the startup token outlived the process, and the 12-05 report called a live-but-crippled host
 * "running" because dsh's own web server kept answering after its plugins failed to mount.
 *
 * `stale` means the record says running but a fact disagrees; `unknown` means the ledger or the pid
 * cannot be checked, and the report says "cannot verify" instead of picking an answer.
 *
 * `heartbeat` is `readHeartbeat()`'s verdict (`ok|stale|foreign|absent|corrupt`); it is only consulted
 * when every other fact would say `running`, so it can never downgrade a verdict that is already
 * `stale`/`unknown` for its own reason. The returned `crippled` flag marks exactly the case the
 * heartbeat rules out — the host answers, but nobody is consuming its queue — because the repair
 * differs: `stop` then `start`, since a second host cannot take the port.
 */
export function subspvLifecycle({ project, portState, record, alive = processAlive, startTime = processStartTime, heartbeat }) {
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
    heartbeat: heartbeat?.kind === 'ok' ? heartbeat.record : null,
    heartbeatAgeMs: heartbeat?.kind === 'ok' ? heartbeat.ageMs ?? null : null,
    reason: null,
  }
  // Every `running` answer passes through here: the heartbeat is the only proof that the host's own
  // subspv plugins mounted, so a host that is alive and answering but has no fresh heartbeat is stale.
  const running = verdict => {
    if (heartbeat === undefined || heartbeat === null) {
      return {
        ...verdict,
        state: 'stale',
        crippled: true,
        reason: `the host answers on port ${verdict.port}, but nothing proves its subspv plugins mounted (no heartbeat was read)`,
      }
    }
    if (heartbeat.kind === 'ok') return { ...verdict, state: 'running' }
    // Say which evidence failed in the operator's words: "nothing mounted" and "the consumer stopped
    // ticking" are different accidents, and a foreign heartbeat means another host is writing.
    const detail = heartbeat.reason ?? `its heartbeat is ${heartbeat.kind}`
    const reason = heartbeat.kind === 'absent'
      ? `the host answers but its subspv plugins never mounted (${detail})`
      : heartbeat.kind === 'stale'
        ? `the host answers, but its subspv consumer stopped heartbeating (${detail})`
        : heartbeat.kind === 'foreign'
          ? `the host answers, but the heartbeat is not its own (${detail})`
          : `the host answers, but its heartbeat cannot be trusted (${detail})`
    return { ...verdict, state: 'stale', crippled: true, reason }
  }
  if (record?.kind === 'unknown') {
    return { ...base, state: 'unknown', reason: record.reason ?? 'the host record could not be read' }
  }
  if (saved === null) {
    // No record: only positive evidence of a live, answering host of ours may say "running".
    if (base.mine && base.check !== null) return running(base)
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
    if (base.check !== null) return running(base)
    return { ...base, state: 'stale', reason: `the record names no pid, and nothing answers on port ${base.port}` }
  }
  const aliveAnswer = alive(saved.pid)
  if (aliveAnswer === null) {
    return { ...base, state: 'unknown', reason: `cannot check whether the recorded pid ${saved.pid} is alive` }
  }
  if (aliveAnswer === false) {
    return { ...base, state: 'stale', reason: `the recorded pid ${saved.pid} is gone on port ${base.port}` }
  }
  // The pid is alive, but is it the process the record describes? The kernel reuses numbers, so a
  // matching pid with a different kernel start time belongs to somebody else.
  if (saved.pidStart !== null && saved.pidStart !== undefined) {
    const current = startTime(saved.pid)
    if (current !== null && current !== saved.pidStart) {
      return {
        ...base,
        state: 'stale',
        reason: `pid ${saved.pid} was reused: the record's start time is ${saved.pidStart}, but the live process started at ${current}`,
      }
    }
  }
  if (base.check === null) {
    return { ...base, state: 'stale', reason: `the recorded pid ${saved.pid ?? '(unknown)'} is alive, but nothing answers on port ${base.port}` }
  }
  if (base.pid !== null && saved.pid !== null && base.pid !== saved.pid) {
    return { ...base, state: 'stale', reason: `pid ${saved.pid} is alive, but pid ${base.pid} holds port ${base.port}` }
  }
  return running(base)
}
