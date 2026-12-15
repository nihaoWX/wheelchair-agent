#!/usr/bin/env node
/**
 * tests/test-sys-prompt.mjs — the spv/subspv appended system prompts load through dsh's real extension point.
 *
 * What this proves, without booting dsh:
 *   1. `src/spv/sys-prompt.js` reads `config.promptFile` byte-for-byte and registers exactly one
 *      `systemPrompt.section` — so the text is appended after the native prompt, never sent as a user
 *      message and never a replacement (`complete` is absent).
 *   2. Applying the same plugin twice in one scope is rejected by the registry contract (the fake below
 *      enforces the same unique-name rule as dsh), so a reconnect/restart cannot duplicate the text.
 *   3. A missing file, an empty file, a relative path and a file without a `# ` heading all fail loudly and
 *      name the path; nothing degrades to "start without the role prompt".
 *   4. The subspv file is chosen from the project type (`tools/*` vs `research/*`) with no fallback.
 *   5. `build/render-preset.mjs` (the entry install.sh calls) points both the preset and its patch at the
 *      installed `sys-prompt.js`, and the installed prompt files are part of install.sh's copy list and
 *      whitelist. A mistyped placeholder must fail the render, not produce a preset that boots native-only.
 *
 * Usage: node tests/test-sys-prompt.mjs
 * Exit status: 0 when every assertion passes, 1 otherwise.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as plugin from '../src/spv/sys-prompt.js'
import * as host from '../src/spv/subspv-host.js'

const root = fileURLToPath(new URL('..', import.meta.url))

/** Drop `#` comment lines so a comment can never satisfy a row assertion. */
function withoutComments(text) {
  return text
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')
}

const REPO = fileURLToPath(new URL('..', import.meta.url))
const RENDER = join(REPO, 'build', 'render-preset.mjs')
const INSTALLED = 'file:///opt/wheelchair-agent'
const PROMPT = '# Appended role prompt\n\nMark $(pwd) stays literal {{not-a-variable}}.\n'

function tempFile(contents) {
  const dir = mkdtempSync(join(tmpdir(), 'wheelchair-agent-sys-prompt-'))
  const file = join(dir, 'role.md')
  writeFileSync(file, contents, 'utf8')
  return { dir, file }
}

/** A stand-in registry with dsh's contract: unique name per scope, ordered join with a blank line. */
function fakeSystemPrompt() {
  const sections = new Map([
    ['harness:identity', { name: 'harness:identity', order: -1000, text: 'native dsh prompt', interpolate: true }],
  ])
  return {
    sections,
    ctx: {
      systemPrompt: {
        getSectionOrder: name => ({ DEPLOYMENT_PERSONA_SUFFIX: 10200, HARNESS_IDENTITY: -1000 })[name] ?? 0,
        section(options) {
          if (sections.has(options.name)) {
            throw new Error(`prompt section "${options.name}" is already registered in this scope`)
          }
          sections.set(options.name, options)
          return () => sections.delete(options.name)
        },
      },
    },
    assemble() {
      return [...sections.values()]
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(section => section.text)
        .join('\n\n')
    },
  }
}

/* ------------------------------------------------------------- plugin: exact text, once */
{
  const { dir, file } = tempFile(PROMPT)
  const registry = fakeSystemPrompt()
  plugin.apply(registry.ctx, { promptFile: file })

  const section = registry.sections.get(plugin.NAME)
  assert.ok(section, 'the plugin did not register its section')
  assert.equal(section.text, readFileSync(file, 'utf8'), 'the registered text differs from the file')
  assert.equal(section.order, 10200, 'the appended prompt must come after the deployment suffix')
  assert.equal(section.interpolate, false, 'literal {{...}} must not be interpolated')
  assert.equal(section.complete, undefined, 'the appended prompt must not replace the native prompt')
  const assembled = registry.assemble()
  assert.ok(assembled.startsWith('native dsh prompt\n\n'), 'the native prompt must stay first')
  assert.equal(assembled.split(PROMPT.trim()).length - 1, 1, 'the appended prompt appears more than once')
  assert.throws(() => plugin.apply(registry.ctx, { promptFile: file }), /already registered in this scope/)
  assert.equal(registry.assemble().split(PROMPT.trim()).length - 1, 1, 'a second apply duplicated the prompt')
  rmSync(dir, { recursive: true, force: true })
}

