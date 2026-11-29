/**
 * `service detach` 的测试：把一份部署的实例移出当前会话的进程树，并记住这个选择。
 *
 * 覆盖的不变量（全部不需要真实服务：真实 `systemd-run`/`tmux`/端口一次都不碰）：
 *   - 单元名、tmux socket 名、探针 argv 只由项目名决定，`systemd-run --user --unit=…` 是唯一入口；
 *   - 启动 argv 是直接二进制（python3 + 管理器），带 `RemainAfterExit=yes`/`KillMode=none`，
 *     显式导出管理器需要的环境，并给自己开一个 `--tmux-socket`——共享的 tmux server 会把 pane
 *     留在它自己的旧 cgroup 里，那样单元包装就白做了；
 *   - `startInstance(entry, { run })` 是唯一的注入点：runner 记录 argv，测试不 spawn 任何东西；
 *     探针失败时降级回旧启动并带一句 note，启动失败时返回非零状态而不是抛异常；
 *   - 选择记在 `<数据根>/detach.json`：没记录时 `service start` 逐字节保持旧行为，有记录时走单元；
 *     `--off` 忘掉记录，`--dry-run` 只打印计划，坏文件当作「从没 detach 过」；
 *   - 非 `--dry-run` 的 detach 先停实例再起（活进程的 cgroup 只能靠重启换），已经在本单元里时是
 *     no-op（幂等）；探针不可用时失败并给出下一步，不留下半个记录。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  canDetach,
  DETACH_RECORD,
  detachArgv,
  detachRecord,
  detachTmuxSocket,
  detachUnit,
  startInstance,
  unitIsActive,
} from '../src/spv/deployment-detach.js'

const CLI = fileURLToPath(new URL('../bin/wheelchair-agent.mjs', import.meta.url))
const SANDBOXES = []
let passed = 0

function pass(name) {
  passed += 1
  process.stdout.write(`  ok ${name}\n`)
}

async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), 'wca-detach-'))
  SANDBOXES.push(dir)
  return dir
}

function entryFor(project = 'tools/alpha') {
  return {
    project,
    profile: 'wca-alpha',
    stateDir: '/state/alpha',
    queueDir: '/state/alpha/spv',
    port: 3211,
    installedSha: null,
    repository: null,
  }
}

/** A recorder shaped like `spawnSync`, so `startInstance` never spawns. */
function recorder(answer = () => ({ status: 0 })) {
  const calls = []
  const run = (argv, options = {}) => {
    calls.push({ argv, options })
    return answer(argv, options)
  }
  run.calls = calls
  return run
}

async function testNamesAndArgs() {
  const home = await sandbox()
  await mkdir(join(home, 'deployments'), { recursive: true })
  await writeFile(join(home, 'deployments', 'alpha.yml'), 'webserver:\n  port: 3211\n')
  await writeFile(join(home, 'deployments', 'beta-thing.yml'), 'webserver:\n  port: 3212\n')
  const entry = entryFor()
  assert.equal(detachUnit(entry), 'wca-detach-alpha')
  assert.equal(detachTmuxSocket(entry), 'wca-alpha')
  assert.equal(detachUnit(entryFor('research/Beta Thing')), 'wca-detach-beta-thing')
  assert.deepEqual(detachArgv.probe(), ['systemd-run', '--user', '--collect', '--quiet', '--pipe', '--', '/bin/true'])
  assert.deepEqual(detachArgv.active(entry), ['systemctl', '--user', 'is-active', '--quiet', 'wca-detach-alpha'])
  assert.deepEqual(detachArgv.stop(entry), ['systemctl', '--user', 'stop', 'wca-detach-alpha'])

  const launch = detachArgv.launch(entry, {
    env: { PATH: '/bin:/usr/bin', HOME: '/home/op', WHEELCHAIR_AGENT_HOME: home },
    python: 'python3',
  })
  assert.equal(launch[0], 'systemd-run')
  assert.ok(launch.includes('--user'))
  assert.ok(launch.includes('--unit=wca-detach-alpha'))
  assert.ok(launch.includes('--collect'))
  assert.ok(launch.includes('--pipe'))
  assert.ok(launch.includes('--property=RemainAfterExit=yes'), 'the unit must survive the manager exiting')
  assert.ok(launch.includes('--property=KillMode=none'), 'stopping the unit must not signal the tmux server')
  assert.ok(launch.includes('--setenv=PATH=/bin:/usr/bin'), 'a unit does not inherit the calling shell')
  assert.ok(launch.includes('--setenv=HOME=/home/op'))
  const separator = launch.indexOf('--')
  assert.ok(separator > 0, 'everything after -- is the launched command')
  assert.equal(launch[separator + 1], 'python3')
  assert.match(launch[separator + 2], /commands\/superagent-service\.py$/)
  assert.equal(launch[separator + 3], 'start')
  assert.ok(launch.includes('--tmux-socket'), 'the instance needs its own tmux server inside the unit')
  assert.equal(launch[launch.indexOf('--tmux-socket') + 1], 'wca-alpha')
  assert.ok(launch.includes('--port'))
  assert.equal(launch[launch.indexOf('--port') + 1], '3211')
  pass('detach argv: unit name, probe, socket and the explicit unit environment')
}

