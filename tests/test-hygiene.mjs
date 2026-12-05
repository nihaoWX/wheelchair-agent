#!/usr/bin/env node
/**
 * tests/test-hygiene.mjs — the end-of-run guard for leaked processes and temp directories.
 *
 * `tests/run-suite.mjs` exports one marker environment per run:
 *
 *   WCA_TEST_RUN_ID         identifies this suite (and is refused by the real service manager)
 *   WCA_TEST_RUN_STARTED_AT the wall clock before the first test, for the temp-dir cutoff
 *   WCA_TEST_FILE           the test command a leaked child inherited
 *
 * This guard is the last command of `npm test`. It
 *
 *   1. exercises the SIGTERM→SIGKILL reaper with an injected process table (no real process needed);
 *   2. scans `os.tmpdir()` for repo-prefixed entries born during this run (skipped when another live
 *      suite holds a lock, so a concurrent run is never blamed);
 *   3. scans `/proc/*\/environ` for survivors carrying this run's `WCA_TEST_RUN_ID`, and prints the
 *      pid, command line, cwd and `WCA_TEST_FILE` of each one, which names the leaking test.
 *
 * Run with `node tests/test-hygiene.mjs`; exit 1 when the reaper or either scan fails.
 */
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createReaper } from './lib/hygiene.mjs'

const RUN_ID = String(process.env.WCA_TEST_RUN_ID ?? '').trim()
const STARTED_AT = Number(process.env.WCA_TEST_RUN_STARTED_AT ?? '')
const SUITE_PID = Number(process.env.WCA_TEST_SUITE_PID ?? '') || 0
const PREFIX = /^(?:wheelchair-|wca-)/
const LOCK_PATTERN = /^wheelchair-agent-test-suite-.*\.json$/

let pass = 0
let fail = 0

function check(name, condition, detail = '') {
  if (condition) {
    pass += 1
    process.stdout.write(`ok ${name}\n`)
  } else {
    fail += 1
    process.stdout.write(`not ok ${name}${detail === '' ? '' : `: ${detail}`}\n`)
  }
}

/* ---------------------------------------------------------------- reaper mechanics */

function testReaper() {
  const killed = []
  const dead = new Set()
  const reaper = createReaper({
    kill: (pid, signal) => {
      killed.push([pid, signal])
      if (signal === 'SIGKILL' || pid === 4102) dead.add(pid)
    },
    alive: pid => !dead.has(pid),
    wait: async () => {},
    waitSync: () => {},
    termGraceMs: 10,
    killGraceMs: 10,
  })
  reaper.track(4101, 'stubborn helper')
  reaper.track(4102, 'cooperative helper')
  const leftovers = reaper.reapSync()
  check('the reaper SIGTERMs every tracked child', killed.filter(([, signal]) => signal === 'SIGTERM').length === 2, JSON.stringify(killed))
  check('the reaper SIGKILLs only the child that survived SIGTERM', killed.some(([pid, signal]) => pid === 4101 && signal === 'SIGKILL') && !killed.some(([pid, signal]) => pid === 4102 && signal === 'SIGKILL'), JSON.stringify(killed))
  check('a reaped ledger is empty', reaper.size() === 0 && leftovers.length === 0, JSON.stringify(leftovers))

  const stuck = createReaper({
    kill: () => {},
    alive: () => true,
    wait: async () => {},
    waitSync: () => {},
    termGraceMs: 5,
    killGraceMs: 5,
  })
  stuck.track(4103, 'unkillable helper')
  const survivors = stuck.reapSync()
  check(
    'a survivor is reported with its label',
    survivors.length === 1 && survivors[0].pid === 4103 && survivors[0].label === 'unkillable helper',
    JSON.stringify(survivors),
  )
}

/* ---------------------------------------------------------------- temp dirs */

