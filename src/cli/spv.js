import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { UsageError, load, LAUNCHER, DATA_ROOT, DSH_HOME, PRESET_DIR, STATE_DIR } from './io.js'
import { SPV_USAGE } from './usage.js'

/*
 * `spv` is the one global SPV session: it is not a deployment, and a project has no spv of its own. It takes
 * no deployment selector — `--project` would read as "start this path's spv", which is meaningless. Multi-
 * deployment routing does not need the session to identify itself: dispatch routes by each task's project,
 * and results aggregate through `resolveRoots()` over the whole registry.
 *
 * It starts no backends: entering the session never touches a deployment, and a deployment's instance is
 * started on demand when a task is dispatched to it. One broken deployment therefore cannot keep the operator
 * out of the session.
 *
 * Because the session carries no queue/state override, a stale `SPV_QUEUE_DIR` inherited from the launching
 * shell is removed too; otherwise the injector and `spv_status` would silently watch one queue.
 *
 * The session's identity is the spv project it is started from, not the deployment that owns that checkout
 * (INSTRUCTIONS.md): `src/spv/spv-identity.js` resolves the cwd to a registered spv project, registers it on
 * its first start, and refuses a directory that is inside a project or is a registered subspv checkout. The
 * resolved root is exported as `WHEELCHAIR_SPV_PROJECT`; both surfaces read the same `spvEnv`.
 */
/**
 * Start the SPV-parent service watchdog. Tests drive the module directly and set the usual test
 * markers, so they never spawn a timer next to a fake clock; `SPV_SERVICE_WATCH=0` is the operator's
 * kill switch.
 */
async function startServiceWatch() {
  if (process.env.SPV_SERVICE_WATCH === '0') return null
  if (String(process.env.WCA_TEST_RUN_ID ?? '') !== '' || String(process.env.NODE_TEST_CONTEXT ?? '') !== '') return null
  const { startServiceWatch: start } = await load('src', 'spv', 'liveness', 'service-watch.js')
  const { listDeployments } = await load('src', 'shared', 'deployments.js')
  const registry = listDeployments()
  const roots = (registry.deployments ?? []).map(entry => ({ project: entry.project, entry }))
  return start({
    roots,
    dataRoot: DATA_ROOT,
    log: message => process.stderr.write(`wheelchair-agent: ${message}\n`),
  })
}

