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
 * pid 消失（或没有 pid 时超过 {@link LOCK_STALE_MS}）即可被下一个写入者接管。接管本身由
 * 同目录的排他 `<file>.lock.takeover` 串行化，并且只删除判定陈旧的那一份 inode——
 * 只看路径会在两个 waiter 同时判陈旧时删掉赢家刚建好的新锁，造成双持。
 */
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const LOCK_FILE_SUFFIX = '.lock'
/** 接管陈旧锁时的排他声明文件；见 {@link takeOverStaleLock}。 */
const LOCK_TAKEOVER_SUFFIX = '.takeover'
const LOCK_RETRY_MS = 20
const LOCK_WAIT_MS = 10_000
const LOCK_STALE_MS = 30_000

/** A sleep that works in a synchronous module; there is no event loop to `await` on. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function identityOf(stat) {
  return { dev: stat.dev, ino: stat.ino }
}

/**
 * 判定 `lock` 是否陈旧，并记下判定所依据的那一份文件（设备号 + inode）。
 *
 * identity 让 {@link removeLockIfUnchanged} 只删除「我判定陈旧的那一份」：只凭路径不够，
 * 因为别的写入者可以在判定之后删掉陈旧锁、在同一路径建一把新锁。路径在检查期间消失时返回
 * `null`。
 */
function inspectLock(lock) {
  let descriptor
  try {
    descriptor = openSync(lock, 'r')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // 读不了（如权限不足）：退回按路径年龄判断，与旧的 readFileSync 行为一致。
      try {
        const stat = statSync(lock)
        return { stale: Date.now() - stat.mtimeMs > LOCK_STALE_MS, identity: identityOf(stat) }
      } catch {
        // 文件已经不在了。
      }
    }
    return null
  }
  try {
    const stat = fstatSync(descriptor)
    const identity = identityOf(stat)
    let pid = Number.NaN
    try {
      pid = Number.parseInt(readFileSync(descriptor, 'utf8').trim(), 10)
    } catch {
      // The holder may not have written its pid yet; the age check below still applies.
    }
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        return { stale: false, identity }
      } catch (error) {
        if (error?.code === 'ESRCH') return { stale: true, identity }
      }
    }
    return { stale: Date.now() - stat.mtimeMs > LOCK_STALE_MS, identity }
  } finally {
    closeSync(descriptor)
  }
}

/**
 * 只在路径仍指向 `identity` 那份文件时删除它。
 *
 * 返回 true 表示路径已经空出来（删掉了，或本来就不在了）；false 表示别的写入者已经把它换掉，
 * 这次接管没抢到，调用方应重试。
 */
function removeLockIfUnchanged(lock, identity) {
  let current
  try {
    current = statSync(lock)
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw error
  }
  if (current.dev !== identity.dev || current.ino !== identity.ino) return false
  try {
    unlinkSync(lock)
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw error
  }
  return true
}

/**
 * 接管一把陈旧锁：在竞争的写入者之间至多成功一次，且只删掉被判陈旧的那一份文件。
 *
 * 两个 waiter 可能在同一时刻都判定同一把锁陈旧。若两人都直接 unlink 路径，慢的那个会删掉赢家
 * 刚建好的新锁，两人于是同时进入临界区（双持；后释放的人还会把赢家的锁一起放掉）。接管因此
 * 用排他的 `<lock>.takeover` 串行化：只有声明持有者能删，而且赢下声明后重新判定一次，所以它
 * 删的文件不可能在这中间被换掉（identity 比对仍然保留：路径不是文件的稳定名字）。
 *
 * 崩溃留下的声明按陈旧锁同样的规则回收（pid 消失，或没有 pid 时超龄）。
 */
function takeOverStaleLock(lock) {
  const claim = `${lock}${LOCK_TAKEOVER_SUFFIX}`
  let descriptor
  try {
    descriptor = openSync(claim, 'wx', 0o644)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    const abandoned = inspectLock(claim)
    if (abandoned !== null && abandoned.stale) removeLockIfUnchanged(claim, abandoned.identity)
    return false
  }
  try {
    writeFileSync(descriptor, `${process.pid}\n`)
    // 持着声明时没有参与者能替换这把锁：删除要先拿声明，创建要路径先空出来。所以这里判定的
    // 文件就是下面删除的文件。
    const current = inspectLock(lock)
    if (current === null) return true
    if (!current.stale) return false
    return removeLockIfUnchanged(lock, current.identity)
  } finally {
    closeSync(descriptor)
    try {
      unlinkSync(claim)
    } catch {
      // 声明已经被别人回收；没有可释放的东西。
    }
  }
}

/**
 * Run `fn` while holding `file`'s exclusive lock, created with `O_EXCL` as a sibling `<file>.lock`.
 *
 * The lock is released in `finally`; a lock left by a dead writer is taken over once its pid is gone
 * (or, without a pid, after {@link LOCK_STALE_MS}). Takeovers are serialized by a sibling
 * `<file>.lock.takeover` claim so two waiters cannot both delete and acquire. A live writer that holds
 * it for longer than {@link LOCK_WAIT_MS} is a hard error rather than an unbounded wait.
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
      const current = inspectLock(lock)
      if (current === null) continue
      if (current.stale && takeOverStaleLock(lock)) continue
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error(`the registry at ${file} is locked by another process (${lock}); if no writer is running, remove that file (and its ${LOCK_TAKEOVER_SUFFIX} claim, if present) and retry`)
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
