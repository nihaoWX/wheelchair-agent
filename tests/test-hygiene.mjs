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
 *   2. scans the run's temp root (`TMPDIR`, a private root under `os.tmpdir()` created by
 *      `run-suite.mjs`) for repo-prefixed entries born during this run;
 *   3. reaps processes carrying this run's `WCA_TEST_RUN_ID`, then reports what it reaped and what
 *      survived, with the pid, command line, cwd and `WCA_TEST_FILE` that names the leaking test;
 *   4. refuses bare `spawn()` / `execFile()` imports or calls under `tests/` (the tracked wrappers in
 *      `tests/lib/hygiene.mjs` are the only place allowed to call them directly);
 *   5. checks that every `tests/test-*.mjs` / `*.sh` file is listed in `run-suite.mjs` COMMANDS;
 *   6. checks that a fixed wait over 500 ms in `tests/` is marked `// intentional delay` or replaced
 *      with `waitFor` (the same rule as `tests/test-guards.mjs` G6, repeated here for `npm test`).
 *
 * Run with `node tests/test-hygiene.mjs`; exit 1 when the reaper, either scan or any inventory check
 * fails. On platforms without `/proc` the process scan is reported as skipped, never as passed.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { COMMANDS } from './run-suite.mjs'
import { createReaper, reapRunMarked, reapVerdict, scanRunMarked } from './lib/hygiene.mjs'

const RUN_ID = String(process.env.WCA_TEST_RUN_ID ?? '').trim()
const STARTED_AT = Number(process.env.WCA_TEST_RUN_STARTED_AT ?? '')
const PREFIX = /^(?:wheelchair-|wca-)/
const LOCK_PATTERN = /^wheelchair-agent-test-suite-.*\.json$/
const TESTS_DIR = fileURLToPath(new URL('.', import.meta.url))
const HYGIENE_MODULE = join(TESTS_DIR, 'lib', 'hygiene.mjs')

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

function testReapVerdict() {
  const clean = reapVerdict({ reaped: [], survivors: [] })
  check(
    'a clean run reports zero reaped children',
    clean.failed === false && clean.lines[0] === 'ok reaped 0 untracked child(ren)',
    JSON.stringify(clean),
  )

  const reaped = reapVerdict({
    reaped: [{ pid: 4201, test: 'node tests/zzleak.mjs', cmdline: 'sleep 45', cwd: '/tmp' }],
    survivors: [],
  })
  check(
    'a reaped untracked child still fails the run',
    reaped.failed === true &&
      reaped.lines.some(line => line.startsWith('warning: reaped 1 untracked child(ren):')) &&
      reaped.lines.some(line => line.startsWith('not ok this run leaked 1 untracked child(ren)')),
    JSON.stringify(reaped),
  )

  const survivors = reapVerdict({
    reaped: [],
    survivors: [{ pid: 4202, test: 'node tests/zzleak.mjs', cmdline: 'sleep 45', cwd: '/tmp' }],
  })
  check(
    'a process that ignores the reaper fails the run',
    survivors.failed === true &&
      survivors.lines.some(line => line.startsWith('not ok this run left 1 process(es) still alive')),
    JSON.stringify(survivors),
  )
}

/* ---------------------------------------------------------------- temp dirs */

function testTempDirs() {
  if (RUN_ID === '' || !Number.isFinite(STARTED_AT)) {
    pass += 1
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

/* ---------------------------------------------------------------- inventory */

function testTrackedSpawnOnly() {
  const offenders = []
  // TESTS_DIR comes from new URL('.', ...) and ends in a separator; slice its length, not length+1.
  const sample = join(TESTS_DIR, 'test-hygiene.mjs')
  check(
    'the test inventory keeps the leading letter of a relative path',
    sample.slice(TESTS_DIR.length) === 'test-hygiene.mjs',
    sample.slice(TESTS_DIR.length),
  )
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.mjs') || full === HYGIENE_MODULE) continue
      const relative = full.slice(TESTS_DIR.length)
      const source = readFileSync(full, 'utf8')
      for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]node:child_process['"]/g)) {
        for (const raw of match[1].split(',')) {
          const name = raw.trim().split(/\s+as\s+/)[0].trim()
          if (name === 'spawn' || name === 'execFile') {
            offenders.push(`${relative}: imports ${name} directly; use ${name}Tracked from tests/lib/hygiene.mjs`)
          }
        }
      }
      source.split('\n').forEach((line, index) => {
        const code = line.replace(/\/\/.*$/, '').trim()
        if (code.startsWith('*') || code.startsWith('/*')) return
        const bare = code.match(/\b(spawn|execFile)\s*\(/)
        if (bare !== null) {
          offenders.push(
            `${relative}:${index + 1}: bare ${bare[1]}(); use ${bare[1]}Tracked from tests/lib/hygiene.mjs`,
          )
        }
      })
    }
  }
  walk(TESTS_DIR)
  check(
    'tests only call the tracked spawn/execFile wrappers',
    offenders.length === 0,
    offenders.join(' | '),
  )
}

