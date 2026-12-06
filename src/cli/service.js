import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'

import { UsageError, load, SERVICE, DSH_HOME, STATE_DIR, DATA_ROOT, PROJECTS_ROOT, PRESET_DIR } from './io.js'

/** `service` / `spv` / `restart-all` 需要注册表：不存在时给一句话指路，不打印栈。 */
async function requiredRegistry() {
  const deployments = await load('src', 'shared', 'deployments.js')
  const registry = deployments.listDeployments({})
  if (!registry.exists) throw deployments.missingRegistryError(registry.file)
  return { deployments, registry }
}

/**
 * `service` 的目标：部署就是命令所在的项目 checkout，所以 `service` 不接受 `--project`——只认
 * `--all`（全部部署）或按 cwd / `SPV_QUEUE_DIR` 推断（见 `commandService`）。顶层 `status` 仍然按
 * 项目看一份队列，所以它是唯一一个 `allowProject: true` 的调用方。
 */
function takeServiceTarget(argv, { allowProject = false } = {}) {
  const rest = []
  let project
  let all = false
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--project' || word.startsWith('--project=')) {
      if (!allowProject) {
        throw new UsageError(
          `service does not take ${JSON.stringify(word.split('=')[0])}: a deployment is the project ` +
            'checkout this command runs in. Use --all for every deployment, or ' +
            '"wheelchair-agent restart-all --project <p>" to target one from elsewhere.',
        )
      }
      if (word === '--project') {
        const value = argv[index + 1]
        if (value === undefined || value.startsWith('-')) throw new UsageError('--project needs a project name, e.g. tools/<name>')
        project = value
        index += 1
      } else {
        project = word.slice('--project='.length)
        if (project === '') throw new UsageError('--project needs a project name, e.g. tools/<name>')
      }
      continue
    }
    if (word === '--all') {
      all = true
      continue
    }
    rest.push(word)
  }
  if (project !== undefined && all) throw new UsageError('--project and --all cannot be combined')
  return { project, all, rest }
}

/**
 * The deployment this process is sitting in: the cwd (or one of its parents) is the registered
 * checkout `<PROJECTS_ROOT>/<project>`. The longest matching checkout wins. Unlike the old
 * `patch=None` service this never guesses "the base service": every deployment now runs with its own
 * `--patch` overlay, so an unmatched cwd is a usage error, not a silent false negative.
 */
async function deploymentFromCwd(cwd = process.cwd()) {
  let registry
  try {
    ({ registry } = await requiredRegistry())
  } catch (error) {
    throw new UsageError(
      `cannot infer a deployment from ${cwd}: ${error.message} Run this from the project checkout, ` +
        'or use --all for every deployment.',
    )
  }
  const projects = registry.deployments.map(entry => entry.project)
  const listing = projects.length === 0 ? '(none)' : projects.join(', ')
  let here
  try {
    here = realpathSync(cwd)
  } catch {
    here = cwd
  }
  let match = null
  let matchLength = -1
  for (const entry of registry.deployments) {
    let checkout
    try {
      checkout = realpathSync(join(PROJECTS_ROOT, entry.project))
    } catch {
      continue
    }
    if (here !== checkout && !here.startsWith(`${checkout}${sep}`)) continue
    if (checkout.length > matchLength) {
      match = entry
      matchLength = checkout.length
    }
  }
  if (match === null) {
    throw new UsageError(
      `cannot infer a deployment from ${cwd}: it is not inside any registered project checkout ` +
        `(${join(PROJECTS_ROOT, '<project>')}). cd into the project checkout and run it again, or use ` +
        `--all for every deployment. Registered deployments: ${listing}.`,
    )
  }
  return match
}

/** The installed overlay that turns the shared `wca` profile into the panel instance. */
function panelOverlayPath() {
  return join(DATA_ROOT, 'deployments', 'panel.yml')
}

/** Service-manager arguments for the panel instance (never a deployment overlay). */
async function panelArgs(action, { port } = {}) {
  const panel = await load('src', 'spv', 'panel-instance.js')
  const overlay = panelOverlayPath()
  if (!existsSync(overlay)) {
    throw new Error(
      `the panel overlay is missing at ${overlay}: run "wheelchair-agent profiles sync" (or ` +
        '"bash install.sh --project <project>") to install the wca profile and its overlay.',
    )
  }
  const chosen = port ?? panel.panelPort()
  if (!panel.validPort(chosen)) throw new UsageError(`invalid panel port ${JSON.stringify(chosen)}`)
  return panel.panelServiceArgs({
    action,
    overlay,
    port: chosen,
    stateDir: panel.panelStateDir(),
    log: panel.panelLogPath({ dshHome: DSH_HOME }),
  })
}