/* ------------------------------------------------------------- plugin: loud failures */
{
  const { dir, file } = tempFile(PROMPT)
  const cases = [
    [join(dir, 'missing.md'), /does not exist.*rerun install\.sh/],
    ['', /promptFile is empty/],
    ['relative/prompt.md', /not an absolute path/],
  ]
  for (const [value, expected] of cases) {
    assert.throws(() => plugin.loadPromptFile(value), expected, `expected a loud error for ${JSON.stringify(value)}`)
  }
  const empty = tempFile('   \n')
  assert.throws(() => plugin.loadPromptFile(empty.file), /is empty/)
  const noHeading = tempFile('plain prose without a heading\n')
  assert.throws(() => plugin.loadPromptFile(noHeading.file), /does not start with a markdown "# " heading/)
  assert.throws(() => plugin.loadPromptFile(dir), /is not a regular file/)
  // The error names the path the operator has to repair, not just "missing".
  assert.throws(() => plugin.loadPromptFile(file.replace('role.md', 'gone.md')), new RegExp('gone\\.md'))
  rmSync(dir, { recursive: true, force: true })
  rmSync(empty.dir, { recursive: true, force: true })
  rmSync(noHeading.dir, { recursive: true, force: true })
}

/* ------------------------------------------------------------- subspv: project type picks the file */
{
  assert.equal(host.subspvPromptKind('tools/alpha'), 'proj-dev')
  assert.equal(host.subspvPromptKind('research/beta'), 'research-task')
  assert.throws(() => host.subspvPromptKind('docs/other'), /cannot choose a subspv system prompt.*tools\//)
  assert.equal(
    host.subspvSysPromptFile('tools/alpha', { presetDir: '/opt/wheelchair-agent' }),
    '/opt/wheelchair-agent/sys-prompts/proj-dev-subspv-sys-prompts.md',
  )
  assert.equal(
    host.subspvSysPromptFile('research/beta', { presetDir: '/opt/wheelchair-agent' }),
    '/opt/wheelchair-agent/sys-prompts/research-task-subspv-sys-prompts.md',
  )
  assert.throws(() => host.subspvSysPromptFile('tools/alpha'), /needs the preset directory/)
  assert.equal(host.SUBSPV_ENV.prompt, 'WHEELCHAIR_SUBSPV_SYS_PROMPT')
  // The row lives in the shared profile, not the per-project overlay: a non-insert overlay row can only
  // override an existing id. The overlay supplies the project-specific value through the environment.
  const profile = withoutComments(readFileSync(join(root, 'preset/profiles/wca-subspv.patch.yml'), 'utf8'))
  assert.match(profile, /- id: subspv-sys-prompt/)
  assert.match(profile, /name: "wheelchair-agent\/sys-prompt"/)
  assert.match(profile, /promptFile: !!js process\.env\.WHEELCHAIR_SUBSPV_SYS_PROMPT/)
  assert.equal(profile.split('- id: subspv-sys-prompt').length - 1, 1)
  const overlay = host.renderSubspvOverlay('tools/alpha', { port: 3111 })
  assert.doesNotMatch(overlay, /- id: subspv-sys-prompt/, 'the overlay must not try to add the row')
}

/* ------------------------------------------------------------- render + install wiring */
{
  const out = mkdtempSync(join(tmpdir(), 'wheelchair-agent-sys-prompt-render-'))
  const result = spawnSync(process.execPath, [
    RENDER,
    join(REPO, 'preset'),
    `${INSTALLED}/src/spv/tools.js`,
    `${INSTALLED}/src/spv/cron-plugin.js`,
    out,
    `${INSTALLED}/src/spv/restart-command.js`,
  ], { cwd: REPO, encoding: 'utf8' })
  assert.equal(result.status, 0, `render-preset failed:\n${result.stderr}`)
  const preset = readFileSync(join(out, 'agent.cordis.yml'), 'utf8')
  const patch = readFileSync(join(out, 'preset-default.patch.yml'), 'utf8')
  assert.ok(!preset.includes('@SPV_SYS_PROMPT_PLUGIN@'), 'the preset still contains the sys-prompt placeholder')
  assert.ok(preset.includes(`${INSTALLED}/src/spv/sys-prompt.js`), 'the preset does not load the installed plugin')
  assert.equal(preset.split('- id: spv-sys-prompt').length - 1, 1, 'the preset mounts the prompt row more than once')
  assert.ok(patch.includes(`${INSTALLED}/src/spv/sys-prompt.js`), 'the generated patch lost the prompt plugin')
  rmSync(out, { recursive: true, force: true })

  // A typo in a placeholder name must fail the render with the file and the leftover token. Otherwise the
  // installer reports success and dsh only warns about an unknown plugin, leaving the role prompt absent.
  const brokenRoot = mkdtempSync(join(tmpdir(), 'wheelchair-agent-sys-prompt-broken-'))
  mkdirSync(join(brokenRoot, 'preset'), { recursive: true })
  const typo = readFileSync(join(REPO, 'preset', 'agent.cordis.yml'), 'utf8')
    .replaceAll('@SPV_SYS_PROMPT_PLUGIN@', '@SPV_SYS_PROMPT_PLUGIN @')
  assert.notEqual(typo, readFileSync(join(REPO, 'preset', 'agent.cordis.yml'), 'utf8'))
  writeFileSync(join(brokenRoot, 'preset', 'agent.cordis.yml'), typo, 'utf8')
  copyFileSync(join(REPO, 'preset', 'preset.yml'), join(brokenRoot, 'preset', 'preset.yml'))
  writeFileSync(join(brokenRoot, 'package.json'), '{"name":"broken","version":"0.0.0"}\n', 'utf8')
  const broken = spawnSync(process.execPath, [
    RENDER,
    join(brokenRoot, 'preset'),
    `${INSTALLED}/src/spv/tools.js`,
    `${INSTALLED}/src/spv/cron-plugin.js`,
    join(brokenRoot, 'out'),
    `${INSTALLED}/src/spv/restart-command.js`,
  ], { cwd: REPO, encoding: 'utf8' })
  assert.equal(broken.status, 1, 'a mistyped placeholder must fail the render')
  assert.match(broken.stderr, /agent\.cordis\.yml still contains unrendered placeholder/)
  assert.match(broken.stderr, /@SPV_SYS_PROMPT_PLUGIN/)
  rmSync(brokenRoot, { recursive: true, force: true })

  const install = readFileSync(join(REPO, 'install.sh'), 'utf8')
  assert.ok(install.includes('sys-prompts/spv-sys-prompts.md'), 'install.sh does not whitelist the spv prompt file')
  assert.ok(install.includes('spv/sys-prompt.js'), 'install.sh does not install src/spv/sys-prompt.js')
  assert.ok(
    install.includes(
      'for file in spv-sys-prompts.md proj-dev-subspv-sys-prompts.md research-task-subspv-sys-prompts.md ' +
        'proj-dev-orchestrator-sys-prompts.md proj-dev-worker-sys-prompts.md research-task-orchestrator-sys-prompts.md ' +
        'research-task-worker-sys-prompts.md',
    ),
    'install.sh does not copy the subspv prompts',
  )
}

/* --------------------------------- installed layout: copied plugin + copied file, fake session */
{
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-sys-prompt-installed-'))
  const preset = join(home, '.agent-presets', 'spv')
  mkdirSync(join(preset, 'src', 'spv'), { recursive: true })
  mkdirSync(join(preset, 'sys-prompts'), { recursive: true })
  const rendered = spawnSync(process.execPath, [
    RENDER,
    join(REPO, 'preset'),
    `file://${preset}/src/spv/tools.js`,
    `file://${preset}/src/spv/cron-plugin.js`,
    preset,
    `file://${preset}/src/spv/restart-command.js`,
  ], { cwd: REPO, encoding: 'utf8' })
  assert.equal(rendered.status, 0, `render-preset failed for the installed layout:\n${rendered.stderr}`)
  // install.sh copies exactly these two files next to the rendered preset.
  copyFileSync(join(REPO, 'src/spv/sys-prompt.js'), join(preset, 'src/spv/sys-prompt.js'))
  copyFileSync(join(REPO, 'docs/sys_prompts/spv-sys-prompts.md'), join(preset, 'sys-prompts/spv-sys-prompts.md'))
  const installed = await import(pathToFileURL(join(preset, 'src/spv/sys-prompt.js')).href)
  const registry = fakeSystemPrompt()
  const promptFile = join(preset, 'sys-prompts/spv-sys-prompts.md')
  installed.apply(registry.ctx, { promptFile })
  const text = readFileSync(promptFile, 'utf8')
  assert.equal(registry.assemble(), `native dsh prompt\n\n${text}`, 'the installed prompt is not appended exactly once')
  assert.ok(
    readFileSync(join(preset, 'agent.cordis.yml'), 'utf8').includes(`file://${preset}/src/spv/sys-prompt.js`),
    'the installed preset does not point at the installed sys-prompt plugin',
  )
  rmSync(home, { recursive: true, force: true })
}

/* --------------------------------- tmux/service wiring is part of the contract */
{
  const manager = readFileSync(join(REPO, 'commands/superagent-service.py'), 'utf8')
  for (const name of ['WHEELCHAIR_SPV_SYS_PROMPT', 'WHEELCHAIR_SUBSPV_SYS_PROMPT']) {
    assert.ok(manager.includes(`'${name}'`), `the service manager does not forward ${name} into tmux`)
  }
  assert.match(readFileSync(join(REPO, 'src/cli/spv.js'), 'utf8'), /WHEELCHAIR_SPV_SYS_PROMPT/)
  assert.match(readFileSync(join(REPO, 'src/cli/service.js'), 'utf8'), /WHEELCHAIR_SPV_SYS_PROMPT/)
  assert.match(readFileSync(join(REPO, 'src/cli/subspv.js'), 'utf8'), /SUBSPV_ENV\.prompt\]: promptFile/)
  const installCheck = readFileSync(join(REPO, 'src/spv/check.js'), 'utf8')
  for (const file of ['src/spv/sys-prompt.js', 'sys-prompts/spv-sys-prompts.md']) {
    assert.ok(installCheck.includes(`'${file}'`), `wheelchair-agent check does not require ${file}`)
  }
}

