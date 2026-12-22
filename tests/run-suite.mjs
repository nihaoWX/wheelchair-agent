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
 * stay out of the way instead of blaming the other run's directories.
 *
 * Before running anything the driver compares the Rust core artifact with the current Rust sources
 * (`build/artifacts/core-stamp.json`). A different sources or artifact digest, a missing artifact or
 * an unreadable stamp used to show up as five unrelated red suites; it now prints the one command that
 * fixes it and exits without running. A stamp commit that differs from HEAD while the sources match is
 * only a warning: docs-only commits are normal here and must not stop `npm test`.
 *
 * Default behaviour: run every suite, print `suite: ok` / `suite: FAILED` after each, and end with a
 * summary that separates passed, failed and not run. The exit status is non-zero when any suite failed
 * or did not run. `--fail-fast` keeps the old stop-at-first-failure behaviour, and its summary states
 * how many suites were skipped for that reason.
 *
 * Usage:
 *
 *   node tests/run-suite.mjs                          # every test, like `npm test`
 *   node tests/run-suite.mjs --only panel             # one test whose command contains "panel"
 *   node tests/run-suite.mjs --fail-fast              # stop after the first failure
 *   node tests/run-suite.mjs --allow-stale-core       # run even when the core artifact is stale
 *   node tests/run-suite.mjs --list                   # print the commands without running them
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { CORE_ARTIFACT_FILE, CORE_STAMP_FILE, describeCoreResult, inspectCore } from '../src/shared/core-stamp.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
// Every test inherits its own TMPDIR, so its sandboxes cannot collide with an operator checkout or a
// concurrent run that happens to use a repo-prefixed name under the system temp directory.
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
  ['node', ['tests/test-dispatch-ledger.mjs']],
  ['node', ['tests/test-cron.mjs']],
  ['node', ['tests/test-injector.mjs']],
  ['node', ['tests/test-outbox-prune.mjs']],
  ['node', ['tests/test-inbox.mjs']],
  ['node', ['tests/test-inbox-ownership.mjs']],
  ['node', ['tests/test-spv-identity.mjs']],
  ['node', ['tests/test-registry-lock.mjs']],
  ['node', ['tests/test-deployment-identity.mjs']],
  ['node', ['tests/test-inbox-failures.mjs']],
  ['node', ['tests/test-inbox-end-notices.mjs']],
  ['node', ['tests/test-silent.mjs']],
  ['node', ['tests/test-idle.mjs']],
  ['node', ['tests/test-ready.mjs']],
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
  ['node', ['--experimental-transform-types', 'tests/test-message-live-only.mjs']],
  ['node', ['tests/test-tool-output.mjs']],
  ['node', ['tests/test-ticket-status.mjs']],
  ['node', ['tests/test-box.mjs']],
  ['node', ['tests/test-liveness.mjs']],
  ['node', ['tests/test-health-watch.mjs']],
  ['node', ['tests/test-liveness-ledger.mjs']],
  ['node', ['tests/test-preflight.mjs']],
  ['node', ['tests/test-retry.mjs']],
  ['node', ['tests/test-held.mjs']],
  ['node', ['tests/test-service-watch.mjs']],
  ['node', ['tests/test-llm-retry-always.mjs']],
  ['node', ['tests/test-concurrency.mjs']],
  ['node', ['tests/test-run-suite.mjs']],
  ['node', ['tests/test-hygiene.mjs']],
]

function commandText([command, args]) {
  return [command, ...args].join(' ')
}

function tempEntries(root) {
  const names = new Set()
  for (const name of readdirSync(root)) {
    if (PREFIX.test(name) && !(name.startsWith(LOCK_PREFIX) && name.endsWith(LOCK_SUFFIX))) names.add(name)
  }
  return names
}

function tempBirth(root, name) {
  try {
    const info = statSync(join(root, name))
    return info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs
  } catch {
    return null
  }
}