/**
 * 同步运行 service manager，保留它的输出与退出码（不 execve：跑完还要打提示）。
 * `env` 会被原样传给 manager：subspv 的 overlay 用 `!!js process.env.<NAME>` 读项目与账本目录，
 * 而 Python 那层只会把**自己环境里已有**的变量导进 tmux，所以这些值必须从这里就开始传下去。
 */
function runServiceManager(args, { env = process.env } = {}) {
  if (!existsSync(SERVICE)) {
    process.stderr.write(`wheelchair-agent: the service manager is missing at ${SERVICE}\n`)
    process.stderr.write('fix: run "bash install.sh" from the wheelchair-agent checkout\n')
    return 1
  }
  const child = spawnSync('python3', [SERVICE, ...args], { stdio: 'inherit', env })
  if (child.error) {
    process.stderr.write(`wheelchair-agent: cannot run the service manager: ${child.error.message}\n`)
    return 1
  }
  return child.status ?? 1
}

/** Run the manager with captured output, for the panel lines `--all` summarises instead of forwarding. */
function runServiceManagerQuiet(args, { env = process.env } = {}) {
  if (!existsSync(SERVICE)) {
    return { status: 1, stdout: '', stderr: `the service manager is missing at ${SERVICE}` }
  }
  const child = spawnSync('python3', [SERVICE, ...args], { env, encoding: 'utf8' })
  if (child.error) return { status: 1, stdout: '', stderr: `cannot run the service manager: ${child.error.message}` }
  return { status: child.status ?? 1, stdout: child.stdout ?? '', stderr: child.stderr ?? '' }
}

/**
 * The real runner `startInstance` receives: one argv, inherited or silent output, optional timeout.
 * Kept here (not in `src/spv/deployment-detach.js`) so that module stays testable without spawning.
 */
function runArgvInherit(argv, { timeout = 0, stdio = 'inherit' } = {}) {
  const child = spawnSync(argv[0], argv.slice(1), { stdio, env: process.env, timeout })
  if (child.error) return { status: 1, error: child.error }
  return { status: child.status ?? 1 }
}

/** The first line the operator needs from a failed manager run, plus its `fix:` line when present. */
function failureSummary(result) {
  const lines = `${result.stderr}\n${result.stdout}`.split('\n').map(line => line.trim()).filter(Boolean)
  const first = lines[0] ?? 'the service manager failed without a message'
  const fix = lines.find(line => line.startsWith('fix:'))
  return fix === undefined ? first : `${first}\n      ${fix}`
}

/**
 * The panel part of `service stop --all` / `service start --all`.
 *
 * The panel is not a deployment and never enters the registry, but it is part of one machine-wide
 * round: `stop --all` must not leave the old panel host serving the freshly installed bundle, and
 * `start --all` should bring the new panel back. A panel that is missing, foreign or broken prints a
 * line and never changes the deployments' exit code (the deployments are the main goal).
 */
async function panelAllLine(action) {
  const panel = await load('src', 'spv', 'panel-instance.js')
  const overlay = panelOverlayPath()
  if (!existsSync(overlay)) {
    // Without an overlay there is no panel-profile instance to start or stop, but an older host may still
    // hold the port: `stop --all` takes it down anyway, `start --all` cannot (install has to run first).
    if (action === 'stop') {
      const legacy = await panel.stopLegacyPanelHost({ port: panel.panelPort() })
      if (legacy !== null && legacy.stopped) return `panel: stopped (older panel host pid ${legacy.pid})`
      if (legacy !== null) {
        return `panel: pid ${legacy.pid} (older panel host) did not exit; stop it with "kill -INT ${legacy.pid}"`
      }
    }
    return `panel: not configured (no panel overlay at ${overlay})`
  }
  let args
  let port
  try {
    port = panel.panelPort()
    args = await panelArgs(action, { port })
  } catch (error) {
    return `panel: not configured (${error.message})`
  }
  let legacyNote = ''
  if (action === 'start') {
    // An instance from before the refactor may still hold the port under the old profile/overlay.
    // The manager only knows the current instance, so it would report a foreign listener instead.
    const legacy = await panel.stopLegacyPanelHost({ port })
    if (legacy !== null && legacy.stopped) legacyNote = ` (stopped older panel host pid ${legacy.pid})`
    else if (legacy !== null) legacyNote = ` (older panel host pid ${legacy.pid} still holds the port)`
  }
  const result = runServiceManagerQuiet(args)
  if (result.status !== 0) return `panel: ${failureSummary(result)}`
  if (action === 'start') {
    return /already running/i.test(result.stdout) ? 'panel: already running' : `panel: started${legacyNote}`
  }
  if (!/not running/i.test(result.stdout)) return 'panel: stopped'
  // The manager only knows the panel-profile instance; a pre-#58 `cli.js panel --foreground` host is
  // invisible to it while it still holds the port. Stop that one here too, after checking its cmdline.
  const legacy = await panel.stopLegacyPanelHost({ port })
  if (legacy === null) return 'panel: not running'
  if (legacy.stopped) return `panel: stopped (older panel host pid ${legacy.pid})`
  return `panel: pid ${legacy.pid} (older panel host) did not exit; stop it with "kill -INT ${legacy.pid}"`
}

