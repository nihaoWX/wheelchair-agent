#!/usr/bin/env node
/**
 * tests/test-run-suite.mjs — regression tests for the `npm test` driver itself.
 *
 * `tests/run-suite.mjs` used to stop at the first failure and still end looking green, so a partial run
 * read as a full pass. These checks pin the replacement contract:
 *
 *   - the default mode runs every suite after a failure, prints `suite: ok` / `suite: FAILED` for each,
 *     and exits non-zero;
 *   - `--fail-fast` stops at the first failure but names how many suites were not run and why;
 *   - a stale (or missing) Rust core artifact fails the pre-check before any suite runs, prints the
 *     rebuild command and exits non-zero, while `--allow-stale-core` runs anyway with a warning;
 *   - a stamp commit that differs from HEAD while the Rust sources match only warns and runs on;
 *   - the pre-check blocks on a changed sources digest, a changed artifact digest or a missing artifact.
 *
 * The driver's run loop is exercised with injected commands, a fake runner and output sinks, so this test never
 * runs the real inventory; the pre-check runs against a `mkdtemp` sandbox with a real stamp.
 *
 * Usage: node tests/test-run-suite.mjs
 * Exit status: 0 when every check passes, 1 otherwise.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stampArtifact } from '../src/shared/core-stamp.js'
import { checkCoreArtifact, parseArgs, runSuite } from './run-suite.mjs'

const SYNTHETIC = [
  ['node', ['fake-a.mjs']],
  ['node', ['fake-b.mjs']],
  ['node', ['fake-c.mjs']],
]
const FRESH = { stale: false, reason: 'fresh', message: 'the Rust core artifact matches the current Rust sources' }
const STALE = {
  stale: true,
  reason: 'sources-changed',
  message: 'the Rust core artifact was built from other Rust sources; run "bash build/build-core.sh"',
}
const WARNED = {
  stale: false,
  warning: true,
  reason: 'commit-mismatch',
  message:
    'the Rust core artifact was built at aaaaaaaaaaaa but HEAD is bbbbbbbbbbbb; the Rust sources are unchanged, ' +
    'so the artifact is used (run "bash build/build-core.sh" to align the stamp)',
}

let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass += 1
    process.stdout.write(`ok ${name}\n`)
  } catch (error) {
    fail += 1
    process.stdout.write(`not ok ${name}: ${error?.message ?? error}\n`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    pass += 1
    process.stdout.write(`ok ${name}\n`)
  } catch (error) {
    fail += 1
    process.stdout.write(`not ok ${name}: ${error?.message ?? error}\n`)
  }
}

function capture() {
  const chunks = []
  return { stream: { write: chunk => chunks.push(String(chunk)) }, text: () => chunks.join('') }
}

/** Run the driver against three fake suites; returns its exit status, the commands it spawned and both streams. */
function runDriver({ argv = [], plan = {}, overrides = {} } = {}) {
  const calls = []
  const runCommand = (command, args) => {
    const text = [command, ...args].join(' ')
    calls.push(text)
    return { status: plan[text] ?? 0 }
  }
  const out = capture()
  const err = capture()
  const code = runSuite(argv, {
    commands: SYNTHETIC,
    guard: null,
    runCommand,
    out: out.stream,
    err: err.stream,
    coreCheck: () => FRESH,
    ...overrides,
  })
  return { code, calls, out: out.text(), err: err.text() }
}

/* ---------------------------------------------------------------- aggregation */

check('default mode runs every suite after a failure and exits non-zero', () => {
  const result = runDriver({ plan: { 'node fake-b.mjs': 3 } })
  assert.equal(result.code, 3)
  assert.deepEqual(result.calls, ['node fake-a.mjs', 'node fake-b.mjs', 'node fake-c.mjs'])
  assert.match(result.out, /suite: ok node fake-a\.mjs/)
  assert.match(result.out, /suite: FAILED node fake-b\.mjs \(status 3\)/)
  assert.match(result.out, /suite: ok node fake-c\.mjs/)
  assert.match(result.out, /passed: 2/)
  assert.match(result.out, /failed: 1/)
  assert.match(result.out, /not run: 0/)
  assert.match(result.out, /SUITE_EXIT:3/)
})

