
// 本文件由纯机械拆分得到：函数体与文案逐字来自拆分前的 src/spv/inbox.js。

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { checkThread } from '../dispatch.js'
import { HOME_DIR_NAME, INBOX_DIR, INBOX_ENV, resolveData } from '../../shared/home.js'

/** 未指定时收件箱根目录的默认值（只是文档/诊断用；真正的解析在 `resolveInboxRoot()`）。 */
const INBOX_ROOT_DEFAULT = join(homedir(), HOME_DIR_NAME, INBOX_DIR)

/** 一条评论的上限：够写清一条审查意见，又不至于把通知正文推过模型的单次预算。 */
const REVIEW_LIMIT = 5000
/** 决策信的标题与正文上限；正文够放一段完整的判断依据，又不会撑爆面板与工具输出。 */
const TITLE_LIMIT = 500
const MESSAGE_BODY_LIMIT = 20000
/**
 * item 的 `kind`；旧磁盘记录没有这个字段，读取时按 `pr` 处理。
 *
 * `failure` 是旧版 worker 失败保护写下的通知（`kind: "failure"`）。新代码不再写它（失败只入 wca-box
 * 异常并注入派单方队列通道），但磁盘上既有的 failure 信仍要按原样可读、可筛：保留这个 kind，
 * 不把旧文件悄悄当成 `pr`。面板 `crates/wca-panel` 同样保留 failure 的只读渲染。
 */
const KINDS = new Set(['pr', 'spv_message', 'subspv_message', 'failure'])
/** item 文件名：轮询器生成的 `<owner>-<name>-<number>`、`spv-…` 与 POST 传来的 id 共用同一套约束。 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** item 里 `repo` 字段的形状；`owner/name`，两段都是普通仓库名字符。 */
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** 这些字段变了才重写 item；`review` 与 `at` 从不参与比较。 */
const ITEM_FIELDS = ['kind', 'title', 'state', 'additions', 'deletions', 'changedFiles', 'url', 'body', 'createdAt', 'updatedAt', 'mergedAt', 'mergeCommit']

/** 每 item 一把跨进程锁：重试间隔、持锁上限、过期判定。 */
const LOCK_RETRY_MS = 25
const LOCK_TIMEOUT_MS = 5000
const LOCK_STALE_MS = 30_000

function resolveInboxRoot({ env = process.env, home, stateDir } = {}) {
  const override = String(env?.[INBOX_ENV] ?? '').trim()
  if (override !== '') return override
  return resolveData({ env, home, stateDir }).inbox
}

/** 收件箱只有一个目录；保留这个形状是为了和 `dirsOf` 的调用点一致，且将来好扩展。 */
function inboxDirs(root) {
  return { root: String(root) }
}

/** 校验并规范化 item id：它同时是文件名与锁名，非法值会被拒绝而不是拼进路径。 */
function checkItemId(id) {
  const value = String(id ?? '')
  if (!ID_PATTERN.test(value)) {
    throw invalid(
      `invalid inbox item id ${JSON.stringify(id)}: use 1-200 characters from A-Z a-z 0-9 . _ -, starting ` +
        'with a letter or digit (the id is also the item file name).',
    )
  }
  return value
}

/** item 的种类；旧记录没有 `kind`，一律按 `pr` 处理，升级磁盘记录不是读取的前提。 */
function kindOf(item) {
  return KINDS.has(item?.kind) ? item.kind : 'pr'
}

/**
 * 时间筛选用的时刻：PR 用它自己的创建时间（"年龄"），SPV 决策信没有 PR，用写入时刻。
 *
 * 旧版本写的 PR item 没有 `createdAt`，这里**不**回退到 watcher 的 `at`：那会把三个月前开的 PR 伪装成
 * 今天的新信。没有创建时间的 item 在时间筛选下直接排除，等下一次 `inbox watch` 轮询补齐字段后再出现。
 */
function itemTime(item) {
  if (kindOf(item) === 'pr') return String(item?.createdAt ?? '').trim()
  return String(item?.at ?? '')
}

