#!/usr/bin/env node
/**
 * tests/test-prepare-worktree.mjs — offline evidence for the optional worktree prepare mode.
 *
 * A research project is local-only (its repository never pushes), so cloning it once per ticket copies
 * its whole object store N times. `WHEELCHAIR_PREPARE_MODE=worktree` makes prepare create a linked git
 * worktree instead: one object store, one branch per ticket, and the source repository's working tree
 * and current branch stay untouched.
 *
 * This file drives the real `commands/prepare.sh` against throwaway repositories under `mkdtemp`:
 *   - two tickets prepared concurrently get independent worktrees, branches and commits;
 *   - the source repository's HEAD, branch and status are unchanged after preparing and committing;
 *   - AGENTS.md is never written, overwritten or hidden, and prepare never adds an exclude entry;
 *   - cleanup still removes a legacy marked AGENTS.md exclude pair under the old safety conditions;
 *   - cleanup removes exactly one registered path, keeps the branch, and leaves the other ticket alone;
 *   - the default (unset) mode still clones, with the same HEAD and tracked file list as before;
 *   - every documented failure (not a repository, existing target, already-registered path, source is
 *     already a linked worktree, tools project, invalid mode) fails loudly and leaves no half worktree;
 *   - a failure after `git worktree add` rolls that worktree back without a repository-wide prune.
 *
 * Everything is offline: no network, no dsh, no write outside the sandbox, and no touch of the real
 * `~/.wheelchair-agent` or superagent state directory.
 *
 * Usage: node tests/test-prepare-worktree.mjs
 * Exit status: 0 when every assertion passes, 1 otherwise.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, realpathSync, rmSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { spawnTracked } from './lib/hygiene.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const PREPARE = join(REPO, 'commands', 'prepare.sh')
const MANAGED_AGENTS_COMMENT = '# wheelchair-agent managed prepare: hides the ticket AGENTS.md'
const MANAGED_AGENTS_PADDED_COMMENT = `${MANAGED_AGENTS_COMMENT} (padded a trailing newline)`
const MANAGED_AGENTS_CREATED_COMMENT = `${MANAGED_AGENTS_COMMENT} (created this file)`

const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-prepare-worktree-'))
const HOME = join(base, 'home')
const DATA = join(base, 'data')
const PROJECTS = join(base, 'projects')
const WORK = join(base, 'work')
const SOURCE = join(PROJECTS, 'research', 'demo')
const STATE = join(base, 'state')
const GIT_ENV = {
  PATH: process.env.PATH,
  HOME,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
}

await mkdir(HOME, { recursive: true })
await mkdir(DATA, { recursive: true })
await mkdir(STATE, { recursive: true })
await mkdir(join(PROJECTS, 'research'), { recursive: true })
await mkdir(WORK, { recursive: true })

/** Run prepare with a clean sandbox environment; mode unset means the default clone. */
function prepare(options = {}) {
  const env = {
    PATH: process.env.PATH,
    HOME,
    WHEELCHAIR_AGENT_HOME: DATA,
    SPV_PROJECTS_ROOT: options.root ?? PROJECTS,
    SPV_PREPARE_LOG: join(DATA, 'logs', 'prepare.log'),
    DSH_SUPERAGENT_STATE_DIR: STATE,
    DSH_SUPERAGENT_DIR: options.target,
  }
  if (options.mode !== undefined) env.WHEELCHAIR_PREPARE_MODE = options.mode
  if (options.name !== undefined) env.DSH_SUPERAGENT_NAME = options.name
  if (options.holdAfterReserve !== undefined) {
    env.WHEELCHAIR_PREPARE_TEST_HOLD_AFTER_RESERVE = options.holdAfterReserve
  }
  if (options.holdAfterAdd !== undefined) {
    env.WHEELCHAIR_PREPARE_TEST_HOLD_AFTER_ADD = options.holdAfterAdd
  }
  const args = [PREPARE, ...(options.args ?? [])]
  if (options.project !== null) args.push('--project', options.project ?? 'research/demo')
  return new Promise((resolve) => {
    const child = spawnTracked('sh', args, { env }, 'commands/prepare.sh')
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

/** git in a sandbox repository, asserting success and returning trimmed stdout. */
function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV })
  assert.equal(result.status, 0, `git ${args.join(' ')} in ${cwd} failed:\n${result.stderr}`)
  return result.stdout.trim()
}