/**
 * The browser-shaped SPV host in `service stop --all` / `service start --all`.
 *
 * It is not a deployment: no registry entry, its own overlay and state dir. `stop --all` stops it
 * whenever it is configured; `start --all` starts it only while `spv.surface` is `web`. Like the
 * panel line, its failure prints a line and never changes the deployments' exit code.
 */
async function spvAllLine(action) {
  const host = await load('src', 'spv', 'spv-host.js')
  if (action === 'start' && host.spvSurface({ stateDir: STATE_DIR }) !== 'web') return null
  const overlay = host.spvOverlayPath({ stateDir: STATE_DIR })
  if (!existsSync(overlay)) return `spv: not configured (no SPV browser overlay at ${overlay})`
  let args
  try {
    const port = host.spvWebPort({ stateDir: STATE_DIR })
    args = host.spvServiceArgs({
      action,
      overlay,
      port,
      stateDir: host.spvStateDir({ stateDir: STATE_DIR }),
      log: host.spvLogPath({ dshHome: DSH_HOME }),
    })
  } catch (error) {
    return `spv: not configured (${error.message})`
  }
  // The service manager only forwards names that exist in its own environment (it runs dsh under
  // tmux, which keeps the tmux server's env). `service start --all` is the documented start path for
  // the web surface, so the SPV prompt has to be exported here too, not only by `wheelchair-agent spv`.
  const env = {
    ...process.env,
    WHEELCHAIR_SPV_SYS_PROMPT: join(PRESET_DIR, 'sys-prompts', 'spv-sys-prompts.md'),
  }
  // Same preflight as `wheelchair-agent spv`: the manager starts dsh in tmux, where a plugin that cannot
  // read its file is only a warning in the artifact log. This line must report the failure, not "started".
  if (action === 'start') {
    const { loadPromptFile } = await load('src', 'spv', 'sys-prompt.js')
    try {
      loadPromptFile(env.WHEELCHAIR_SPV_SYS_PROMPT)
    } catch (error) {
      return `spv: ${error.message}`
    }
  }
  const result = runServiceManagerQuiet(args, { env })
  if (result.status !== 0) return `spv: ${failureSummary(result)}`
  if (action === 'start') {
    return /already running/i.test(result.stdout) ? 'spv: already running' : 'spv: started'
  }
  return /not running/i.test(result.stdout) ? 'spv: not running' : 'spv: stopped'
}

/**
 * 一个部署施加到 service manager 上的参数：profile、实例 overlay、会话/日志/端口与部署身份。
 * 参数形状只实现在 `src/spv/service-instance.js`：`service start` 与 dispatch 的按需启动必须一字不差。
 */
async function serviceArgsFor(entry, rest) {
  const { deploymentServiceArgs } = await load('src', 'spv', 'service-instance.js')
  return deploymentServiceArgs(entry, rest)
}

/**
 * `service detach`: move a live instance out of this session's process tree, or forget that choice.
 *
 * Only stopping and starting again can change a running process's cgroup, so this is opt-in: it
 * interrupts the instance once (the same cost as `service restart`). The choice is recorded, so later
 * `service start` calls — including the restart chain — launch the instance under its unit instead of
 * re-attaching it to the session that happens to ask.
 */
