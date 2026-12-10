/**
 * `wca-box`：wheelchair-agent 的专用信箱（spv 与 subspv 共用），存待办与运行期异常记录。
 *
 * 数据面全部在 `crates/wca-core/src/mailbox.rs`，落盘是 `<root>/wca-box/box.jsonl`（一行一条 JSON，
 * 追加即一条）与 `<root>/wca-box/cursor.json`（提醒游标）。这个文件只是薄壳：把调用方的参数整成
 * 一个 `wca-box` 请求，经 `src/shared/queue.js` 的 `mailboxOp()` 过 Rust；JS 侧从不直接读写这两个文件。
 *
 * 语义（与 Rust 侧一致，测试对着它写）：
 *   - 状态按分区（`kind`）不同：`anomaly` 是 `open` / `read` / `resolved` / `auto`，`todo` 是
 *     `open` / `resolved`；两组互斥，没有父子关系。只有 `open` 会提醒，其余都表示"已处理"；
 *   - `auto` 是系统状态：agent 只能把 `auto` 改成别的状态，不能把任何状态改成 `auto`；
 *   - `kind` 是开放字符串，`anomaly` 与 `todo` 是当前约定值；
 *   - `detail` 超过 1 KB 由 Rust 截断并在正文末尾注明原始长度；
 *   - `remind` 返回"自上次游标以来新增的 open 条目"，并推进游标；没有新的就是 `{ new: 0 }`。
 *
 * 这个模块同时被 CLI（`wheelchair-agent wca-box …`）、`wca_box_list` / `wca_box_add` / `wca_box_resolve` 工具和以后接
 * worker 失败的自动入库复用，所以里面的函数不带任何 `process.exit`，错误一律抛出（带 `code`）。
 */
import { join } from 'node:path'

import { resolveData } from './home.js'
import { mailboxOp } from './queue.js'

/** 目录名：信箱在数据根下的固定位置。 */
const BOX_NAME = 'wca-box'
/** 每条正文的软上限（字节）；Rust 侧按这个值截断。 */
export const DETAIL_LIMIT = 1024
/** 约定分类：运行期异常。其余分类是开放字符串，这里只给出常用值。 */
export const KIND_ANOMALY = 'anomaly'

const STATUSES = new Set(['open', 'read', 'resolved', 'auto', 'all'])
/** `wca_box_resolve` 可写的手工状态；`auto` 只能由系统写入。 */
const MANUAL_STATUSES = new Set(['open', 'read', 'resolved'])

function text(value, name) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  return value
}

function requiredText(value, name) {
  const checked = text(value, name)
  if (checked === undefined || checked.trim() === '') throw new TypeError(`${name} must be a non-empty string`)
  return checked
}

function status(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !STATUSES.has(value)) {
    throw new TypeError(`status must be "open", "read", "resolved", "auto" or "all", got ${JSON.stringify(value)}`)
  }
  return value
}

function manualStatus(value) {
  if (value === undefined || value === null) return undefined
  if (value === 'auto') {
    throw new TypeError('wca_box_resolve cannot set status "auto": it is a system-managed state; choose open, read or resolved')
  }
  if (typeof value !== 'string' || !MANUAL_STATUSES.has(value)) {
    throw new TypeError(`status must be "open", "read" or "resolved", got ${JSON.stringify(value)}`)
  }
  return value
}

function limit(value) {
  if (value === undefined || value === null) return undefined
  if (!Number.isInteger(value) || value < 0) throw new TypeError('limit must be a non-negative integer')
  return value
}

/**
 * 解析信箱所在的数据根。
 *
 * 默认与收件箱、`work` 记录同源（`$WHEELCHAIR_AGENT_HOME` 或 `~/.wheelchair-agent`），因此备份/迁移
 * 与 `src/shared/home.js` 的其他产物一致。`root` 显式给出时直接用它（工具与测试都走这条），但**不**
 * 在这里创建目录：只有真正写入时才由 Rust 建。
 */
export function resolveBoxRoot({ env = process.env, home, stateDir } = {}) {
  // `migrate: false`: the mailbox only wants the paths, and the one-shot inbox migration must stay on
  // the commands that really consume it (`where`, `prepare`, …). Read-only here matters too — resolving
  // a root must not be the reason a first write creates the legacy directory.
  const data = resolveData({ env, home, stateDir, migrate: false })
  return { root: data.root, dir: join(data.root, BOX_NAME) }
}

function request(root, op) {
  return { root, ...op }
}

/** 追加一条；`kind` 与 `title` 必填，`detail` 超过 1 KB 由 Rust 截断。 */
export async function addEntry(root, fields = {}) {
  const kind = requiredText(fields.kind, 'kind')
  const title = requiredText(fields.title, 'title')
  const detail = text(fields.detail, 'detail')
  const op = {
    op: 'add',
    kind,
    title,
    ...(detail === undefined ? {} : { detail }),
    ...(text(fields.project, 'project') === undefined ? {} : { project: fields.project }),
    ...(text(fields.thread, 'thread') === undefined ? {} : { thread: fields.thread }),
    ...(text(fields.ticket, 'ticket') === undefined ? {} : { ticket: fields.ticket }),
    ...(text(fields.assignment, 'assignment') === undefined ? {} : { assignment: fields.assignment }),
    ...(text(fields.source, 'source') === undefined ? {} : { source: fields.source }),
    ...(text(fields.eventAt, 'eventAt') === undefined ? {} : { eventAt: fields.eventAt }),
    ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }),
  }
  return mailboxOp(request(root, op))
}

