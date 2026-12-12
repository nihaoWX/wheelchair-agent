/**
 * 按需启动某项目的 subspv 宿主（`spv_dispatch_subspv` 在写任务**之前**调用）。
 *
 * 批次 3a 的宿主只有操作者手动 `wheelchair-agent subspv start` 才会起来；接线之后派活的人不能要求
 * 用户先起进程，否则"派了活"和"活能被谁接走"之间就有一条隐性依赖。形状照 `#59`/`#60` 的
 * `ensureDeploymentStarted()`：
 *
 *   探活（`subspvLifecycle(...).state === 'running'`）→ 在跑就什么都不做（重启会丢掉活着的会话）
 *   → 不在就跑 `wheelchair-agent subspv start --project <p>` → 起不来抛错，调用方因此**不写任务文件**
 *
 * 探活与 CLI `subspv status` 用同一套事实（ledger 里的 `host` 记录 + 监听进程的 pid/check），判定只在
 * 一处：CLI 的 `subspvLifecycle()`。日志里的 token 只能证明宿主曾经启动过，不能证明它还活着。
 * `start` 那一步在测试里可以整体替换，生产路径永远是同一个 CLI。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readHeartbeat } from '../shared/subspv/heartbeat.js'
import { overlayPort, readHostRecord, subspvLifecycle } from '../shared/subspv/lifecycle.js'
import { subspvRootOf } from '../shared/subspv/state.js'
import { listDeployments } from '../shared/deployments.js'
import { resolveSubspvProject, subspvHostState, subspvPaths, subspvSessionIdOf } from './subspv-host.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 起不来时最多等多久；`subspv start` 自己也要等页面就绪。 */
export const START_TIMEOUT_MS = 90_000
/** 探活间隔。 */
export const START_POLL_MS = 250

/** 安装形态与 checkout 里的 CLI 入口：`<preset>/cli.js` 或 `bin/wheelchair-agent.mjs`。 */
function cliPath() {
  const installed = join(HERE, '..', '..', 'cli.js')
  if (existsSync(installed)) return installed
  return join(HERE, '..', '..', 'bin', 'wheelchair-agent.mjs')
}

function safeSessionId(paths) {
  try {
    return subspvSessionIdOf(paths)
  } catch {
    return null
  }
}

/**
 * 一个项目现在的宿主状态：`running` 才算活。
 *
 * 返回 `{project, paths, port, state}`；`state` 是 `subspvLifecycle()` 的结果，`state.state` 是
 * `running|stale|stopped|unknown`（端口另有 `unconfigured|free|occupied|stale` 的事实）。没有记录、
 * 记录里的 pid 已经不在、或者端口没人应答，都交给 `subspv start` 去修；只有"别人的进程占着端口"
 * 才抛错。`unknown` 不阻断 start：manager 自己会判断是否已有实例，而这里猜"在跑"会丢掉活会话。
 * 探活三件套可以在 `deps` 里整体替换，测试因此不需要真的起进程。
 */
export async function subspvHostNow(project, { dshHome, env = process.env, deps = {} } = {}) {
  const paths = subspvPaths(project, { dshHome })
  const panel = deps.panel ?? (await import('./panel-instance.js'))
  const listenerPid = deps.listenerPid ?? (candidate => panel.portListenerPid(candidate, env))
  const probeHttp = deps.probe ?? (candidate => panel.probePanelHttp(candidate, { timeoutMs: 800 }))
  const cmdline = deps.cmdline ?? (pid => panel.cmdlineOfProcess(pid))
  const sessionId = deps.sessionId ?? (() => safeSessionId(paths))
  // The `host` record is the lifecycle evidence; the startup token only supplies the URL.
  const record = deps.record ?? (await readHostRecord(paths))
  // The heartbeat lives in the deployment's own queue root, beside the tasks the consumer polls, which
  // is where that plugin writes it (its `WHEELCHAIR_SUBSPV_STATE_DIR` is the deployment's stateDir).
  // `paths.subspvRoot` is the SPV instance's shared ledger dir and differs on a `deployment add`.
  const entry = deps.entry ?? (() => {
    try {
      return resolveSubspvProject(project, { env })
    } catch {
      return null
    }
  })()
  const heartbeat = deps.heartbeat ?? (
    entry === null
      ? undefined
      : await readHeartbeat(subspvRootOf({ project, entry }), {
        pid: record.record?.pid,
        project,
        stateDir: entry.stateDir,
      })
  )
  const configured = deps.port === undefined ? overlayPort(paths.overlay) : deps.port
  const port = configured ?? record.record?.port ?? 0
  const portState = await subspvHostState({
    project,
    paths,
    port,
    configured: configured !== null,
    probe: probeHttp,
    listenerPid,
    cmdline,
    sessionId,
  })
  return { project, paths, port, state: subspvLifecycle({ project, portState, record, alive: deps.alive, heartbeat }) }
}

