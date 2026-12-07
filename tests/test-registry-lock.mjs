/**
 * registry-lock：陈旧锁接管的窗口，以及多个写入者同时争抢一把陈旧锁时只有一个持锁。
 *
 * 两个写入者可能同时判定同一把锁「陈旧」。旧实现判完直接 `unlinkSync` 路径：慢的那个会删掉
 * 赢家刚建好的新锁，于是两人同时进入临界区（双持锁）。修复要求「只删我判定陈旧的那一份」。
 *
 * 第一个场景用 FIFO 把窗口变成确定性的：让争抢者阻塞在「读锁文件里的 pid」这一步，此时把
 * 陈旧锁换成一把本测试持有的活锁，再放行读。旧实现随后会 unlink 这把活锁并自己拿锁；修复后
 * 不会（重新判定时看到的是活锁，或按 inode 认出不是自己判定的那一份）。
 *
 * 所有路径都在 mkdtemp 沙箱里；子进程只碰沙箱文件，不启动服务。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { forgetTempDir, mkdtempSyncTracked, spawnTracked } from './lib/hygiene.mjs'
import { waitFor } from './lib/wait.mjs'

const LOCK_MODULE = new URL('../src/shared/registry-lock.js', import.meta.url).href
const BOXES = []
let pass = 0
let fail = 0

function check(name, actual, expected) {
  if (Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected)) {
    pass += 1
    process.stdout.write(`PASS ${name}\n`)
  } else {
    fail += 1
    process.stdout.write(`FAIL ${name}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}\n`)
  }
}

function makeBox() {
  const base = mkdtempSyncTracked(join(tmpdir(), 'wca-registry-lock-'))
  BOXES.push(base)
  return { base, file: join(base, 'spv-projects.json') }
}

/** A pid that is provably gone, for seeding a lock its holder will never release. */
function deadPid() {
  const { pid } = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.throws(
    () => process.kill(pid, 0),
    error => error?.code === 'ESRCH',
    `the seeded lock pid ${pid} must be dead`,
  )
  return pid
}

/** A child that holds `file`'s lock through `withRegistryLock` and records what happened. */
function startContender(script, env, label) {
  const child = spawnTracked(
    process.execPath,
    ['--input-type=module', '-e', script],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
    label,
  )
  const observed = { stdout: '', stderr: '' }
  child.stdout.on('data', chunk => {
    observed.stdout += chunk
  })
  child.stderr.on('data', chunk => {
    observed.stderr += chunk
  })
  return { child, observed }
}

/** Wait for a tracked child to exit and return its code (or the timeout message as the code). */
async function waitForExit(contender, label) {
  const ended = await waitFor(
    () => (contender.child.exitCode === null ? null : { code: contender.child.exitCode }),
    { timeoutMs: 10_000, label },
  ).catch(error => ({ code: error.message }))
  return ended.code
}

/**
 * 复现「判完陈旧、还没删」的窗口：争抢者阻塞在读 pid，测试趁机把陈旧锁换成活锁。
 * 旧实现会删掉这把活锁并自己拿锁；修复后活锁原样留着，争抢者等活锁释放后再拿。
 */
