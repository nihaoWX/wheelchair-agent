/**
 * 按需启动某项目的 subspv 宿主（`spv_dispatch_subspv` 在写任务**之前**调用）。
 *
 * 批次 3a 的宿主只有操作者手动 `wheelchair-agent subspv start` 才会起来；接线之后派活的人不能要求
 * 用户先起进程，否则"派了活"和"活能被谁接走"之间就有一条隐性依赖。形状照 `#59`/`#60` 的
 * `ensureDeploymentStarted()`：
 *
 *   探活（`subspvHostState(...).state === 'running'`）→ 在跑就什么都不做（重启会丢掉活着的会话）
 *   → 不在就跑 `wheelchair-agent subspv start --project <p>` → 起不来抛错，调用方因此**不写任务文件**
 *
 * 探活与 CLI `subspv status` 用同一套证据（日志里的 token URL + 监听进程 cmdline），判定只在一处。
 * `start` 那一步在测试里可以整体替换，生产路径永远是同一个 CLI。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { overlayPort } from '../cli/subspv.js'
import { listDeployments } from '../shared/deployments.js'
import { subspvHostState, subspvPaths, subspvSessionIdOf } from './subspv-host.js'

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
 * 返回 `{project, paths, port, state}`；`state` 就是 `subspvHostState()` 的结果，`state.state` 是
 * `unconfigured|free|occupied|running`。证据不全（日志还没写、监听进程已经不在）一律按"没在跑"处理，
 * 交给 start 去修。没有 overlay 的宿主从未启动过，按"未配置"处理（不是"空闲端口被占"）。
 * 探活三件套可以在 `deps` 里整体替换，测试因此不需要真的起进程。
 */
export async function subspvHostNow(project, { dshHome, env = process.env, deps = {} } = {}) {
  const paths = subspvPaths(project, { dshHome })
  // No rendered overlay means this host was never started: nothing to probe, and port 0 would make every
  // probe look like a foreign listener.
  if (!existsSync(paths.overlay)) {
    return {
      project,
      paths,
      port: 0,
      state: {
        project,
        port: 0,
        configured: false,
        free: false,
        holder: null,
        path: paths.statePath,
        state: 'unconfigured',
        sessionId: safeSessionId(paths),
        log: null,
      },
    }
  }
  const panel = deps.panel ?? (await import('./panel-instance.js'))
  const listenerPid = deps.listenerPid ?? (candidate => panel.portListenerPid(candidate, env))
  const probeHttp = deps.probe ?? (candidate => panel.probePanelHttp(candidate, { timeoutMs: 800 }))
  const cmdline = deps.cmdline ?? (pid => panel.cmdlineOfProcess(pid))
  const sessionId = deps.sessionId ?? (() => safeSessionId(paths))
  const port = deps.port ?? overlayPort(paths.overlay) ?? 0
  const state = await subspvHostState({ project, paths, port, probe: probeHttp, listenerPid, cmdline, sessionId })
  return { project, paths, port, state }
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
  if (before.state.state === 'occupied') {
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