/** 起不来的统一文案：给手动命令和日志位置，并说明没有写任务。 */
function cannotStart(project, detail, paths) {
  return (
    `could not start the subspv host for ${JSON.stringify(project)}: ${detail}. ` +
    `Run "wheelchair-agent subspv start --project ${project}" to see why it fails, or read ${paths.log}. ` +
    'Nothing was queued.'
  )
}

/** 起一个 detached 宿主：与操作者手动执行的是同一条命令。 */
function spawnSubspvStart(project, env) {
  return spawnSync(process.execPath, [cliPath(), 'subspv', 'start', '--project', project], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  })
}

function tailOf(result) {
  const text = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim()
  if (text === '') return ''
  const lines = text.split('\n').filter(Boolean).slice(-3)
  return `: ${lines.join(' ')}`
}

/** 等到宿主真的活：状态判据是 `running`。 */
async function waitRunning(project, { dshHome, env, timeoutMs, deps, logger }) {
  const deadline = Date.now() + timeoutMs
  let last = await subspvHostNow(project, { dshHome, env, deps })
  while (last.state.state !== 'running' && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, START_POLL_MS))
    last = await subspvHostNow(project, { dshHome, env, deps })
  }
  if (last.state.state !== 'running') logger?.warn?.(`subspv host for ${project} is still ${last.state.state}`)
  return last
}

/** 只接受注册过的部署；`spv_dispatch_subspv` 的 `checkProject` 已经校验过一遍，这里兜底。 */
function resolveRegistered(project, env) {
  const wanted = String(project ?? '').trim()
  const registry = listDeployments({ env })
  const entry = registry.deployments.find(item => item.project === wanted)
  if (entry === undefined) {
    throw new Error(
      `no registered deployment ${JSON.stringify(wanted)}: subspv hosts only serve deployments listed in ` +
      `${registry.file}. Registered: ${registry.deployments.map(item => item.project).join(', ') || '(none)'}`,
    )
  }
  return entry
}

/**
 * Ensure the subspv host of `project` is running, starting it when it is not.
 *
 * `started: false` means the host was already alive and was left untouched (a restart would drop the live
 * session). Throws with the manual command and the log path when it cannot be started; the caller must
 * not write a task then.
 */
export async function ensureSubspvHostStarted(project, {
  dshHome,
  env = process.env,
  timeoutMs = START_TIMEOUT_MS,
  deps = {},
  logger = console,
} = {}) {
  const wanted = resolveRegistered(project, env)
  const before = await subspvHostNow(wanted.project, { dshHome, env, deps })
  if (before.state.state === 'running') {
    return { project: wanted.project, started: false, url: before.state.url, port: before.port, paths: before.paths }
  }
  // A live host whose plugins never mounted holds the port: `start` would collide with it, and it must not
  // be killed from here (that is an operator decision, and the queue file must not be written either).
  if (before.state.crippled === true) {
    throw new Error(
      `the subspv host for ${JSON.stringify(wanted.project)} is alive but crippled: ${before.state.reason}. ` +
      `A second host cannot take port ${before.port}, so nothing was started. ` +
      `Run "wheelchair-agent subspv stop --project ${wanted.project}"; the next dispatch starts a fresh host. ` +
      'Nothing was queued.',
    )
  }
  // `stale` and `stopped` both mean "not running": start repairs the record. Only a foreign holder of the
  // port is fatal here, because starting would collide with a process we must not stop.
  if (before.state.portState === 'occupied') {
    throw new Error(
      `the subspv port ${before.port} for ${JSON.stringify(wanted.project)} belongs to another process; ` +
      `run "wheelchair-agent subspv status --project ${wanted.project}" and free that port. Nothing was queued.`,
    )
  }
  if (typeof deps.start === 'function') {
    const outcome = await deps.start({ project: wanted.project, paths: before.paths, port: before.port })
    if (outcome !== undefined && outcome.ok === false) {
      throw new Error(cannotStart(wanted.project, String(outcome.detail ?? 'it exited'), before.paths))
    }
  } else {
    const result = spawnSubspvStart(wanted.project, env)
    if (result.status !== 0) {
      throw new Error(cannotStart(wanted.project, `the start command exited ${result.status}${tailOf(result)}`, before.paths))
    }
  }
  const after = await waitRunning(wanted.project, { dshHome, env, timeoutMs, deps, logger })
  if (after.state.state !== 'running') {
    throw new Error(cannotStart(wanted.project, `it did not answer within ${Math.round(timeoutMs / 1000)}s`, before.paths))
  }
  return { project: wanted.project, started: true, url: after.state.url, port: after.port, paths: after.paths }
}