function clock(ms) {
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(11, 19)}Z` : 'unknown'
}

function describeLeak(root, name, windows, current) {
  const birth = tempBirth(root, name)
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

function activeRuns(root) {
  const runs = []
  for (const name of readdirSync(root)) {
    if (!name.startsWith(LOCK_PREFIX) || !name.endsWith(LOCK_SUFFIX)) continue
    try {
      const record = JSON.parse(readFileSync(join(root, name), 'utf8'))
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

export function parseArgs(argv) {
  const options = { only: null, list: false, failFast: false, allowStaleCore: false }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--list') options.list = true
    else if (argv[index] === '--only') options.only = argv[++index] ?? null
    else if (argv[index] === '--fail-fast') options.failFast = true
    else if (argv[index] === '--allow-stale-core') options.allowStaleCore = true
    else throw new Error(`unknown run-suite option ${JSON.stringify(argv[index])}`)
  }
  return options
}

/** The checked-out commit, or null when this is not a git checkout (the stamp's commit is informational). */
export function currentHead(root = ROOT) {
  const result = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.error || result.status !== 0) return null
  const head = String(result.stdout).trim()
  return head === '' ? null : head
}

/**
 * Decide whether the core artifact must be rebuilt before any suite runs.
 *
 * `sources` and the artifact digest are the load-bearing comparison (the same one `install.sh` uses):
 * when either differs, the artifact is missing, or the stamp cannot be read, the run stops with the
 * rebuild command. A stamp commit that differs from HEAD is informational, exactly like
 * `install.sh --check` — a docs-only commit leaves the Rust sources unchanged — so it comes back as a
 * one-line `warning` and the suites still run. A pre-stamp artifact keeps the mtime fallback (a
 * warning, accepted like `install.sh --check`).
 */
export function checkCoreArtifact(options = {}) {
  const root = options.root ?? ROOT
  const artifact = options.artifact ?? join(root, 'build', 'artifacts', CORE_ARTIFACT_FILE)
  const stampFile = options.stampFile ?? join(root, 'build', 'artifacts', CORE_STAMP_FILE)
  let result
  try {
    result = inspectCore({ root, artifact, stampFile })
  } catch (error) {
    return {
      stale: true,
      reason: 'check-failed',
      message: `the Rust core artifact could not be checked (${error?.message ?? error}); run "bash build/build-core.sh"`,
    }
  }
  if (result.stale) return { stale: true, reason: result.reason, message: describeCoreResult(result) }
  if (result.fallback) return { stale: false, reason: result.reason, message: describeCoreResult(result) }
  const head = options.head === undefined ? currentHead(root) : options.head
  const commit = typeof result.stamp?.commit === 'string' ? result.stamp.commit : ''
  if (head !== null && commit !== '' && commit !== 'unknown' && commit !== head) {
    return {
      stale: false,
      warning: true,
      reason: 'commit-mismatch',
      message: `the Rust core artifact was built at ${commit.slice(0, 12)} but HEAD is ${head.slice(0, 12)}; the Rust sources are unchanged, so the artifact is used (run "bash build/build-core.sh" to align the stamp)`,
    }
  }
  return { stale: false, reason: result.reason, message: describeCoreResult(result) }
}

function writeSummary(out, { passed, failures, notRunCount, notRunNames = [], notRunReason = null, failFast = false, exitCode }) {
  out.write('\ntest suite summary\n')
  out.write(`  passed: ${passed}\n`)
  out.write(`  failed: ${failures.length}\n`)
  out.write(`  not run: ${notRunCount}${notRunReason === null ? '' : ` (${notRunReason})`}\n`)
  for (const failure of failures) out.write(`  FAILED: ${failure.text} (status ${failure.status})\n`)
  for (const text of notRunNames) out.write(`  NOT RUN${failFast ? ' (fail-fast)' : ''}: ${text}\n`)
  out.write(`SUITE_EXIT:${exitCode}\n`)
}

/**
 * Run the suite inventory. `deps` exists so `tests/test-run-suite.mjs` can exercise the aggregation,
 * exit status and pre-check without running the real inventory: it injects `commands`, `guard`,
 * `runCommand`, `out`/`err` and `coreCheck`. Everything else (temp root, lock, leak scan) is the real path.
 */
export function runSuite(argv = process.argv.slice(2), deps = {}) {
  const out = deps.out ?? process.stdout
  const err = deps.err ?? process.stderr
  const runCommand = deps.runCommand ?? spawnSync
  const baseEnv = deps.env ?? process.env
  const tempBase = deps.tempBase ?? tmpdir()
  const allCommands = deps.commands ?? COMMANDS
  const guard = deps.guard === undefined ? allCommands[allCommands.length - 1] : deps.guard
  const coreCheck = deps.coreCheck ?? checkCoreArtifact
  const options = parseArgs(argv)

  let commands = allCommands
  if (options.only !== null) {
    commands = allCommands.filter(entry => commandText(entry).includes(options.only))
    if (commands.length === 0) throw new Error(`no test command matches ${JSON.stringify(options.only)}`)
  }
  if (guard !== null && !commands.includes(guard)) commands = [...commands, guard]
  if (options.list) {
    for (const entry of commands) out.write(`${commandText(entry)}\n`)
    return 0
  }

  const core = coreCheck()
  if (core.stale && !options.allowStaleCore) {
    err.write(`run-suite: ${core.message}\n`)
    writeSummary(out, {
      passed: 0,
      failures: [],
      notRunCount: commands.length,
      notRunReason: 'core artifact pre-check failed',
      exitCode: 1,
    })
    return 1
  }
  if (core.stale) err.write(`WARNING: --allow-stale-core: ${core.message}\n`)
  else if (core.warning) err.write(`WARNING: ${core.message}\n`)
  else out.write(`core: ${core.message}\n`)

  // Created only for a real run: tests/test-hygiene.mjs imports COMMANDS, and an import must not
  // create a temp root that the guard would then discover as a leftover of its own run.
  const runId = `${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`
  const startedAt = Date.now()
  // The run root carries the run id, so a directory that survives a crash (or shows up in another
  // suite's scan) names the run that created it, and it is matched by the lock's `runId`. The mkdtemp
  // suffix still keeps two children of the same run from sharing a root.
  const runTmp = mkdtempSync(join(tempBase, `wheelchair-agent-test-run-${runId}-`))
  const lock = join(tempBase, `${LOCK_PREFIX}${runId}${LOCK_SUFFIX}`)
  const otherRuns = () => activeRuns(tempBase).filter(run => run.runId !== runId)
  writeFileSync(lock, `${JSON.stringify({ runId, pid: process.pid, startedAt })}\n`)

  const baseline = tempEntries(runTmp)
  const env = {
    ...baseEnv,
    WCA_TEST_RUN_ID: runId,
    WCA_TEST_RUN_STARTED_AT: String(startedAt),
    WCA_TEST_SUITE_PID: String(process.pid),
    WCA_TEST_SYSTEM_TMP: tempBase,
    TMPDIR: runTmp,
    TMP: runTmp,
    TEMP: runTmp,
  }
  const windows = []
  const failures = []
  const notRun = []
  const ignoredLeaks = new Set()
  let passed = 0
  let firstFailure = 0
  let guardRan = false
  try {
    for (let index = 0; index < commands.length; index += 1) {
      const entry = commands[index]
      const text = commandText(entry)
      out.write(`\n$ ${text}\n`)
      const testStartedAt = Date.now()
      const result = runCommand(entry[0], entry[1], {
        cwd: ROOT,
        env: { ...env, WCA_TEST_FILE: text },
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      const window = { text, startedAt: testStartedAt, endedAt: Date.now() }
      windows.push(window)
      if (guard !== null && entry === guard) guardRan = true
      // spawnSync reports null when a signal killed the child; that is a failure, not a pass.
      let status = result.status === null ? 1 : result.status ?? 0
      if (status === 0) {
        // The suite owns a private RUN_TMP, so another suite cannot contribute entries here; compare
        // even while one is running, otherwise a leak would be silently skipped for the whole run.
        // Entries already reported are ignored by later suites, which did not create them.
        const leaked = [...tempEntries(runTmp)].filter(name => !baseline.has(name) && !ignoredLeaks.has(name))
        if (leaked.length > 0) {
          const details = leaked.map(name => describeLeak(runTmp, name, windows, window))
          const ownedByCurrent = leaked.every(name => {
            const birth = tempBirth(runTmp, name)
            return birth !== null && birth >= window.startedAt && birth <= window.endedAt
          })
          const heading = ownedByCurrent
            ? `${text} left temp entr${leaked.length === 1 ? 'y' : 'ies'} behind`
            : `${text} scan found new temp entr${leaked.length === 1 ? 'y' : 'ies'} its window does not explain`
          for (const name of leaked) ignoredLeaks.add(name)
          err.write(`\nFAIL test hygiene: ${heading}: ${details.join(', ')}\n`)
          status = 1
        }
      }
      if (status === 0) {
        passed += 1
        out.write(`suite: ok ${text}\n`)
        continue
      }
      failures.push({ text, status })
      if (firstFailure === 0) firstFailure = status
      out.write(`suite: FAILED ${text} (status ${status})\n`)
      if (options.failFast) {
        // The hygiene guard is the last line of defence, so it still runs once below; every other
        // suite after the failure is genuinely not run and is named in the summary.
        notRun.push(...commands.slice(index + 1).filter(other => other !== guard).map(commandText))
        break
      }
    }
    if (guard !== null && !guardRan) {
      const text = commandText(guard)
      out.write(`\n$ ${text}\n`)
      const result = runCommand(guard[0], guard[1], {
        cwd: ROOT,
        env: { ...env, WCA_TEST_FILE: text },
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      const status = result.status ?? 1
      if (status === 0) {
        passed += 1
        out.write(`suite: ok ${text}\n`)
      } else {
        failures.push({ text, status })
        if (firstFailure === 0) firstFailure = status
        out.write(`suite: FAILED ${text} (status ${status})\n`)
      }
    }
    const concurrent = otherRuns()
    if (concurrent.length > 0) {
      out.write(`\nnote: ${concurrent.length} other test suite(s) are running with their own temp root\n`)
    }
  } finally {
    rmSync(lock, { force: true })
    rmSync(runTmp, { recursive: true, force: true })
  }

  const exitCode = firstFailure === 0 ? 0 : firstFailure
  writeSummary(out, {
    passed,
    failures,
    notRunCount: notRun.length,
    notRunNames: notRun,
    notRunReason: notRun.length === 0 ? null : 'fail-fast stopped after the first failure',
    failFast: options.failFast,
    exitCode,
  })
  return exitCode
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = runSuite()
  } catch (error) {
    process.stderr.write(`run-suite: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  }
}
