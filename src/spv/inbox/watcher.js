
// 本文件由纯机械拆分得到：函数体与文案逐字来自拆分前的 src/spv/inbox.js。

import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, readdir, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { ownDeployment, ownSpvProject, projectForRepo } from '../ownership.js'
import { listDeployments } from '../../shared/deployments.js'
import { advance as advanceDispatchLedger } from '../../shared/dispatch-ledger.js'
import { resolveData } from '../../shared/home.js'
import { KEY_SPECS, resolveSettings } from '../../shared/settings.js'
import { mergeDecision } from './gates.js'
import { handleMergedPull } from './merge.js'
import { scanFailures } from './failures.js'
import { recordEndNotices } from './ends.js'
import { recordReadyNotices } from './ready.js'
import { cleanupEndedClones } from './work-cleanup.js'
import { recordRecoveries } from './recoveries.js'
import { recordSilentNotices } from './silent.js'
import { collectOpenTickets, recordIdleNotices } from './idle.js'
import { livenessRound } from '../liveness/round.js'
import { readReplies } from '../replies.js'
import { deliverReviewEntry, fireHook, readPanelSettings } from './notices.js'
import {
  ITEM_FIELDS,
  defaultProjectsRoot,
  messageOf,
  readItem,
  resolveInboxRoot,
  withItemLock,
  writeItem,
} from './items.js'

const execFileAsync = promisify(execFile)

/** `git@github.com:owner/name.git`、`https://github.com/owner/name` 都归一到 `owner/name`。 */
const GITHUB_REMOTE = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i

/** `gh pr list` 要的字段；顺序无关，但一处定义避免两个调用点漂移。 */
const GH_FIELDS = 'number,title,state,additions,deletions,changedFiles,url,body,createdAt,updatedAt,mergedAt,mergeCommit'

/** `setTimeout` 的毫秒上限；更长的间隔会溢出成约 1ms 的忙循环。 */
const MAX_TIMER_MS = 2_147_483_647

/**
 * 自动轮询的默认间隔（秒）；与 CLI 的 `inbox watch` 相同。
 * 单一来源是 `src/shared/settings.js` 的 `KEY_SPECS`，避免面板默认值与消费者各改一份后漂移。
 */
const INBOX_INTERVAL_DEFAULT = KEY_SPECS['inbox.intervalSeconds'].default

/**
 * 扫 `<projectsRoot>/tools/*`，把有 `.git` 且有 GitHub `origin` 的目录认成可轮询的仓库。
 *
 * 用同步 git 调用：19 个项目各一次 `git config` 是毫秒级，而返回一个普通数组让调用点（CLI、测试）更简单。
 */