async function testTakeoverWindow() {
  const box = makeBox()
  const lock = `${box.file}.lock`
  const fifo = spawnSync('mkfifo', [lock])
  assert.equal(fifo.status, 0, `mkfifo failed: ${fifo.stderr}`)

  const script = `
import { withRegistryLock } from ${JSON.stringify(LOCK_MODULE)}
withRegistryLock(process.env.WCA_LOCK_FILE, () => { process.stdout.write('ACQUIRED\\n') })
`
  const contender = startContender(script, { WCA_LOCK_FILE: box.file }, 'stale-lock takeover contender')
  let writer = null
  try {
    // 争抢者已经阻塞在 open(lock, 'r') 上（FIFO 有读者）；非阻塞写端就是会合点。
    const rendezvous = await waitFor(
      () => {
        try {
          return { writer: openSync(lock, constants.O_WRONLY | constants.O_NONBLOCK) }
        } catch (error) {
          if (error?.code === 'ENXIO') return null
          throw error
        }
      },
      { timeoutMs: 5_000, label: 'the contender to block reading the stale lock' },
    )
    writer = rendezvous.writer

    // 在争抢者读 pid 的同时把陈旧锁换成一把本测试持有的活锁。
    unlinkSync(lock)
    writeFileSync(lock, `${process.pid}\n`)
    writeSync(writer, `${deadPid()}\n`)
    closeSync(writer)
    writer = null

    // 旧实现读完 pid 后会 unlink 这把活锁（并自己建锁）；给它 400ms 犯这个错。
    let wrong = null
    try {
      wrong = await waitFor(
        () => {
          let content = null
          try {
            content = readFileSync(lock, 'utf8')
          } catch {
            content = null
          }
          if (content === `${process.pid}\n`) return null
          return content === null ? 'the live lock was removed' : `the live lock was replaced by pid ${content.trim()}`
        },
        { timeoutMs: 400, intervalMs: 10, label: 'the contender to leave the live lock alone' },
      )
    } catch {
      wrong = null // 一直是我们那把锁：这正是修复后的行为。
    }
    check('a stale takeover never deletes the fresh lock another writer created', wrong, null)

    // 放掉活锁，争抢者应当随即拿到锁并正常退出。
    rmSync(lock, { force: true })
    const code = await waitForExit(contender, 'the contender to acquire the released lock and exit')
    check('the contender acquires the lock once the live holder releases it', code, 0)
    check('the contender announces its critical section', contender.observed.stdout.trim(), 'ACQUIRED')
    check('the contender reports no error', contender.observed.stderr.trim(), '')
  } finally {
    if (writer !== null) closeSync(writer)
    if (contender.child.exitCode === null) contender.child.kill('SIGKILL')
    rmSync(box.base, { recursive: true, force: true })
    forgetTempDir(box.base)
  }
}

/**
 * 三个写入者同时抢一把已陈旧的锁。临界区里用 `O_EXCL` 争一个 marker 文件：抢输的那个立刻
 * 记 OVERLAP。持锁者停 60ms，让「同时持锁」可观察；修复前三个人可能都进来。
 */
async function testSingleHolder() {
  const box = makeBox()
  const lock = `${box.file}.lock`
  const marker = join(box.base, 'critical-section')
  writeFileSync(lock, `${deadPid()}\n`)
  const script = `
import { unlinkSync, writeFileSync } from 'node:fs'
import { withRegistryLock } from ${JSON.stringify(LOCK_MODULE)}
withRegistryLock(process.env.WCA_LOCK_FILE, () => {
  let held = false
  try {
    writeFileSync(process.env.WCA_MARKER, String(process.pid), { flag: 'wx' })
    held = true
  } catch (error) {
    if (error?.code === 'EEXIST') process.stdout.write('OVERLAP\\n')
    else throw error
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60)
  if (held) unlinkSync(process.env.WCA_MARKER)
  process.stdout.write('DONE\\n')
})
`
  const contenders = Array.from({ length: 3 }, (_, index) =>
    startContender(script, { WCA_LOCK_FILE: box.file, WCA_MARKER: marker }, `stale-lock contender ${index + 1}`),
  )
  const results = []
  try {
    for (const [index, contender] of contenders.entries()) {
      const code = await waitForExit(contender, `stale-lock contender ${index + 1} to exit`)
      results.push({ ...contender.observed, code })
    }
    const failed = results.filter(result => result.code !== 0)
    check(
      'every contender finishes',
      failed.map(result => result.stderr.trim()).join(' | ') || 'all exited 0',
      'all exited 0',
    )
    check('all three contenders ran their critical section', results.filter(result => result.stdout.includes('DONE')).length, 3)
    check('no two contenders hold the lock at once', results.filter(result => result.stdout.includes('OVERLAP')).length, 0)
    check('the stale lock is released after the last contender', existsSync(lock), false)
    check('the takeover claim does not outlive the takeover', existsSync(`${lock}.takeover`), false)
  } finally {
    for (const contender of contenders) {
      if (contender.child.exitCode === null) contender.child.kill('SIGKILL')
    }
    rmSync(box.base, { recursive: true, force: true })
    forgetTempDir(box.base)
  }
}

try {
  await testTakeoverWindow()
  await testSingleHolder()
} finally {
  for (const base of BOXES) {
    rmSync(base, { recursive: true, force: true })
    forgetTempDir(base)
  }
}
process.stdout.write(`\n${pass} passed, ${fail} failed\n`)
process.exit(fail === 0 ? 0 : 1)