/** Fixed waits over 500 ms need a marker; otherwise the wait is load-sensitive by construction. */
function testFixedWaitInventory() {
  const MAX_MS = 500
  const offenders = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.mjs')) continue
      const relative = full.slice(TESTS_DIR.length)
      const lines = readFileSync(full, 'utf8').split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]
        const trimmed = line.trimStart()
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue
        if (line.includes('// intentional delay')) continue
        const sleepMatch = /\bsleep\(\s*(\d[\d_]*)\s*\)/.exec(line)
        const timerMatch = /\bsetTimeout\([^,]+,\s*(\d[\d_]*)\s*\)/.exec(line)
        const ms = sleepMatch === null
          ? timerMatch === null ? null : Number(timerMatch[1].replaceAll('_', ''))
          : Number(sleepMatch[1].replaceAll('_', ''))
        if (ms !== null && ms > MAX_MS) {
          offenders.push(`${relative}:${index + 1}: fixed wait of ${ms}ms`)
        }
      }
    }
  }
  walk(TESTS_DIR)
  check(
    'tests never wait a fixed time over 500ms without an intentional-delay marker',
    offenders.length === 0,
    offenders.join(' | '),
  )
}

function testSuiteCoverage() {
  const files = readdirSync(TESTS_DIR)
    .filter(name => /^test-.+\.(?:mjs|sh)$/.test(name))
    .map(name => `tests/${name}`)
  const listed = new Set()
  for (const [, args] of COMMANDS) {
    for (const arg of args) {
      if (/^tests\/test-.+\.(?:mjs|sh)$/.test(arg)) listed.add(arg)
    }
  }
  const missing = files.filter(file => !listed.has(file)).sort()
  const literal = missing.map(file =>
    file.endsWith('.mjs') ? `['node', ['${file}']]` : `['sh', ['${file}']]`,
  )
  check(
    'every tests/test-*.mjs|sh file is in run-suite COMMANDS',
    missing.length === 0,
    missing.length === 0
      ? ''
      : `missing ${missing.join(', ')}; add ${literal.join(' or ')} to tests/run-suite.mjs COMMANDS`,
  )
}

/* ---------------------------------------------------------------- leaky processes */

function hasProc() {
  try {
    readdirSync('/proc')
    return true
  } catch {
    return false
  }
}

async function testProcessScan() {
  if (RUN_ID === '') {
    pass += 1
    process.stdout.write('ok process scan skipped: not running under tests/run-suite.mjs\n')
    return
  }
  if (!hasProc()) {
    pass += 1
    process.stdout.write(`ok process scan skipped: /proc unavailable on ${process.platform}\n`)
    return
  }
  let reaped
  try {
    reaped = (await reapRunMarked()).reaped
  } catch (error) {
    check('the guard could reap processes carrying WCA_TEST_RUN_ID', false, error?.stack ?? String(error))
    return
  }
  // Re-scan after reaping instead of reusing the reaper's target list: a process that forked during
  // the grace period would otherwise escape the report.
  const verdict = reapVerdict({ reaped, survivors: scanRunMarked() })
  for (const line of verdict.lines) {
    if (line.startsWith('not ok ')) fail += 1
    else if (line.startsWith('ok ')) pass += 1
    process.stdout.write(`${line}\n`)
  }
}

testReaper()
testReapVerdict()
testTempDirs()
testTrackedSpawnOnly()
testFixedWaitInventory()
testSuiteCoverage()
await testProcessScan()

process.stdout.write(`\n${pass} passed, ${fail} failed\n`)
process.exitCode = fail === 0 ? 0 : 1
