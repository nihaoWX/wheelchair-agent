/**
 * The standalone panel is one instance of the shared `wca` profile: the profile carries dsh-web-app,
 * dsh-superagent, the Command Code route and the wheelchair-agent webui, and the installed overlay
 * `<data root>/deployments/panel.yml` switches every deployment-only row off. This test installs into
 * a throwaway DSH_HOME with the same seams `tests/test-install.sh` uses, then starts the real instance
 * on a probed free high port and checks the browser-facing facts: the harness page, the three wheelchair-agent routes,
 * no orchestrator state route, the status contract, and that stopping closes the port.
 *
 * The runtime section needs a machine with `dsh` and the dsh-tui/dsh-superagent packages already
 * installed (the same requirement the old panel test had for `dsh` itself); the profile assertions are
 * pure filesystem checks. No real profile is modified.
 *
 * Run with `node tests/test-panel.mjs`.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { reapRunMarked, spawnTracked } from './lib/hygiene.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'bin', 'wheelchair-agent.mjs')
/** A port no other process chose, so a leftover listener cannot be mistaken for this test's panel. */
async function pickFreePort(exclude = []) {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const port = 20_000 + Math.floor(Math.random() * 20_000)
    if (exclude.includes(port)) continue
    const free = await new Promise(resolve => {
      const server = createServer()
      server.once('error', () => resolve(false))
      server.once('listening', () => server.close(() => resolve(true)))
      server.listen(port, '127.0.0.1')
    })
    if (free) return port
  }
  return null
}

class SkipTest extends Error {}

const PORT = await pickFreePort()
if (PORT === null) {
  process.stdout.write('skip test-panel: no free high port for the foreground panel\n')
  process.exit(0)
}
const RUST_PORT = await pickFreePort([PORT])
if (RUST_PORT === null) {
  process.stdout.write('skip test-panel: no second free high port for the Rust panel UI\n')
  process.exit(0)
}
let PASS = 0
let FAIL = 0

function ok(name) {
  PASS += 1
  process.stdout.write(`ok ${name}\n`)
}
function no(name, detail) {
  FAIL += 1
  process.stdout.write(`not ok ${name}: ${detail}\n`)
}
function check(name, condition, detail = '') {
  if (condition) ok(name)
  else no(name, detail)
}

