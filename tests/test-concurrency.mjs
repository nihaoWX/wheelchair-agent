#!/usr/bin/env node
/**
 * tests/test-concurrency.mjs — two suites must not collide on anything outside their private TMPDIR.
 *
 * `tests/run-suite.mjs` gives each *run* a private temp root, but two `run-suite` processes share the
 * checkout, the system temp root and fixed ports. This test pins the isolation that makes those safe:
 *
 *   1. a run-scoped product name carries `WCA_TEST_RUN_ID` (two runs preparing the same logical
 *      worktree write to different paths and neither overwrites the other's payload);
 *   2. a reservation held by another run fails with "another test suite is preparing ..." naming the
 *      holder's pid and start time — it does not wait forever and does not silently reuse the product;
 *   3. a cross-process lock admits one holder, makes a bounded waiter fail with the holder's identity,
 *      reaps a stale (dead-pid) lock, and leaves no lock file behind;
 *   4. two `run-suite --only test-spv-projects` processes succeed together (the fixed 3911/3912
 *      listeners are gone), and the same holds for two `--only test-hygiene` smoke runs; the children
 *      pass `--allow-stale-core`, because this test is about concurrency and must also be green in a
 *      clean worktree without `build/artifacts`.
 *
 * The child processes are the real implementation calls (`tests/lib/test-resources.mjs`), not mocks.
 * Removing the run id from the product name turns check 1/2 red, and restoring a fixed port turns
 * check 4 red.
 *
 * Usage: node tests/test-concurrency.mjs
 * Exit status: 0 when every check passes, 1 otherwise.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { spawnTracked } from './lib/hygiene.mjs'
import { waitFor } from './lib/wait.mjs'
import {
  RUN_ID,
  acquireResourceLock,
  prepareWorktreeProduct,
  releaseWorktreeProduct,
  runScopedName,
} from './lib/test-resources.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const RESOURCES = new URL('./lib/test-resources.mjs', import.meta.url).href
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

/** Run a child to completion and collect its output; `code` is null when it was killed by a signal. */
async function runChild(args, env, label) {
  const child = spawnTracked(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }, label)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => {
    stdout += chunk
  })
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  const code = await new Promise(resolve => {
    child.on('error', () => resolve(-1))
    child.on('exit', value => resolve(value))
  })
  return { code, stdout, stderr, label }
}

function tail(result) {
  const text = `${result.stderr}${result.stdout}`.trim().split('\n').slice(-4).join(' | ')
  return `${result.label} exited ${result.code}${text === '' ? '' : `: ${text}`}`
}

/** Shared root for the collision checks; removed even when a check throws. */
const shared = mkdtempSync(join(tmpdir(), 'wheelchair-agent-concurrency-'))
const roots = [shared]

