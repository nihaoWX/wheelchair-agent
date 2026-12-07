#!/usr/bin/env node
/**
 * tests/test-check-service.mjs — `wheelchair-agent check` must ask about the running deployment, not the
 * legacy bare service.
 *
 * The false positive this guards: `check` used to run `superagent-service.py status` with no deployment
 * arguments. A deployment instance runs with `--profile/--patch`, so the manager's parameterless status
 * cannot see it — it answers `pids: (none)` / exit 1 while the service is demonstrably up.
 *
 * The fix is one shared description of the instance (`deploymentServiceArgs`, the function `serviceArgsFor`
 * wraps for `service status`). This test runs the real CLI against a sandboxed registry and a fake manager
 * that mimics the real one: a status without profile + overlay is "down", with them it reports the pid.
 *
 * Two assertions, both from the operator's acceptance criteria:
 *   - complete deployment args => `check` exits 0 with `OK: service is running`;
 *   - the manager's own "not running" answer => `check` exits 1 and keeps the readable `fix:` line.
 *
 * Nothing here sleeps: every step is synchronous. The sandbox is removed on both paths.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PRESET_FILES } from '../src/spv/check.js'
import { defaultPrepare } from '../src/spv/deployment-policy.js'

const CLI = fileURLToPath(new URL('../bin/wheelchair-agent.mjs', import.meta.url))
const BASE = mkdtempSync(join(tmpdir(), 'wheelchair-agent-check-service-'))

/**
 * A stand-in for `commands/superagent-service.py`.
 *
 * It mirrors the manager's decisive rule: `status` only recognises an instance whose argv carries the
 * instance's `--profile`, `--patch` and `--port`. Without them the real manager falls back to the base
 * service (`patch=None`), finds no process and exits 1 — the reported false positive.
 */
const FAKE_MANAGER = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_MANAGER_ARGV"
profile=''
patch=''
port=''
previous=''
for arg in "$@"; do
  case "$previous" in
    --profile) profile="$arg" ;;
    --patch) patch="$arg" ;;
    --port) port="$arg" ;;
  esac
  previous="$arg"
done
if [ -z "$profile" ] || [ -z "$patch" ] || [ ! -f "$patch" ] || [ -z "$port" ]; then
  echo 'pids:    (none)'
  echo 'runtime: unreachable'
  exit 1
fi
if [ "\${FAKE_SERVICE_STATUS:-up}" = 'down' ]; then
  echo 'FAIL: service is not running (profile: '"$profile"', port: '"$port"')' >&2
  exit 1