async function testAttachedArgsStayTheOldShape() {
  const home = await sandbox()
  await mkdir(join(home, 'deployments'), { recursive: true })
  await writeFile(join(home, 'deployments', 'alpha.yml'), 'webserver:\n  port: 3211\n')
  const entry = entryFor()
  const attached = detachArgv.attached(entry, { env: { PATH: '/bin', WHEELCHAIR_AGENT_HOME: home }, python: 'python3' })
  assert.equal(attached[0], 'python3')
  assert.match(attached[1], /commands\/superagent-service\.py$/)
  assert.equal(attached[2], 'start')
  assert.equal(attached.includes('--tmux-socket'), false, 'the attached launch keeps the shared tmux server')
  assert.equal(attached.includes('systemd-run'), false)
  pass('the attached launch is unchanged (no unit, no private socket)')
}

async function testRecordRoundTrip() {
  const dir = await sandbox()
  const env = { WHEELCHAIR_AGENT_HOME: dir }
  const entry = entryFor()
  assert.equal(detachRecord.entry(entry, { env }), null, 'nothing is detached before the operator asks')
  assert.deepEqual(detachRecord.read({ env }), { version: 1, instances: {} })
  const recorded = detachRecord.remember(entry, { env, at: '2026-11-29T00:00:00.000Z' })
  assert.equal(recorded.unit, 'wca-detach-alpha')
  assert.equal(recorded.socket, 'wca-alpha')
  assert.equal(detachRecord.entry(entry, { env }).since, '2026-11-29T00:00:00.000Z')
  assert.equal(detachRecord.path({ env }), join(dir, DETACH_RECORD))
  const text = await readFile(detachRecord.path({ env }), 'utf8')
  assert.match(text, /"wca-detach-alpha"/)

  assert.equal(detachRecord.forget(entry, { env }), true)
  assert.equal(detachRecord.entry(entry, { env }), null)
  assert.equal(detachRecord.forget(entry, { env }), false, 'forgetting twice is a no-op, not an error')

  await writeFile(detachRecord.path({ env }), '{ not json')
  assert.deepEqual(detachRecord.read({ env }), { version: 1, instances: {} }, 'a corrupted record is "never detached"')
  pass('the record round-trips, forgets twice safely and ignores a corrupted file')
}

async function testStartInstanceInjection() {
  const home = await sandbox()
  await mkdir(join(home, 'deployments'), { recursive: true })
  await writeFile(join(home, 'deployments', 'alpha.yml'), 'webserver:\n  port: 3211\n')
  const entry = entryFor()
  const env = { PATH: '/bin', WHEELCHAIR_AGENT_HOME: home }

  const attached = recorder()
  const notDetached = startInstance(entry, { run: attached, env })
  assert.equal(notDetached.mode, 'tmux')
  assert.equal(notDetached.status, null)
  assert.equal(attached.calls.length, 0, 'an attached start does not probe or spawn a unit')

  const probeFails = recorder(() => ({ status: 1 }))
  const degraded = startInstance(entry, { run: probeFails, env, detached: true })
  assert.equal(degraded.mode, 'tmux')
  assert.match(degraded.note, /systemd-run --user is not usable/)
  assert.equal(probeFails.calls.length, 1, 'exactly the probe ran; the launch did not')
  assert.equal(probeFails.calls[0].argv[0], 'systemd-run')

  const unitRuns = recorder(() => ({ status: 0 }))
  const unit = startInstance(entry, { run: unitRuns, env, detached: true })
  assert.equal(unit.mode, 'unit')
  assert.equal(unit.status, 0)
  assert.equal(unitRuns.calls.length, 3, 'probe, stop the old unit, then launch')
  assert.equal(unitRuns.calls[0].argv[0], 'systemd-run')
  assert.deepEqual(unitRuns.calls[1].argv, detachArgv.stop(entry))
  assert.equal(unitRuns.calls[2].argv[0], 'systemd-run')
  assert.ok(unitRuns.calls[2].argv.includes('--unit=wca-detach-alpha'))
  assert.equal(unitRuns.calls[2].options.timeout > 0, true, 'a unit launch is bounded')

  const noUnit = recorder()
  startInstance(entry, { run: noUnit, env, detached: true, probe: false })
  assert.equal(noUnit.calls.length, 2, 'a caller that already probed does not pay for the probe again')

  const launchFails = recorder((argv, options) => (options.stdio === 'ignore' ? { status: 0 } : { status: 1 }))
  const failed = startInstance(entry, { run: launchFails, env, detached: true })
  assert.equal(failed.mode, 'unit')
  assert.equal(failed.status, 1, 'a failed unit launch is a status, not a throw')

  assert.equal(canDetach(recorder(() => ({ status: 0 }))), true)
  assert.equal(canDetach(recorder(() => ({ status: 2 }))), false, 'only exit 0 means "units work here"')
  assert.equal(unitIsActive(entry, recorder(() => ({ status: 0 }))), true)
  assert.equal(unitIsActive(entry, recorder(() => ({ status: 3 }))), false)
  pass('startInstance degrades, probes once and never spawns in tests')
}

