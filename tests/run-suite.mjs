#!/usr/bin/env node
/**
 * tests/run-suite.mjs — the `npm test` driver.
 *
 * The old `&&` chain could only tell us that a test failed; it could not tell us that a test leaked a
 * process or a temp directory, because a leak usually exits 0. This driver keeps the same order and
 * adds two checks:
 *
 *   1. after every test it compares the repo-prefixed entries in the run's private temp root (a
 *      `mkdtemp` under `os.tmpdir()`) with the snapshot taken before the run, and reports the
 *      directory's absolute creation time together with the test window that contains it (or says
 *      that it fell between windows);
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
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TMP = tmpdir()
// Every test inherits its own TMPDIR, so its sandboxes cannot collide with an operator checkout or a
// concurrent run that happens to use a repo-prefixed name under the system temp directory.
let RUN_TMP = null
const PREFIX = /^(?:wheelchair-|wca-)/
const LOCK_PREFIX = 'wheelchair-agent-test-suite-'
const LOCK_SUFFIX = '.json'

export const COMMANDS = [
  ['node', ['tests/test-spv-projects.mjs']],
  ['node', ['tests/test-preset.mjs']],
  ['node', ['tests/test-sys-prompt.mjs']],
  ['node', ['tests/test-settings.mjs']],
  ['node', ['tests/test-guards.mjs']],
  ['node', ['tests/test-doctor.mjs']],
  ['node', ['tests/test-doctor-cli.mjs']],
  ['node', ['tests/test-install-stamp.mjs']],
  ['node', ['tests/test-refusal-notice.mjs']],
  ['node', ['tests/test-hooks.mjs']],
  ['node', ['tests/test-cron.mjs']],
  ['node', ['tests/test-injector.mjs']],
  ['node', ['tests/test-inbox.mjs']],
  ['node', ['tests/test-inbox-ownership.mjs']],
  ['node', ['tests/test-spv-identity.mjs']],
  ['node', ['tests/test-registry-lock.mjs']],
  ['node', ['tests/test-deployment-identity.mjs']],
  ['node', ['tests/test-inbox-failures.mjs']],
  ['node', ['tests/test-inbox-end-notices.mjs']],
  ['node', ['tests/test-silent.mjs']],
  ['node', ['tests/test-idle.mjs']],
  ['node', ['tests/test-work.mjs']],
  ['node', ['tests/test-home.mjs']],
  ['node', ['tests/test-clone-guard.mjs']],
  ['bash', ['tests/test-layout.sh']],
  ['sh', ['tests/test-prepare.sh']],
  ['node', ['tests/test-prepare-worktree.mjs']],
  ['sh', ['tests/test-install.sh']],
  ['node', ['tests/test-on-demand-start.mjs']],
  ['node', ['tests/test-check-service.mjs']],
  ['node', ['tests/test-deployment-policy.mjs']],
  ['node', ['tests/test-deployment-prompts.mjs']],
  ['node', ['tests/test-deployment-github.mjs']],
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
  ['node', ['tests/test-message-worker.mjs']],
  ['node', ['tests/test-tool-output.mjs']],
  ['node', ['tests/test-ticket-status.mjs']],
  ['node', ['tests/test-box.mjs']],
  ['node', ['tests/test-liveness.mjs']],
  ['node', ['tests/test-preflight.mjs']],
  ['node', ['tests/test-retry.mjs']],
  ['node', ['tests/test-held.mjs']],
  ['node', ['tests/test-service-watch.mjs']],
  ['node', ['tests/test-llm-retry-always.mjs']],
  ['node', ['tests/test-hygiene.mjs']],
]

function commandText([command, args]) {
  return [command, ...args].join(' ')
}

function tempEntries() {
  const names = new Set()
  for (const name of readdirSync(RUN_TMP)) {
    if (PREFIX.test(name) && !(name.startsWith(LOCK_PREFIX) && name.endsWith(LOCK_SUFFIX))) names.add(name)
  }
  return names
}

function tempBirth(name) {
  try {
    const info = statSync(join(RUN_TMP, name))
    return info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs
  } catch {
    return null
  }
}

function clock(ms) {
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(11, 19)}Z` : 'unknown'
}

function describeLeak(name, windows, current) {
  const birth = tempBirth(name)
  if (birth === null) return `${name} (its creation time could not be read)`
  const owner = windows.find(window => birth >= window.startedAt && birth <= window.endedAt) ?? null
  if (owner !== null) {
    return `${name} (created ${clock(birth)}, inside the window of ${owner.text} (${clock(owner.startedAt)}-${clock(owner.endedAt)}))`
  }
  const previous = [...windows].reverse().find(window => window.endedAt <= birth)
  const next = windows.find(window => window.startedAt >= birth)
  const before = previous === undefined ? 'the start of the suite' : `${previous.text} (ended ${clock(previous.endedAt)})`
  const after = next === undefined ? 'this scan' : `${next.text} (started ${clock(next.startedAt)})`
  return `${name} (created ${clock(birth)}, between the windows of ${before} and ${after}; not attributable to ${current.text})`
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

  // Created only for a real run: tests/test-hygiene.mjs imports COMMANDS, and an import must not
  // create a temp root that the guard would then discover as a leftover of its own run.
  RUN_TMP = mkdtempSync(join(TMP, 'wheelchair-agent-test-run-'))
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
    WCA_TEST_SYSTEM_TMP: TMP,
    TMPDIR: RUN_TMP,
    TMP: RUN_TMP,
    TEMP: RUN_TMP,
  }
  let failure = 0
  let guardRan = false
  const windows = []
  try {
    for (const entry of commands) {
      const text = commandText(entry)
      process.stdout.write(`\n$ ${text}\n`)
      const testStartedAt = Date.now()
      const result = spawnSync(entry[0], entry[1], {
        cwd: ROOT,
        env: { ...env, WCA_TEST_FILE: text },
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      const window = { text, startedAt: testStartedAt, endedAt: Date.now() }
      windows.push(window)
      if (entry === guard) guardRan = true
      if (result.status !== 0) {
        failure = result.status ?? 1
        process.stderr.write(`\ntest suite: ${text} failed with status ${failure}\n`)
        break
      }
      // The suite owns a private RUN_TMP, so another suite cannot contribute entries here; compare even
      // while one is running, otherwise a leak would be silently skipped for the whole run.
      const leaked = [...tempEntries()].filter(name => !baseline.has(name))
      if (leaked.length > 0) {
        const details = leaked.map(name => describeLeak(name, windows, window))
        const ownedByCurrent = leaked.every(name => {
          const birth = tempBirth(name)
          return birth !== null && birth >= window.startedAt && birth <= window.endedAt
        })
        const heading = ownedByCurrent
          ? `${text} left temp entr${leaked.length === 1 ? 'y' : 'ies'} behind`
          : `${text} scan found new temp entr${leaked.length === 1 ? 'y' : 'ies'} its window does not explain`
        failure = 1
        process.stderr.write(`\nFAIL test hygiene: ${heading}: ${details.join(', ')}\n`)
        break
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
      process.stdout.write(`\nnote: ${concurrent.length} other test suite(s) are running with their own temp root\n`)
    }
  } finally {
    rmSync(lock, { force: true })
    rmSync(RUN_TMP, { recursive: true, force: true })
  }
  return failure
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`run-suite: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  }
}