check('--fail-fast stops at the first failure and names the suites it did not run', () => {
  const result = runDriver({ argv: ['--fail-fast'], plan: { 'node fake-b.mjs': 3 } })
  assert.equal(result.code, 3)
  assert.deepEqual(result.calls, ['node fake-a.mjs', 'node fake-b.mjs'])
  assert.match(result.out, /not run: 1 \(fail-fast stopped after the first failure\)/)
  assert.match(result.out, /NOT RUN \(fail-fast\): node fake-c\.mjs/)
  assert.match(result.out, /SUITE_EXIT:3/)
})

check('--fail-fast still runs the hygiene guard once and does not count it as skipped', () => {
  const guard = ['node', ['fake-guard.mjs']]
  const commands = [SYNTHETIC[0], SYNTHETIC[1], SYNTHETIC[2], guard]
  const result = runDriver({
    argv: ['--fail-fast'],
    plan: { 'node fake-b.mjs': 2 },
    overrides: { commands, guard },
  })
  assert.equal(result.code, 2)
  assert.deepEqual(result.calls, ['node fake-a.mjs', 'node fake-b.mjs', 'node fake-guard.mjs'])
  assert.match(result.out, /not run: 1 \(fail-fast stopped after the first failure\)/)
  assert.match(result.out, /NOT RUN \(fail-fast\): node fake-c\.mjs/)
  assert.doesNotMatch(result.out, /NOT RUN \(fail-fast\): node fake-guard\.mjs/)
})

check('default mode really runs a later command after a child exits non-zero', () => {
  const ok = ['node', ['-e', 'process.exit(0)']]
  const bad = ['node', ['-e', 'process.exit(4)']]
  const result = runDriver({ overrides: { commands: [ok, bad, ok], guard: null, runCommand: undefined } })
  assert.equal(result.code, 4)
  assert.match(result.out, /passed: 2/)
  assert.match(result.out, /failed: 1/)
  assert.match(result.out, /SUITE_EXIT:4/)
})

check('a fully passing run exits zero and reports nothing skipped', () => {
  const result = runDriver()
  assert.equal(result.code, 0)
  assert.deepEqual(result.calls, ['node fake-a.mjs', 'node fake-b.mjs', 'node fake-c.mjs'])
  assert.match(result.out, /passed: 3/)
  assert.match(result.out, /failed: 0/)
  assert.match(result.out, /not run: 0/)
  assert.match(result.out, /SUITE_EXIT:0/)
})

/* ---------------------------------------------------------------- core pre-check */

check('a stale core artifact stops the run before any suite and prints the rebuild command', () => {
  const result = runDriver({ overrides: { coreCheck: () => STALE } })
  assert.equal(result.code, 1)
  assert.deepEqual(result.calls, [])
  assert.match(result.err, /bash build\/build-core\.sh/)
  assert.match(result.out, /passed: 0/)
  assert.match(result.out, /not run: 3 \(core artifact pre-check failed\)/)
  assert.match(result.out, /SUITE_EXIT:1/)
})

check('--allow-stale-core runs anyway and warns on stderr', () => {
  const result = runDriver({ argv: ['--allow-stale-core'], overrides: { coreCheck: () => STALE } })
  assert.equal(result.code, 0)
  assert.deepEqual(result.calls, ['node fake-a.mjs', 'node fake-b.mjs', 'node fake-c.mjs'])
  assert.match(result.err, /WARNING: --allow-stale-core:/)
  assert.match(result.err, /bash build\/build-core\.sh/)
  assert.match(result.out, /not run: 0/)
  assert.match(result.out, /SUITE_EXIT:0/)
})

