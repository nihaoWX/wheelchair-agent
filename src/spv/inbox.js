/**
 * 审查收件箱：操作者的通用复查入口，一个 item 一个 JSON 文件。
 *
 * 信件（`item.kind`）：
 *   pr           一个 GitHub PR；watcher 轮询 `gh pr list` 写入
 *   spv_message  一次 SPV 在无人看管时自己做出的决定；CLI 的 `inbox add` 写入
 *   subspv_message  一条来自 subspv 的消息（提问超时自决、由 subspv 合并的分支/PR 等）
 *   failure     旧版 worker 失败通知（legacy 只读）；新失败只进 `wca-box` anomaly 并注入派单方队列通道
 *
 * 这是收件箱的**唯一**实现。CLI（`wheelchair-agent inbox ...`）与 dsh 的 webui 插件都 import 它：
 * webui 的 host 半身 import 的是 `install.sh` 从本文件复制进 profile 的副本（`lib/core/inbox.js`），
 * 所以面板和轮询器不会各写一份，也不会因为 preset 被别的 worktree 替换而失效（见 `ARCHITECTURE/webui/index.md`）。
 *
 * 实现按职责拆在同目录的 `inbox/` 下，本文件保留 HTTP 面与公开导出：
 *   inbox/items.js    存储、id、锁、item 形状
 *   inbox/gates.js    合并闸门（纯函数）
 *   inbox/notices.js  审查结果 → outbox/队列/钩子
 *   inbox/merge.js    已合并 PR 的 pull 与冷安装通知
 *   inbox/watcher.js  gh 轮询循环
 *   inbox/failures.js worker 失败 → wca-box anomaly → 派单方队列通道（notify.js）
 *   inbox/notify.js 派单方通知通道（SPV outbox / subspv inbox），不再写用户收件箱
 *   inbox/ends.js    结束不许静默：ended 且无回信的 assignment → 派单方通知
 *   inbox/silent.js  running 空 waiting → anomaly + 派单方通知
 *   inbox/idle.js    running waiting 静置 → anomaly + 派单方通知
 *   inbox/ready.js   running ready（等待审查）→ 派单方通知（review is due，不写 anomaly）
 *
 * 纯 Node builtins：不 import dsh，不 `process.exit`。
 *
 * 目录布局（缺省 `<root>/inbox/`，root 默认 `~/.wheelchair-agent`，`$WHEELCHAIR_AGENT_HOME` 可覆盖；
 * `$SPV_INBOX_DIR` 仍是显式覆盖）：
 *   <owner>-<name>-<number>.json   一个 PR item
 *   spv-<thread>-<UTC>-<rand>.json 一个 SPV 决策信
 *   .<id>.lock                     该 item 的跨进程写锁（watcher 与 review POST 共用）
 * 每条审查决定追加到 item 的 `review` 数组；`issue`（无论 PR 还是决策信）只写一条 notice 给 SPV 入口会话，
 * 不再派 worker 任务。
 */
import {
  KINDS,
  invalid,
  itemTime,
  kindOf,
  messageOf,
  readItems,
} from './inbox/items.js'
import { appendReview } from './inbox/notices.js'

/** review 请求体上限：与 dsh-host-open-in-app 的 64 KiB 约定一致。 */
const MAX_BODY_BYTES = 64 * 1024

const ITEMS_PATH = '/wheelchair-inbox/items'
const REVIEW_PATH = '/wheelchair-inbox/review'

// ------------------------------------------------------------------- HTTP

function pathOf(req) {
  try {
    return new URL(String(req.url ?? '/'), 'http://inbox.local').pathname
  } catch {
    return '/'
  }
}

/** 查询参数；解析失败返回空参数，让 `GET /items` 仍然给默认响应而不是 500。 */
function queryOf(req) {
  try {
    return new URL(String(req.url ?? '/'), 'http://inbox.local').searchParams
  } catch {
    return new URLSearchParams()
  }
}

/**
 * 服务端过滤：`kind` / `repo` / `since` / `until` 以 AND 组合。
 *
 * 过滤放在 host 这一侧而不是 bundle 里，面板只负责把参数 URL-encode 后重新取。没有参数时原样返回
 * `readItems()` 的结果（同样的顺序、同样的项），所以旧调用方的行为不变。
 *
 * 时间取 `itemTime()`：PR 用创建时间，SPV 决策信写入时刻。`since`/`until` 是闭区间，接受任何
 * `Date.parse()` 能解析的 ISO 字符串。
 */
function filterItems(items, { kind, repo, since, until }) {
  const wantedKind = String(kind ?? '').trim()
  if (wantedKind !== '' && wantedKind !== 'all' && !KINDS.has(wantedKind)) {
    throw invalid(`kind must be "pr", "spv_message", "subspv_message", "failure" or "all", got ${JSON.stringify(kind)}.`) // failure = legacy read-only
  }
  const wantedRepo = String(repo ?? '').trim()
  const from = String(since ?? '').trim()
  const to = String(until ?? '').trim()
  const fromTime = from === '' ? undefined : Date.parse(from)
  const toTime = to === '' ? undefined : Date.parse(to)
  if (from !== '' && !Number.isFinite(fromTime)) {
    throw invalid(`since is not a parseable date: ${JSON.stringify(since)}.`)
  }
  if (to !== '' && !Number.isFinite(toTime)) {
    throw invalid(`until is not a parseable date: ${JSON.stringify(until)}.`)
  }
  return items.filter(item => {
    if (wantedKind !== '' && wantedKind !== 'all' && kindOf(item) !== wantedKind) return false
    if (wantedRepo !== '' && item?.repo !== wantedRepo) return false
    if (fromTime === undefined && toTime === undefined) return true
    const when = Date.parse(itemTime(item))
    if (!Number.isFinite(when)) return false
    if (fromTime !== undefined && when < fromTime) return false
    if (toTime !== undefined && when > toTime) return false
    return true
  })
}

