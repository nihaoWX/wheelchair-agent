/**
 * 终态清理：工单 `ended` 后，删掉它对应的 `<workRoot>/<name>` 克隆——但只在三道安全闸都通过时。
 *
 * 闸门与 `wheelchair-agent work prune` / `work gc` 是同一套实现（`src/shared/work.js` 的 Rust planner）：
 *   1. 工作树干净（`git status --porcelain` 为空）；
 *   2. 没有未推送的提交（HEAD 在远端分支上，或已并进 origin/main）；
 *   3. 没有还开着的工单占用这个目录（同名 worktree 被新工单复用时跳过）；
 *   4. 没有进程的 cwd 在克隆里（删除前 planner/删除路径都会复核）。
 * 任一条不满足就保留，并写一条带原因的 log；磁盘整洁永远排在“未完成的工作”之后。
 *
 * 触发点是收件箱轮询已经拿到的结束工单详情（`failures.tickets`），所以不需要改 dsh-superagent。幂等键是
 * `ticketId@endedAt`：工单 resume 后再次结束时是新 key。游标在 `<数据根>/records/work-cleanup.json`。
 *
 * 首次升级（游标还没有 `seededAt`）：只把此刻看得见的结束工单记成已处理，**不删任何目录**。否则装上这个
 * 功能的第一轮就会把升级前的历史克隆一起清掉，而操作者要求历史残留由手动 `work prune` 处理。
 *
 * 只检查已结束工单自己的目录（Rust planner 的 `only` 模式），不每轮扫描整个 work root：32 份克隆、8.4 GB
 * 的规模下，全量 git 检查会拖慢收件箱轮询。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import { reclaimWork, resolveWorkRoot } from '../../shared/work.js'
import { ticketDirectory } from '../../shared/tickets.js'

/** 终态清理的游标；与失败/结束通知的游标分开，各记各的事件。 */
export const WORK_CLEANUP_CURSOR = 'work-cleanup.json'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 一次结束的身份：`ticketId@endedAt`。resume 后再次结束会带新的 ended.at，因此得到新 key。 */
export function endedCloneKey(ticket) {
  const id = text(ticket?.id)
  const at = text(ticket?.ended?.at) || text(ticket?.updatedAt)
  return id === '' || at === '' ? '' : `${id}@${at}`
}

/** 工单记录的克隆目录；没有记录时返回空串。 */
function directoryOf(ticket) {
  const raw = ticketDirectory(ticket)
  return raw === '' ? '' : resolve(raw)
}

function emptyCursor() {
  return { handled: {}, seededAt: '' }
}

async function readCursor(path, log) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return emptyCursor()
    throw error
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && parsed.handled !== null && typeof parsed.handled === 'object') {
      return { handled: parsed.handled, seededAt: text(parsed.seededAt) }
    }
  } catch {
    // 落到下面的告警。
  }
  log(`warning: ${path} is not a work-cleanup cursor; treating it as empty (a clone may be kept twice)`)
  return emptyCursor()
}

async function writeCursor(path, { handled, seededAt }) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify({ version: 1, seededAt, handled }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, path)
}

/** 还开着的工单正在用的目录；与 `work gc`/`work prune` 的 skip 映射同形。 */
function openDirectories(openTickets, tickets) {
  const directories = new Map()
  for (const ticket of [...openTickets, ...tickets]) {
    if (ticket === null || typeof ticket !== 'object' || ticket.ended) continue
    const directory = directoryOf(ticket)
    if (directory !== '') directories.set(directory, text(ticket.id) || text(ticket.title) || 'open ticket')
  }
  return directories
}

/**
 * 对“本轮看得见的已结束工单”做一次清理。返回计数，供收件箱轮询汇总；所有失败都只记日志，绝不让轮询停掉。
 *
 * `openComplete=false`（本轮 open 工单详情没读全）时一律保留：第三条闸门无法证明，不能猜。`dryRun` 只用于
 * 测试/演练：不删、不写游标。
 */