fi
echo 'profile: '"$profile"
echo 'pids:    4242'
echo 'runtime: ready'
exit 0
`

/** Every path the sandboxed CLI resolves; nothing outside BASE is read or written. */
const box = {
  data: join(BASE, 'data'),
  dsh: join(BASE, 'dsh'),
  state: join(BASE, 'state'),
  projects: join(BASE, 'projects'),
  bin: join(BASE, 'bin'),
  home: join(BASE, 'home'),
  inbox: join(BASE, 'inbox'),
  preset: join(BASE, 'dsh', '.agent-presets', 'spv'),
  argvLog: join(BASE, 'manager-argv.txt'),
}
const ENTRY = {
  project: 'tools/wheelchair-agent',
  profile: 'wca',
  stateDir: box.state,
  queueDir: join(box.state, 'spv'),
  port: 3999,
  installedSha: null,
  repository: 'nihaoWX/wheelchair-agent',
}
const INSTANCE = join(box.data, 'deployments', 'wheelchair-agent.yml')

function fixture() {
  for (const dir of [box.data, box.dsh, box.state, box.projects, box.bin, box.home, box.inbox]) {
    mkdirSync(dir, { recursive: true })
  }
  // The registry is the only source of truth for the deployment's state dir, port and overlay.
  writeFileSync(
    join(box.data, 'deployments.json'),
    `${JSON.stringify({ version: 1, deployments: [ENTRY] }, null, 2)}\n`,
  )
  mkdirSync(dirname(INSTANCE), { recursive: true })
  writeFileSync(INSTANCE, '# fixture instance overlay (existence is what the manager args need)\n')

  // A preset that passes the other three checks, so the exit code measures the service check alone.
  for (const file of PRESET_FILES) {
    const target = join(box.preset, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file === 'agent.cordis.yml' ? '# fixture preset: no file:// rows\n' : '')
  }
  writeFileSync(join(box.preset, 'prepare.sh'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(box.preset, 'prepare.sh'), 0o755)
  // `checkPanel` reads the newest settings version and compares its prepare value.
  const database = new DatabaseSync(join(box.state, 'orchestrator.sqlite'))
  try {
    database.exec('create table kv (key text primary key, value text not null)')
    database
      .prepare('insert into kv (key, value) values (?, ?)')
      .run(
        'settings-version:1',
        JSON.stringify({ settings: { executor: { prepare: defaultPrepare(ENTRY.project) } } }),
      )
  } finally {
    database.close()
  }
  mkdirSync(join(box.projects, 'tools', 'wheelchair-agent'), { recursive: true })

  writeFileSync(join(box.bin, 'python3'), FAKE_MANAGER)
  chmodSync(join(box.bin, 'python3'), 0o755)
}

const ENV = {
  ...process.env,
  HOME: box.home,
  WHEELCHAIR_AGENT_HOME: box.data,
  DSH_HOME: box.dsh,
  DSH_SUPERAGENT_STATE_DIR: box.state,
  SPV_PROJECTS_ROOT: box.projects,
  SPV_QUEUE_DIR: join(box.state, 'spv'),
  SPV_INBOX_DIR: box.inbox,
  FAKE_MANAGER_ARGV: box.argvLog,
  // The fake manager comes first; everything else the CLI needs (sh) stays reachable.
  PATH: `${box.bin}:${process.env.PATH ?? ''}`,
}

function runCheck(extraEnv = {}) {
  rmSync(box.argvLog, { force: true })
  return spawnSync(process.execPath, [CLI, 'check'], {
    encoding: 'utf8',
    cwd: BASE,
    env: { ...ENV, ...extraEnv },
  })
}

function managerArgv() {
  return readFileSync(box.argvLog, 'utf8').trimEnd().split('\n')
}

function output(result) {
  return `${result.stdout}${result.stderr}`
}

let passed = 0
function pass(message) {
  passed += 1
  process.stdout.write(`PASS ${message}\n`)
}

try {
  fixture()

  // 1. A running deployment instance: the exact argument list `service status` uses, from one source.
  {
    const result = runCheck()
    assert.equal(result.status, 0, `check must exit 0 while the deployment is running:\n${output(result)}`)
    assert.match(result.stdout, /^OK: service is running/m)
    assert.match(result.stdout, /^OK: preset can be loaded/m)
    assert.match(result.stdout, /^OK: panel prepare value/m)
    assert.match(result.stdout, /^OK: prepare can run/m)
    const argv = managerArgv()
    assert.equal(argv[0], join(box.preset, 'commands', 'superagent-service.py'))
    assert.deepEqual(argv.slice(1), [
      'status',
      '--profile', ENTRY.profile,
      '--patch', INSTANCE,
      '--session', 'wca-wheelchair-agent',
      '--state-dir', box.state,
      '--queue-dir', join(box.state, 'spv'),
      '--log', join(box.dsh, '.artifacts', 'wca-wheelchair-agent.log'),
      '--url', `http://127.0.0.1:${ENTRY.port}`,
      '--port', String(ENTRY.port),
    ])
    pass('check reports the deployment instance as running with the shared service args')
  }

  // 2. The service really is down: a failure with the existing readable detail and `fix:` line.
  {
    const result = runCheck({ FAKE_SERVICE_STATUS: 'down' })
    assert.equal(result.status, 1, `check must exit 1 when the service is down:\n${output(result)}`)
    assert.match(result.stdout, /^FAIL: service is running — FAIL: service is not running/m)
    assert.match(result.stdout, /^fix: start it with: wheelchair-agent service start$/m)
    assert.equal(
      (result.stdout.match(/^OK: /gm) ?? []).length,
      3,
      `only the service check may fail:\n${result.stdout}`,
    )
    pass('check still fails when the manager reports the service as down')
  }

  process.stdout.write(`\n${passed} checks passed\n`)
} finally {
  rmSync(BASE, { recursive: true, force: true })
}