/** JSON 响应带 `no-store`：收件箱与派活结果都是实时事实。 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** 405 并声明该路由唯一支持的方法。 */
function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/** 有上限地读完请求体；超过上限时把流排空并返回 null。 */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** POST /wheelchair-inbox/review：JSON `{ id, kind, text }` → 追加评论并派活。 */
async function handleReview(root, req, res) {
  if (String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
    return
  }
  let text
  try {
    text = await readBoundedBody(req)
  } catch {
    sendJson(res, 400, { code: 'bad-request', message: 'request body unreadable' })
    return
  }
  if (text === null) {
    sendJson(res, 413, { code: 'payload-too-large', message: 'request body is too large' })
    return
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    sendJson(res, 400, { code: 'bad-request', message: 'request body must be JSON' })
    return
  }
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof body.id !== 'string' ||
    typeof body.kind !== 'string' ||
    (body.text !== undefined && body.text !== null && typeof body.text !== 'string')
  ) {
    sendJson(res, 400, {
      code: 'bad-request',
      message: 'request body must be JSON with string "id" and "kind", plus an optional string "text"',
    })
    return
  }
  try {
    const { item, task } = await appendReview(root, {
      id: body.id,
      kind: body.kind,
      text: typeof body.text === 'string' ? body.text : '',
    })
    sendJson(res, 200, {
      ok: true,
      item,
      task: task === null ? null : { id: task.id, thread: task.thread, project: task.project },
    })
  } catch (error) {
    switch (error.code) {
      case 'INBOX_NOT_FOUND':
        sendJson(res, 404, { ok: false, code: 'not-found', message: messageOf(error) })
        return
      case 'INBOX_INVALID':
        sendJson(res, 400, { ok: false, code: 'bad-request', message: messageOf(error) })
        return
      case 'INBOX_LOCKED':
        sendJson(res, 503, { ok: false, code: 'locked', message: messageOf(error) })
        return
      case 'INBOX_INCONSISTENT':
        // The stored item is corrupt (its id disagrees with its filename), not a bad request from the
        // panel: 409 tells the operator to fix/delete the item rather than retry the same comment.
        sendJson(res, 409, { ok: false, code: 'inconsistent-item', message: messageOf(error) })
        return
      case 'INBOX_DISPATCH':
        sendJson(res, 502, { ok: false, code: 'dispatch-failed', message: messageOf(error), item: error.item })
        return
      default:
        sendJson(res, 500, { ok: false, code: 'internal-error', message: messageOf(error) })
    }
  }
}

/**
 * 收件箱的 HTTP 面：保留给测试与旧调用方的内部处理函数；dsh 插件现在只把 Rust 面板嵌进
 * iframe（`/wheelchair-rust-panel`），不再注册 `/wheelchair-inbox/*` 页面路由。
 */
function createInboxHandler({ root, rootOf } = {}) {
  if (rootOf !== undefined && typeof rootOf !== 'function') {
    throw new Error('rootOf must be a function returning the inbox root.')
  }
  // The root is resolved per request, not captured once: the first resolution may have fallen back to the
  // legacy inbox (lock held, root not writable yet), and a later migration must be picked up without a
  // service restart.
  const currentRoot = () => (typeof rootOf === 'function' ? rootOf() : root ?? resolveInboxRoot())
  return async function handle(req, res) {
    const pathname = pathOf(req)
    const method = String(req.method ?? 'GET').toUpperCase()
    let root
    try {
      root = currentRoot()
    } catch (error) {
      sendJson(res, 500, { code: 'internal-error', message: messageOf(error) })
      return
    }
    if (pathname === ITEMS_PATH) {
      if (method !== 'GET') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      try {
        const params = queryOf(req)
        const items = await readItems(root)
        const filtered = filterItems(items, {
          kind: params.get('kind'),
          repo: params.get('repo'),
          since: params.get('since'),
          until: params.get('until'),
        })
        sendJson(res, 200, { items: filtered })
      } catch (error) {
        if (error.code === 'INBOX_INVALID') {
          sendJson(res, 400, { code: 'bad-request', message: messageOf(error) })
        } else {
          sendJson(res, 500, { code: 'internal-error', message: messageOf(error) })
        }
      }
      return
    }
    if (pathname === REVIEW_PATH) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      await handleReview(root, req, res)
      return
    }
    sendJson(res, 404, { code: 'not-found', message: `no route for ${pathname}` })
  }
}

export {
  INBOX_ROOT_DEFAULT,
  createSpvMessage,
  defaultProjectsRoot,
  inboxDirs,
  readItem,
  readItems,
  resolveInboxRoot,
  writeItem,
} from './inbox/items.js'
export { appendReview } from './inbox/notices.js'
export {
  INBOX_INTERVAL_DEFAULT,
  discoverRepos,
  pollOnce,
  resolveInboxIntervalSeconds,
  startInboxWatcher,
  watch,
} from './inbox/watcher.js'
export { detectInstallPending, mergeNoticeText } from './inbox/merge.js'
export { createInboxHandler }