/** A fake PATH: records every argv, so the CLI test can assert what was really asked for. */
async function fakeBin(dir, { systemdRunExit = 0, systemctlExit = 1 } = {}) {
  const bin = join(dir, 'bin')
  const calls = join(dir, 'calls.jsonl')
  await mkdir(bin, { recursive: true })
  const script = name => `#!/bin/sh
printf '%s\\n' "${name} $*" >> "${calls}"
exit 0
`
  const systemdRun = `#!/bin/sh
printf '%s\\n' "systemd-run $*" >> "${calls}"
case " $* " in
  *" -- /bin/true "*) exit ${systemdRunExit} ;;
esac
exit ${systemdRunExit}
`
  const systemctl = `#!/bin/sh
printf '%s\\n' "systemctl $*" >> "${calls}"
exit ${systemctlExit}
`
  const python = `#!/bin/sh
printf '%s\\n' "python3 $*" >> "${calls}"
case " $* " in
  *" stop "*) printf 'OK: stopped\\n' ;;
  *" start "*) printf 'OK: running\\n' ;;
  *) printf 'OK: status\\n' ;;
esac
exit 0
`
  for (const [name, body] of [['systemd-run', systemdRun], ['systemctl', systemctl], ['python3', python], ['ssh', script('ssh')]]) {
    await writeFile(join(bin, name), body)
    await chmod(join(bin, name), 0o755)
  }
  return { bin, calls }
}

async function cliFixture({ systemdRunExit = 0, systemctlExit = 1 } = {}) {
  const dir = await sandbox()
  const home = join(dir, 'home')
  const projects = join(dir, 'projects')
  const stateDir = join(projects, 'tools', 'alpha', '.state', 'superagent')
  await mkdir(join(home, 'deployments'), { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(home, 'deployments', 'alpha.yml'), 'webserver:\n  port: 3211\n')
  await writeFile(
    join(home, 'deployments.json'),
    `${JSON.stringify(
      {
        version: 1,
        deployments: [
          {
            project: 'tools/alpha',
            profile: 'wca-alpha',
            stateDir,
            queueDir: join(stateDir, 'spv'),
            port: 3211,
            installedSha: null,
            repository: null,
          },
        ],
      },
      null,
      2,
    )}\n`,
  )
  const { bin, calls } = await fakeBin(dir, { systemdRunExit, systemctlExit })
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    WHEELCHAIR_AGENT_HOME: home,
    DSH_HOME: join(dir, 'dsh'),
    SPV_PROJECTS_ROOT: projects,
  }
  const run = args =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: join(projects, 'tools', 'alpha'), env, encoding: 'utf8' })
  const recorded = async () => {
    try {
      return (await readFile(calls, 'utf8')).split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  return { dir, home, stateDir, run, recorded }
}

async function testCliDetach() {
  const box = await cliFixture()
  const first = box.run(['service', 'detach', '--all'])
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /OK: tools\/alpha is detached \(unit wca-detach-alpha, tmux socket wca-alpha\)/)
  const record = JSON.parse(await readFile(join(box.home, DETACH_RECORD), 'utf8'))
  assert.equal(record.instances.alpha.unit, 'wca-detach-alpha')
  assert.equal(record.instances.alpha.socket, 'wca-alpha')
  const calls = await box.recorded()
  const stop = calls.find(line => line.startsWith('python3 '))
  assert.ok(stop !== undefined && stop.includes(' stop '), `the instance is stopped first:\n${calls.join('\n')}`)
  const launch = calls.find(line => line.startsWith('systemd-run ') && line.includes('--unit=wca-detach-alpha'))
  assert.ok(launch !== undefined, `the restart goes through the unit:\n${calls.join('\n')}`)
  assert.ok(launch.includes('--tmux-socket wca-alpha'))
  assert.ok(calls.some(line => line.startsWith('systemctl --user stop wca-detach-alpha')), 'the old unit is stopped first')

  // Idempotence: the unit is active now, so a second detach neither stops nor starts anything.
  const again = await cliFixture({ systemctlExit: 0 })
  await writeFile(
    join(again.home, DETACH_RECORD),
    `${JSON.stringify({ version: 1, instances: { alpha: { project: 'tools/alpha', unit: 'wca-detach-alpha', socket: 'wca-alpha' } } })}\n`,
  )
  const second = again.run(['service', 'detach', '--all'])
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /OK: tools\/alpha already runs detached/)
  const callsAgain = await again.recorded()
  assert.deepEqual(callsAgain, ['systemctl --user is-active --quiet wca-detach-alpha'],
    'an already detached instance is only checked, never restarted')
  pass('service detach --all migrates once, then is a no-op')
}