/* ------------------- every launch path must reject a bad install before starting dsh */
{
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-sys-prompt-launch-'))
  const spv = spawnSync(process.execPath, [join(REPO, 'bin/wheelchair-agent.mjs'), 'spv'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home, WHEELCHAIR_AGENT_SPV_SURFACE: 'web' },
  })
  assert.equal(spv.status, 1, 'spv must not start when its installed prompt is missing')
  assert.match(spv.stderr, /spv-sys-prompts\.md/, 'the spv failure must name the missing file')
  assert.match(spv.stderr, /does not exist/)
  assert.doesNotMatch(spv.stdout, /starting the SPV/, 'the spv failure must happen before launch')

  // The subspv start path has its own role choice and its own preflight before any host/overlay work.
  const data = join(home, 'data')
  mkdirSync(data, { recursive: true })
  writeFileSync(
    join(data, 'deployments.json'),
    JSON.stringify({
      version: 1,
      deployments: [
        {
          project: 'tools/alpha',
          profile: 'wca',
          stateDir: join(data, 'state', 'superagent'),
          queueDir: join(data, 'state', 'superagent', 'spv'),
          port: 3082,
          installedSha: null,
          repository: 'nihaoWX/alpha',
        },
      ],
    }),
  )
  const subspv = spawnSync(
    process.execPath,
    [join(REPO, 'bin/wheelchair-agent.mjs'), 'subspv', 'start', '--project', 'tools/alpha'],
    {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home, WHEELCHAIR_AGENT_HOME: data },
    },
  )
  assert.equal(subspv.status, 1, 'subspv start must not launch when its installed role prompt is missing')
  assert.match(subspv.stderr, /proj-dev-subspv-sys-prompts\.md/, 'the subspv failure must name the role file')
  assert.match(subspv.stderr, /does not exist/)

  // The supervised launcher bypasses the CLI web branch, so its own check is exercised here.
  const preset = join(home, 'preset')
  mkdirSync(join(preset, 'sys-prompts'), { recursive: true })
  writeFileSync(join(preset, 'preset-default.patch.yml'), '')
  const launcher = join(home, 'spv-launcher.sh')
  writeFileSync(
    launcher,
    readFileSync(join(REPO, 'preset/spv-launcher.sh'), 'utf8').replace('@SPV_HOME@', preset),
  )
  const runLauncher = () =>
    spawnSync('sh', [launcher], {
      encoding: 'utf8',
      env: { ...process.env, WHEELCHAIR_AGENT_SUPERVISED: '1', DSH_HOME: home },
    })
  const missing = runLauncher()
  assert.equal(missing.status, 1, 'the supervised launcher must not start without its prompt')
  assert.match(missing.stderr, /spv-sys-prompts\.md/)
  assert.match(missing.stderr, /missing at/)
  const prompt = join(preset, 'sys-prompts', 'spv-sys-prompts.md')
  for (const body of ['this is not a heading\n', '# \n', '#  \n']) {
    writeFileSync(prompt, body)
    const badHeading = runLauncher()
    assert.equal(badHeading.status, 1, `the supervised launcher must reject heading ${JSON.stringify(body)}`)
    assert.match(badHeading.stderr, /does not start with a markdown '# ' heading/)
  }
  rmSync(home, { recursive: true, force: true })
}