check('--fail-fast and --allow-stale-core parse as separate flags', () => {
  assert.deepEqual(parseArgs(['--fail-fast', '--allow-stale-core']), {
    only: null,
    list: false,
    failFast: true,
    allowStaleCore: true,
  })
  assert.throws(() => parseArgs(['--nope']), /unknown run-suite option/)
})

check('a moved stamp commit only warns one line and still runs every suite', () => {
  const result = runDriver({ overrides: { coreCheck: () => WARNED } })
  assert.equal(result.code, 0)
  assert.deepEqual(result.calls, ['node fake-a.mjs', 'node fake-b.mjs', 'node fake-c.mjs'])
  assert.equal(result.err.trim().split('\n').length, 1, result.err)
  assert.match(result.err, /WARNING: .*aaaaaaaaaaaa.*bbbbbbbbbbbb/)
  assert.match(result.err, /Rust sources are unchanged/)
  assert.match(result.err, /bash build\/build-core\.sh/)
  assert.match(result.out, /passed: 3/)
  assert.match(result.out, /not run: 0/)
  assert.match(result.out, /SUITE_EXIT:0/)
})

await checkAsync('the pre-check accepts a fresh stamp, warns on a moved commit, and blocks changed sources', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'wheelchair-agent-run-suite-'))
  try {
    const root = join(sandbox, 'root')
    await mkdir(join(root, 'crates', 'wca-core', 'src'), { recursive: true })
    await writeFile(join(root, 'Cargo.toml'), '[workspace]\n')
    await writeFile(join(root, 'Cargo.lock'), '# lock\n')
    await writeFile(join(root, 'crates', 'wca-core', 'src', 'lib.rs'), 'pub fn one() {}\n')
    const artifact = join(sandbox, 'wheelchair-agent-core-linux-x64')
    await writeFile(artifact, Buffer.from('elf-one'))
    const stampFile = join(sandbox, 'core-stamp.json')
    const commit = 'a'.repeat(40)
    stampArtifact({ root, artifact, stampFile, commit })

    const fresh = checkCoreArtifact({ root, artifact, stampFile, head: commit })
    assert.equal(fresh.stale, false, fresh.message)
    assert.equal(fresh.reason, 'fresh')

    const movedHead = checkCoreArtifact({ root, artifact, stampFile, head: 'b'.repeat(40) })
    assert.equal(movedHead.stale, false, movedHead.message)
    assert.equal(movedHead.warning, true)
    assert.equal(movedHead.reason, 'commit-mismatch')
    assert.match(movedHead.message, /aaaaaaaaaaaa/)
    assert.match(movedHead.message, /bbbbbbbbbbbb/)
    assert.match(movedHead.message, /Rust sources are unchanged/)
    assert.match(movedHead.message, /bash build\/build-core\.sh/)

    await writeFile(join(root, 'crates', 'wca-core', 'src', 'lib.rs'), 'pub fn two() {}\n')
    const changedSources = checkCoreArtifact({ root, artifact, stampFile, head: commit })
    assert.equal(changedSources.stale, true)
    assert.equal(changedSources.reason, 'sources-changed')
    assert.match(changedSources.message, /bash build\/build-core\.sh/)

    const missing = checkCoreArtifact({ root, artifact: join(sandbox, 'missing-core'), stampFile, head: commit })
    assert.equal(missing.stale, true)
    assert.equal(missing.reason, 'artifact-missing')
    assert.match(missing.message, /bash build\/build-core\.sh/)

    // A pre-stamp artifact keeps the mtime fallback, accepted with a note just like install.sh --check.
    const later = new Date(Date.now() + 60_000)
    await utimes(artifact, later, later)
    const fallback = checkCoreArtifact({ root, artifact, stampFile: join(sandbox, 'no-stamp.json'), head: commit })
    assert.equal(fallback.stale, false, fallback.message)
    assert.equal(fallback.reason, 'mtime-fallback')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})

process.stdout.write(`\n${pass} passed, ${fail} failed\n`)
process.exitCode = fail === 0 ? 0 : 1