async function testCliDegradesAndPlans() {
  const broken = await cliFixture({ systemdRunExit: 1 })
  const failed = broken.run(['service', 'detach', '--all'])
  assert.equal(failed.status, 1)
  assert.match(failed.stdout, /FAIL: cannot detach tools\/alpha/)
  assert.match(failed.stdout, /fix:/)
  const calls = await broken.recorded()
  assert.equal(calls.some(line => line.includes(' stop ')), false, 'an unusable host is not told to stop the instance')
  assert.equal(
    await readFile(join(broken.home, DETACH_RECORD), 'utf8').catch(() => ''),
    '',
    'a failed detach leaves no record behind',
  )

  const plan = await cliFixture()
  const dry = plan.run(['service', 'detach', '--all', '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /detach: tools\/alpha: service stop, then systemd-run --user --unit=wca-detach-alpha/)
  assert.deepEqual(await plan.recorded(), [], 'a dry run changes nothing')
  assert.equal(await readFile(join(plan.home, DETACH_RECORD), 'utf8').catch(() => ''), '')
  pass('an unusable host fails with a fix line, and --dry-run only prints')
}

async function testCliOffAndStartHonorsTheRecord() {
  const box = await cliFixture()
  await writeFile(
    join(box.home, DETACH_RECORD),
    `${JSON.stringify({ version: 1, instances: { alpha: { project: 'tools/alpha', unit: 'wca-detach-alpha', socket: 'wca-alpha' } } })}\n`,
  )
  const started = box.run(['service', 'start'])
  assert.equal(started.status, 0, started.stderr)
  assert.match(started.stdout, /note: tools\/alpha runs under unit wca-detach-alpha/)
  const calls = await box.recorded()
  assert.ok(
    calls.some(line => line.startsWith('systemd-run ') && line.includes('--unit=wca-detach-alpha')),
    `a recorded instance starts under its unit:\n${calls.join('\n')}`,
  )
  assert.ok(!calls.some(line => line.startsWith('python3 ') && line.includes(' start ')), 'it is not started attached')

  // `service restart` keeps the detachment: stop through the manager, then re-arm the unit.
  const restarted = box.run(['service', 'restart'])
  assert.equal(restarted.status, 0, restarted.stderr)
  const restartCalls = (await box.recorded()).slice(calls.length)
  assert.ok(
    restartCalls.some(line => line.startsWith('python3 ') && line.includes(' stop ')),
    `the restart stops the running instance first:\n${restartCalls.join('\n')}`,
  )
  assert.ok(
    restartCalls.some(line => line.startsWith('systemd-run ') && line.includes('--unit=wca-detach-alpha')),
    `the restart comes back under the unit:\n${restartCalls.join('\n')}`,
  )
  assert.ok(
    !restartCalls.some(line => line.startsWith('python3 ') && line.includes(' start ')),
    'the restart never falls back to the attached launch',
  )

  const off = box.run(['service', 'detach', '--all', '--off'])
  assert.equal(off.status, 0, off.stderr)
  assert.match(off.stdout, /OK: tools\/alpha is no longer marked detached \(forgot wca-detach-alpha\)/)
  assert.equal(detachRecord.entry({ project: 'tools/alpha' }, { env: { WHEELCHAIR_AGENT_HOME: box.home } }), null)

  const attached = box.run(['service', 'start'])
  assert.equal(attached.status, 0, attached.stderr)
  const after = await box.recorded()
  assert.ok(
    after.some(line => line.startsWith('python3 ') && line.includes(' start ')),
    'without a record the old attached launch is used again',
  )
  pass('service start honors the record, and --off restores the attached launch')
}

try {
  await testNamesAndArgs()
  await testAttachedArgsStayTheOldShape()
  await testRecordRoundTrip()
  await testStartInstanceInjection()
  await testCliDetach()
  await testCliDegradesAndPlans()
  await testCliOffAndStartHonorsTheRecord()
  process.stdout.write(`ok (${passed} passed)\n`)
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  for (const dir of SANDBOXES) await rm(dir, { recursive: true, force: true })
}
