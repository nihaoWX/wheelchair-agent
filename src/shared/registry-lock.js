/**
 * registry-lock：同一份 JSON 注册表的进程间互斥与原子替换。
 *
 * `spv-projects.json` 的每次改动都是「读整表 → 校验 → 写整表」。只给写加锁不够：
 * 两个并发的首次启动会各自读到同一张空表，后写的那次把先写的条目整条丢掉；`spv` 启动
 * 撞上 `spv-project add` 时，还会用旧读覆盖掉别人刚加的 `workers`（该 spv 随后静默停止
 * 轮询那个 subspv 项目）。因此锁必须覆盖读、校验和写，由调用方用 {@link withRegistryLock}
 * 包住整个临界区。
 *
 * 锁是 `<file>.lock` 的排他创建（`O_EXCL`），锁文件里写持有者 pid；持有者被杀死后，
 * pid 消失（或没有 pid 时超过 {@link LOCK_STALE_MS}）即可被下一个写入者接管。
 */
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const LOCK_FILE_SUFFIX = '.lock'
const LOCK_RETRY_MS = 20
const LOCK_WAIT_MS = 10_000
const LOCK_STALE_MS = 30_000

/** A sleep that works in a synchronous module; there is no event loop to `await` on. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function lockIsStale(lock) {
  let pid = Number.NaN
  try {
    pid = Number.parseInt(readFileSync(lock, 'utf8').trim(), 10)
  } catch {
    // The holder may not have written its pid yet; the age check below still applies.
  }
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0)
      return false
    } catch (error) {
      if (error?.code === 'ESRCH') return true
    }
  }
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS
  } catch {
    return false
  }
}

/**
 * Run `fn` while holding `file`'s exclusive lock, created with `O_EXCL` as a sibling `<file>.lock`.
 *
 * The lock is released in `finally`; a lock left by a dead writer is taken over once its pid is gone
 * (or, without a pid, after {@link LOCK_STALE_MS}). A live writer that holds it for longer than
 * {@link LOCK_WAIT_MS} is a hard error rather than an unbounded wait.
 */
export function withRegistryLock(file, fn) {
  mkdirSync(dirname(file), { recursive: true })
  const lock = `${file}${LOCK_FILE_SUFFIX}`
  const started = Date.now()
  for (;;) {
    try {
      const descriptor = openSync(lock, 'wx', 0o644)
      try {
        writeFileSync(descriptor, `${process.pid}\n`)
      } finally {
        closeSync(descriptor)
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (lockIsStale(lock)) {
        try {
          unlinkSync(lock)
        } catch {
          // Another writer took the stale lock over first; the retry loop handles it.
        }
        continue
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error(`the registry at ${file} is locked by another process (${lock}); if no writer is running, remove that file and retry`)
      }
      sleepSync(LOCK_RETRY_MS)
    }
  }
  try {
    return fn()
  } finally {
    try {
      unlinkSync(lock)
    } catch {
      // The lock is already gone (taken over after a crash); nothing else to release.
    }
  }
}

/** 原子替换：写同目录临时文件、`chmod 0644`、`rename`。调用方负责持锁。 */
export function writeFileAtomic(file, contents) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp.${process.pid}`
  try {
    writeFileSync(temporary, contents, { mode: 0o644 })
    chmodSync(temporary, 0o644)
    renameSync(temporary, file)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // 写入可能在文件出现之前就失败，没有临时文件可清。
    }
    throw error
  }
}