function discoverRepos(projectsRoot = defaultProjectsRoot()) {
  const toolsDir = join(projectsRoot, 'tools')
  let entries
  try {
    entries = readdirSync(toolsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const repos = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dir = join(toolsDir, entry.name)
    if (!existsSync(join(dir, '.git'))) continue
    let remote = ''
    try {
      remote = execFileSync('git', ['-C', dir, 'config', '--get', 'remote.origin.url'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      continue
    }
    const match = GITHUB_REMOTE.exec(remote)
    if (match === null) continue
    repos.push({ name: entry.name, repo: `${match[1]}/${match[2]}` })
  }
  return repos.sort((a, b) => a.name.localeCompare(b.name))
}

/** `gh --json mergeCommit` 返回对象（`{oid}`）；也接受一个裸 SHA 字符串。 */
function mergeCommitOf(value) {
  return typeof value === 'string' ? value : String(value?.oid ?? '')
}

/** 从 `gh` 的一行输出造 item；已有的 review 与合并处理记录一律保留，`at` 是写入时刻。 */
function itemOf(repo, pull, existing) {
  return {
    id: `${repo.replaceAll('/', '-')}-${Number(pull.number)}`,
    kind: 'pr',
    repo,
    pr: Number(pull.number),
    title: String(pull.title ?? ''),
    state: String(pull.state ?? ''),
    additions: Number(pull.additions ?? 0),
    deletions: Number(pull.deletions ?? 0),
    changedFiles: Number(pull.changedFiles ?? 0),
    url: String(pull.url ?? ''),
    body: String(pull.body ?? ''),
    // PR 自己的时间：时间筛选按 createdAt（PR 的年龄）走，而不是 watcher 碰巧发现它的时刻。
    createdAt: String(pull.createdAt ?? ''),
    updatedAt: String(pull.updatedAt ?? ''),
    mergedAt: String(pull.mergedAt ?? '') || String(existing?.mergedAt ?? ''),
    mergeCommit: mergeCommitOf(pull.mergeCommit) || String(existing?.mergeCommit ?? ''),
    // 合并只处理一次：这些字段由 handleMergedPull() 写入，轮询不得用新 item 覆盖掉。
    mergeObservedAt: existing?.mergeObservedAt,
    mergeHandledAt: existing?.mergeHandledAt,
    pullAt: existing?.pullAt,
    pulledSha: existing?.pulledSha,
    pullError: existing?.pullError,
    noticeAt: existing?.noticeAt,
    noticeError: existing?.noticeError,
    at: new Date().toISOString(),
    review: Array.isArray(existing?.review) ? existing.review : [],
  }
}

/** 校验一个「秒」间隔，沿用改造前的错误文案（configured 非法要大声报错，host 会 catch 并告警）。 */
function checkIntervalSeconds(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `intervalSeconds must be a non-negative number, got ${JSON.stringify(raw)}. ` +
        'Use 0 to disable the automatic inbox poller, or a positive number of seconds.',
    )
  }
  if (value * 1000 > MAX_TIMER_MS) {
    throw new Error(
      `intervalSeconds is ${raw}, over setTimeout's ${Math.floor(MAX_TIMER_MS / 1000)}s limit ` +
        '(larger values overflow into a ~1ms loop). Use a shorter interval.',
    )
  }
  return value
}

/**
 * 有效收件箱间隔（秒）：设置文件 > 插件 config（这里的 `configured`）> 环境变量 > 60。每次调用都重读文件。
 *
 * - `0` 表示关闭自动轮询（CLI 的 `inbox watch` 仍然可用）；
 * - **文件里有合法的显式值就直接用它**，不再校验低层：否则会出现「设置页显示 30s、轮询器却因一个写坏的
 *   环境变量回退 60s」——正是「看起来生效其实没生效」的失败模式；
 * - 文件没有该值（缺失 / 坏文件 / 坏值被忽略）时，才按改造前的契约校验低层：显式 `configured` 非法抛错
 *   （host 半身 catch 后回退 60 并告警），环境变量非法同样抛错，避免静默接受拼写错误；
 * - 设置文件本身的问题由 `resolveSettings` 忽略并告警，不会抛。
 *
 * `home` 是显式的数据根；`stateDir` 只是旧 superagent 目录（旧文件的迁移与回退来源）。
 */
function resolveInboxIntervalSeconds(configured, { home, stateDir, env = process.env } = {}) {
  const hasConfigured = !(configured === undefined || configured === null || String(configured).trim() === '')
  // 先解析一次（不预先校验低层）：行来源为 file 就说明磁盘上有合法的显式值，直接返回。
  const settings = resolveSettings({
    home,
    stateDir,
    env,
    config: hasConfigured ? { 'inbox.intervalSeconds': configured } : {},
  })
  const row = settings.rows.find(item => item.key === 'inbox.intervalSeconds')
  if (row?.source === 'file') return row.value
  // 没有文件值：保留旧行为，坏 configured / 坏 env 仍然大声报错，而不是静默回退。
  if (hasConfigured) {
    checkIntervalSeconds(configured)
  } else {
    const fromEnv = env?.SPV_INBOX_INTERVAL_SECONDS
    if (fromEnv !== undefined && fromEnv !== null && String(fromEnv).trim() !== '') {
      checkIntervalSeconds(fromEnv)
    }
  }
  return row?.value ?? INBOX_INTERVAL_DEFAULT
}

/**
 * Start the inbox poll loop and return a stop function plus a `done` promise.
 *
 * This is the one loop shared by the web host half and `wheelchair-agent inbox watch`: the first poll runs
 * immediately, then one `setTimeout` chain; a failed round is logged and the next one still runs. `unref`
 * lets the web plugin's timer stop holding a process open, while the CLI keeps the default (referenced)
 * timer. The host calls `stop()` from `ctx.effect`, so the poller dies with the plugin.
 *
 * `intervalSecondsOf` is the live-interval seam: when present it is called **before every schedule**, so a
 * settings change applies without a restart. It may return `0` to pause; a paused poller runs no `gh` call
 * and re-checks after ~1s, so enabling it again also needs no restart. Without the seam the old fixed
 * `intervalSeconds` contract holds (positive number, invalid values throw).
 */
/**
 * Deliver one pending Rust-panel review credential. The file name is the
 * idempotency key; a failed delivery stays in place for the next 5s tick.
 */
async function drainReviewNotices({ root, inboxRoot = resolveInboxRoot(), log = () => {}, deliver = deliverReviewEntry } = {}) {
  const dataRoot = root ?? resolveData({ migrate: false }).root
  const dir = join(dataRoot, 'records', 'review-notices')
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return { delivered: 0, failed: 0, skipped: 0 }
    throw error
  }
  let delivered = 0
  let failed = 0
  let skipped = 0
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue
    const path = join(dir, name)
    let value
    try {
      value = JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      failed += 1
      log(`review credential ${name}: unreadable (${error.message}); kept for retry`)
      continue
    }
    if (
      value === null || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.id !== 'string' || value.id === '' ||
      !Number.isInteger(value.index) || value.index < 0 ||
      (value.kind !== 'approve' && value.kind !== 'issue') || typeof value.text !== 'string'
    ) {
      skipped += 1
      log(`review credential ${name}: invalid shape; kept for inspection`)
      continue
    }
    try {
      await deliver(inboxRoot, { id: value.id, kind: value.kind, text: value.text, index: value.index })
    } catch (error) {
      failed += 1
      log(`review credential ${name}: delivery failed (${error.message}); kept for retry`)
      continue
    }
    const consumed = join(dir, 'consumed')
    await mkdir(consumed, { recursive: true })
    try {
      await rename(path, join(consumed, name))
    } catch (error) {
      failed += 1
      log(`review credential ${name}: delivered but could not archive (${error.message})`)
      continue
    }
    delivered += 1
  }
  return { delivered, failed, skipped }
}