function liveRuns() {
  const runs = []
  for (const name of readdirSync(tmpdir())) {
    if (!LOCK_PATTERN.test(name)) continue
    try {
      const record = JSON.parse(readFileSync(join(tmpdir(), name), 'utf8'))
      if (!Number.isInteger(record.pid) || record.pid <= 0) continue
      let alive = true
      try {
        process.kill(record.pid, 0)
      } catch (error) {
        alive = error?.code === 'EPERM'
      }
      if (alive) runs.push(record)
    } catch {
      // A stale/partial lock cannot be a live suite.
    }
  }
  return runs
}

function testTempDirs() {
  const concurrent = liveRuns().filter(run => run.runId !== RUN_ID)
  if (concurrent.length > 0) {
    process.stdout.write(`ok temp-dir scan skipped: ${concurrent.length} other live test suite(s)\n`)
    return
  }
  if (RUN_ID === '' || !Number.isFinite(STARTED_AT)) {
    process.stdout.write('ok temp-dir scan skipped: not running under tests/run-suite.mjs\n')
    return
  }
  const leaked = []
  for (const name of readdirSync(tmpdir())) {
    if (!PREFIX.test(name) || LOCK_PATTERN.test(name)) continue
    const file = join(tmpdir(), name)
    let born
    try {
      const stat = statSync(file)
      born = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs
    } catch {
      continue
    }
    if (born >= STARTED_AT - 2_000) leaked.push(`${file} (born ${new Date(born).toISOString()})`)
  }
  check('this run left no repo-prefixed temp dir behind', leaked.length === 0, leaked.join(', '))
}

/* ---------------------------------------------------------------- leaky processes */

function readProc(pid, file) {
  try {
    return readFileSync(`/proc/${pid}/${file}`)
  } catch {
    return null
  }
}

function ancestorsOf(pid) {
  const seen = new Set()
  let cursor = pid
  while (Number.isInteger(cursor) && cursor > 1 && !seen.has(cursor)) {
    seen.add(cursor)
    const stat = readProc(cursor, 'stat')
    if (stat === null) break
    const text = stat.toString('utf8')
    // Field 4 is the parent pid; comm may contain spaces, so parse after the closing parenthesis.
    const rest = text.slice(text.lastIndexOf(')') + 2).split(' ')
    cursor = Number(rest[1])
  }
  return seen
}

function cmdlineOf(pid) {
  const raw = readProc(pid, 'cmdline')
  return raw === null ? '' : raw.toString('utf8').split('\0').filter(Boolean).join(' ')
}

function testProcessScan() {
  if (RUN_ID === '') {
    process.stdout.write('ok process scan skipped: not running under tests/run-suite.mjs\n')
    return
  }
  const skip = ancestorsOf(process.pid)
  if (SUITE_PID > 0) skip.add(SUITE_PID)
  let entries
  try {
    entries = readdirSync('/proc')
  } catch {
    process.stdout.write('ok process scan skipped: /proc is unavailable\n')
    return
  }
  const survivors = []
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (skip.has(pid)) continue
    const environ = readProc(pid, 'environ')
    if (environ === null) continue
    const marker = environ
      .toString('utf8')
      .split('\0')
      .find(entry => entry.startsWith('WCA_TEST_RUN_ID='))
    if (marker === undefined || marker.slice('WCA_TEST_RUN_ID='.length) !== RUN_ID) continue
    const owner = environ
      .toString('utf8')
      .split('\0')
      .find(entry => entry.startsWith('WCA_TEST_FILE='))
    const command = cmdlineOf(pid)
    if (command.includes('tests/run-suite.mjs') || command.includes('tests/test-hygiene.mjs')) continue
    let cwd = '?'
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`)
    } catch {
      // A process can exit or hide its cwd between the scan and the read.
    }
    survivors.push(
      `pid ${pid} cwd ${cwd} test ${owner?.slice('WCA_TEST_FILE='.length) ?? '(unknown)'} :: ${command || '(no cmdline)'}`,
    )
  }
  check('this run left no process carrying WCA_TEST_RUN_ID', survivors.length === 0, survivors.join(' | '))
}

testReaper()
testTempDirs()
testProcessScan()

process.stdout.write(`\n${pass} passed, ${fail} failed\n`)
process.exitCode = fail === 0 ? 0 : 1