async function commandSpv(argv, { probe } = {}) {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(`${SPV_USAGE}\n`)
    return 0
  }
  const rest = []
  for (const word of argv) {
    if (word === '--project' || word.startsWith('--project=') || word === '--all') {
      throw new UsageError(
        `spv does not take ${JSON.stringify(word.split('=')[0])}: it is the one global SPV session, not a ` +
          'deployment, and it starts no backends. To start or diagnose a deployment, run ' +
          '"wheelchair-agent service status" from its project checkout (or "wheelchair-agent service status ' +
          '--all"), or "wheelchair-agent restart-all --project <p>" to restart one from elsewhere.',
      )
    }
    rest.push(word)
  }

  const spvHost = await load('src', 'spv', 'spv-host.js')
  // The appended prompt lives in the install directory, next to the plugin that reads it. Both entry points
  // need the path: the web host is started from here, and the TUI launcher exports the same variable for
  // sessions started without this process. Setting it here as well keeps the two paths identical and makes
  // an invocation that bypasses the launcher (for example a custom WHEELCHAIR_AGENT_LAUNCHER) still load
  // the prompt.
  const spvEnv = {
    ...process.env,
    WHEELCHAIR_SPV_SYS_PROMPT: join(PRESET_DIR, 'sys-prompts', 'spv-sys-prompts.md'),
  }
  // dsh only makes a few boot entries fatal; a failed plugin row is a warning in its log. Validate here,
  // before either surface starts, so a stale install cannot report success while running on the native
  // prompt alone. This is the same check the plugin performs at apply time, with the same path and fix.
  const { loadPromptFile } = await load('src', 'spv', 'sys-prompt.js')
  try {
    loadPromptFile(spvEnv.WHEELCHAIR_SPV_SYS_PROMPT)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
    return
  }
  // The session's identity is the spv project it is started from, not the deployment that owns that
  // checkout (INSTRUCTIONS.md): an spv project is the directory whose subspv projects live directly under
  // it, and its subspv checkouts are not spv project roots. Resolving registers the directory on its first
  // start; a directory inside a project (or a registered subspv checkout) is refused with the root to start
  // from, so the session never runs without an identity.
  const { SPV_PROJECT_ENV, resolveSpvIdentity } = await load('src', 'spv', 'spv-identity.js')
  let identity
  try {
    identity = resolveSpvIdentity({ cwd: process.cwd(), env: spvEnv })
  } catch (error) {
    if (error.code !== 'SPV_IDENTITY') throw error
    process.stderr.write(`wheelchair-agent: ${error.message}\n`)
    process.exitCode = 1
    return
  }
  spvEnv[SPV_PROJECT_ENV] = identity.root
  if (identity.created) process.stdout.write(`registered spv project ${identity.root}\n`)
  // Both surfaces must read the queue through that identity, never through an inherited override: the web
  // injector would otherwise poll $SPV_QUEUE_DIR under the registry's project, and an inherited deployment
  // variable would make the spv session look like that deployment. The web host sets its own stateDir when
  // it spawns dsh, and the TUI session must not carry any of these overrides.
  delete spvEnv.SPV_QUEUE_DIR
  delete spvEnv.DSH_SUPERAGENT_STATE_DIR
  delete spvEnv.WHEELCHAIR_SPV_DEPLOYMENT
  if (spvHost.spvSurface({ stateDir: STATE_DIR }) === 'web') {
    const overlay = spvHost.spvOverlayPath({ stateDir: STATE_DIR })
    if (!existsSync(overlay)) {
      process.stderr.write(`wheelchair-agent: the SPV browser overlay is missing at ${overlay}\n`)
      process.stderr.write('fix: run "wheelchair-agent profiles sync" (or "bash install.sh --project <project>")\n')
      process.exit(1)
    }
    const port = spvHost.spvWebPort({ stateDir: STATE_DIR })
    const panel = await load('src', 'spv', 'panel-instance.js')
    const state = await spvHost.spvHostState({
      port,
      logPath: spvHost.spvLogPath({ dshHome: DSH_HOME }),
      listenerPid: candidate => panel.portListenerPid(candidate, process.env),
      cmdline: pid => panel.cmdlineOfProcess(pid),
      // The CLI passes nothing; a caller that already knows the port state (a test) injects the probe.
      probe,
    })
    if (state.state === 'running') {
      process.stdout.write(
        `note: the SPV web host is already running on http://127.0.0.1:${port}/ — ${state.url}\n`,
      )
      return
    }
    if (state.state === 'occupied') {
      process.stderr.write(
        `wheelchair-agent: the SPV web port ${port} is already in use by pid ${state.pid}\n`,
      )
      process.stderr.write(`fix: stop that process first: kill -INT ${state.pid}\n`)
      process.exitCode = 1
      return
    }
    process.stdout.write(
      `note: starting the SPV web host on http://127.0.0.1:${port}/ (profile wca-spv-web); the token URL is printed below.\n`,
    )
    process.exitCode = await spvHost.runSpvWebForeground({
      overlay,
      port,
      stateDir: spvHost.spvStateDir({ stateDir: STATE_DIR }),
      log: spvHost.spvLogPath({ dshHome: DSH_HOME }),
      env: spvEnv,
    })
    return
  }

  const configured = String(process.env.WHEELCHAIR_AGENT_LAUNCHER ?? '').trim()
  const launcher = configured === '' ? LAUNCHER : configured
  if (!existsSync(launcher)) {
    process.stderr.write(`wheelchair-agent: the SPV launcher is missing at ${launcher}\n`)
    process.stderr.write('fix: run "bash install.sh --project <project>" from the wheelchair-agent checkout\n')
    process.exit(1)
  }
  process.stdout.write(
    'note: backends start on demand: the deployment a task targets is started when the task is dispatched.\n',
  )

  const { resolveResume, runSpvSession } = await load('src', 'spv', 'restart-ux.js')
  const { resolveSession, resumeIdFromArgv } = await load('src', 'spv', 'session.js')
  // The initial session hint (when the operator starts with --resume) is passed to the loop; it resolves
  // each later relaunch itself from the id `restart-ux.js` appends.
  const resume = resolveResume()
  const resumeId = resumeIdFromArgv(rest, resume.ok ? resume.id : undefined)
  const session = resumeId === undefined
    ? undefined
    : resolveSession({ env: process.env, cwd: process.cwd(), id: resumeId })
  const env = { ...spvEnv }
  // The in-deployment watcher cannot report its own host dying, so the SPV parent probes every
  // deployment while the session is up. A broken registry must not keep the operator out of the
  // session: log and continue without the watchdog.
  let watchdog = null
  try {
    watchdog = await startServiceWatch()
  } catch (error) {
    process.stderr.write(`note: service watchdog not started: ${error?.message ?? error}\n`)
  }
  try {
    process.exitCode = await runSpvSession({
      launcher,
      launcherArgv: rest,
      stateDir: STATE_DIR,
      sessionDir: session?.dir,
      presetPatch: join(PRESET_DIR, 'preset-default.patch.yml'),
      cwd: process.cwd(),
      env,
    })
  } finally {
    watchdog?.stop()
  }
}

export { commandSpv }
