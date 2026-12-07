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
 *     tool set, the wca-spv-web profile and the reminder gate; a reworded or deleted INSTRUCTIONS sentence is
 *     provenance only, so the run stays identical and no check is skipped.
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
// missing `wca-spv-web` profile is the one discrepancy the operator has not settled yet.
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
const KNOWN_WARNINGS = []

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
  assert.deepEqual(report.warnings.map(item => item.id).sort(), KNOWN_WARNINGS, 'no check warns any more')
  assert.equal('stale' in report, false, 'the engine has no stale state: provenance is never looked up')
  assert.equal('uncovered' in report, false, 'the engine has no coverage ledger')
  assert.equal(report.ok, false)
  assert.equal(report.checks.length, 45, 'the check inventory changed; update the golden test deliberately')

  // Every row cites the INSTRUCTIONS file and the operator sentence the check was written from.
  for (const row of report.checks) {
    assert.match(row.source.file, /^INSTRUCTIONS(\.md|\/)/, `${row.id} names its INSTRUCTIONS file`)
    assert.ok(row.source.quote.length > 0, `${row.id} carries its operator sentence`)
  }
  // Provenance is not verified at run time, so this is the only guard against a fabricated citation:
  // every quote must be a sentence of the file it names (one changed character fails the whole suite).
  const normalize = (text) => text.replace(/\s+/g, ' ').trim()
  for (const row of report.checks) {
    assert.ok(
      normalize(READ(row.source.file)).includes(normalize(row.source.quote)),
      `${row.id} quotes a sentence that ${row.source.file} does not contain`,
    )
  }
  const github = report.checks.find(item => item.id === 'deploy.github-repository')
  assert.equal(github.source.file, 'INSTRUCTIONS/audit.md')
  assert.match(github.source.quote, /worker在哪个subspv项目就是哪个仓/, 'the citation is the archived operator record')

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

  // --- mutation 2b: re-enable one removed native tool group -> subspv.native-tools-off names it ---
  const profileTemplate = 'preset/profiles/wca-subspv.patch.yml'
  const goalRowText = [
    '      - id: tool-goal',
    '        name: "@deepseek-ai/dsh-tool-goal"',
    '        disabled: true',
  ].join('\n')
  const enabledGoal = READ(profileTemplate).replace(goalRowText, '      - id: tool-goal\n        name: "@deepseek-ai/dsh-tool-goal"')
  assert.notEqual(enabledGoal, READ(profileTemplate), 'the tool-goal row is disabled in the template')
  const goalRun = await withContext({ read: mutated(profileTemplate, () => enabledGoal) }, runChecks)
  const goalOff = goalRun.failures.find(item => item.id === 'subspv.native-tools-off')
  assert.ok(goalOff, 're-enabling a removed tool group must turn subspv.native-tools-off red')
  assert.match(goalOff.finding, /tool-goal/, 'the finding names the re-enabled group')

  // Removing the whole preset-standard override puts every native group back; the check must say so.
  const noPreset = READ(profileTemplate).replace(/\n- id: preset-standard\n[\s\S]*$/, '\n')
  assert.notEqual(noPreset, READ(profileTemplate), 'the template carries the preset-standard override')
  const presetRun = await withContext({ read: mutated(profileTemplate, () => noPreset) }, runChecks)
  const presetOff = presetRun.failures.find(item => item.id === 'subspv.native-tools-off')
  assert.ok(presetOff, 'dropping the preset override must turn subspv.native-tools-off red')
  assert.match(presetOff.finding, /preset-standard/, 'the finding names the missing override')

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

  // --- provenance, not matching: editing or deleting an INSTRUCTIONS sentence changes nothing at run time ---
  const STATUSES = run => run.checks.map(item => `${item.id}:${item.status}`)
  const reworded = await withContext(
    { read: mutated('INSTRUCTIONS.md', text => text.replace('数据根在：Linux是`~/.wheelchair-agent/`', '数据根在：Linux 是 `~/.wheelchair-agent/`')) },
    runChecks,
  )
  assert.deepEqual(STATUSES(reworded), STATUSES(report), 'a reworded sentence must not change any verdict')
  assert.equal('stale' in reworded, false, 'a reworded sentence must not create stale checks')
  assert.ok(reworded.checks.some(item => item.id === 'state.data-root'), 'the check still runs')

  const deleted = await withContext(
    { read: mutated('INSTRUCTIONS.md', text => text.replace('数据根在：Linux是`~/.wheelchair-agent/`', '')) },
    runChecks,
  )
  assert.deepEqual(STATUSES(deleted), STATUSES(report), 'a deleted sentence must not change any verdict')
  assert.ok(deleted.checks.some(item => item.id === 'state.data-root'), 'the check still runs after the sentence is gone')

  // `spv.tool-set` really audits the documented tool list, so prose edits must not move it while deleting the
  // bullet does (that is a genuine doc/code drift, not a skipped check). Neither case may create a stale row.
  const spvSentence = '`dispatch_worker`: spv直接派遣worker，派遣信息发送给orchestrator，orchestrator真正派遣worker。'
  assert.ok(READ('INSTRUCTIONS/4_agent.md').includes(spvSentence), 'the tool sentence is still in the document')
  const rewordedAgent = await withContext(
    {
      read: mutated('INSTRUCTIONS/4_agent.md', text =>
        text.replace(spvSentence, spvSentence.replace('真正派遣worker', '真正地派遣 worker'))),
    },
    runChecks,
  )
  assert.deepEqual(STATUSES(rewordedAgent), STATUSES(report), 'reworded prose must not change any verdict')
  assert.equal('stale' in rewordedAgent, false)

  const deletedAgent = await withContext(
    { read: mutated('INSTRUCTIONS/4_agent.md', text => text.replace(spvSentence, '')) },
    runChecks,
  )
  assert.deepEqual(
    deletedAgent.checks.map(item => item.id),
    report.checks.map(item => item.id),
    'a deleted sentence must not skip any check',
  )
  assert.ok(deletedAgent.checks.some(item => item.id === 'spv.tool-set'), 'the tool-set check still runs')
  assert.equal('stale' in deletedAgent, false, 'a deleted sentence must not create stale checks')

  // --- mutation 5: the tmux manager drops the prompt env -> the wiring check, not just the row, is red ---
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
    assert.equal('stale' in tool, false)
    assert.equal('uncovered' in tool, false)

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
