/**
 * tests/lib/hygiene.mjs — the reclaimable test process and temp-dir contract.
 *
 * A test that starts a child must be able to prove, at the moment it ends, that the child is gone.
 * `finally` blocks are skipped by `process.exit()`, an uncaught exception and SIGINT; a test that
 * only relies on them leaks. This module keeps one process-wide ledger:
 *
 *   - `spawnTracked()` / `execFileTracked()` remember every child;
 *   - `mkdtempTracked()` remembers every throwaway directory;
 *   - importing the module installs one `exit`/SIGINT/SIGTERM hook that SIGTERMs its children,
 *     SIGKILLs whatever survived a short grace period, waits until they are gone, and removes its
 *     temp dirs synchronously.
 *
 * The hook is deliberately process-wide instead of per-test: a leaked child is a property of the
 * test process, not of the call site that forgot a `finally`. Tests still clean up for themselves;
 * this is the backstop for the paths where a `finally` cannot run.
 *
 * `WCA_TEST_RUN_ID` is the per-suite marker `tests/run-suite.mjs` puts in every test's environment.
 * It is also the seal `commands/superagent-service.py` checks before starting a real tmux/dsh
 * instance, so an accidental real start fails loudly instead of surviving the suite. `WCA_TEST_FILE`
 * names the test file, which is what lets the end-of-run guard point at the leaker.
 */
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'

const TERM_GRACE_MS = 2_000
const KILL_GRACE_MS = 2_000
const POLL_MS = 25

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sleepSync = ms => {
  const cell = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(cell, 0, 0, Math.max(1, Math.round(ms)))
}

/** Whether `pid` exists. `EPERM` still means the process is there (we just may not signal it). */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * The pure reaper behind the process-wide ledger. Every effect is injectable, so the guard test can
 * assert the SIGTERM→SIGKILL escalation without starting a process.
 */
export function createReaper({
  kill = (pid, signal) => process.kill(pid, signal),
  alive = pidAlive,
  wait = sleep,
  waitSync = sleepSync,
  termGraceMs = TERM_GRACE_MS,
  killGraceMs = KILL_GRACE_MS,
} = {}) {
  const targets = new Map()

  const signalAll = entries => {
    for (const [pid] of entries) {
      try {
        kill(pid, 'SIGTERM')
      } catch (error) {
        if (error?.code === 'ESRCH') continue
        throw error
      }
    }
  }
  const signalSurvivors = entries => {
    for (const [pid] of entries) {
      try {
        kill(pid, 'SIGKILL')
      } catch (error) {
        if (error?.code === 'ESRCH') continue
        throw error
      }
    }
  }
  const survivors = entries => entries.filter(([pid]) => alive(pid))
  const forget = entries => {
    for (const [pid] of entries) targets.delete(pid)
  }

  function track(pid, label) {
    if (!Number.isInteger(pid) || pid <= 0) return pid
    targets.set(pid, label || `pid ${pid}`)
    return pid
  }

  /** The pids still alive after one bounded reap; they are forgotten only when the escalation ends. */
  function finish(entries, left) {
    forget(entries)
    return left.map(([pid, label]) => ({ pid, label }))
  }

  async function reap() {
    const entries = [...targets.entries()]
    signalAll(entries)
    let left = survivors(entries)
    for (let waited = 0; left.length > 0 && waited < termGraceMs; waited += POLL_MS) {
      await wait(Math.min(POLL_MS, termGraceMs - waited))
      left = survivors(entries)
    }
    if (left.length > 0) {
      signalSurvivors(left)
      left = survivors(left)
      for (let waited = 0; left.length > 0 && waited < killGraceMs; waited += POLL_MS) {
        await wait(Math.min(POLL_MS, killGraceMs - waited))
        left = survivors(left)
      }
    }
    return finish(entries, left)
  }

  function reapSync() {
    const entries = [...targets.entries()]
    signalAll(entries)
    let left = survivors(entries)
    for (let waited = 0; left.length > 0 && waited < termGraceMs; waited += POLL_MS) {
      waitSync(Math.min(POLL_MS, termGraceMs - waited))
      left = survivors(entries)
    }
    if (left.length > 0) {
      signalSurvivors(left)
      left = survivors(left)
      for (let waited = 0; left.length > 0 && waited < killGraceMs; waited += POLL_MS) {
        waitSync(Math.min(POLL_MS, killGraceMs - waited))
        left = survivors(left)
      }
    }
    return finish(entries, left)
  }

  return {
    track,
    forget: pid => targets.delete(pid),
    reap,
    reapSync,
    size: () => targets.size,
  }
}

const reaper = createReaper()
const tempDirs = new Set()
let installed = false