async function detachEntries(entries, { dryRun = false, off = false } = {}) {
  const detach = await load('src', 'spv', 'deployment-detach.js')
  let status = 0
  for (const entry of entries) {
    if (entries.length > 1) process.stdout.write(`== ${entry.project} ==\n`)
    const unit = detach.detachUnit(entry)
    const socket = detach.detachTmuxSocket(entry)
    if (off) {
      const existed = detach.detachRecord.forget(entry, { env: process.env })
      process.stdout.write(
        existed
          ? `OK: ${entry.project} is no longer marked detached (forgot ${unit}); its next start uses the ` +
            'old launch\n'
          : `OK: ${entry.project} was not detached\n`,
      )
      continue
    }
    if (dryRun) {
      process.stdout.write(
        `detach: ${entry.project}: service stop, then systemd-run --user --unit=${unit} ` +
          `(tmux socket ${socket}); whether units work here is checked at run time\n`,
      )
      continue
    }
    if (detach.unitIsActive(entry, runArgvInherit)) {
      process.stdout.write(
        `OK: ${entry.project} already runs detached (unit ${unit}); "service restart" re-arms it if the ` +
          'instance died\n',
      )
      continue
    }
    if (!detach.canDetach(runArgvInherit)) {
      process.stdout.write(
        `FAIL: cannot detach ${entry.project}: systemd-run --user is not usable on this host\n` +
          'fix: keep starting it with "wheelchair-agent service start" from the SPV session\n',
      )
      if (status === 0) status = 1
      continue
    }
    const stop = runServiceManagerQuiet(await serviceArgsFor(entry, ['stop']))
    if (stop.status !== 0) {
      process.stdout.write(`FAIL: cannot detach ${entry.project}: ${failureSummary(stop)}\n`)
      if (status === 0) status = 1
      continue
    }
    const wasRunning = !/not running|nothing to stop|exited before/i.test(`${stop.stdout}${stop.stderr}`)
    detach.detachRecord.remember(entry, { env: process.env })
    if (!wasRunning) {
      process.stdout.write(`OK: ${entry.project} is not running; its next start uses unit ${unit}\n`)
      continue
    }
    const outcome = detach.startInstance(entry, {
      run: runArgvInherit,
      env: process.env,
      detached: true,
      probe: false,
    })
    if (outcome.status !== 0) {
      process.stdout.write(
        `FAIL: ${entry.project} did not come back under unit ${unit}; the preference is kept, so ` +
          '"wheelchair-agent service start" retries it\n',
      )
      if (status === 0) status = 1
      continue
    }
    process.stdout.write(`OK: ${entry.project} is detached (unit ${unit}, tmux socket ${socket})\n`)
  }
  return status
}

/**
 * `service`：每份部署都有自己的实例，所以目标永远是「这条命令所在的项目 checkout」；`--all` 是唯一的
 * 选择器，含义是全部注册部署。`--project` 不再属于 `service`（见 `takeServiceTarget`）：从别处点名一份
 * 部署用 `restart-all --project <p>`。
 *
 * 没有 `--all` 时先按 cwd 推断：cwd 必须位于 `<PROJECTS_ROOT>/<project>` 之下（嵌套目录也算，最长匹配）。
 * 推断失败是 usage error（exit 2，列出注册表）。启动器导出的 `SPV_QUEUE_DIR` 只作为第二兜底。
 *
 * `service open` 只开独立面板：面板不属于任何部署；它打开的 token URL 与部署实例取自同一条路径。
 */