function branchOf(cwd) {
  return git(cwd, 'symbolic-ref', '--short', 'HEAD')
}

function statusOf(cwd) {
  return git(cwd, 'status', '--porcelain')
}

function worktreesOf(cwd) {
  return git(cwd, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
}

function realWorktreesOf(cwd) {
  return worktreesOf(cwd).map((path) => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  })
}

function registrationCount(cwd, target) {
  let real
  try {
    real = realpathSync(target)
  } catch {
    return 0
  }
  return realWorktreesOf(cwd).filter((path) => path === real).length
}

async function commit(cwd, message) {
  git(cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-q', '-m', message)
}

async function seedSource() {
  await mkdir(SOURCE, { recursive: true })
  git(SOURCE, 'init', '-q', '-b', 'main')
  git(SOURCE, 'config', 'user.name', 'test')
  git(SOURCE, 'config', 'user.email', 'test@example.com')
  await writeFile(join(SOURCE, 'README.md'), 'demo research project\n')
  // Tracked and user-owned: prepare must leave it byte for byte.
  await writeFile(join(SOURCE, 'AGENTS.md'), 'old managed file\n')
  git(SOURCE, 'add', 'README.md', 'AGENTS.md')
  git(SOURCE, 'commit', '-q', '-m', 'initial research project')
  return {
    head: git(SOURCE, 'rev-parse', 'HEAD'),
    branch: branchOf(SOURCE),
    status: statusOf(SOURCE),
    files: git(SOURCE, 'ls-files'),
  }
}

/** Fail with a message that names the problem, leaving no worktree and no target directory. */
async function expectFailure(options, ...needles) {
  const result = await prepare(options)
  assert.notEqual(result.status, 0, `prepare should fail for ${options.target}:\n${result.stdout}\n${result.stderr}`)
  for (const needle of needles) {
    assert.ok(
      result.stderr.includes(needle),
      `stderr should mention ${JSON.stringify(needle)}:\n${result.stderr}`,
    )
  }
  assert.equal(existsSync(options.target), false, `failed prepare must not leave ${options.target}`)
  return result
}

// ---------------------------------------------------------------- worktree mode

const original = await seedSource()
const targetA = join(WORK, 'ticket-a')
const targetB = join(WORK, 'ticket-b')

const [preparedA, preparedB] = await Promise.all([
  prepare({ target: targetA, mode: 'worktree', name: 'wt-a' }),
  prepare({ target: targetB, mode: 'worktree', name: 'wt-b' }),
])
assert.equal(preparedA.status, 0, `ticket A prepare failed:\n${preparedA.stderr}`)
assert.equal(preparedB.status, 0, `ticket B prepare failed:\n${preparedB.stderr}`)

// Each target is a real worktree with its own checked-out branch, not a clone with its own objects.
for (const target of [targetA, targetB]) {
  assert.ok(existsSync(join(target, '.git')), `${target} should have a .git entry`)
  const dotGit = await readFile(join(target, '.git'), 'utf8')
  assert.match(dotGit, /^gitdir: /, `${target}/.git should be a gitfile, not a directory`)
  assert.equal(git(target, 'rev-parse', '--show-toplevel'), target)
  assert.equal(git(target, 'rev-parse', 'HEAD'), original.head, `${target} should start at the source HEAD`)
  assert.equal(statusOf(target), '', `${target} should have a clean status after prepare`)
  assert.equal(await readFile(join(target, 'AGENTS.md'), 'utf8'), 'old managed file\n',
    'prepare must not rewrite the tracked AGENTS.md')
  assert.match(git(target, 'ls-files', '-v', 'AGENTS.md'), /^H/,
    'the tracked AGENTS.md must not be marked skip-worktree')
}

assert.equal(branchOf(targetA), 'agent/wt-a')
assert.equal(branchOf(targetB), 'agent/wt-b')

// The source is not moved to another branch and no ticket work leaked into it.
assert.equal(branchOf(SOURCE), original.branch)
assert.equal(git(SOURCE, 'rev-parse', 'HEAD'), original.head)
assert.equal(statusOf(SOURCE), original.status)
assert.equal(git(SOURCE, 'ls-files'), original.files)

const registered = worktreesOf(SOURCE)
for (const path of [SOURCE, targetA, targetB]) {
  assert.ok(registered.includes(path), `git worktree list should contain ${path}:\n${registered.join('\n')}`)
}

// Commit in A only: B and the source must not move, and the files stay isolated.
await writeFile(join(targetA, 'only-a.txt'), 'only in ticket A\n')
git(targetA, 'add', 'only-a.txt')
git(targetA, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'ticket A work')
const headA = git(targetA, 'rev-parse', 'HEAD')
assert.notEqual(headA, original.head)
assert.equal(git(targetB, 'rev-parse', 'HEAD'), original.head)
assert.equal(git(SOURCE, 'rev-parse', 'HEAD'), original.head)
assert.equal(existsSync(join(targetB, 'only-a.txt')), false)
assert.equal(existsSync(join(SOURCE, 'only-a.txt')), false)
await commit(targetB, 'ticket B work')
const headB = git(targetB, 'rev-parse', 'HEAD')
assert.notEqual(headB, headA)

// ---------------------------------------------------------------- cleanup

const cleaned = await prepare({ target: targetA, mode: 'cleanup' })
assert.equal(cleaned.status, 0, `cleanup failed:\n${cleaned.stderr}`)
assert.equal(existsSync(targetA), false, 'cleanup should remove the worktree directory')
assert.equal(git(SOURCE, 'rev-parse', '--verify', 'agent/wt-a'), headA, 'cleanup should keep the ticket branch')
const afterCleanup = worktreesOf(SOURCE)
assert.equal(afterCleanup.includes(targetA), false, 'cleanup should unregister the removed worktree')
assert.ok(afterCleanup.includes(targetB), 'cleanup must leave the other ticket registered')
assert.equal(git(SOURCE, 'rev-parse', 'HEAD'), original.head)
assert.equal(statusOf(SOURCE), '')

// Cleanup is idempotent and does not need the project variables.
const cleanedAgain = await prepare({ target: targetA, mode: 'cleanup' })
assert.equal(cleanedAgain.status, 0)
assert.match(cleanedAgain.stderr, /nothing to clean up/)

// Cleaning the second ticket leaves only the source registered, with both branches retained.
const cleanedB = await prepare({ target: targetB, mode: 'cleanup' })
assert.equal(cleanedB.status, 0, `cleanup of B failed:\n${cleanedB.stderr}`)
assert.deepEqual(worktreesOf(SOURCE), [SOURCE])
assert.equal(git(SOURCE, 'rev-parse', '--verify', 'agent/wt-b'), headB)
assert.equal(git(SOURCE, 'rev-parse', '--verify', 'agent/wt-a'), headA)
assert.equal(git(SOURCE, 'rev-parse', 'HEAD'), original.head)
assert.equal(statusOf(SOURCE), '')

// A retained branch is reused by a new worktree with the same ticket name (cleanup keeps branches).
const retryTarget = join(WORK, 'ticket-a-retry')
const retried = await prepare({ target: retryTarget, mode: 'worktree', name: 'wt-a' })
assert.equal(retried.status, 0, `retry prepare failed:\n${retried.stderr}`)
assert.equal(branchOf(retryTarget), 'agent/wt-a')
assert.equal(git(retryTarget, 'rev-parse', 'HEAD'), headA, 'a reused branch keeps its old commits')
const retryCleanup = await prepare({ target: retryTarget, mode: 'cleanup' })
assert.equal(retryCleanup.status, 0, `retry cleanup failed:\n${retryCleanup.stderr}`)

// --------------------------------------- legacy AGENTS.md exclude cleanup
// A pre-2026-12-05 prepare hid an untracked AGENTS.md with a marked pair in the source's info/exclude.
// prepare no longer writes it; cleanup still removes a legacy pair under the old safety conditions.
// Every prepare below must leave the exclude file byte for byte unchanged.
const UNTRACKED = join(PROJECTS, 'research', 'untracked-demo')
await mkdir(UNTRACKED, { recursive: true })
git(UNTRACKED, 'init', '-q', '-b', 'main')
git(UNTRACKED, 'config', 'user.name', 'test')
git(UNTRACKED, 'config', 'user.email', 'test@example.com')
await writeFile(join(UNTRACKED, 'README.md'), 'project with no tracked AGENTS.md\n')
git(UNTRACKED, 'add', 'README.md')
git(UNTRACKED, 'commit', '-q', '-m', 'untracked AGENTS source')
const excludePath = join(UNTRACKED, '.git', 'info', 'exclude')
const excludeBefore = await readFile(excludePath, 'utf8')
const legacyExclude = `${excludeBefore}${MANAGED_AGENTS_COMMENT}\n/AGENTS.md\n`
const untrackedTargets = [
  join(WORK, 'untracked-a'),
  join(WORK, 'untracked-b'),
  join(WORK, 'untracked-c'),
]
for (const [index, target] of untrackedTargets.entries()) {
  const result = await prepare({
    target,
    project: 'research/untracked-demo',
    mode: 'worktree',
    name: `untracked-${index}`,
  })
  assert.equal(result.status, 0, `untracked prepare ${index} failed:\n${result.stderr}`)
  assert.equal(await readFile(excludePath, 'utf8'), excludeBefore,
    'prepare must not write the source info/exclude')
  assert.equal(existsSync(join(target, 'AGENTS.md')), false, 'prepare must not install AGENTS.md')
}

// Seed the pair a legacy prepare would have left behind, then clean up one ticket at a time.
await writeFile(excludePath, legacyExclude)
const keepFirst = await prepare({ target: untrackedTargets[0], project: 'research/untracked-demo', mode: 'cleanup' })
assert.equal(keepFirst.status, 0, `untracked cleanup 0 failed:\n${keepFirst.stderr}`)
assert.equal(await readFile(excludePath, 'utf8'), legacyExclude,
  'the legacy pair must stay while another worktree still exists')
assert.match(keepFirst.stderr, /still has other worktrees/)

const keepSecond = await prepare({ target: untrackedTargets[1], project: 'research/untracked-demo', mode: 'cleanup' })
assert.equal(keepSecond.status, 0, `untracked cleanup 1 failed:\n${keepSecond.stderr}`)
assert.equal(await readFile(excludePath, 'utf8'), legacyExclude,
  'the legacy pair must stay while the last other worktree still exists')

const restore = await prepare({ target: untrackedTargets[2], project: 'research/untracked-demo', mode: 'cleanup' })
assert.equal(restore.status, 0, `untracked cleanup 2 failed:\n${restore.stderr}`)
assert.equal(await readFile(excludePath, 'utf8'), excludeBefore,
  'cleanup must remove the legacy pair and restore the source exclude byte for byte')
assert.match(restore.stderr, /removed the managed AGENTS.md exclude entry/)

// With the exclude entry gone, the user's own new AGENTS.md is visible to git again.
await writeFile(join(UNTRACKED, 'AGENTS.md'), 'the user\'s own file\n')
assert.match(statusOf(UNTRACKED), /AGENTS\.md/, 'the user\'s own AGENTS.md must reappear in git status')

// If the source has its own AGENTS.md, cleanup must keep a legacy pair: removing it would expose that
// file to the source's git status, which is the user's decision, not cleanup's.
const userAgentsTarget = join(WORK, 'untracked-user-agents')
const userAgentsPrepare = await prepare({
  target: userAgentsTarget,
  project: 'research/untracked-demo',
  mode: 'worktree',
  name: 'untracked-user',
})
assert.equal(userAgentsPrepare.status, 0, `user-agents prepare failed:\n${userAgentsPrepare.stderr}`)
assert.equal(await readFile(excludePath, 'utf8'), excludeBefore,
  'prepare must not add a pair even when the source has its own AGENTS.md')
await writeFile(excludePath, legacyExclude)
const userAgentsCleanup = await prepare({
  target: userAgentsTarget,
  project: 'research/untracked-demo',
  mode: 'cleanup',
})
assert.equal(userAgentsCleanup.status, 0, `user-agents cleanup failed:\n${userAgentsCleanup.stderr}`)
assert.match(userAgentsCleanup.stderr, /has its own AGENTS\.md/)
assert.equal(await readFile(excludePath, 'utf8'), legacyExclude,
  'cleanup must not remove the pair while the source has its own AGENTS.md')

// An exclude file without a final newline is a normal hand-edited shape. A legacy pair written with a
// padding newline must be removed by cleanup without leaving that newline behind.
const NO_NEWLINE = join(PROJECTS, 'research', 'untracked-no-newline')
await mkdir(NO_NEWLINE, { recursive: true })
git(NO_NEWLINE, 'init', '-q', '-b', 'main')
git(NO_NEWLINE, 'config', 'user.name', 'test')
git(NO_NEWLINE, 'config', 'user.email', 'test@example.com')
await writeFile(join(NO_NEWLINE, 'README.md'), 'project whose exclude has no final newline\n')
git(NO_NEWLINE, 'add', 'README.md')
git(NO_NEWLINE, 'commit', '-q', '-m', 'no-newline exclude source')
const noNewlineExclude = join(NO_NEWLINE, '.git', 'info', 'exclude')
const noNewlineBefore = Buffer.from('no-newline-at-end')
await writeFile(noNewlineExclude, noNewlineBefore)
const noNewlineTarget = join(WORK, 'untracked-no-newline-ticket')
const noNewlinePrepare = await prepare({
  target: noNewlineTarget,
  project: 'research/untracked-no-newline',
  mode: 'worktree',
  name: 'no-newline',
})
assert.equal(noNewlinePrepare.status, 0, `no-newline prepare failed:\n${noNewlinePrepare.stderr}`)
assert.deepEqual(await readFile(noNewlineExclude), noNewlineBefore,
  'prepare must not touch an exclude file that has no final newline')
await writeFile(noNewlineExclude, Buffer.concat([
  noNewlineBefore,
  Buffer.from(`\n${MANAGED_AGENTS_PADDED_COMMENT}\n/AGENTS.md\n`),
]))
const noNewlineCleanup = await prepare({
  target: noNewlineTarget,
  project: 'research/untracked-no-newline',
  mode: 'cleanup',
})
assert.equal(noNewlineCleanup.status, 0, `no-newline cleanup failed:\n${noNewlineCleanup.stderr}`)
assert.deepEqual(await readFile(noNewlineExclude), noNewlineBefore,
  'cleanup must remove the pad and restore the original bytes exactly')

// When the source has no exclude file at all, a legacy prepare may have created one; cleanup must
// remove it rather than leave behind a zero-byte file the user never had.
const NO_EXCLUDE = join(PROJECTS, 'research', 'untracked-no-exclude')
await mkdir(NO_EXCLUDE, { recursive: true })
git(NO_EXCLUDE, 'init', '-q', '-b', 'main')
git(NO_EXCLUDE, 'config', 'user.name', 'test')
git(NO_EXCLUDE, 'config', 'user.email', 'test@example.com')
await writeFile(join(NO_EXCLUDE, 'README.md'), 'project with no exclude file\n')
git(NO_EXCLUDE, 'add', 'README.md')
git(NO_EXCLUDE, 'commit', '-q', '-m', 'no-exclude source')
const missingExclude = join(NO_EXCLUDE, '.git', 'info', 'exclude')
await rm(missingExclude)
assert.equal(existsSync(missingExclude), false, 'the test must start without an exclude file')
const noExcludeTarget = join(WORK, 'untracked-no-exclude-ticket')
const noExcludePrepare = await prepare({
  target: noExcludeTarget,
  project: 'research/untracked-no-exclude',
  mode: 'worktree',
  name: 'no-exclude',
})
assert.equal(noExcludePrepare.status, 0, `no-exclude prepare failed:\n${noExcludePrepare.stderr}`)
assert.equal(existsSync(missingExclude), false,
  'prepare must not create an exclude file')
await writeFile(missingExclude, `${MANAGED_AGENTS_CREATED_COMMENT}\n/AGENTS.md\n`)
const noExcludeCleanup = await prepare({
  target: noExcludeTarget,
  project: 'research/untracked-no-exclude',
  mode: 'cleanup',
})
assert.equal(noExcludeCleanup.status, 0, `no-exclude cleanup failed:\n${noExcludeCleanup.stderr}`)
assert.equal(existsSync(missingExclude), false,
  'cleanup must remove an exclude file that a legacy prepare created')

// ---------------------------------------------------------------- default clone

const cloneTarget = join(WORK, 'ticket-clone')
const cloned = await prepare({ target: cloneTarget })
assert.equal(cloned.status, 0, `default clone failed:\n${cloned.stderr}`)
assert.ok(
  existsSync(join(cloneTarget, '.git')) && statSync(join(cloneTarget, '.git')).isDirectory(),
  'the default mode should still produce a clone with a .git directory',
)
assert.equal(git(cloneTarget, 'rev-parse', 'HEAD'), original.head)
assert.equal(branchOf(cloneTarget), original.branch)
assert.equal(git(cloneTarget, 'ls-files'), original.files)
assert.equal(statusOf(cloneTarget), '')
assert.equal(await readFile(join(cloneTarget, 'AGENTS.md'), 'utf8'), 'old managed file\n',
  'the default clone must leave the tracked AGENTS.md alone')
assert.match(git(cloneTarget, 'ls-files', '-v', 'AGENTS.md'), /^H/,
  'the default clone must not mark AGENTS.md skip-worktree')

// The clone owns its history: a commit there must not appear in the source.
await commit(cloneTarget, 'clone-only work')
assert.notEqual(git(cloneTarget, 'rev-parse', 'HEAD'), original.head)
assert.equal(git(SOURCE, 'rev-parse', 'HEAD'), original.head)

// Two prepares for the same target, genuinely concurrent. The test-only latch holds the winner after
// its atomic reservation and before the registration, so this is not a lucky "both were fast" race:
// while the latch file is absent the path must be reserved but not registered. Releasing the latch
// makes exactly one run add the worktree; the other must fail without touching the winner or its
// branch, and the source must be left with exactly one registration for the path.
const raceTarget = join(WORK, 'ticket-race')
const raceLatch = join(WORK, 'ticket-race.latch')
const racing = [
  prepare({ target: raceTarget, mode: 'worktree', name: 'race-a', holdAfterReserve: raceLatch }),
  prepare({ target: raceTarget, mode: 'worktree', name: 'race-b', holdAfterReserve: raceLatch }),
]
let latchObserved = false
for (let waited = 0; waited < 100; waited += 1) {
  if (existsSync(raceTarget)) {
    assert.equal(
      registrationCount(SOURCE, raceTarget),
      0,
      'the prepare held after its reservation must not register the path before the latch is released',
    )
    latchObserved = true
    break
  }
  await delay(20)
}
assert.ok(latchObserved, 'at least one concurrent prepare must reach the reservation and wait on the latch')
await writeFile(raceLatch, 'release\n')
const raceRuns = await Promise.all(racing)
assert.equal(
  raceRuns.filter((run) => run.status === 0).length,
  1,
  `exactly one concurrent prepare for one target must win:\n${raceRuns.map((run) => run.stderr).join('\n---\n')}`,
)
const raceLoser = raceRuns.find((run) => run.status !== 0)
assert.match(
  raceLoser.stderr,
  /the Ticket directory could not be created|the Ticket directory already exists|the path became a registered worktree|registrations:/,
  'the loser must fail at the reservation or at a registration guard',
)
assert.equal(registrationCount(SOURCE, raceTarget), 1, 'the source must hold exactly one registration for the target')
assert.ok(existsSync(raceTarget), 'the winner must leave a worktree')
assert.match(branchOf(raceTarget), /^agent\/race-[ab]$/)
assert.equal(
  realWorktreesOf(SOURCE).filter((path) => path === realpathSync(raceTarget)).length,
  1,
  'the path must not be registered twice',
)
assert.equal(statusOf(SOURCE), '', 'the concurrent race must leave the source working tree clean')
const raceEntries = (await readdir(WORK)).filter((name) => name === 'ticket-race' || name.startsWith('ticket-race-'))
assert.deepEqual(raceEntries, ['ticket-race'], 'the loser must not leave a second directory behind')
const raceCleanup = await prepare({ target: raceTarget, mode: 'cleanup' })
assert.equal(raceCleanup.status, 0, `race cleanup failed:\n${raceCleanup.stderr}`)
assert.equal(existsSync(raceTarget), false)

// A second registration for the same path can only appear if something else wrote it after this
// run's successful add (the reservation normally prevents it). Hold this run after the add, plant a
// duplicate admin registration, then release it: the post-add count must see two, remove only this
// run's registration, leave the planted owner and the directory, and fail instead of reporting a
// successful prepare that quietly owns a doubly registered path.
const duplicateTarget = join(WORK, 'ticket-duplicate')
const duplicateLatch = join(WORK, 'ticket-duplicate.latch')
const duplicateReady = prepare({
  target: duplicateTarget,
  mode: 'worktree',
  name: 'duplicate',
  holdAfterAdd: duplicateLatch,
})
let duplicateAdmin
for (let waited = 0; waited < 100; waited += 1) {
  if (existsSync(join(duplicateTarget, '.git')) && registrationCount(SOURCE, duplicateTarget) === 1) {
    duplicateAdmin = git(duplicateTarget, 'rev-parse', '--path-format=absolute', '--git-dir')
    break
  }
  await delay(20)
}
assert.ok(duplicateAdmin, 'the prepare must add the worktree and hold before counting registrations')
cpSync(duplicateAdmin, `${duplicateAdmin}-duplicate`, { recursive: true })
// The planted registration must not inherit this run's ownership token: it stands for another run.
rmSync(`${duplicateAdmin}-duplicate/wheelchair-agent-owner`, { force: true })
// Make the planted registration the one the path currently points at, as if the other add happened
// last: the guard must still remove this run's token-bearing registration, not the winner's.
await writeFile(join(duplicateTarget, '.git'), `gitdir: ${duplicateAdmin}-duplicate\n`)
await writeFile(duplicateLatch, 'release\n')
const duplicateRun = await duplicateReady
assert.notEqual(duplicateRun.status, 0, 'a prepare that sees two registrations must fail')
assert.match(
  duplicateRun.stderr,
  /this prepare created a worktree registration, but the path now has 1 registrations: .*\(saw 2; removed only this run's registration and left the winner alone\)/,
  'the duplicate guard must name the path and the counts it saw',
)
assert.equal(registrationCount(SOURCE, duplicateTarget), 1, 'the guard must leave exactly the other registration')
assert.equal(
  (await readFile(join(duplicateTarget, '.git'), 'utf8')).trim(),
  `gitdir: ${duplicateAdmin}-duplicate`,
  'the guard must leave the winner registration linked from the path',
)
assert.ok(existsSync(duplicateTarget), 'the guard must not remove the directory owned by the other registration')
assert.equal(statusOf(SOURCE), '', 'the duplicate guard must leave the source working tree clean')
const duplicateCleanup = await prepare({ target: duplicateTarget, mode: 'cleanup' })
assert.equal(duplicateCleanup.status, 0, `duplicate cleanup failed:\n${duplicateCleanup.stderr}`)
assert.equal(existsSync(duplicateTarget), false)

// ---------------------------------------------------------------- failures

// A research project without git cannot host a worktree; there is no silent fallback to copying.
await mkdir(join(PROJECTS, 'research', 'plain'), { recursive: true })
await writeFile(join(PROJECTS, 'research', 'plain', 'README.md'), 'no repository here\n')
await expectFailure(
  { target: join(WORK, 'fail-not-git'), project: 'research/plain', mode: 'worktree' },
  'worktree mode needs a git repository',
)

// A project directory inside an enclosing repository (the production layout: the SPV root is a repo)
// is not a repository of its own; worktree mode must not borrow the enclosing repository.
git(PROJECTS, 'init', '-q', '-b', 'main')
git(PROJECTS, 'config', 'user.name', 'test')
git(PROJECTS, 'config', 'user.email', 'test@example.com')
await writeFile(join(PROJECTS, 'ROOT.md'), 'the SPV workspace\n')
git(PROJECTS, 'add', 'ROOT.md', 'research/plain/README.md')
git(PROJECTS, 'commit', '-q', '-m', 'the enclosing workspace')
await expectFailure(
  { target: join(WORK, 'fail-enclosing'), project: 'research/plain', mode: 'worktree' },
  'must be its own repository',
)

// An existing target is never reused, replaced or cloned over.
const existing = join(WORK, 'fail-existing')
await mkdir(existing)
await writeFile(join(existing, 'keep.txt'), 'do not touch\n')
const existingRun = await prepare({ target: existing, mode: 'worktree' })
assert.notEqual(existingRun.status, 0)
assert.match(existingRun.stderr, /already exists/)
assert.equal(await readFile(join(existing, 'keep.txt'), 'utf8'), 'do not touch\n')

// A `..` target is rejected before creating anything or deleting a partial path.
const dotdotParent = join(WORK, 'fail-dotdot')
await mkdir(dotdotParent)
const dotdotRun = await prepare({ target: `${dotdotParent}/missing/..`, mode: 'worktree' })
assert.notEqual(dotdotRun.status, 0)
assert.match(dotdotRun.stderr, /must name a directory, not '\.\.'/)
assert.equal(existsSync(join(dotdotParent, 'missing')), false)

// A path git still registers (its directory was deleted by hand) is an error, not a reason to prune.
const stale = join(WORK, 'fail-registered')
git(SOURCE, 'worktree', 'add', '-q', '--detach', stale, 'HEAD')
await rm(stale, { recursive: true, force: true })
await expectFailure({ target: stale, mode: 'worktree' }, 'already registered as a worktree')
git(SOURCE, 'worktree', 'prune')

// A source repository can only be the main worktree; preparing from a linked one is ambiguous.
const linkedSource = join(base, 'linked-source')
git(SOURCE, 'worktree', 'add', '-q', '--detach', linkedSource, 'HEAD')
await symlink(linkedSource, join(PROJECTS, 'research', 'linked'))
await expectFailure(
  { target: join(WORK, 'fail-source-worktree'), project: 'research/linked', mode: 'worktree' },
  'already a linked worktree',
)
git(SOURCE, 'worktree', 'remove', '--force', linkedSource)

// tools/* needs an independent clone and a GitHub remote, so worktree mode refuses it.
await expectFailure(
  { target: join(WORK, 'fail-tools'), project: 'tools/demo', mode: 'worktree' },
  'worktree mode is for research/* projects only',
)

// An unknown mode is a usage error, not a silent clone.
const badMode = await prepare({ target: join(WORK, 'fail-mode'), mode: 'copy' })
assert.notEqual(badMode.status, 0)
assert.match(badMode.stderr, /WHEELCHAIR_PREPARE_MODE must be 'clone', 'worktree' or 'cleanup'/)

// A failure after the worktree exists rolls it back and unregisters it, without a repository-wide prune.
const rollbackTarget = join(WORK, 'fail-rollback')
const rollbackRun = await prepare({ target: rollbackTarget, mode: 'worktree', name: 'bad..name' })
assert.notEqual(rollbackRun.status, 0)
assert.match(rollbackRun.stderr, /not a valid git branch name/)
assert.equal(existsSync(rollbackTarget), false)
assert.equal(worktreesOf(SOURCE).includes(rollbackTarget), false)
assert.equal(
  git(SOURCE, 'for-each-ref', '--format=%(refname)', 'refs/heads/agent/').includes('bad..name'),
  false,
  'a branch created by the failed run must be rolled back with it',
)

// Cleanup refuses a normal clone and a non-worktree directory: it removes only registered worktrees.
const cloneCleanup = await prepare({ target: cloneTarget, mode: 'cleanup' })
assert.notEqual(cloneCleanup.status, 0)
assert.match(cloneCleanup.stderr, /not a linked git worktree/)
assert.ok(existsSync(join(cloneTarget, '.git')), 'cleanup must not delete a clone')
await mkdir(join(base, 'plain-dir'), { recursive: true })
const plainCleanup = await prepare({ target: join(base, 'plain-dir'), mode: 'cleanup' })
assert.notEqual(plainCleanup.status, 0)
assert.ok(existsSync(join(base, 'plain-dir')))

// ---------------------------------------------------------------- help

const help = await prepare({ target: join(WORK, 'unused'), args: ['--help'], project: null })
assert.equal(help.status, 0, `--help failed:\n${help.stderr}`)
assert.match(help.stdout, /WHEELCHAIR_PREPARE_MODE/)
assert.match(help.stdout, /worktree/)
assert.match(help.stdout, /cleanup/)
assert.doesNotMatch(help.stdout, /AGENTS\.md/, '--help must not promise AGENTS.md handling')
assert.doesNotMatch(help.stdout, /SPV_PREPARE_TEMPLATES/, '--help must not mention the retired template env')

process.stdout.write('ok\n')
await rm(base, { recursive: true, force: true })