function describe(leftovers, context) {
  if (leftovers.length === 0) return
  const list = leftovers.map(({ pid, label }) => `${pid} (${label})`).join(', ')
  process.stderr.write(`hygiene: ${context} left ${leftovers.length} child process(es) running: ${list}\n`)
}

function removeTempDirsSync() {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // The suite's end-of-run guard reports what could not be removed.
    }
  }
  tempDirs.clear()
}

/** Install the one exit/signal hook. Importing this module does it; calling twice is a no-op. */
export function installHygiene() {
  if (installed) return
  installed = true
  process.once('exit', () => {
    const leftovers = reaper.reapSync()
    removeTempDirsSync()
    describe(leftovers, 'the test process')
  })
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      const report = (leftovers) => {
        removeTempDirsSync()
        describe(leftovers, `the test process (${signal})`)
        process.exit(code)
      }
      reaper.reap().then(report, error => {
        process.stderr.write(`hygiene: reaping after ${signal} failed: ${error?.stack ?? error}\n`)
        removeTempDirsSync()
        process.exit(code)
      })
    })
  }
}

/** Remember a child; the tracker forgets it as soon as it exits, so a recycled pid is never killed. */
export function trackChild(child, label = '') {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return child
  installHygiene()
  reaper.track(child.pid, label || `pid ${child.pid}`)
  const forget = () => reaper.forget(child.pid)
  child.once('exit', forget)
  child.once('error', forget)
  return child
}

/** `spawn`, remembered until it exits or the test process ends. */
export function spawnTracked(command, args = [], options = {}, label = '') {
  installHygiene()
  return trackChild(spawn(command, args, options), label || `spawn ${command}`)
}

/** The callback form of `execFile`, wrapped as a promise and remembered like `spawnTracked`. */
export function execFileTracked(file, args = [], options = {}) {
  installHygiene()
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
        return
      }
      resolve({ stdout, stderr })
    })
    trackChild(child, `execFile ${file}`)
  })
}

/** A throwaway directory that is removed even when the test exits without reaching its `finally`. */
export async function mkdtempTracked(prefix) {
  installHygiene()
  const dir = await mkdtemp(prefix)
  tempDirs.add(dir)
  return dir
}

/** Sync flavour for the older tests that build their sandbox in a `makeBox()` helper. */
export function mkdtempSyncTracked(prefix) {
  installHygiene()
  const dir = mkdtempSync(prefix)
  tempDirs.add(dir)
  return dir
}

function ancestorsOf(pid) {
  const seen = new Set()
  let cursor = pid
  while (Number.isInteger(cursor) && cursor > 1 && !seen.has(cursor)) {
    seen.add(cursor)
    let stat
    try {
      stat = readFileSync(`/proc/${cursor}/stat`, 'utf8')
    } catch {
      break
    }
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    cursor = Number(rest[1])
  }
  return seen
}

function pidsMarkedWith(runId) {
  const marked = []
  let entries
  try {
    entries = readdirSync('/proc')
  } catch {
    return marked
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    let environ
    try {
      environ = readFileSync(`/proc/${pid}/environ`, 'utf8')
    } catch {
      continue
    }
    if (environ.split('\0').includes(`WCA_TEST_RUN_ID=${runId}`)) marked.push(pid)
  }
  return marked
}

/**
 * Kill processes that inherited this run's marker but were not tracked by a wrapper — the real dsh
 * child a test started, or a plugin daemon that outlived it. A test (or the suite) calls this after it
 * has stopped what it started; a different concurrent suite has a different marker and is untouched.
 */
export async function reapRunMarked({ keep = [], termGraceMs = 2_000, killGraceMs = 2_000 } = {}) {
  const runId = String(process.env.WCA_TEST_RUN_ID ?? '').trim()
  if (runId === '') return []
  const skip = new Set([process.pid, ...keep, ...ancestorsOf(process.pid)])
  const targets = pidsMarkedWith(runId).filter(pid => !skip.has(pid))
  const alive = pids => pids.filter(pid => pidAlive(pid))
  let left = alive(targets)
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
  }
  for (let waited = 0; left.length > 0 && waited < termGraceMs; waited += POLL_MS) {
    await sleep(Math.min(POLL_MS, termGraceMs - waited))
    left = alive(targets)
  }
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
  }
  for (let waited = 0; left.length > 0 && waited < killGraceMs; waited += POLL_MS) {
    await sleep(Math.min(POLL_MS, killGraceMs - waited))
    left = alive(targets)
  }
  return left
}

/** Forget a directory the test already removed, so the exit hook does not touch it again. */
export function forgetTempDir(dir) {
  tempDirs.delete(dir)
}

/** Remove a tracked directory now; used by tests that keep their own cleanup explicit. */
export async function rmTempDirTracked(dir) {
  tempDirs.delete(dir)
  await rm(dir, { recursive: true, force: true })
}

installHygiene()
