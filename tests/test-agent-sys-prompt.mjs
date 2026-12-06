#!/usr/bin/env node
/**
 * tests/test-agent-sys-prompt.mjs — the worker half of the appended role prompts.
 *
 * `INSTRUCTIONS/4_agent.md:107-108` says each of those two sessions loads the superagent native prompt
 * followed by ONE file, chosen by project kind. This test proves, without starting dsh:
 *
 *   1. one role prompt section per role agent, registered in that agent's own scope (so a subagent or the
 *      panel, which run other presets, never see it), `interpolate: false`, order 10200, no `complete`;
 *   2. a second mount adds a second same-name section, which the scope rejects synchronously — the hard
 *      duplicate guarantee survives restart/resume/re-apply;
 *   3. a deployment whose project kind or installed prompt file is missing/wrong fails loudly, naming the
 *      path and the repair, instead of booting a session with the native prompt only;
 *   4. the choice is per project kind: `tools/*` reads `proj-dev-*`, `research/*` reads
 *      `research-task-*`, and anything else is an error;
 *   5. every launch path carries the kind (`--project-kind`) and the manager turns it into
 *      `WHEELCHAIR_AGENT_PROJECT_KIND` in the tmux command, while an installed preset that predates this
 *      change is refused before anything starts.
 *
 * Like the rest of the suite this is offline: fake agents/contexts, temp installs, and the real manager
 * only with fake `tmux`/`dsh` binaries on PATH.
 *
 * The orchestrator half is deliberately not wired in this change: `dsh-superagent` registers the master
 * prompt with `complete: true`, so dsh keeps only that section and would drop an appended one. Until the
 * upstream `prompt.append` field lands (tracked in ARCHITECTURE/sys-prompts.md), this test asserts the
 * orchestrator receives no section from this plugin.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  NAME,
  PRESET_ROOT,
  ROLES,
  DELIVERED_ROLES,
  SECTION_ORDER,
  apply,
  normaliseProjectKind,
  promptFileFor,
  roleOf,
} from '../src/spv/agent-sys-prompt.js'
import { runChecks } from '../src/shared/doctor.js'
import { projectKindOf } from '../src/shared/project-kind.js'
import {
  deploymentServiceArgs,
  preflightDeploymentPrompts,
} from '../src/spv/service-instance.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(REPO, 'bin', 'wheelchair-agent.mjs')
const MANAGER = join(REPO, 'commands', 'superagent-service.py')
const DOCS = join(REPO, 'docs', 'sys_prompts')
const TMP = []

function pass(message) {
  process.stdout.write(`PASS ${message}\n`)
}

function sandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `wheelchair-agent-${prefix}-`))
  TMP.push(dir)
  return dir
}

/** A fake agent scope that enforces dsh's one-section-per-name rule, like the real SystemPrompt does. */
function fakeAgent({ id, preset }) {
  const sections = new Map()
  let disposed = 0
  const prompt = {
    getSectionOrder: name => (name === SECTION_ORDER ? 10200 : undefined),
    section(options) {
      if (sections.has(options.name)) {
        throw new Error(`prompt section "${options.name}" is already registered in this scope`)
      }
      sections.set(options.name, options)
    },
  }
  return {
    id,
    session: { header: { agentPreset: preset } },
    ctx: {
      inject(services, callback) {
        assert.deepEqual(services, ['systemPrompt'])
        callback({ systemPrompt: prompt })
        return { dispose: () => { disposed += 1 } }
      },
    },
    sections,
    disposedCount: () => disposed,
  }
}

function fakeContext(agents) {
  const created = []
  const disposed = []
  let effect = null
  return {
    agents: { list: () => agents },
    on(event, listener) {
      if (event === 'agent/created') created.push(listener)
      else if (event === 'agent/disposed') disposed.push(listener)
      else throw new Error(`unexpected event ${event}`)
      return () => {}
    },
    effect(execute) {
      effect = execute()
      return () => {}
    },
    create(agent) {
      for (const listener of created) listener({ agent })
    },
    dispose(agent) {
      for (const listener of disposed) listener({ agent })
    },
    async drain() {
      await effect?.()
    },
  }
}