function realPackage(name) {
  const home = userInfo().homedir
  const candidates = [
    join(home, '.dsh', 'profiles', 'wca', 'node_modules', name),
    join(home, '.dsh', 'profiles', 'superagent', 'node_modules', name),
    join(home, '.dsh', 'profiles', 'wheelchair-agent', 'node_modules', name),
    join(home, '.dsh', 'profiles', 'dsh-tui', 'node_modules', name),
    join(home, 'opt', 'dsh-plugins', name),
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? null
}

function requireRealPackage(name) {
  const target = realPackage(name)
  if (target === null) {
    throw new SkipTest(
      `the real package ${name} is not installed (looked in ~/.dsh/profiles/{wca,superagent,wheelchair-agent,dsh-tui}/node_modules and ~/opt/dsh-plugins; install dsh / dsh-tui / dsh-superagent)`,
    )
  }
  return target
}

function makeBox() {
  const names = [
    '@mars-sea/dsh-commandcode-provider',
    'billion-context',
    'dsh-context',
    'dsh-superagent',
  ]
  // Resolve every real package before creating the sandbox, so a CI machine without dsh installed
  // reports a clean skip instead of leaving a half-built profile under TMPDIR.
  const targets = new Map(names.map(name => [name, requireRealPackage(name)]))
  const tuiScope = requireRealPackage('@deepseek-harness-tui')
  const base = mkdtempSync(join(tmpdir(), 'wheelchair-panel-'))
  const box = {
    base,
    home: join(base, 'home'),
    dsh: join(base, 'dsh'),
    data: join(base, 'home', '.wheelchair-agent'),
    tools: join(base, 'tools'),
    queue: join(base, 'queue'),
    bin: join(base, 'bin'),
  }
  for (const dir of [box.home, box.tools, box.queue, join(box.dsh, 'profiles', 'superagent'), box.data]) {
    mkdirSync(dir, { recursive: true })
  }
  // install.sh builds the vendored dsh-superagent unless the test supplies one. This test is about the
  // panel, not that build (tests/test-install.sh covers it), so a tiny prebuilt fixture keeps the run
  // hermetic and free of pnpm/network.
  box.superagentVendor = join(base, 'superagent-vendor')
  box.superagentPlugin = targets.get('dsh-superagent')
  mkdirSync(join(box.superagentVendor, 'src'), { recursive: true })
  mkdirSync(join(box.superagentVendor, 'lib'), { recursive: true })
  writeFileSync(join(box.superagentVendor, 'package.json'), '{"name":"dsh-superagent","version":"0.0.0-test","main":"lib/index.js"}\n')
  writeFileSync(join(box.superagentVendor, 'src', 'index.ts'), 'export const test = true\n')
  writeFileSync(join(box.superagentVendor, 'lib', 'index.js'), 'export const test = true\n')
  // The migrated superagent profile borrows the machine's real plugin packages (read-only links):
  // the panel then boots the same dsh-superagent/provider/webui rows a real install would.
  const superagent = join(box.dsh, 'profiles', 'superagent')
  const dependencies = {}
  for (const name of names) {
    const target = targets.get(name)
    mkdirSync(join(superagent, 'node_modules', dirname(name)), { recursive: true })
    symlinkSync(target, join(superagent, 'node_modules', name), 'dir')
    dependencies[name] = name === 'dsh-superagent' ? `link:${target}` : '0.0.0-test'
  }
  writeFileSync(
    join(superagent, 'package.json'),
    `${JSON.stringify({ name: 'dsh-profile-superagent', private: true, dependencies, dsh: { profile: { bundles: [] } } }, null, 2)}\n`,
  )
  const tui = join(box.dsh, 'profiles', 'dsh-tui')
  mkdirSync(join(tui, 'node_modules'), { recursive: true })
  writeFileSync(join(tui, 'package.json'), `${JSON.stringify({ name: 'dsh-profile-dsh-tui', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2)}\n`)
  symlinkSync(tuiScope, join(tui, 'node_modules', '@deepseek-harness-tui'), 'dir')

  writeFileSync(join(box.tools, 'dsh-tui'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(
    join(box.tools, 'fake-probe'),
    '#!/bin/sh\nprintf "service_pids=\\nspv_pids=\\nservice_port=3082\\npreset_patch=/fake/preset-default.patch.yml\\n"\n',
    { mode: 0o755 },
  )
  return box
}

function envFor(box, extra = {}) {
  const env = { ...process.env }
  for (const key of [
    'SPV_QUEUE_DIR', 'SPV_SUPERAGENT_URL', 'SPV_SUPERAGENT_PORT', 'DSH_SUPERAGENT_PORT',
    'SPV_SERVICE_PORT', 'DSH_SUPERAGENT_PROFILE', 'SPV_PANEL_PORT', 'WHEELCHAIR_AGENT_OPEN',
    'DSH_SUPERAGENT_URL', 'SPV_PROJECTS_ROOT', 'DSH_BIN', 'DSH_SUPERAGENT_PLUGIN_DIR',
  ]) delete env[key]
  return {
    ...env,
    HOME: box.home,
    DSH_HOME: box.dsh,
    SPV_BIN_DIR: box.bin,
    SPV_QUEUE_DIR: box.queue,
    SPV_PROJECTS_ROOT: join(box.home, 'bioagentforge'),
    WHEELCHAIR_AGENT_HOME: box.data,
    DSH_SUPERAGENT_STATE_DIR: join(box.dsh, 'state', 'superagent'),
    SPV_INSTALL_PROBE: join(box.tools, 'fake-probe'),
    SPV_INSTALL_SUPERAGENT_DIR: box.superagentVendor,
    SPV_INSTALL_SUPERAGENT_PNPM: '/bin/true',
    // The panel under test boots the machine's real plugin package, exactly as it did before the
    // vendoring; the fixture above only satisfies the installer's build step.
    DSH_SUPERAGENT_PLUGIN_DIR: box.superagentPlugin,
    SPV_SERVICE_PORT: '3082',
    PATH: `${box.tools}:${process.env.PATH ?? ''}`,
    ...extra,
  }
}

function cli(box, argv, extra = {}) {
  const result = spawnSync(process.execPath, [CLI, ...argv], {
    env: envFor(box, extra),
    encoding: 'utf8',
    timeout: 30_000,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function install(box) {
  const artifact = join(ROOT, 'build', 'artifacts', 'wheelchair-agent-core-linux-x64')
  assert.ok(existsSync(artifact), `the core artifact is missing (run bash build/build-core.sh): ${artifact}`)
  const result = spawnSync('bash', [join(ROOT, 'install.sh'), '--project', 'tools/wheelchair-agent'], {
    cwd: ROOT,
    env: envFor(box, { SPV_INSTALL_CORE_ARTIFACT: artifact }),
    encoding: 'utf8',
    timeout: 120_000,
  })
  assert.equal(result.status, 0, `install.sh failed:\n${result.stdout}\n${result.stderr}`)
}

async function waitFor(read, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (predicate(value)) return value
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return read()
}

async function fetchWithCookie(url, cookie = '') {
  return fetch(url, {
    redirect: 'manual',
    cache: 'no-store',
    headers: cookie === '' ? {} : { cookie },
    signal: AbortSignal.timeout(5_000),
  })
}

function cookieOf(response) {
  const raw = response.headers.getSetCookie?.() ?? []
  const first = raw[0] ?? response.headers.get('set-cookie') ?? ''
  return first.split(';')[0]
}

async function startForeground(box) {
  try {
    await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(300) })
    throw new SkipTest(`port ${PORT} became occupied before the panel started`)
  } catch (error) {
    if (error instanceof SkipTest) throw error
  }
  const child = spawnTracked(process.execPath, [CLI, 'panel', '--foreground', '--port', String(PORT)], {
    env: envFor(box),
    stdio: ['ignore', 'pipe', 'pipe'],
  }, 'panel --foreground')
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const token = await waitFor(
    () => {
      const match = output.match(/https?:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9._-]+/)
      return match === null ? null : match[0]
    },
    value => value !== null,
  )
  assert.notEqual(token, null, `the panel did not print a token URL:\n${output}`)
  return { child, token, outputOf: () => output }
}

async function testLegacyDetection() {
  const { looksLikeLegacyPanelHost } = await import(new URL('../src/spv/panel-instance.js', import.meta.url))
  const legacy = ['node', '/home/u/.local/bin/cli.js', 'panel', '--foreground', '--port', '3080']
  check('the pre-#58 cli.js panel host is still recognised', looksLikeLegacyPanelHost(legacy) === true)
  check('a bare panel --foreground is still recognised', looksLikeLegacyPanelHost(['panel', '--foreground']) === true)
  const oldProfile = [
    'node', '/usr/local/bin/dsh', '--profile', 'wheelchair-agent',
    '--patch', '/home/u/.dsh/.agent-presets/spv/panel.patch.yml', '--no-open',
  ]
  check('the old wheelchair-agent profile instance is legacy', looksLikeLegacyPanelHost(oldProfile) === true)
  const current = [
    'node', '/usr/local/bin/dsh', '--profile', 'wca',
    '--patch', '/home/u/.wheelchair-agent/deployments/panel.yml', '--no-open',
  ]
  check('the current wca instance is not reported as legacy', looksLikeLegacyPanelHost(current) === false)
  const currentEquals = [
    'node', '/usr/local/bin/dsh', '--profile=wca',
    '--patch', '/home/u/.wheelchair-agent/deployments/panel.yml', '--no-open',
  ]
  check('the --profile=wca form is not reported as legacy', looksLikeLegacyPanelHost(currentEquals) === false)
  check(
    'a foreign port owner is never reported',
    looksLikeLegacyPanelHost(['node', '/x/panel-server.js', '--port', '3080']) === false,
  )
  check('an empty argv is never reported', looksLikeLegacyPanelHost([]) === false)
}

async function testProfile() {
  const box = makeBox()
  try {
    install(box)
    const profile = join(box.dsh, 'profiles', 'wca')
    const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
    const bundles = manifest?.dsh?.profile?.bundles ?? []
    check('the wca profile exists', existsSync(profile))
    check('the legacy superagent profile was moved, not copied', !existsSync(join(box.dsh, 'profiles', 'superagent')))
    check('the browser profile bundles dsh-web-app', bundles.includes('@deepseek-ai/dsh-web-app'), bundles.join(','))
    check('the browser profile bundles dsh-superagent', bundles.includes('dsh-superagent'), bundles.join(','))
    check('the terminal profile exists', existsSync(join(box.dsh, 'profiles', 'wca-spv-tui')))
    check(
      'the terminal profile links the installed dsh-tui package',
      existsSync(join(box.dsh, 'profiles', 'wca-spv-tui', 'node_modules', '@deepseek-harness-tui')),
    )
    const patch = readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')
    check('the browser patch mounts dsh-superagent', /id:\s*dsh-superagent\s*$/m.test(patch), patch)
    check('the browser patch mounts wheelchair-webui', /name:\s*['"]wheelchair-agent-webui['"]/.test(patch), patch)
    const overlay = join(box.data, 'deployments', 'panel.yml')
    check('the panel overlay is installed under the data root', existsSync(overlay))
    check('the panel overlay is not the preset template', overlay !== join(box.dsh, '.agent-presets', 'spv', 'panel.patch.yml'))
    const overlayText = readFileSync(overlay, 'utf8')
    for (const id of ['dsh-superagent', 'dsh-superagent-worker-preset', 'dsh-superagent-router-preset', 'wheelchair-spv']) {
      check(`the panel overlay disables ${id}`, new RegExp(`- id: ${id}\\n(?:.*\\n)*?\\s+disabled: true`).test(overlayText), overlayText)
    }
    const registry = JSON.parse(readFileSync(join(box.data, 'deployments.json'), 'utf8'))
    check('the deployment registry records the wca profile', registry.deployments.every(entry => entry.profile === 'wca'), JSON.stringify(registry))
    return box
  } catch (error) {
    no('profile setup', error.stack ?? error.message)
    return box
  }
}

async function testRunningPanel(box) {
  const before = cli(box, ['deployment', 'list'])
  const started = await startForeground(box)
  try {
    const tokenUrl = started.token
    const first = await fetchWithCookie(tokenUrl)
    const cookie = cookieOf(first)
    check('the token URL redirects into the harness', first.status === 303 || first.status === 302, String(first.status))
    const page = await fetchWithCookie(`http://127.0.0.1:${PORT}/`, cookie)
    const html = await page.text()
    check('the harness page answers 200', page.status === 200, `${page.status} ${html.slice(0, 120)}`)
    check('the page is the dsh web app mount point', html.includes('id="root"') || html.includes('__DSH_BOOT__'), html.slice(0, 300))
    check('the page loads our client bundle', html.includes('wheelchair-agent-webui'), html.slice(0, 500))

    const state = await fetchWithCookie(`http://127.0.0.1:${PORT}/orchestrator/api/state`, cookie)
    const stateText = await state.text()
    check(
      'the panel serves no orchestrator state route',
      state.status === 404 || state.status === 503,
      `${state.status} ${stateText.slice(0, 200)}`,
    )

    for (const path of ['/wheelchair-projects', '/wheelchair-inbox/items', '/wheelchair-settings']) {
      const response = await fetchWithCookie(`http://127.0.0.1:${PORT}${path}`, cookie)
      check(`the retired UI route ${path} is gone`, response.status === 404, String(response.status))
    }
    const rustPanel = await fetchWithCookie(`http://127.0.0.1:${PORT}/wheelchair-rust-panel`, cookie)
    const rustPayload = await rustPanel.json().catch(() => null)
    check(
      'the dsh side exposes the Rust panel URL route (503 until the token exists)',
      rustPanel.status === 503 && typeof rustPayload?.error === 'string',
      `${rustPanel.status} ${JSON.stringify(rustPayload)}`,
    )

    const status = cli(box, ['panel', 'status', '--port', String(PORT)])
    check('panel status exits 0 while running', status.status === 0, status.stderr)
    check('panel status names the port and pid', new RegExp(`panel: port ${PORT} running \\d+`).test(status.stdout), status.stdout)
    check('panel status prints the tokenised url', new RegExp(`^url: https?://127\\.0\\.0\\.1:${PORT}/\\?token=`, 'm').test(status.stdout), status.stdout)
    check('panel status proves GET / answers 200', /check: http 200/.test(status.stdout), status.stdout)
    check('panel status names the shared profile', /^profile: wca$/m.test(status.stdout), status.stdout)
    check('panel status reports no drift', /^drift:\s+none$/m.test(status.stdout), status.stdout)
    check('panel status says there is no orchestrator', /no orchestrator:/.test(status.stdout), status.stdout)
    check('the running panel did not change the deployment registry', cli(box, ['deployment', 'list']).stdout === before.stdout)

    const stop = cli(box, ['panel', 'stop', '--port', String(PORT)])
    check('panel stop exits 0', stop.status === 0, stop.stderr)
    const { child } = started
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve()
      const timer = setTimeout(resolve, 15_000) // intentional delay: upper bound for the child exit event
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    const closed = await waitFor(
      async () => {
        try {
          await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(500) })
          return false
        } catch {
          return true
        }
      },
      value => value === true,
    )
    check('panel stop closes the port', closed === true)
    const after = cli(box, ['panel', 'status', '--port', String(PORT)])
    check('stopped status exits 0', after.status === 0, after.stderr)
    check('stopped status says stopped', new RegExp(`panel: port ${PORT} stopped`).test(after.stdout), after.stdout)
    check('stopped status prints no url line', !/^url:/m.test(after.stdout), after.stdout)
  } finally {
    if (started.child.exitCode === null) started.child.kill('SIGTERM')
    await reapRunMarked()
  }
}

function installCheck(box) {
  return spawnSync('bash', [join(ROOT, 'install.sh'), '--check', '--project', 'tools/wheelchair-agent'], {
    cwd: ROOT,
    env: envFor(box),
    encoding: 'utf8',
    timeout: 120_000,
  })
}

async function testCheck(box) {
  const checkRun = installCheck(box)
  check('install.sh --check exits 0 after installing the panel', checkRun.status === 0, checkRun.stdout + checkRun.stderr)
  const overlay = join(box.data, 'deployments', 'panel.yml')
  writeFileSync(overlay, `${readFileSync(overlay, 'utf8')}\n# comment-only edit\n`)
  const commentOnly = installCheck(box)
  check('a comment-only overlay edit is not stale', commentOnly.status === 0, commentOnly.stdout + commentOnly.stderr)
  writeFileSync(
    overlay,
    readFileSync(overlay, 'utf8').replace(/\n\s+disabled: true\n/, '\n'),
  )
  const stale = installCheck(box)
  check('a panel overlay without a disabled row fails --check', stale.status === 2, stale.stdout)
  check('the overlay failure names the missing disabled row', /panel overlay .* does not disable/.test(stale.stdout), stale.stdout)
  check('the overlay failure prints a copy-paste fix', /profiles sync/.test(stale.stdout) || /bash install\.sh/.test(stale.stdout), stale.stdout)
  cli(box, ['profiles', 'sync', '--port', '3082'])
  check('profiles sync repairs the overlay', installCheck(box).status === 0)
}


async function testRustPanelUi(box) {
  const session = `wca-panel-ui-test-${process.pid}`
  const port = String(RUST_PORT)
  const extra = { SPV_PANEL_UI_SESSION: session, WCA_TEST_ALLOW_REAL_SERVICE: '1' }
  const token = join(box.data, 'panel-token')
  try {
    const start = cli(box, ['panel', 'ui', 'start', '--port', port], extra)
    check('panel ui start exits 0', start.status === 0, start.stderr)
    check('panel ui start names the port', new RegExp(`panel ui: started on http://127\\.0\\.0\\.1:${port}/`).test(start.stdout), start.stdout)
    const tokenReady = await waitFor(
      async () => existsSync(token) && (statSync(token).mode & 0o777) === 0o600,
      value => value === true,
      5_000,
    )
    check('panel ui writes a 0600 token', tokenReady === true, String(existsSync(token)))
    const status = cli(box, ['panel', 'ui', 'status', '--port', port], extra)
    check('panel ui status exits 0', status.status === 0, status.stderr)
    check('panel ui status names the pid and token', /panel ui: pid \d+ \(tmux /.test(status.stdout) && /panel ui: token readable \(0600\)/.test(status.stdout), status.stdout)
    check('panel ui status checks the unauthenticated 401', /panel ui: check http 401/.test(status.stdout), status.stdout)
    const stop = cli(box, ['panel', 'ui', 'stop'], extra)
    check('panel ui stop exits 0', stop.status === 0, stop.stderr)
    const after = cli(box, ['panel', 'ui', 'status', '--port', port], extra)
    check('panel ui stopped status says not running', /panel ui: not running/.test(after.stdout), after.stdout)
  } finally {
    try { execFileSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' }) } catch { /* already gone */ }
    await reapRunMarked()
    try { rmSync(token, { force: true }) } catch { /* ignore */ }
  }
}

async function main() {
  await testLegacyDetection()
  const box = await testProfile()
  try {
    if (FAIL === 0) {
      await testRunningPanel(box)
      await testRustPanelUi(box)
      await testCheck(box)
    }
  } finally {
    rmSync(box.base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${PASS} passed, ${FAIL} failed\n`)
  process.exit(FAIL === 0 ? 0 : 1)
}

main().catch(error => {
  if (error instanceof SkipTest) {
    process.stdout.write(`skip test-panel: ${error.message}\n`)
    process.exit(0)
  }
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exit(1)
})