/**
 * Advance the dispatch ledger from the evidence of every registered deployment. The ledger is one
 * global database; the evidence lives in each deployment's state dir (`orchestrator.sqlite`, or
 * `subspv/state.json` + task/outbox files), so the pass hands every registered state dir to the
 * Rust `wca-tools advance`. A missing binary or a broken registry is an optional feature being
 * unavailable, not a poll failure: a broken registry warns once per tick, a missing binary is
 * silent, and polling PRs continues.
 */
async function advanceDispatches({ dataRoot, log = () => {}, warned = new Set() } = {}) {
  const env = dataRoot === undefined ? process.env : { ...process.env, WHEELCHAIR_AGENT_HOME: dataRoot }
  let deployments
  try {
    deployments = listDeployments({ env }).deployments
  } catch (error) {
    log(`warning: cannot read the deployment registry for dispatch advance: ${messageOf(error)}`)
    return
  }
  const stateDirs = [...new Set(
    deployments
      .map(entry => String(entry?.stateDir ?? '').trim())
      .filter(value => value !== ''),
  )]
  if (stateDirs.length === 0) return
  const explicitEventLog = String(env.WCA_EVENT_LOG ?? '').trim()
  const eventRoot = String(dataRoot ?? env.WHEELCHAIR_AGENT_HOME ?? '').trim()
  // The producer rejects relative paths, so resolve every injected path to an absolute one here.
  const eventLog = explicitEventLog ? resolve(explicitEventLog) : (eventRoot === '' ? '' : resolve(eventRoot, 'events.jsonl'))
  const result = await advanceDispatchLedger(stateDirs, { dataRoot, env, eventLog })
  if (!result.ok && result.binaryMissing !== true) {
    log(`warning: dispatch advance failed: ${result.message ?? result.code}`)
    return
  }
  if (result.ok) {
    // A broken evidence source stays broken every tick; warn once per failing path until it recovers,
    // instead of repeating the same line for the rest of the watcher's life.
    const active = new Set()
    for (const entry of result.errors ?? []) {
      const key = String(entry?.state_dir ?? '?')
      active.add(key)
      if (warned.has(key)) continue
      warned.add(key)
      log(`warning: dispatch advance: ${key}: ${entry?.message ?? 'unknown error'}`)
    }
    for (const key of warned) {
      if (!active.has(key)) warned.delete(key)
    }
  }
}