/** Install a preset-shaped tree so the plugin and the CLI can be exercised the way install.sh lays them out. */
function fakeInstall(prefix) {
  const root = sandbox(prefix)
  cpSync(join(REPO, 'src', 'spv', 'agent-sys-prompt.js'), join(root, 'src', 'spv', 'agent-sys-prompt.js'))
  cpSync(join(REPO, 'src', 'spv', 'sys-prompt.js'), join(root, 'src', 'spv', 'sys-prompt.js'))
  mkdirSync(join(root, 'src', 'shared'), { recursive: true })
  cpSync(join(REPO, 'src', 'shared', 'project-kind.js'), join(root, 'src', 'shared', 'project-kind.js'))
  mkdirSync(join(root, 'sys-prompts'), { recursive: true })
  for (const name of ['proj-dev-worker', 'proj-dev-orchestrator', 'research-task-worker', 'research-task-orchestrator']) {
    cpSync(join(DOCS, `${name}-sys-prompts.md`), join(root, 'sys-prompts', `${name}-sys-prompts.md`))
  }
  return root
}

try {
  /* ------------------------------- the role is read from the agent, never guessed from the profile */
  {
    const worker = fakeAgent({ id: 'worker-t1', preset: 'dsh-superagent-worker' })
    const router = fakeAgent({ id: 'master', preset: 'dsh-superagent-router' })
    const sub = fakeAgent({ id: 'sub-1', preset: 'standard' })
    const customWorker = fakeAgent({ id: 'worker-t2', preset: 'my-custom-worker' })
    assert.equal(roleOf(worker), 'worker')
    assert.equal(roleOf(router), 'orchestrator')
    assert.equal(roleOf(sub), undefined, 'a subagent must never receive a role prompt')
    assert.equal(roleOf(customWorker), 'worker', 'a worker ticket may name another preset; its session id still says worker')
    assert.equal(roleOf({ id: 'master' }), undefined)
    assert.equal(roleOf(undefined), undefined)
    assert.deepEqual(ROLES, ['worker', 'orchestrator'])
    assert.deepEqual(DELIVERED_ROLES, ['worker'], 'only the worker is delivered in this change')
    pass('the role comes from the session preset (or the executor worker-id convention)')
  }

  /* --------------------------- project kind: exactly two shapes, everything else names the fix */
  {
    assert.equal(projectKindOf('tools/wheelchair-agent'), 'proj-dev')
    assert.equal(projectKindOf('tools/foo/'), 'proj-dev')
    assert.equal(projectKindOf('research/crispr'), 'research-task')
    assert.throws(() => projectKindOf('other/thing'), /cannot choose an appended system prompt for project "other\/thing": expected a project under tools\/ \(project development\) or research\/ \(research task\)/)
    assert.throws(() => projectKindOf(''), /cannot choose an appended system prompt/)
    assert.equal(normaliseProjectKind('proj-dev'), 'proj-dev')
    assert.equal(normaliseProjectKind(' research-task '), 'research-task')
    assert.throws(() => normaliseProjectKind('tools/foo'), /not one of proj-dev, research-task; fix: start the deployment through "wheelchair-agent service start"/)
    assert.throws(() => normaliseProjectKind(undefined), /projectKind "" is not one of/)
    pass('the project kind is one of the two documented shapes, and a wrong one names the fix')
  }

  /* ------------------------------------------- file mapping is fixed and lives in the preset */
  {
    assert.equal(
      promptFileFor('proj-dev', 'worker', { presetRoot: '/preset' }),
      '/preset/sys-prompts/proj-dev-worker-sys-prompts.md',
    )
    assert.equal(
      promptFileFor('research-task', 'orchestrator', { presetRoot: '/preset' }),
      '/preset/sys-prompts/research-task-orchestrator-sys-prompts.md',
    )
    assert.throws(() => promptFileFor('proj-dev', 'subspv', { presetRoot: '/preset' }), /unknown role "subspv"/)
    pass('each role/kind maps to its own file under the preset, and nothing else resolves')
  }

  /* ------------------------ one section per role agent, in that agent's scope, text exactly once */
  {
    const install = fakeInstall('agent-sys-prompt-mount')
    const worker = fakeAgent({ id: 'worker-t1', preset: 'dsh-superagent-worker' })
    const router = fakeAgent({ id: 'master', preset: 'dsh-superagent-router' })
    const sub = fakeAgent({ id: 'sub-1', preset: 'standard' })
    // Seed each role scope with the superagent native prompt, the way dsh's own row does (order 9999).
    for (const agent of [worker, router]) {
      agent.sections.set('dsh-superagent-policy', { name: 'dsh-superagent-policy', order: 9999, text: 'native dsh prompt' })
    }
    const context = fakeContext([worker, router, sub])
    apply(context, { projectKind: 'proj-dev', presetRoot: install })

    const expected = readFileSync(join(install, 'sys-prompts', 'proj-dev-worker-sys-prompts.md'), 'utf8')
    assert.equal(worker.sections.size, 2, 'the worker gets the native section plus exactly one appended section')
    assert.equal(worker.sections.get('dsh-superagent-policy').order, 9999)
    const section = worker.sections.get(NAME)
    assert.equal(section.text, expected, 'the section carries the prompt file byte for byte')
    assert.equal(section.interpolate, false, 'the prompt must not be interpolated')
    assert.equal(section.order, 10200)
    assert.equal(section.complete, undefined, 'appending must not complete the native prompt')
    // Assemble it the way dsh does: sections sorted by order, joined by two newlines.
    const assembled = [...worker.sections.values()]
      .sort((left, right) => left.order - right.order)
      .map(item => item.text)
      .join('\n\n')
    assert.ok(assembled.startsWith('native dsh prompt\n\n'), 'the native prompt stays first')
    assert.equal(assembled.split(expected).length - 1, 1, 'the worker prompt appears exactly once')
    assert.equal(router.sections.size, 1, 'the orchestrator keeps only its native section until the append field lands')
    assert.equal(router.sections.has(NAME), false, 'this plugin must not add an orchestrator section')
    assert.equal(sub.sections.size, 0, 'a subagent gets no section')
    pass('the worker gets exactly one installed section in its own scope; the orchestrator is deferred')
  }

  /* ---------------------------- second mount / second event cannot add the text twice */
  {
    const install = fakeInstall('agent-sys-prompt-duplicate')
    const worker = fakeAgent({ id: 'worker-t1', preset: 'dsh-superagent-worker' })
    const context = fakeContext([worker])
    apply(context, { projectKind: 'proj-dev', presetRoot: install })
    assert.throws(
      () => apply(context, { projectKind: 'proj-dev', presetRoot: install }),
      /already registered in this scope/,
      'a second mount must be rejected by the scope, not silently duplicate the prompt',
    )
    const late = fakeAgent({ id: 'worker-t2', preset: 'dsh-superagent-worker' })
    context.create(late)
    context.create(late)
    assert.equal(late.sections.size, 1, 'a duplicate agent/created for one agent must not install twice')
    pass('restart/resume/re-apply cannot duplicate the prompt; the scope throws')
  }

  /* ----------------------------- a wrong or missing deployment kind fails when a role appears */
  {
    const install = fakeInstall('agent-sys-prompt-kind')
    const idle = fakeContext([])
    apply(idle, { presetRoot: install })
    const worker = fakeAgent({ id: 'worker-t1', preset: 'dsh-superagent-worker' })
    assert.throws(
      () => idle.create(worker),
      /projectKind "" is not one of proj-dev, research-task; fix: start the deployment through "wheelchair-agent service start"/,
    )
    assert.equal(worker.sections.size, 0, 'a failed role install leaves no half prompt behind')
    const sub = fakeAgent({ id: 'sub-1', preset: 'standard' })
    idle.create(sub)
    assert.equal(sub.sections.size, 0, 'the panel/subagent path must not throw when no role agent exists')
    // An unknown kind is remembered, not thrown, so a panel-only process still loads the profile; it is
    // the role agent that fails.
    const invalid = fakeContext([])
    apply(invalid, { projectKind: 'tools/foo', presetRoot: install })
    assert.throws(() => invalid.create(fakeAgent({ id: 'worker-t9', preset: 'dsh-superagent-worker' })), /not one of proj-dev, research-task/)
    pass('a missing/wrong kind is deferred for panel-only profiles and loud for a role agent')
  }

  /* ----------------------- a stale install is refused at apply, naming the missing prompt file */
  {
    const install = fakeInstall('agent-sys-prompt-stale')
    rmSync(join(install, 'sys-prompts', 'research-task-worker-sys-prompts.md'))
    assert.throws(
      () => apply(fakeContext([]), { projectKind: 'research-task', presetRoot: install }),
      /research-task-worker-sys-prompts\.md.*does not exist.*rerun install\.sh/s,
    )
    pass('an installed preset missing the worker prompt fails before any agent runs')
  }

  /* ------------------------------- disposal drops the agent's section and its fiber */
  {
    const install = fakeInstall('agent-sys-prompt-dispose')
    const worker = fakeAgent({ id: 'worker-t1', preset: 'dsh-superagent-worker' })
    const worker2 = fakeAgent({ id: 'worker-t3', preset: 'dsh-superagent-worker' })
    const router = fakeAgent({ id: 'master', preset: 'dsh-superagent-router' })
    const context = fakeContext([worker, worker2, router])
    apply(context, { projectKind: 'proj-dev', presetRoot: install })
    context.dispose(worker)
    await Promise.resolve()
    assert.equal(worker.disposedCount(), 1, 'a disposed agent must release its prompt fiber')
    await context.drain()
    assert.equal(worker2.disposedCount(), 1, 'unmounting the plugin must dispose the remaining agent fiber')
    assert.equal(router.disposedCount(), 0, 'the deferred orchestrator owns no fiber')
    pass('agent disposal and plugin unmount release each per-agent section')
  }

  /* ----------- the installed layout the plugin itself computes is `<preset>/sys-prompts` --------- */
  {
    const install = fakeInstall('agent-sys-prompt-preset-root')
    const worker = fakeAgent({ id: 'worker-t1', preset: 'dsh-superagent-worker' })
    const copy = readFileSync(join(install, 'src', 'spv', 'agent-sys-prompt.js'), 'utf8')
    assert.ok(copy.includes("join(dirname(fileURLToPath(import.meta.url)), '..', '..')"), 'PRESET_ROOT must stay relative to the installed module')
    assert.equal(PRESET_ROOT, join(REPO, 'src', 'spv', '..', '..'), 'the checkout plugin resolves the same two levels')
    const context = fakeContext([worker])
    // No presetRoot override: the copied module must find its own sibling `sys-prompts/` by import URL.
    const mod = await import(new URL(`file://${join(install, 'src', 'spv', 'agent-sys-prompt.js')}`).href)
    mod.apply(context, { projectKind: 'proj-dev' })
    assert.equal(worker.sections.get(NAME).text, readFileSync(join(install, 'sys-prompts', 'proj-dev-worker-sys-prompts.md'), 'utf8'))
    pass('an installed preset finds its own sys-prompts/ from the module location')
  }

  /* ---------------------------- every deployment launch carries the project kind */
  {
    const home = sandbox('agent-sys-prompt-args')
    const install = fakeInstall('agent-sys-prompt-args-preset')
    const entry = {
      project: 'tools/alpha',
      profile: 'wca',
      stateDir: join(home, 'state', 'alpha'),
      queueDir: join(home, 'state', 'alpha', 'spv'),
      port: 3082,
    }
    // deploymentServiceArgs insists the instance overlay exists; render a minimal one.
    mkdirSync(join(home, 'deployments'), { recursive: true })
    const instance = join(home, 'deployments', 'alpha.yml')
    writeFileSync(instance, '# Instance overlay for project tools/alpha\n- id: webserver\n  config: {}\n')
    const env = { DSH_HOME: join(home, 'dsh'), WHEELCHAIR_AGENT_HOME: home }
    const args = deploymentServiceArgs(entry, ['start'], { env })
    const at = args.indexOf('--project-kind')
    assert.ok(at > 0 && args[at + 1] === 'proj-dev', `the manager must receive --project-kind proj-dev: ${args.join(' ')}`)
    const research = { ...entry, project: 'research/alpha', stateDir: join(home, 'state', 'alpha2'), queueDir: join(home, 'state', 'alpha2', 'spv') }
    const args2 = deploymentServiceArgs(research, ['start'], { env })
    assert.equal(args2[args2.indexOf('--project-kind') + 1], 'research-task')
    const stale = sandbox('agent-sys-prompt-stale-preset')
    assert.throws(() => preflightDeploymentPrompts(entry, { env, presetRoot: stale }), /proj-dev-worker-sys-prompts\.md.*does not exist/s)
    const ok = preflightDeploymentPrompts(entry, { env, presetRoot: install })
    assert.equal(ok.kind, 'proj-dev')
    assert.equal(ok.dir, join(install, 'sys-prompts'))
    pass('every deployment start carries --project-kind, and the preflight names the missing role prompt')
  }

  /* --------- an installed preset that predates this change is refused before dsh starts ------ */
  {
    const home = sandbox('agent-sys-prompt-cli')
    const prompts = join(home, '.agent-presets', 'spv', 'sys-prompts')
    mkdirSync(prompts, { recursive: true })
    writeFileSync(join(prompts, 'spv-sys-prompts.md'), '# spv fixture\n')
    const data = join(home, 'data')
    mkdirSync(join(data, 'deployments'), { recursive: true })
    writeFileSync(
      join(data, 'deployments.json'),
      JSON.stringify({
        version: 1,
        deployments: [{
          project: 'tools/alpha',
          profile: 'wca',
          stateDir: join(home, 'state', 'alpha'),
          queueDir: join(home, 'state', 'alpha', 'spv'),
          port: 3082,
          installedSha: null,
          repository: 'nihaoWX/alpha',
        }],
      }),
    )
    writeFileSync(join(data, 'deployments', 'alpha.yml'), '# Instance overlay for project tools/alpha\n- id: webserver\n  config: {}\n')
    const result = spawnSync(process.execPath, [CLI, 'service', 'start'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DSH_HOME: home,
        WHEELCHAIR_AGENT_HOME: data,
        SPV_QUEUE_DIR: join(home, 'state', 'alpha', 'spv'),
      },
    })
    assert.equal(result.status, 1, `a stale install must not start: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /FAIL: .*proj-dev-worker-sys-prompts\.md/, 'the refusal must name the missing role prompt')
    assert.match(result.stdout, /does not exist/)
    assert.match(result.stdout, /rerun install\.sh/)
    pass('wheelchair-agent service start refuses an installed preset without the role prompts')
  }

  /* ------- the manager forwards the kind into the dsh process (real manager, fake tmux/dsh) ----- */
  {
    const home = sandbox('agent-sys-prompt-manager')
    const bin = join(home, 'bin')
    const capture = join(home, 'capture')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'tmux'), '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$CAPTURE"\nexit 0\n', { mode: 0o755 })
    writeFileSync(join(bin, 'dsh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const overlay = join(home, 'overlay.yml')
    writeFileSync(overlay, '# Instance overlay for project tools/alpha\n- id: webserver\n  config: {}\n')
    const run = extra => spawnSync('python3', [
      MANAGER,
      'start',
      '--profile', `wca-agent-sys-prompt-${process.pid}`,
      '--patch', overlay,
      '--session', `wca-agent-sys-prompt-${process.pid}`,
      '--state-dir', join(home, 'state'),
      '--queue-dir', join(home, 'state', 'spv'),
      '--log', join(home, 'log'),
      '--url', 'http://127.0.0.1:0/',
      '--port', '0',
      '--timeout', '0.1',
      '--cwd', home,
      ...extra,
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CAPTURE: capture,
        WCA_TEST_ALLOW_REAL_SERVICE: '1',
      },
    })
    const result = run(['--project-kind', 'research-task'])
    assert.equal(result.status, 1, `the probe cannot answer, so the manager reports a timeout: ${result.stderr}`)
    const command = readFileSync(capture, 'utf8')
    assert.ok(command.includes('WHEELCHAIR_AGENT_PROJECT_KIND=research-task'), `the manager dropped the kind: ${command}`)
    const refused = run([])
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /did not carry --project-kind/)
    assert.match(refused.stderr, /rerun through "wheelchair-agent service start"/)
    pass('the manager exports WHEELCHAIR_AGENT_PROJECT_KIND and refuses a start without it')
  }


  /* ----------------------------- doctor refuses an installed preset that predates this change */
  {
    const home = sandbox('doctor-installed')
    const installed = join(home, '.agent-presets', 'spv')
    mkdirSync(join(installed, 'profiles'), { recursive: true })
    mkdirSync(join(installed, 'src', 'spv'), { recursive: true })
    mkdirSync(join(installed, 'sys-prompts'), { recursive: true })
    cpSync(join(REPO, 'src', 'spv', 'agent-sys-prompt.js'), join(installed, 'src', 'spv', 'agent-sys-prompt.js'))
    for (const kind of ['proj-dev', 'research-task']) {
      for (const role of ['worker', 'orchestrator']) {
        cpSync(join(DOCS, `${kind}-${role}-sys-prompts.md`), join(installed, 'sys-prompts', `${kind}-${role}-sys-prompts.md`))
      }
    }
    const profile = readFileSync(join(REPO, 'preset', 'profiles', 'wca.patch.yml'), 'utf8')
    writeFileSync(join(installed, 'profiles', 'wca.patch.yml'), profile, 'utf8')
    const context = {
      root: REPO,
      dshHome: home,
      dataRoot: join(home, 'data'),
      stateDir: join(home, 'state'),
      projectsRoot: join(home, 'projects'),
      read: relative => readFileSync(join(REPO, relative), 'utf8'),
      exists: path => existsSync(path),
    }
    const fresh = runChecks(context)
    assert.ok(
      !fresh.failures.some(item => item.id === 'agent.sys-prompt'),
      `an installed preset with the row and the four files passes: ${JSON.stringify(fresh.failures.map(item => item.id))}`,
    )
    writeFileSync(
      join(installed, 'profiles', 'wca.patch.yml'),
      profile.replace('- id: agent-sys-prompt', '- id: agent-sys-prompt-stale'),
      'utf8',
    )
    const stale = runChecks(context)
    const row = stale.failures.find(item => item.id === 'agent.sys-prompt')
    assert.ok(row, 'a stale installed preset must fail the check')
    assert.match(row.finding, /predates this change \(0 agent-sys-prompt rows\)/)
    assert.match(row.finding, /rerun install\.sh --project <project>/)
    pass('doctor accepts a current installed preset and refuses one that predates this change')
  }

  /* ----------------------------- the shared profile mounts the plugin exactly once */
  {
    const profile = readFileSync(join(REPO, 'preset', 'profiles', 'wca.patch.yml'), 'utf8')
    assert.equal(profile.split('- id: agent-sys-prompt').length - 1, 1, 'the wca profile must mount agent-sys-prompt exactly once')
    assert.match(profile, /name: 'wheelchair-agent\/agent-sys-prompt'/)
    assert.match(profile, /projectKind: !!js process\.env\.WHEELCHAIR_AGENT_PROJECT_KIND/)
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    assert.equal(pkg.exports['./agent-sys-prompt'], './src/spv/agent-sys-prompt.js')
    pass('the profile mounts the plugin once and resolves it through the package export')
  }
} finally {
  for (const dir of TMP) rmSync(dir, { recursive: true, force: true })
}

process.stdout.write('agent-sys-prompt: all assertions passed\n')