/** 列条目；默认只列未解决、按 `createdAt` 倒序。 */
export async function listEntries(root, fields = {}) {
  return mailboxOp(
    request(root, {
      op: 'list',
      ...(text(fields.kind, 'kind') === undefined ? {} : { kind: fields.kind }),
      ...(status(fields.status) === undefined ? {} : { status: fields.status }),
      ...(text(fields.project, 'project') === undefined ? {} : { project: fields.project }),
      ...(limit(fields.limit) === undefined ? {} : { limit: fields.limit }),
      ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }),
    }),
  )
}

/** 大小写不敏感的子串匹配 `title` / `detail`。 */
export async function searchEntries(root, fields = {}) {
  const query = requiredText(fields.query, 'query')
  return mailboxOp(
    request(root, {
      op: 'search',
      query,
      ...(text(fields.kind, 'kind') === undefined ? {} : { kind: fields.kind }),
      ...(status(fields.status) === undefined ? {} : { status: fields.status }),
      ...(limit(fields.limit) === undefined ? {} : { limit: fields.limit }),
      ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }),
    }),
  )
}

/** 取一条；与其它读一样先做过期清扫（可传 `now`）；不存在时 Rust 返回 `not_found`，错误带 `code`。 */
export async function getEntry(root, id, fields = {}) {
  return mailboxOp(request(root, { op: 'get', id: requiredText(id, 'id'), ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }) }))
}

/**
 * 手工改状态：默认 `resolved`，也接受 `open` 或 `read`；目标状态相同则原样返回（幂等）。
 *
 * `auto` 被明确拒绝：它只能由系统（过期清扫、工单后续成功）写入；但把 `auto` 改成别的状态是允许的。
 */
export async function resolveEntry(root, fields = {}) {
  const target = manualStatus(fields.status) ?? 'resolved'
  return mailboxOp(
    request(root, {
      op: 'resolve',
      id: requiredText(fields.id, 'id'),
      status: target,
      ...(text(fields.by, 'by') === undefined ? {} : { by: fields.by }),
      ...(text(fields.note, 'note') === undefined ? {} : { note: fields.note }),
      ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }),
    }),
  )
}

/**
 * 系统专用：同一工单后来成功时，把它更早的 open anomaly 标成 `auto`。
 *
 * `before` 是成功报告的时间，只有不晚于它的异常才被结算，之后新出现的回归仍然会提醒。这个函数不暴露
 * 给工具或 CLI——agent 没有写 `auto` 的入口，只有收件箱的成功收尾会调用它。
 */
export async function autoResolveTicket(root, fields = {}) {
  const ticket = requiredText(fields.ticket, 'ticket')
  return mailboxOp(
    request(root, {
      op: 'auto-ticket',
      ticket,
      ...(text(fields.before, 'before') === undefined ? {} : { before: fields.before }),
      ...(text(fields.reason, 'reason') === undefined ? {} : { reason: fields.reason }),
      ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }),
    }),
  )
}

/** 重新打开；未解决再 reopen 返回原样（幂等），并清掉旧的解决时间。 */
export async function reopenEntry(root, fields = {}) {
  return mailboxOp(
    request(root, {
      op: 'reopen',
      id: requiredText(fields.id, 'id'),
      ...(text(fields.by, 'by') === undefined ? {} : { by: fields.by }),
      ...(text(fields.note, 'note') === undefined ? {} : { note: fields.note }),
      ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }),
    }),
  )
}

/**
 * 报告自上次游标以来新增的未解决条目并推进游标。
 *
 * 返回 `{ new, unresolvedAnomalies, byKind, entries, summary }`；`summary` 每条一行，给工具输出用。
 * `new` 是"自上次游标以来新出现的条数"；`unresolvedAnomalies` 是**整个信箱**里还没解决的 anomaly
 * 条数（与游标无关），所以"还有未解决的 anomaly"看它 > 0，而不是看 `new`。
 */
export async function remind(root, fields = {}) {
  const report = mailboxOp(
    request(root, {
      op: 'remind',
      ...(text(fields.now, 'now') === undefined ? {} : { now: fields.now }),
    }),
  )
  // Rust 保证字段齐全；这里补齐默认值，免得调用方对 undefined 做判断。
  return {
    ...report,
    new: report.new ?? 0,
    unresolvedAnomalies: report.unresolvedAnomalies ?? 0,
    byKind: report.byKind ?? {},
    entries: report.entries ?? [],
    summary: report.summary ?? [],
  }
}

/** 计数：按状态（open/read/resolved/auto/unknown）与分类的分布；与其它读一样先清扫，不推进游标。 */
export async function stats(root, fields = {}) {
  return mailboxOp(request(root, { op: 'stats', ...(fields.now === undefined ? {} : { now: fields.now }) }))
}

/**
 * `wca_box_list` 工具要的那一段提醒前缀。
 *
 * 这次调用有新条目时返回一段提醒：`report.new > 0` 才有内容；里面有未解决的 anomaly 时第一行是
 * `<wca_box_anomalies unresolved=N>`（N 是整个信箱的 open anomaly 数），后面每条一行摘要。
 * 没有新条目就是空字符串——已经报过的不再重复唠叨，重开的条目由 `reopen` 重新变"新"。
 * 放在这里而不是工具文件里，是为了 CLI 的 `remind` 与工具共用同一段措辞。
 */
export function reminderText(report) {
  if (!report || !report.new) return ''
  const lines = report.summary.map(line => `- ${line}`)
  if (!report.unresolvedAnomalies) return lines.join('\n')
  const header = `<wca_box_anomalies unresolved=${report.unresolvedAnomalies}>`
  return [header, ...lines].join('\n')
}
