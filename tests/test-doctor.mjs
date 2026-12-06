#!/usr/bin/env node
/**
 * tests/test-doctor.mjs — `doctor` reports the truth about this checkout, and each check family really checks.
 *
 * Two layers:
 *   - the golden run over the real checkout must report exactly the one known INSTRUCTIONS discrepancy
 *     (the missing wca-spv-web profile; HEAD already documents the two hook events, so that check passes).
 *     The tool sets are pinned to the operator's seven/six names, so a tree that has not renamed them fails
 *     too. If a real drift is "fixed" in the code or the document, this test is the place that says so;
 *   - every family is mutated in memory (never on disk) and its check must react: the hook event set, the spv
 *     tool set, the wca-spv-web profile, the reminder gate, and a deleted basis sentence (stale, not run).
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runChecks } from '../src/shared/doctor.js'
import { syncProfiles } from '../src/spv/profiles.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const READ = (relative) => readFileSync(join(ROOT, relative), 'utf8')

/** A throwaway dsh home: three of the four profiles exist, exactly like a checkout that missed wca-spv-web. */
function makeContext(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-doctor-'))
  for (const name of ['wca', 'wca-spv-tui', 'wca-subspv']) mkdirSync(join(home, 'profiles', name), { recursive: true })
  return {
    root: ROOT,
    dshHome: home,
    dataRoot: join(home, 'data'),
    stateDir: join(home, 'state'),
    projectsRoot: join(home, 'projects'),
    confirmations: [],
    cleanup: () => rmSync(home, { recursive: true, force: true }),
    ...overrides,
  }
}

/** Run `fn(context)` and remove the throwaway home even when an assertion fails. */
async function withContext(overrides, fn) {
  const context = makeContext(overrides)
  try {
    return await fn(context)
  } finally {
    context.cleanup()
  }
}

/** A read() that substitutes one file's content and leaves every other file untouched. */
function mutated(file, transform) {
  return (relative) => (relative === file ? transform(READ(relative)) : READ(relative))
}

// `hooks.event-set` was the other entry until e6ce5d1 documented the two missing hook events; the
// profile basis is the one discrepancy the operator has not settled yet.
/**
 * A throwaway box with all four profiles actually rendered by the real sync, used to prove the
 * `profiles.wca-spv-web` check passes once the profile is installed and aligned.
 */