async function commandService(argv) {
  const { all, rest } = takeServiceTarget(argv)
  const action = rest[0] ?? 'status'
  let target
  if (!all && action !== 'open') {
    // The deployment is the checkout this command runs in. A launcher that exported SPV_QUEUE_DIR
    // keeps its self-identification as a secondary hint, so `start` from a service-managed shell and
    // `status` from inside the clone reach the same deployment.
    const fromCwd = await deploymentFromCwd().catch(error => error)
    if (fromCwd instanceof Error) {
      const { ownDeployment } = await load('src', 'spv', 'ownership.js')
      const own = ownDeployment()
      if (own.entry !== null) target = own.entry.project
      else throw fromCwd
    } else {
      target = fromCwd.project
    }
  }
  if (action === 'open') {
    if (all || rest.length > 1) {
      throw new UsageError(
        'service open opens the standalone panel and takes no deployment selector: the panel is not part of ' +
          'any deployment. Use "wheelchair-agent service status" to list deployments.',
      )
    }
    process.exit(runServiceManager(await panelArgs('open')))
  }
  const { deployments, registry } = await requiredRegistry()
  const { checkProject } = await load('src', 'spv', 'dispatch.js')
  let entries = registry.deployments
  if (target !== undefined) {
    const wanted = checkProject(target)
    const entry = registry.deployments.find(item => item.project === wanted)
    if (entry === undefined) throw deployments.missingDeploymentError(wanted, registry.file)
    entries = [entry]
  }
  if (entries.length === 0) {
    throw new Error(
      `no deployments are registered in ${registry.file}: run "wheelchair-agent deployment migrate" ` +
        '(adopt the existing installation) or "wheelchair-agent deployment add <project>", then start it.',
    )
  }
  if (action === 'detach') {
    const dryRun = rest.includes('--dry-run')
    const off = rest.includes('--off')
    const unknown = rest.slice(1).filter(word => word !== '--dry-run' && word !== '--off')
    if (unknown.length > 0) {
      throw new UsageError(
        `service detach does not take ${JSON.stringify(unknown[0])}: it takes --all (every deployment), ` +
          '--dry-run (print the plan) and --off (forget the detached launch)',
      )
    }
    process.exit(await detachEntries(entries, { dryRun, off }))
  }
  if (action === 'status') {
    // The panel is listed first and separately from the deployments: it is an instance of its own,
    // not a deployment, and its status block names its port, pid and tokenised URL.
    let status = 0
    try {
      status = runServiceManager(await panelArgs('status'))
    } catch (error) {
      process.stdout.write(`panel: not configured (${error.message})\n`)
    }
    for (const entry of entries) {
      if (entries.length > 1) process.stdout.write(`== ${entry.project} ==\n`)
      const code = runServiceManager(await serviceArgsFor(entry, ['status']))
      if (code !== 0 && status === 0) status = code
    }
    process.exit(status)
  }
  let status = 0
  // A deployment the operator detached starts under its unit again: `service start`/`restart` must not
  // quietly put it back into this session's process tree. Without a record the launch is the old one.
  const detach = action === 'start' || action === 'restart'
    ? await load('src', 'spv', 'deployment-detach.js')
    : null
  for (const entry of entries) {
    if (entries.length > 1) process.stdout.write(`== ${entry.project} ==\n`)
    let code
    // The worker/orchestrator prompt file is validated before anything is started: dsh only warns when
    // the plugin row cannot read its file, and that warning goes to the artifact log, so a stale install
    // would otherwise report "started" while every session runs with the native prompt only.
    let promptError = null
    if (action === 'start' || action === 'restart') {
      try {
        const { preflightDeploymentPrompts } = await load('src', 'spv', 'service-instance.js')
        preflightDeploymentPrompts(entry, { presetRoot: PRESET_DIR })
      } catch (error) {
        promptError = error
      }
    }
    if (promptError !== null) {
      process.stdout.write(`FAIL: ${promptError.message}\n`)
      code = 1
    } else {
      const remembered = detach === null ? null : detach.detachRecord.entry(entry, { env: process.env })
      if (remembered === null) {
        code = runServiceManager(await serviceArgsFor(entry, rest))
      } else {
        // `restart` is stop-then-start: stop through the manager, then bring the instance back under its
        // unit. `startInstance` alone cannot stop the dsh, because `KillMode=none` deliberately leaves it be.
        const stopped = action === 'restart' ? runServiceManager(await serviceArgsFor(entry, ['stop'])) : 0
        if (stopped !== 0) {
          code = stopped
        } else {
          const outcome = detach.startInstance(entry, { run: runArgvInherit, env: process.env, detached: true })
          if (outcome.mode === 'unit') {
            if (outcome.status === 0) {
              process.stdout.write(
                `note: ${entry.project} runs under unit ${remembered.unit} (detached from this session)\n`,
              )
            }
            code = outcome.status
          } else {
            // The unit path is unavailable: say so once and keep the old launch instead of failing the start.
            process.stdout.write(`note: ${outcome.note}\n`)
            code = runServiceManager(await serviceArgsFor(entry, ['start']))
          }
        }
      }
    }
    if (code !== 0 && status === 0) status = code
    // `repository` is a source setting, not a config key, so a freshly started instance is still "waiting
    // for setup" until the operator runs `deployment setup`. This hint is informational only: a slow or
    // unreachable panel must never change the start result.
    if (code === 0 && action === 'start') {
      const { setupHint } = await load('src', 'spv', 'deployment-setup.js')
      const hint = await setupHint(entry)
      if (hint !== null) process.stdout.write(`note: ${hint}\n`)
    }
  }
  // The panel belongs to no deployment, so the per-deployment loop above cannot reach it. A machine-wide
  // round includes it: stop it after the deployments (no order requirement), start it last (it reads the
  // registry), and never let its result change the deployments' exit code.
  if (all && (action === 'stop' || action === 'start')) {
    process.stdout.write(`${await panelAllLine(action)}\n`)
    { const { panelUiAllLine } = await import('./panel.js'); process.stdout.write(`${await panelUiAllLine(action)}\n`) }
    const spvLine = await spvAllLine(action)
    if (spvLine !== null) process.stdout.write(`${spvLine}\n`)
  }
  process.exit(status)
}

export { takeServiceTarget, panelOverlayPath, panelArgs, runServiceManager, commandService }