/** item 文件路径；id 先过 `checkItemId`，避免拼出 `../` 之类的路径。 */
function itemFile(root, id) {
  return join(root, `${checkItemId(id)}.json`)
}

/** 全部 item，最新 `at` 在前；读不了或解析不了的文件跳过，不能因为一个坏文件藏起整个收件箱。 */
async function readItems(root) {
  const names = await readdir(root).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const items = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    try {
      items.push(JSON.parse(await readFile(join(root, name), 'utf8')))
    } catch {
      // 半写或手改坏的文件跳过；写 item 用 `.tmp-` 前缀，正常不会被扫到。
    }
  }
  return items.sort((a, b) => {
    const byTime = String(b?.at ?? '').localeCompare(String(a?.at ?? ''))
    if (byTime !== 0) return byTime
    // 同一毫秒写入的两个 item 需要稳定顺序，否则列表顺序随目录读取顺序抖动。
    return String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
  })
}

/** 读一个 item；不存在返回 undefined，存在但不是合法 JSON 时报错说明该修哪个文件。 */
async function readItem(root, id) {
  const file = itemFile(root, id)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${file} is not valid JSON; fix or delete it, then retry.`)
  }
}

/**
 * 原子写一个 item：先写唯一的 `.tmp-*` 再 rename，读侧永远不会看到半写的文件。
 *
 * 临时名带 `randomUUID()`：同一毫秒内的两个写者（watcher 与 review POST）不会撞名，rename 也就不会
 * 互相覆盖出半截 JSON。调用方仍须持有 `withItemLock`，否则后写者会覆盖先写者的 read-modify-write。
 */
async function writeItem(root, item) {
  const file = itemFile(root, item?.id)
  await mkdir(root, { recursive: true })
  const temporary = join(root, `.tmp-${item.id}-${randomUUID()}`)
  await writeFile(temporary, `${JSON.stringify(item, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  // writeFile's mode is filtered by the process umask; chmod once so the item is 0644 regardless.
  await chmod(temporary, 0o644)
  await rename(temporary, file)
  return item
}

/**
 * 写入一封 SPV 决策信（`kind: "spv_message"`），返回落盘的 item。
 *
 * 这是 `wheelchair-agent inbox add` 的唯一代码路径。id 由 thread、UTC 秒级时间戳
 * 与 4 个随机字符组成：同一秒内写两封也不会撞名，且仍满足 `ID_PATTERN`（id 同时是文件名）。
 *
 * 标题与正文先全部校验，然后才写文件；`thread` 复用队列线程的校验规则（缺省 `main`），因为 `issue` 的
 * 通知会回到这个线程。
 */
async function createSpvMessage(root, { title, body, thread } = {}) {
  const heading = String(title ?? '').trim()
  if (heading === '') {
    throw invalid('title is required: it is the one line the operator sees first in the review inbox.')
  }
  if (heading.length > TITLE_LIMIT) {
    throw invalid(`title is ${heading.length} characters, over the ${TITLE_LIMIT} limit.`)
  }
  const text = String(body ?? '')
  if (text.trim() === '') {
    throw invalid('body is required: record what was decided and why, in Markdown.')
  }
  if (text.length > MESSAGE_BODY_LIMIT) {
    throw invalid(`body is ${text.length} characters, over the ${MESSAGE_BODY_LIMIT} limit.`)
  }
  let name
  try {
    name = checkThread(thread)
  } catch (error) {
    throw invalid(`cannot use this thread for the decision letter: ${messageOf(error)}`)
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const id = `spv-${name}-${stamp}-${randomUUID().slice(0, 4)}`
  const item = {
    id,
    kind: 'spv_message',
    title: heading,
    body: text,
    thread: name,
    at: new Date().toISOString(),
    review: [],
  }
  await writeItem(root, item)
  return item
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 在 `<root>/.<id>.lock` 的跨进程锁内跑 `fn`。
 *
 * `open(lock, 'wx')` 的原子创建就是互斥：watcher 与 review POST 是两个进程，只有文件系统能仲裁。
 * 锁超过 30s 视为上一个进程崩掉后留下的，删掉重试；获取失败 5s 后抛 `INBOX_LOCKED`，附带可照抄的
 * `fix:`。无论 `fn` 成功还是抛错，都在 `finally` 里 close + unlink。
 */
async function withItemLock(root, id, fn) {
  const value = checkItemId(id)
  await mkdir(root, { recursive: true })
  const lock = join(root, `.${value}.lock`)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    let handle
    try {
      handle = await open(lock, 'wx')
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let info
      try {
        info = await stat(lock)
      } catch (statError) {
        if (statError.code === 'ENOENT') continue
        throw statError
      }
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        // Reap by atomic rename: only the rename winner can remove the abandoned lock, so we never
        // delete a fresh lock that another process acquired between stat() and unlink().
        const reaped = `${lock}.reap.${randomUUID()}`
        try {
          await rename(lock, reaped)
          await unlink(reaped).catch(() => {})
        } catch (reapError) {
          if (reapError.code !== 'ENOENT') throw reapError
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw locked(value, lock)
      }
      await delay(LOCK_RETRY_MS)
      continue
    }
    try {
      // 写入持有者信息既方便排查，也让锁文件不是空文件（stat 的 mtime 就是判定依据）。
      await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`)
      return await fn()
    } finally {
      await handle.close().catch(() => {})
      await unlink(lock).catch(() => {})
    }
  }
}

/** 获取锁超时：说清哪把锁、等多久、以及操作者能做什么。 */
function locked(id, lock) {
  const error = new Error(
    `could not lock inbox item ${JSON.stringify(id)} within ${LOCK_TIMEOUT_MS / 1000}s (lock file ${lock}). ` +
      'fix: another wheelchair-agent process is writing this item; retry in a moment, or delete that lock ' +
      'file if no such process is running.',
  )
  error.code = 'INBOX_LOCKED'
  return error
}

/** 校验失败用这个错误码，HTTP 层据此回 400。 */
function invalid(message) {
  const error = new Error(message)
  error.code = 'INBOX_INVALID'
  return error
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** `owner/name` → `name`；项目目录名就是仓库名。 */
function repoName(repo) {
  const value = String(repo ?? '')
  const slash = value.indexOf('/')
  return (slash === -1 ? value : value.slice(slash + 1)).trim()
}

/** item 不存在：404，提示刷新列表。 */
function notFound(id, root) {
  const error = new Error(
    `no review inbox item ${JSON.stringify(id)} under ${root}; refresh the panel and pick an item from ` +
      'GET /wheelchair-inbox/items.',
  )
  error.code = 'INBOX_NOT_FOUND'
  return error
}

/** 文件名与内容 id 不一致：拒绝写，否则会返回 200 却把评论写进另一个 item。 */
function inconsistent(root, id, item) {
  const error = new Error(
    `inbox file ${itemFile(root, id)} declares id ${JSON.stringify(item.id)}, not ${JSON.stringify(id)}; ` +
      'refusing to write the wrong item. fix: inspect or delete that file; the watcher recreates it with the ' +
      'correct id on the next poll.',
  )
  error.code = 'INBOX_INCONSISTENT'
  return error
}

/** `$SPV_PROJECTS_ROOT`，否则 `~/bioagentforge`。 */
function defaultProjectsRoot() {
  return String(process.env.SPV_PROJECTS_ROOT ?? '').trim() || join(homedir(), 'bioagentforge')
}

export {
  INBOX_ROOT_DEFAULT,
  REVIEW_LIMIT,
  KINDS,
  ITEM_FIELDS,
  REPO_PATTERN,
  resolveInboxRoot,
  inboxDirs,
  checkItemId,
  kindOf,
  itemTime,
  readItems,
  readItem,
  writeItem,
  createSpvMessage,
  withItemLock,
  invalid,
  messageOf,
  repoName,
  notFound,
  inconsistent,
  defaultProjectsRoot,
}