/* ------------------- the real service manager must re-export the env into its tmux command */
{
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-sys-prompt-manager-'))
  const bin = join(home, 'bin')
  const capture = join(home, 'capture')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(home, 'state'), { recursive: true })
  const tmux = join(bin, 'tmux')
  writeFileSync(tmux, `#!/bin/sh\nprintf '%s\\n' "$@" >> "$CAPTURE"\nexit 0\n`, { mode: 0o755 })
  const dsh = join(bin, 'dsh')
  writeFileSync(dsh, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(tmux, 0o755)
  chmodSync(dsh, 0o755)
  const overlay = join(home, 'overlay.yml')
  writeFileSync(overlay, '')
  const result = spawnSync(process.env.PYTHON ?? 'python3', [
    join(REPO, 'commands/superagent-service.py'),
    'start',
    '--mode', 'spv',
    '--profile', `wca-sys-prompt-test-${process.pid}`,
    '--patch', overlay,
    '--session', `wca-sys-prompt-test-${process.pid}`,
    '--state-dir', join(home, 'state'),
    '--log', join(home, 'log'),
    '--url', 'http://127.0.0.1:0/',
    '--port', '0',
    '--timeout', '0.1',
    '--cwd', home,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CAPTURE: capture,
      // This test intentionally runs the real manager so it can inspect the tmux command; the fake
      // tmux/dsh above keep that safe.
      WCA_TEST_ALLOW_REAL_SERVICE: '1',
      WHEELCHAIR_AGENT_HOME: join(home, 'data'),
      // An explicit empty value means "unset" and falls back to the deployment data root.
      WCA_EVENT_LOG: '',
      WHEELCHAIR_SPV_SYS_PROMPT: '/preset/sys-prompts/spv-sys-prompts.md',
      WHEELCHAIR_SUBSPV_SYS_PROMPT: '/preset/sys-prompts/proj-dev-subspv-sys-prompts.md',
    },
  })
  // The probe cannot answer, but the tmux command has already been built and captured.
  assert.equal(result.status, 1, `the manager should report the probe timeout, stderr: ${result.stderr}`)
  const command = readFileSync(capture, 'utf8')
  assert.ok(command.includes('WHEELCHAIR_SPV_SYS_PROMPT=/preset/sys-prompts/spv-sys-prompts.md'), 'the manager dropped the spv prompt env')
  assert.ok(command.includes('WHEELCHAIR_SUBSPV_SYS_PROMPT=/preset/sys-prompts/proj-dev-subspv-sys-prompts.md'), 'the manager dropped the subspv prompt env')
  assert.ok(command.includes(`WCA_EVENT_LOG=${join(home, 'data', 'events.jsonl')}`), 'the manager must inject the deployment event log path')
  rmSync(home, { recursive: true, force: true })
}