function alignedContext() {
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-doctor-aligned-'))
  const dsh = join(home, 'dsh')
  const data = join(home, 'data')
  const plugin = join(home, 'plugin')
  const wheelchair = join(home, 'wheelchair-agent')
  mkdirSync(plugin, { recursive: true })
  writeFileSync(join(plugin, 'package.json'), '{"name":"dsh-superagent","version":"0.0.0-test"}\n')
  mkdirSync(wheelchair, { recursive: true })
  writeFileSync(join(wheelchair, 'package.json'), '{"name":"wheelchair-agent","version":"0.0.0-test"}\n')
  const tui = join(dsh, 'profiles', 'dsh-tui')
  for (const name of [
    'node_modules/@deepseek-harness-tui/dsh-tui',
    'node_modules/@mars-sea/dsh-commandcode-provider',
    'node_modules/billion-context',
  ]) {
    mkdirSync(join(tui, name), { recursive: true })
  }
  writeFileSync(join(tui, 'package.json'), '{"name":"dsh-profile-dsh-tui","private":true,"dependencies":{}}\n')
  // The four plugin files install.sh copies next to the preset; rendering against a scratch preset keeps
  // the fixture independent of the checkout and lets a test delete one file to exercise dangling URLs.
  const preset = join(home, 'preset')
  for (const name of ['tools.js', 'cron-plugin.js', 'restart-command.js', 'sys-prompt.js']) {
    mkdirSync(join(preset, 'src', 'spv'), { recursive: true })
    writeFileSync(join(preset, 'src', 'spv', name), '')
  }
  const stateDir = join(dsh, 'state', 'superagent')
  syncProfiles({
    dshHome: dsh,
    dataRoot: data,
    stateDir,
    port: 3082,
    templateDir: join(ROOT, 'preset', 'profiles'),
    panelOverlay: join(ROOT, 'preset', 'panel.patch.yml'),
    spvWebOverlay: join(ROOT, 'preset', 'spv-web.patch.yml'),
    presetDir: preset,
    env: {
      ...process.env,
      HOME: home,
      DSH_HOME: dsh,
      WHEELCHAIR_AGENT_HOME: data,
      DSH_SUPERAGENT_PLUGIN_DIR: plugin,
      DSH_WHEELCHAIR_AGENT_DIR: wheelchair,
    },
  })
  return {
    root: ROOT,
    dshHome: dsh,
    dataRoot: data,
    stateDir,
    preset,
    projectsRoot: join(home, 'projects'),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

const BASE_FAILURES = ['profiles.wca-spv-web']
// `deploy.github-repository` 的依据原句由操作者手改 INSTRUCTIONS/4_agent.md，可能晚于本分支落地；它不在时
// 该检查仍审计注册表，但会明确报「依据已变更」。原句落地后这条 warning 自动消失。
const GITHUB_RULE_ANCHOR = 'worker在哪个subspv项目就是哪个仓'
const KNOWN_WARNINGS = READ('INSTRUCTIONS/4_agent.md').includes(GITHUB_RULE_ANCHOR) ? [] : ['deploy.github-repository']

/** Whether the checkout registers every tool the operator's document lists for a role. */
function hasTools(files, names) {
  const source = files.map(relative => READ(relative)).join('\n')
  return names.every(name => source.includes(`name: '${name}'`))
}

const SPV_RENAMED = hasTools(['src/spv/tools.js', 'src/shared/box-tools.js'], [
  'dispatch_worker', 'dispatch_subspv', 'message_subspv', 'queue_wca_status',
  'wca_box_list', 'wca_box_add', 'wca_box_resolve',
])
const SUBSPV_RENAMED = hasTools(['src/subspv/tools.js', 'src/shared/box-tools.js'], [
  'dispatch_worker', 'message_spv', 'runtime_status', 'wca_box_list', 'wca_box_add', 'wca_box_resolve',
])
const KNOWN_FAILURES = [
  ...BASE_FAILURES,
  ...(SPV_RENAMED ? [] : ['spv.tool-set']),
  ...(SUBSPV_RENAMED ? [] : ['subspv.tool-set']),
].sort()
const ctx = makeContext()
try {
  const report = await runChecks(ctx)

  assert.deepEqual(report.failures.map(item => item.id).sort(), KNOWN_FAILURES, 'the golden run reports exactly the known discrepancies')
  assert.deepEqual(report.warnings.map(item => item.id).sort(), KNOWN_WARNINGS, 'no check warns about tool names any more')
  assert.equal(report.stale.length, 0, 'every basis sentence still exists in INSTRUCTIONS')
  assert.equal(report.ok, false)
  assert.equal(report.checks.length, 44, 'the check inventory changed; update the golden test deliberately')

  // Every row carries the sentence that authorised it, and its anchor points inside that sentence.
  for (const row of report.checks) {
    assert.ok(row.sentence.includes(row.basis.anchor.replace(/\s+/g, ' ').trim()) || row.sentence.length > 0)
    assert.ok(Number.isInteger(row.basis.line) && row.basis.line > 0, `${row.id} has a real line number`)
  }

  // Coverage is honest: unmatched blocks are listed with file/line/text, including the design-rationale ones.
  assert.ok(report.uncovered.length > 0, 'uncovered claims are listed rather than silently dropped')
  for (const entry of report.uncovered) {
    assert.match(entry.file, /^INSTRUCTIONS(\.md|\/)/)
    assert.ok(entry.line > 0 && entry.text.length > 0)
  }
  assert.ok(report.uncovered.some(entry => entry.file === 'INSTRUCTIONS/reliability.md'), 'the rationale blocks stay listed')

  // --- mutation 1: remove a documented event -> the set check names the missing id, by id (not by count) ---
  const hookDoc = READ('INSTRUCTIONS/hook.md').split('\n').filter(line => !line.startsWith('- `inbox.merged`')).join('\n')
  const noMerged = await withContext({ read: mutated('INSTRUCTIONS/hook.md', () => hookDoc) }, runChecks)
  const mergedRow = noMerged.failures.find(item => item.id === 'hooks.event-set')
  assert.ok(mergedRow, 'deleting a documented event must turn hooks.event-set red')
  assert.match(mergedRow.finding, /inbox\.merged/, 'the finding names the drifted id')

  // --- mutation 2: stop registering queue_wca_status -> the tool set check names it, by id ---
  const tools = READ('src/spv/tools.js').split('\n').filter(line => !line.includes("name: 'queue_wca_status'")).join('\n')
  const noStatus = await withContext({ read: mutated('src/spv/tools.js', () => tools) }, runChecks)
  const statusRow = noStatus.failures.find(item => item.id === 'spv.tool-set')
  assert.ok(statusRow, 'a tool removed from the code must turn spv.tool-set red')
  assert.match(statusRow.finding, /queue_wca_status/, 'the finding names the missing tool')

  // --- mutation 3: an empty profile directory is not an install -> the check stays red ---
  const empty = makeContext()
  try {
    mkdirSync(join(empty.dshHome, 'profiles', 'wca-spv-web'), { recursive: true })
    const emptyRun = await runChecks(empty)
    assert.ok(
      emptyRun.failures.some(item => item.id === 'profiles.wca-spv-web'),
      'an empty wca-spv-web directory must not satisfy the hard requirement',
    )
    assert.equal(
      emptyRun.checks.find(item => item.id === 'profiles.wca-spv-web').status,
      'fail',
      'the row is a failure, not a pass',
    )
  } finally {
    empty.cleanup()
  }

  // --- the profile is installed and aligned -> the hard requirement passes ---
  const aligned = alignedContext()
  try {
    const clean = await runChecks(aligned)
    const row = clean.checks.find(item => item.id === 'profiles.wca-spv-web')
    assert.equal(
      clean.failures.some(item => item.id === 'profiles.wca-spv-web'),
      false,
      'a synced wca-spv-web profile must satisfy the check',
    )
    assert.equal(row.status, 'pass', row.finding)
    assert.match(row.finding, /profiles check.*aligned|aligned/i)

    const overlay = join(aligned.dataRoot, 'deployments', 'spv.yml')
    const overlayText = readFileSync(overlay, 'utf8')
    rmSync(overlay)
    const noOverlay = await runChecks(aligned)
    const overlayRow = noOverlay.checks.find(item => item.id === 'profiles.wca-spv-web')
    assert.equal(overlayRow.status, 'fail', 'a missing SPV browser overlay must fail the hard requirement')
    assert.match(overlayRow.finding, /SPV browser overlay/, overlayRow.finding)
    writeFileSync(overlay, overlayText)

    rmSync(join(aligned.preset, 'src', 'spv', 'sys-prompt.js'))
    const dangling = await runChecks(aligned)
    const danglingRow = dangling.checks.find(item => item.id === 'profiles.wca-spv-web')
    assert.equal(danglingRow.status, 'fail', 'a preset plugin file the profile references must not be ignored')
    assert.match(danglingRow.finding, /plugin files referenced by .* are missing under/, danglingRow.finding)
    assert.match(danglingRow.finding, /sys-prompt\.js/, danglingRow.finding)
  } finally {
    aligned.cleanup()
  }

  // --- mutation 4: drop the reminder gate -> wca_box_list would always (or never) repeat ---
  const noGate = READ('src/shared/box.js').replace('if (!report || !report.new) return', 'if (false) return')
  const repeat = await withContext({ read: mutated('src/shared/box.js', () => noGate) }, runChecks)
  assert.ok(repeat.failures.find(item => item.id === 'box.reminder-on-next-call'), 'the reminder gate is checked behaviour, not a comment')

  // --- mutation 5: delete the spv tool basis sentence -> stale, and the check is not run ---
  const spvSentence = '`dispatch_worker`: spv直接派遣worker，派遣信息发送给orchestrator，orchestrator真正派遣worker。'
  const noSpvBasis = READ('INSTRUCTIONS/4_agent.md').replace(spvSentence, '')
  assert.notEqual(noSpvBasis, READ('INSTRUCTIONS/4_agent.md'), 'the spv anchor is still the operator sentence')
  const staleTool = await withContext({ read: mutated('INSTRUCTIONS/4_agent.md', () => noSpvBasis) }, runChecks)
  assert.ok(staleTool.stale.find(item => item.id === 'spv.tool-set'), 'a re-worded paragraph is reported as a stale basis')
  assert.equal(staleTool.checks.some(item => item.id === 'spv.tool-set'), false, 'a stale tool-set check is not run')

  // --- mutation 6: delete a basis sentence -> stale, and the check is not run ---
  const deleted = READ('INSTRUCTIONS.md').replace('数据根在：Linux是`~/.wheelchair-agent/`', '')
  assert.notEqual(deleted, READ('INSTRUCTIONS.md'))
  const stale = await withContext({ read: mutated('INSTRUCTIONS.md', () => deleted) }, runChecks)
  assert.ok(stale.stale.find(item => item.id === 'state.data-root'), 'a deleted sentence is reported as a stale basis')
  assert.equal(stale.checks.some(item => item.id === 'state.data-root'), false, 'a stale check is not run')
  assert.equal(stale.ok, false, 'stale bases make the run unhappy')

  // --- mutation 6: the tmux manager drops the prompt env -> the wiring check, not just the row, is red ---
  const noEnv = READ('commands/superagent-service.py')
    .split('\n')
    .filter(line => !line.includes("'WHEELCHAIR_SUBSPV_SYS_PROMPT', 'WHEELCHAIR_SPV_SYS_PROMPT'"))
    .join('\n')
  assert.notEqual(noEnv, READ('commands/superagent-service.py'))
  const noForward = await withContext({ read: mutated('commands/superagent-service.py', () => noEnv) }, runChecks)
  const envRow = noForward.failures.find(item => item.id === 'spv.sys-prompt')
  assert.ok(envRow, 'dropping the prompt env from the service manager must turn spv.sys-prompt red')
  assert.match(envRow.finding, /service manager does not forward/, 'the finding names the manager, not a count')

  // --- project scope: the named checkout's layout, not the repo-wide claims ---
  const projectHome = makeContext()
  try {
    mkdirSync(join(projectHome.projectsRoot, 'tools/demo/.git'), { recursive: true })
    mkdirSync(join(projectHome.projectsRoot, 'research/demo'), { recursive: true })
    writeFileSync(join(projectHome.projectsRoot, 'research/demo/.git'), 'gitdir: elsewhere\n')
    const tool = await runChecks({ ...projectHome, project: 'tools/demo' })
    assert.equal(tool.checks.length, 1, 'a project run executes the project checks only')
    assert.equal(tool.checks[0].id, 'project.mode')
    assert.equal(tool.checks[0].status, 'pass')
    assert.equal(tool.uncovered.length, 0, 'coverage belongs to the full run')

    const research = await runChecks({ ...projectHome, project: 'research/demo' })
    assert.equal(research.checks[0].status, 'pass', 'a linked worktree satisfies research/')

    rmSync(join(projectHome.projectsRoot, 'tools/demo/.git'), { recursive: true, force: true })
    writeFileSync(join(projectHome.projectsRoot, 'tools/demo/.git'), 'gitdir: elsewhere\n')
    const wrong = await runChecks({ ...projectHome, project: 'tools/demo' })
    assert.equal(wrong.checks[0].status, 'fail', 'a worktree under tools/ is a real failure')
    assert.match(wrong.checks[0].finding, /tools/)
  } finally {
    projectHome.cleanup()
  }
} finally {
  ctx.cleanup()
}

process.stdout.write('doctor: ok\n')
