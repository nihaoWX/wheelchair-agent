#!/usr/bin/env node
/**
 * tests/run-suite.mjs — the `npm test` driver.
 *
 * The old `&&` chain could only tell us that a test failed; it could not tell us that a test leaked a
 * process or a temp directory, because a leak usually exits 0. This driver keeps the same order and
 * adds two checks:
 *
 *   1. after every test it compares the repo-prefixed entries in `os.tmpdir()` with the snapshot taken
 *      before the run, and names the test that left a new one behind;
 *   2. it exports `WCA_TEST_RUN_ID` / `WCA_TEST_RUN_STARTED_AT` / `WCA_TEST_FILE`, so the end-of-run
 *      guard (`tests/test-hygiene.mjs`) can find survivors by environment and the real service manager
 *      refuses to start a dsh instance from inside the run.
 *
 * A second concurrent suite is detected through a pid lock in `os.tmpdir()`; the leftover checks then
 * stay out of the way instead of blaming the other run's directories. Usage:
 *
 *   node tests/run-suite.mjs                 # every test, like `npm test`
 *   node tests/run-suite.mjs --only panel    # one test whose command contains "panel"
 *   node tests/run-suite.mjs --list          # print the commands without running them
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TMP = tmpdir()
const PREFIX = /^(?:wheelchair-|wca-)/
const LOCK_PREFIX = 'wheelchair-agent-test-suite-'
const LOCK_SUFFIX = '.json'

const COMMANDS = [
  ['node', ['tests/test-spv-projects.mjs']],
  ['node', ['tests/test-preset.mjs']],
  ['node', ['tests/test-settings.mjs']],
  ['node', ['tests/test-guards.mjs']],
  ['node', ['tests/test-install-stamp.mjs']],
  ['node', ['tests/test-refusal-notice.mjs']],
  ['node', ['tests/test-hooks.mjs']],
  ['node', ['tests/test-cron.mjs']],
  ['node', ['tests/test-injector.mjs']],
  ['node', ['tests/test-inbox.mjs']],
  ['node', ['tests/test-inbox-ownership.mjs']],
  ['node', ['tests/test-inbox-failures.mjs']],
  ['node', ['tests/test-work.mjs']],
  ['node', ['tests/test-home.mjs']],
  ['node', ['tests/test-clone-guard.mjs']],
  ['bash', ['tests/test-layout.sh']],
  ['sh', ['tests/test-prepare.sh']],
  ['node', ['tests/test-prepare-worktree.mjs']],
  ['sh', ['tests/test-install.sh']],
  ['node', ['tests/test-on-demand-start.mjs']],
  ['node', ['tests/test-deployment-policy.mjs']],
  ['node', ['tests/test-deployments.mjs']],
  ['node', ['--test', 'tests/test-worker-binding.mjs']],
  ['node', ['tests/test-deployment-inject.mjs']],
  ['node', ['tests/test-deployment-instance.mjs']],
  ['node', ['tests/test-detach.mjs']],
  ['node', ['tests/test-profiles.mjs']],
  ['node', ['tests/test-panel.mjs']],
  ['node', ['tests/test-webui-client.mjs']],
  ['node', ['tests/test-restart.mjs']],
  ['node', ['tests/test-subspv-queue.mjs']],
  ['node', ['tests/test-subspv-consumer.mjs']],
  ['node', ['tests/test-subspv-host.mjs']],
  ['node', ['tests/test-box.mjs']],
  ['node', ['tests/test-hygiene.mjs']],
]

function commandText([command, args]) {
  return [command, ...args].join(' ')
}

function tempEntries() {
  const names = new Set()
  for (const name of readdirSync(TMP)) {
    if (PREFIX.test(name) && !(name.startsWith(LOCK_PREFIX) && name.endsWith(LOCK_SUFFIX))) names.add(name)
  }
  return names
}

function activeRuns() {
  const runs = []
  for (const name of readdirSync(TMP)) {
    if (!name.startsWith(LOCK_PREFIX) || !name.endsWith(LOCK_SUFFIX)) continue
    try {
      const record = JSON.parse(readFileSync(join(TMP, name), 'utf8'))
      if (!Number.isInteger(record.pid) || record.pid <= 0) continue
      let alive = true
      try {
        process.kill(record.pid, 0)
      } catch (error) {
        alive = error?.code === 'EPERM'
      }
      if (alive) runs.push(record)
    } catch {
      // A half-written lock is stale; the run that wrote it is not making progress either.
    }
  }
  return runs
}

function parseArgs(argv) {
  const options = { only: null, list: false }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--list') options.list = true
    else if (argv[index] === '--only') options.only = argv[++index] ?? null
    else throw new Error(`unknown run-suite option ${JSON.stringify(argv[index])}`)
  }
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  let commands = COMMANDS
  if (options.only !== null) {
    commands = COMMANDS.filter(entry => commandText(entry).includes(options.only))
    if (commands.length === 0) throw new Error(`no test command matches ${JSON.stringify(options.only)}`)
  }
  const guard = COMMANDS[COMMANDS.length - 1]
  if (!commands.includes(guard)) commands = [...commands, guard]
  if (options.list) {
    for (const entry of commands) process.stdout.write(`${commandText(entry)}\n`)
    return 0
  }

  const runId = `${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`
  const startedAt = Date.now()
  const lock = join(TMP, `${LOCK_PREFIX}${runId}${LOCK_SUFFIX}`)
  const otherRuns = () => activeRuns().filter(run => run.runId !== runId)
  writeFileSync(lock, `${JSON.stringify({ runId, pid: process.pid, startedAt })}\n`)

  const baseline = tempEntries()
  const env = {
    ...process.env,
    WCA_TEST_RUN_ID: runId,
    WCA_TEST_RUN_STARTED_AT: String(startedAt),
    WCA_TEST_SUITE_PID: String(process.pid),
  }
  let failure = 0
  let guardRan = false
  try {
    for (const entry of commands) {
      const text = commandText(entry)
      process.stdout.write(`\n$ ${text}\n`)
      const result = spawnSync(entry[0], entry[1], {
        cwd: ROOT,
        env: { ...env, WCA_TEST_FILE: text },
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      if (entry === guard) guardRan = true
      if (result.status !== 0) {
        failure = result.status ?? 1
        process.stderr.write(`\ntest suite: ${text} failed with status ${failure}\n`)
        break
      }
      if (otherRuns().length === 0) {
        const leaked = [...tempEntries()].filter(name => !baseline.has(name))
        if (leaked.length > 0) {
          failure = 1
          process.stderr.write(
            `\nFAIL test hygiene: ${text} left temp entr${leaked.length === 1 ? 'y' : 'ies'} behind: ` +
              `${leaked.join(', ')}\n`,
          )
          break
        }
      }
    }
    if (!guardRan) {
      // A failing test can still have leaked a process; run the guard once even though the chain stopped.
      process.stdout.write(`\n$ ${commandText(guard)}\n`)
      const result = spawnSync(guard[0], guard[1], {
        cwd: ROOT,
        env: { ...env, WCA_TEST_FILE: commandText(guard) },
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      guardRan = true
      if (failure === 0 && result.status !== 0) failure = result.status ?? 1
    }
    const concurrent = otherRuns()
    if (concurrent.length > 0) {
      process.stdout.write(
        `\nnote: ${concurrent.length} other test suite(s) are running; temp-dir attribution is skipped\n`,
      )
    }
  } finally {
    rmSync(lock, { force: true })
  }
  return failure
}

try {
  process.exitCode = main()
} catch (error) {
  process.stderr.write(`run-suite: ${error?.stack ?? error}\n`)
  process.exitCode = 1
}