export async function cleanupEndedClones({
  tickets = [],
  openTickets = [],
  openComplete = true,
  dataRoot,
  stateDir,
  workRoot,
  home,
  env = process.env,
  dryRun = false,
  now = new Date().toISOString(),
  log = () => {},
} = {}) {
  const counts = { seeded: 0, reclaimed: 0, kept: 0, duplicates: 0, skipped: 0, failed: 0 }
  if (typeof dataRoot !== 'string' || dataRoot === '' || typeof stateDir !== 'string' || stateDir === '') return counts
  const root = workRoot === undefined ? resolveWorkRoot({ stateDir, env }) : resolve(workRoot)
  const cursorPath = join(dataRoot, 'records', WORK_CLEANUP_CURSOR)
  const cursor = await readCursor(cursorPath, log)
  const ended = tickets.filter(ticket => ticket !== null && typeof ticket === 'object' && ticket.ended && text(ticket.id) !== '')

  // 首次升级只播种：升级前已经结束的工单，其克隆由操作者用 `work prune` 决定，不由轮询暗中删除。
  if (text(cursor.seededAt) === '') {
    for (const ticket of ended) {
      const key = endedCloneKey(ticket)
      if (key === '' || cursor.handled[key] !== undefined) continue
      cursor.handled[key] = { at: now, ticket: text(ticket.id), outcome: text(ticket.ended?.outcome), seeded: true }
      counts.seeded += 1
    }
    cursor.seededAt = now
    if (!dryRun) await writeCursor(cursorPath, cursor)
    if (counts.seeded > 0) {
      log(`work cleanup: first run seeded ${counts.seeded} ended ticket(s); no clone deleted (use "work prune" for history)`)
    }
    return counts
  }

  const skipDirectories = openDirectories(openTickets, tickets)
  const at = Number.isFinite(Date.parse(now)) ? Date.parse(now) : Date.now()
  let dirty = false
  for (const ticket of ended) {
    const key = endedCloneKey(ticket)
    if (key === '') continue
    if (cursor.handled[key] !== undefined) {
      counts.duplicates += 1
      continue
    }
    const id = text(ticket.id)
    const outcome = text(ticket.ended?.outcome) || 'ended'
    const directory = directoryOf(ticket)
    const mark = (action, reason) => {
      if (dryRun) return
      cursor.handled[key] = { at: now, ticket: id, outcome, action, ...(reason === undefined ? {} : { reason }) }
      dirty = true
    }
    if (directory === '') {
      counts.skipped += 1
      mark('skip', 'no clone directory recorded')
      log(`work cleanup: ticket ${id} ended (${outcome}) without a recorded clone directory; nothing to reclaim`)
      continue
    }
    if (dirname(directory) !== root) {
      counts.kept += 1
      mark('keep', `not under the work root ${root}`)
      log(`work cleanup: kept ${basename(directory)}: not under the work root ${root} (ticket ${id}, ${outcome})`)
      continue
    }
    if (!openComplete) {
      counts.kept += 1
      mark('keep', 'cannot read every open ticket')
      log(`work cleanup: kept ${basename(directory)}: cannot read every open ticket (ticket ${id})`)
      continue
    }
    let summary
    try {
      summary = await reclaimWork({
        root,
        stateDir,
        home,
        env,
        dryRun,
        now: at,
        only: [directory],
        skipDirectories,
      })
    } catch (error) {
      counts.failed += 1
      log(`warning: work cleanup: ticket ${id}: ${error?.message ?? error}; the clone stays (a later event or 'work prune' can reclaim it)`)
      continue
    }
    const entry = summary.entries.find(item => resolve(item.path) === directory)
    if (entry === undefined) {
      counts.skipped += 1
      mark('skip', 'clone directory is already gone')
      log(`work cleanup: skipped ${basename(directory)}: the clone is already gone (ticket ${id}, ${outcome})`)
      continue
    }
    if (entry.action === 'reclaim') {
      counts.reclaimed += 1
      mark('reclaim')
      log(`work cleanup: reclaimed ${basename(directory)} (ticket ${id}, ${outcome})`)
      continue
    }
    counts.kept += 1
    const reason = entry.reason ?? (entry.action === 'unknown' ? 'not a ticket clone' : 'failed a safety gate')
    mark('keep', reason)
    log(`work cleanup: kept ${basename(directory)}: ${reason} (ticket ${id}, ${outcome})`)
  }
  if (dirty) await writeCursor(cursorPath, cursor)
  return counts
}