function startInboxWatcher({
  root,
  rootOf,
  projectsRoot = defaultProjectsRoot(),
  intervalSeconds = INBOX_INTERVAL_DEFAULT,
  intervalSecondsOf,
  gh,
  log = () => {},
  unref = false,
  once = false,
  dataRoot,
} = {}) {
  if (rootOf !== undefined && typeof rootOf !== 'function') {
    throw new Error('rootOf must be a function returning the inbox root.')
  }
  const currentRoot = () => (typeof rootOf === 'function' ? rootOf() : root ?? resolveInboxRoot())
  const dynamic = intervalSecondsOf !== undefined
  if (dynamic && typeof intervalSecondsOf !== 'function') {
    throw new Error('intervalSecondsOf must be a function returning the interval in seconds.')
  }
  const seconds = Number(intervalSeconds)
  if (!dynamic) {
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`intervalSeconds must be a positive number, got ${JSON.stringify(intervalSeconds)}.`)
    }
    if (seconds * 1000 > MAX_TIMER_MS) {
      throw new Error(
        `intervalSeconds is ${intervalSeconds}, over setTimeout's ${Math.floor(MAX_TIMER_MS / 1000)}s limit ` +
          '(larger values overflow into a ~1ms loop). Use a shorter interval.',
      )
    }
  }
  const warn = message => {
    try {
      log(message)
    } catch {
      // A logging sink must never take the poll loop down.
    }
  }
  /** 下一次调度：`{ delay, paused }`。动态间隔在这里重新解析，坏值回退到 60s 而不是停掉轮询。 */
  const plan = () => {
    if (!dynamic) return { delay: seconds * 1000, paused: false }
    let value
    try {
      value = Number(intervalSecondsOf())
    } catch (error) {
      warn(`warning: could not read the inbox interval: ${messageOf(error)}; using ${INBOX_INTERVAL_DEFAULT}s`)
      value = INBOX_INTERVAL_DEFAULT
    }
    if (!Number.isFinite(value) || value < 0 || value * 1000 > MAX_TIMER_MS) {
      warn(`warning: invalid inbox interval ${JSON.stringify(value)}; using ${INBOX_INTERVAL_DEFAULT}s`)
      value = INBOX_INTERVAL_DEFAULT
    }
    // 0 是「暂停」：不跑 gh，但 ~1s 后回来看一次，重新启用同样不需要重启。
    return value === 0 ? { delay: 1000, paused: true } : { delay: value * 1000, paused: false }
  }
  let stopped = false
  let timer
  let drainTimer
  const warnedAdvanceErrors = new Set()
  let wake
  // 进行中的 poll/drain 数：`stop()` 不能只 wake 掉调度器，否则 `done` 会在最后一轮扫描还在写盘时
  // 就 resolve，测试删掉沙箱目录后又被这轮写回来（test-hygiene 会看到遗留临时目录）。
  let active = 0
  const run = async work => {
    active += 1
    try {
      await work()
    } finally {
      active -= 1
      if (stopped && active === 0) wake()
    }
  }
  const done = new Promise(resolve => { wake = resolve })
  const poll = async () => {
    try {
      await pollOnce({ root: currentRoot(), projectsRoot, gh, log: warn, dataRoot: deliveryRoot() })
    } catch (error) {
      warn(`warning: poll failed: ${messageOf(error)}`)
    }
  }
  const deliveryRoot = () => dataRoot ?? resolveData({ migrate: false }).root
  const drain = async () => {
    if (stopped) return
    try {
      await run(() => drainReviewNotices({ root: deliveryRoot(), inboxRoot: currentRoot(), log: warn }))
    } catch (error) {
      warn(`warning: review delivery failed: ${messageOf(error)}`)
    }
    if (stopped) return
    drainTimer = setTimeout(() => { void drain() }, 5000)
    if (unref) drainTimer.unref?.()
  }
  const tick = async () => {
    if (stopped) {
      wake()
      return
    }
    const { delay, paused } = plan()
    // 暂停的轮询器一个 gh 都不跑；`once` 是 CLI 的显式单轮请求，仍然照跑。
    if (!paused || once) {
      await run(async () => {
        // Consume superagent's event log and advance the ledger before the slower PR scan, so a
        // state change reaches dispatch.db at the start of the next tick rather than after it.
        try {
          await advanceDispatches({ dataRoot: deliveryRoot(), log: warn, warned: warnedAdvanceErrors })
        } catch (error) {
          warn(`warning: dispatch advance failed: ${messageOf(error)}`)
        }
        await poll()
      })
    }
    if (stopped || once) {
      wake()
      return
    }
    void drain()
    timer = setTimeout(() => { void tick() }, delay)
    if (unref) timer.unref?.()
  }
  void tick()
  return {
    done,
    stop() {
      if (stopped) return
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      if (active === 0) wake()
    },
  }
}