/* ------------------- event_log_path: explicit empty means unset, matching the watcher */
{
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-event-log-'))
  const python = process.env.PYTHON ?? 'python3'
  const code = [
    'import importlib.util, sys',
    "spec = importlib.util.spec_from_file_location('wca_service', sys.argv[1])",
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'sys.stdout.write(mod.event_log_path())',
  ].join('\n')
  const resolve = (overrides, omit = []) => {
    const env = {
      ...process.env,
      HOME: join(home, 'home'),
      WHEELCHAIR_AGENT_HOME: join(home, 'data'),
      ...overrides,
    }
    for (const key of omit) delete env[key]
    const result = spawnSync(python, ['-c', code, join(root, 'commands/superagent-service.py')], { encoding: 'utf8', env, cwd: home })
    assert.equal(result.status, 0, `event_log_path probe failed: ${result.stderr}`)
    return result.stdout
  }
  const dataLog = join(home, 'data', 'events.jsonl')
  assert.equal(resolve({ WCA_EVENT_LOG: '' }), dataLog, 'an explicit empty WCA_EVENT_LOG falls back to the data root')
  assert.equal(resolve({ WCA_EVENT_LOG: '   ' }), dataLog, 'a whitespace WCA_EVENT_LOG is treated as unset')
  assert.equal(resolve({}, ['WCA_EVENT_LOG']), dataLog, 'an unset WCA_EVENT_LOG falls back to the data root')
  assert.equal(resolve({ WCA_EVENT_LOG: '/custom/events.jsonl' }), '/custom/events.jsonl',
    'a non-empty explicit WCA_EVENT_LOG wins')
  assert.equal(resolve({ WCA_EVENT_LOG: 'logs/events.jsonl' }), join(home, 'logs/events.jsonl'),
    'a relative WCA_EVENT_LOG is resolved to an absolute path for the producer')
  assert.equal(resolve({}, ['WCA_EVENT_LOG', 'WHEELCHAIR_AGENT_HOME']), join(home, 'home', '.wheelchair-agent', 'events.jsonl'),
    'without a data root the fallback is under HOME')
  rmSync(home, { recursive: true, force: true })
}

process.stdout.write('sys-prompt: all assertions passed\n')