try {
  /* ------------------------------------------------------------ run-scoped product names */

  check('a run-scoped product name carries the run id', runScopedName('worktree').endsWith(`-${RUN_ID}`), runScopedName('worktree'))

  const productScript = `
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { prepareWorktreeProduct, releaseWorktreeProduct } from ${JSON.stringify(RESOURCES)}
const runId = process.env.WCA_CHILD_RUN_ID
const product = prepareWorktreeProduct('worktree', { root: process.env.WCA_CONCURRENCY_ROOT, runId })
writeFileSync(join(product, 'payload.txt'), process.env.WCA_CHILD_ID)
await new Promise(resolve => setTimeout(resolve, Number(process.env.WCA_CONCURRENCY_HOLD_MS)))
const payload = readFileSync(join(product, 'payload.txt'), 'utf8')
releaseWorktreeProduct(product, { runId })
process.stdout.write(JSON.stringify({ product, payload, runId, pid: process.pid }) + '\\n')
`
  const prepared = await Promise.all(
    ['a', 'b'].map(id =>
      runChild(
        ['--input-type=module', '-e', productScript],
        {
          WCA_TEST_RUN_ID: `child-${id}-${RUN_ID}`,
          WCA_CHILD_RUN_ID: `child-${id}-${RUN_ID}`,
          WCA_CHILD_ID: id,
          WCA_CONCURRENCY_ROOT: shared,
          WCA_CONCURRENCY_HOLD_MS: '150',
        },
        `prepare worktree ${id}`,
      ),
    ),
  )
  const parsed = prepared.map(result => {
    try {
      return JSON.parse(result.stdout.trim().split('\n').pop())
    } catch {
      return null
    }
  })
  check(
    'two children prepare a worktree in the same root and both succeed',
    prepared.every(result => result.code === 0) && parsed.every(item => item !== null),
    prepared.filter(result => result.code !== 0).map(tail).join(' | '),
  )
  check(
    'the two prepared products are different paths',
    parsed[0] !== null && parsed[1] !== null && parsed[0].product !== parsed[1].product,
    JSON.stringify(parsed.map(item => item?.product)),
  )
  check(
    'neither product overwrote the other payload',
    parsed[0]?.payload === 'a' && parsed[1]?.payload === 'b',
    JSON.stringify(parsed.map(item => item?.payload)),
  )

  /* ------------------------------------------------------------ busy product names the holder */

  const holdProduct = prepareWorktreeProduct('held', { root: shared })
  writeFileSync(join(holdProduct, 'payload.txt'), 'held')
  const busyScript = `
import { prepareWorktreeProduct } from ${JSON.stringify(RESOURCES)}
try {
  prepareWorktreeProduct('held', { root: process.env.WCA_CONCURRENCY_ROOT, runId: process.env.WCA_TEST_RUN_ID })
  process.stdout.write('unexpectedly acquired\\n')
  process.exitCode = 0
} catch (error) {
  process.stderr.write(String(error?.message ?? error) + '\\n')
  process.exitCode = error?.code === 'WCA_TEST_RESOURCE_BUSY' ? 2 : 3
}
`
  const busy = await runChild(
    ['--input-type=module', '-e', busyScript],
    // Same run id as the holder: this is the duplicate-prepare path, where isolation is not the answer
    // and the reservation itself must name the holder.
    { WCA_TEST_RUN_ID: RUN_ID, WCA_CONCURRENCY_ROOT: shared },
    'prepare a held worktree',
  )
  check('a busy product reservation exits with the busy code', busy.code === 2, tail(busy))
  check(
    'a busy product names its holder (pid and start time)',
    /another test suite is preparing worktree held-\S+ \(pid \d+, started at \d{4}-\d\d-\d\dT/.test(busy.stderr),
    busy.stderr.trim(),
  )
  check(
    'a busy product does not silently replace the existing payload',
    existsSync(holdProduct) && readFileSync(join(holdProduct, 'payload.txt'), 'utf8') === 'held',
    'the reservation holder product was removed or overwritten',
  )
  releaseWorktreeProduct(holdProduct)

  /* ------------------------------------------------------------ cross-process lock */

  const lockMarkers = join(shared, 'lock-marker.json')
  const lockRelease = join(shared, 'lock-release')
  // The holder waits for a release file instead of a fixed sleep: a loaded machine cannot make the
  // waiter's timeout race the holder's release.
  const holderScript = `
import { existsSync, writeFileSync } from 'node:fs'
import { acquireResourceLock } from ${JSON.stringify(RESOURCES)}
const lock = acquireResourceLock('worktree', { root: process.env.WCA_CONCURRENCY_ROOT, timeoutMs: 5000 })
writeFileSync(process.env.WCA_LOCK_MARKER, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
while (!existsSync(process.env.WCA_LOCK_RELEASE)) await new Promise(resolve => setTimeout(resolve, 25))
lock.release()
`
  const holder = spawnTracked(
    process.execPath,
    ['--input-type=module', '-e', holderScript],
    {
      cwd: ROOT,
      env: { ...process.env, WCA_CONCURRENCY_ROOT: shared, WCA_LOCK_MARKER: lockMarkers, WCA_LOCK_RELEASE: lockRelease },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
    'lock holder',
  )
  await waitFor(() => {
    try {
      return JSON.parse(readFileSync(lockMarkers, 'utf8')).pid
    } catch {
      return false
    }
  }, { label: 'the lock holder marker', timeoutMs: 5_000 })
  const holderPid = JSON.parse(readFileSync(lockMarkers, 'utf8')).pid

  const waiterScript = `
import { acquireResourceLock } from ${JSON.stringify(RESOURCES)}
const startedAt = Date.now()
try {
  const lock = acquireResourceLock('worktree', { root: process.env.WCA_CONCURRENCY_ROOT, timeoutMs: 120 })
  lock.release()
  process.stdout.write(JSON.stringify({ acquired: true, elapsed: Date.now() - startedAt }) + '\\n')
  process.exitCode = 0
} catch (error) {
  process.stdout.write(JSON.stringify({ acquired: false, elapsed: Date.now() - startedAt }) + '\\n')
  process.stderr.write(String(error?.message ?? error) + '\\n')
  process.exitCode = error?.code === 'WCA_TEST_RESOURCE_BUSY' ? 2 : 3
}
`
  const waiter = await runChild(
    ['--input-type=module', '-e', waiterScript],
    { WCA_CONCURRENCY_ROOT: shared },
    'lock waiter',
  )
  const waiterState = JSON.parse(waiter.stdout.trim().split('\n').pop())
  check('a bounded lock waiter gets the busy code', waiter.code === 2, tail(waiter))
  check('a bounded lock waiter does not hang past its timeout', waiterState.elapsed < 3_000, JSON.stringify(waiterState))
  check(
    'the lock waiter names the holder pid and start time',
    waiter.stderr.includes(`pid ${holderPid}`) && /started at \d{4}-\d\d-\d\dT/.test(waiter.stderr),
    waiter.stderr.trim(),
  )
  writeFileSync(lockRelease, 'release\n')
  const holderCode = await new Promise(resolve => holder.on('exit', value => resolve(value)))
  check('the lock holder released cleanly', holderCode === 0, `lock holder exited ${holderCode}`)

  const after = acquireResourceLock('worktree', { root: shared, timeoutMs: 1_000 })
  after.release()
  check('the released lock is available again', true)

  // A dead holder is reaped instead of blocking the next suite for its whole timeout.
  const stalePath = join(shared, 'wheelchair-agent-test-lock-worktree.json')
  writeFileSync(stalePath, `${JSON.stringify({ resource: 'worktree', pid: 99_999_999, runId: 'dead-run', startedAt: Date.now() - 60_000 })}\n`)
  const reapedUntil = Date.now()
  const reaped = acquireResourceLock('worktree', { root: shared, timeoutMs: 1_000 })
  const reapElapsed = Date.now() - reapedUntil
  reaped.release()
  check(
    'a lock whose holder pid is dead is reaped instead of waited out',
    reapElapsed < 800 && !existsSync(stalePath),
    `reap took ${reapElapsed}ms, lock file exists: ${existsSync(stalePath)}`,
  )

  /* ------------------------------------------------------------ two real suites together */

  // These children measure concurrency, not the core binary: a clean worktree or a fresh clone has no
  // build/artifacts, so the run-suite pre-check must not turn this test red before the suites start.
  const concurrentSuites = async (only, label) => {
    const results = await Promise.all(
      ['a', 'b'].map(id =>
        runChild(
          ['tests/run-suite.mjs', '--only', only, '--allow-stale-core'],
          { WCA_TEST_FILE: `concurrency:${label}:${id}` },
          `${label} ${id}`,
        ),
      ),
    )
    check(`two concurrent run-suite --only ${only} both succeed`, results.every(result => result.code === 0), results.filter(result => result.code !== 0).map(tail).join(' | '))
  }

  await concurrentSuites('test-spv-projects', 'spv-projects')
  await concurrentSuites('test-hygiene', 'hygiene')
} finally {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
}

process.stdout.write(`\n${pass} passed, ${fail} failed\n`)
process.exitCode = fail === 0 ? 0 : 1