/**
 * The watcher's one-word ledger count: the read state, except that an `ok` ledger whose files have
 * not moved within the freshness threshold is reported as `stale` (still used as the index, but
 * visibly behind). `skipped` when the patrol did not read a ledger this round.
 */
function ledgerCount(ledger) {
  const state = ledger?.state ?? 'skipped'
  if (state === 'ok' && ledger?.fresh === false) return 'stale'
  return state
}

/**
 * 轮询一轮：每个仓库一次 `gh pr list`，只写新增或关键字段变化的 item。
 *
 * 单仓库失败只记 `warning:` 并继续——一个仓库的 PR 拉不到，不该让其他仓库的收件箱也空着。
 * `log` 同时用于告警与「created/updated <id>」，CLI 的 watch 靠它打印一行一个变化。
 */
async function pollOnce({ root = resolveInboxRoot(), projectsRoot = defaultProjectsRoot(), gh, log = () => {}, dataRoot, livenessDeps } = {}) {
  const binary = String(gh ?? '').trim() || String(process.env.SPV_GH ?? '').trim() || 'gh'
  // 每轮读一次：面板把 `merge.installRepo` 改掉后，下一次轮询就用新值，不需要重启服务。
  const settings = readPanelSettings()
  const counts = { created: 0, updated: 0, failed: 0, merged: 0, failures: 0, ends: 0, ready: 0, clones: 0 }
  // The session's identity is its spv project when it has one; its subspv projects are the deployments whose
  // PRs it polls. Only a session without an spv project falls back to the deployment identity.
  const spv = ownSpvProject()
  const own = spv.root === null ? ownDeployment() : null
  // The registry is the only project list. Without an identified identity this process polls nothing: guessing
  // would let two deployments pull the same PR (or review someone else's). One line says why, once per poll.
  if (spv.root === null && own.entry === null) {
    log(`ownership: ${own.reason}; polling nothing until this instance can be identified`)
    return counts
  }
  const deployments = spv.root === null ? own.registry.deployments : spv.deploymentRegistry.deployments
  for (const { repo } of discoverRepos(projectsRoot)) {
    const project = projectForRepo(repo, { projectsRoot, deployments })
    if (project === null) {
      log(`skipping ${repo}: not owned by any registered deployment`)
      continue
    }
    if (spv.root !== null) {
      if (!spv.workers.includes(project)) {
        log(`skipping ${repo}: not a subspv project of spv project ${spv.root}`)
        continue
      }
    } else if (project !== own.entry.project) {
      log(`skipping ${repo}: owned by deployment ${project}`)
      continue
    }
    const name = repo.split('/').pop()
    const localPath = join(projectsRoot, project)
    let pullRequests
    try {
      const { stdout } = await execFileAsync(
        binary,
        ['pr', 'list', '--repo', repo, '--state', 'all', '--limit', '200', '--json', GH_FIELDS],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
      )
      pullRequests = JSON.parse(stdout)
      if (!Array.isArray(pullRequests)) throw new Error('gh returned JSON that is not an array')
    } catch (error) {
      counts.failed += 1
      log(`warning: ${repo}: ${messageOf(error)}`)
      continue
    }
    for (const pull of pullRequests) {
      const number = Number(pull?.number)
      if (!Number.isInteger(number)) {
        log(`warning: ${repo}: skipping a PR without a numeric number`)
        continue
      }
      const id = `${repo.replaceAll('/', '-')}-${number}`
      // 读→比较→写必须和 review POST 用同一把锁：否则 watcher 的陈旧读取会覆盖刚追加的评论。
      let outcome
      try {
        outcome = await withItemLock(root, id, async () => {
          let existing
          try {
            existing = await readItem(root, id)
          } catch (error) {
            log(`warning: ${id}: ${messageOf(error)}; replacing it`)
            existing = undefined
          }
          const next = itemOf(repo, pull, existing)
          let handledMerge = false
          let mergeLocalPath
          // Only a transition the watcher itself observed counts. An item that was already MERGED before
          // this feature existed is not a fresh merge: handling it would pull once per historical PR and
          // queue a notice for every one of them on the first poll after an upgrade. A transition that
          // failed (pull or notice) stays observed and is retried on the next poll until it is handled.
          if (mergeDecision({ pull, existing }).verdict === 'handle') {
            const merge = await handleMergedPull({
              item: next,
              repo,
              name,
              project,
              localPath,
              existing,
              observedAt: new Date().toISOString(),
              settings,
              log,
            })
            Object.assign(next, merge)
            mergeLocalPath = localPath
            handledMerge = true
          }
          if (existing === undefined) {
            await writeItem(root, next)
            return 'created'
          }
          if (handledMerge || ITEM_FIELDS.some(field => existing[field] !== next[field])) {
            await writeItem(root, next)
            // Core path is complete: the item (including mergeHandledAt) is on disk. Only a fully
            // handled merge (pull succeeded and, when it applies, the cold-install notice queued) fires;
            // pullError / noticeError leave mergeHandledAt unset and are retried by the next poll.
            if (handledMerge && next.mergeHandledAt !== undefined) {
              fireHook(
                'inbox.merged',
                {
                  itemId: next.id,
                  pr: next.pr,
                  repo,
                  url: next.url,
                  mergeCommit: next.mergeCommit,
                  pulledSha: next.pulledSha,
                  localPath: mergeLocalPath,
                  at: next.mergeHandledAt,
                },
                `merge:${next.id}:${next.pulledSha ?? next.mergeHandledAt}`,
              )
            }
            return handledMerge ? 'merged' : 'updated'
          }
          return 'unchanged'
        })
      } catch (error) {
        // 锁超时或坏文件不能拖垮其他 item：记一行、跳过，下一轮再试。
        log(`warning: ${id}: ${messageOf(error)}; skipped this item`)
        continue
      }
      if (outcome === 'created') {
        counts.created += 1
        log(`created ${id}`)
      } else if (outcome === 'updated') {
        counts.updated += 1
        log(`updated ${id}`)
      } else if (outcome === 'merged') {
        counts.merged += 1
        log(`merged ${id}`)
      }
    }
  }
  // An spv session polls only its subspv projects' PRs. Every other round (failures, ends, silent waiting,
  // liveness) belongs to the deployment that owns the ticket, and that deployment's own watcher already runs
  // it: doing it here as well would inject the same record twice.
  if (spv.root !== null) return counts
  // 失败不静默：同一轮里读本部署自己的工单 API，先把失败入库，再注入派单方。数据根没传（老调用点）时
  // 不扫，保持 `pollOnce` 原来的纯 PR 行为。
  const failures = await scanFailures({
    entry: own.entry,
    dataRoot,
    spvQueueDir: own.entry.queueDir,
    subspvQueueDir: join(own.entry.stateDir, 'subspv'),
    log,
  })
  counts.failures = failures.injected
  // 全量 open 工单：`silent.js` 的种子缺口和挂起检测都要求「没变过的历史工单」也出现。详情按
  // updatedAt/计数指纹缓存，所以稳态只多一次列表请求；拿不到列表时退回本轮变更的工单。
  let open
  try {
    open = await collectOpenTickets({
      entry: own.entry,
      dataRoot,
      hints: failures.tickets,
      log,
    })
  } catch (error) {
    open = { tickets: failures.tickets, complete: false }
    log(`warning: idle scan: open-ticket collection failed: ${messageOf(error)}; using this poll's changed tickets only`)
  }
  // 结束不许静默：失败之外的干净结束（`ready` / `dropped` / `blocked`）也要让派单方收到一封信，除非
  // worker 自己回过。与失败扫描共用同一份工单详情，不额外打请求；`subspv` 派出的结束写进 subspv 队列的
  // inbox（`spv_subspv_message` 的同一通道），SPV 派出的结束写进 SPV 队列 outbox（注入器照常注入）。
  const replies = await readReplies(dataRoot, log)
  const ends = await recordEndNotices({
    tickets: failures.tickets,
    dataRoot,
    spvQueueDir: own.entry.queueDir,
    subspvQueueDir: join(own.entry.stateDir, 'subspv'),
    replies,
    log,
  })
  counts.ends = ends.notified
  // 等待审查不许静默：running 的 latest assignment 报了 ready（web UI 显示 awaiting review）、工单还没结束，
  // 现有四条通道都不管这个状态，SPV 收不到「review is due」。只看仍 open 的工单：ended 的 ready 归 ends.js。
  // 与 silent/idle 共用同一份全量 open 列表与回信记录；首轮不完整的列表不播种（同 idle.js）。
  try {
    const ready = await recordReadyNotices({
      tickets: open.tickets,
      dataRoot,
      spvQueueDir: own.entry.queueDir,
      subspvQueueDir: join(own.entry.stateDir, 'subspv'),
      replies,
      openComplete: open.complete,
      log,
    })
    counts.ready = ready.notified
  } catch (error) {
    counts.ready = 0
    log(`warning: ready-review scan failed: ${messageOf(error)}; retried next poll`)
  }
  // 终态清理：工单 ended 后删掉它自己的克隆，但只在工作树干净、提交已发布、没有 open 工单占用时才删。
  // 与上面共用同一轮工单详情；首次升级只播种（历史残留交给 `work prune`），出问题只记日志。
  try {
    const cleaned = await cleanupEndedClones({
      tickets: failures.tickets,
      openTickets: open.tickets,
      openComplete: open.complete !== false,
      dataRoot,
      stateDir: own.entry.stateDir,
      log,
    })
    counts.clones = cleaned.reclaimed
  } catch (error) {
    counts.clones = 0
    log(`warning: work cleanup failed: ${messageOf(error)}; the clones stay (a later event or 'work prune' can reclaim them)`)
  }
  // 失败之后又成功：把同一工单更早的 open anomaly 标成 auto。与失败/结束扫描共用这一份工单详情；
  // 出问题只记日志，绝不让收件箱轮询停掉。
  try {
    const recoveries = await recordRecoveries({
      tickets: failures.tickets,
      dataRoot,
      now: new Date().toISOString(),
      log,
    })
    counts.recoveries = recoveries.settled
  } catch (error) {
    counts.recoveries = 0
    log(`warning: recovery scan failed: ${messageOf(error)}; retried next poll`)
  }
  // waiting 不许静默：running 的 assignment 报了 waiting、摘要为空（或恰是 "No response requested."）、
  // 工单上又没有任何产出，就当作「空回复」像失败一样入库并回信。用全量 open 列表，不再只喂本轮变过的
  // 工单——否则停在 waiting、updatedAt 不再变的工单会被种子永久漏掉。与结束扫描共用回信记录。
  try {
    const silent = await recordSilentNotices({
      tickets: open.tickets,
      dataRoot,
      spvQueueDir: own.entry.queueDir,
      subspvQueueDir: join(own.entry.stateDir, 'subspv'),
      replies,
      log,
    })
    counts.silent = silent.notified
  } catch (error) {
    counts.silent = 0
    log(`warning: silent-waiting scan failed: ${messageOf(error)}; retried next poll`)
  }
  // 挂起本身也要被知道：任意 running + waiting，静置 `IDLE_DEBOUNCE_MS` 后按 episode 只报一次。空回复
  // 先走上面的即时通道；同一回合这里就不再补一封（silent 游标里 seeded 的条目不算已投递）。
  try {
    const idle = await recordIdleNotices({
      tickets: open.tickets,
      dataRoot,
      spvQueueDir: own.entry.queueDir,
      subspvQueueDir: join(own.entry.stateDir, 'subspv'),
      openComplete: open.complete,
      log,
    })
    counts.idle = idle.notified
  } catch (error) {
    counts.idle = 0
    log(`warning: idle-waiting scan failed: ${messageOf(error)}; retried next poll`)
  }
  // Four-plane liveness, then the retry ladder and held dispatch, in the same round: the patrol reuses
  // the ticket details this poll already fetched, and a single failure here never stops the PR loop.
  try {
    const liveness = await livenessRound({
      entry: own.entry,
      dataRoot,
      spvQueueDir: own.entry.queueDir,
      subspvQueueDir: join(own.entry.stateDir, 'subspv'),
      tickets: failures.tickets,
      deps: livenessDeps ?? {},
      log,
    })
    counts.liveness = liveness.stale
    counts.ledger = ledgerCount(liveness.ledger)
    counts.retried = liveness.retries?.retried ?? 0
    counts.released = liveness.held?.released ?? 0
    counts.stalePending = liveness.stalePending?.reported?.length ?? 0
  } catch (error) {
    log(`warning: liveness/retry round failed: ${messageOf(error)}; retried next poll`)
  }
  return counts
}

/**
 * 先立刻轮询一轮，然后按间隔循环；`once` 只跑一轮。单轮失败只记日志，循环不停。
 *
 * 与 web host 的自动刷新共用 `startInboxWatcher()`：这里只是把“等它结束”暴露成一个 promise，
 * CLI 的信号处理仍然直接 `process.exit`，所以行为与旧的 for (;;) 循环一致。
 */
async function watch({ root, rootOf, projectsRoot = defaultProjectsRoot(), intervalSeconds = INBOX_INTERVAL_DEFAULT, once = false, log = () => {} } = {}) {
  const watcher = startInboxWatcher({ root, rootOf, projectsRoot, intervalSeconds, once, log })
  await watcher.done
}

export {
  INBOX_INTERVAL_DEFAULT,
  advanceDispatches,
  discoverRepos,
  drainReviewNotices,
  resolveInboxIntervalSeconds,
  startInboxWatcher,
  pollOnce,
  ledgerCount,
  watch,
}
