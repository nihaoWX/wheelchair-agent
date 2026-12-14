#!/usr/bin/env node
/**
 * tests/test-doctor.mjs — `doctor` reports the truth about this checkout, and each check family really checks.
 *
 * Two layers:
 *   - the golden run over the real checkout must report exactly the one known INSTRUCTIONS discrepancy
 *     (the missing wca-spv-web profile; HEAD already documents the two hook events, so that check passes).
 *     The tool sets are pinned to the authoritative code-side registered names, so a tree that has not renamed
 *     them fails too. If a real drift is "fixed" in the code or the document, this test is the place that says so;
 *   - every family is mutated in memory (never on disk) and its check must react: the hook event set, the spv
 *     tool set, the wca-spv-web profile and the reminder gate; a reworded or deleted INSTRUCTIONS sentence is
 *     provenance only, so the run stays identical and no check is skipped.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CHECKS, findCheck, instructionFiles, runChecks } from '../src/shared/doctor.js'
import { SPV_TOOL_FILES, SUBSPV_TOOL_FILES, findInstalledPreset } from '../src/shared/doctor/checks/agents.js'
import { syncProfiles } from '../src/spv/profiles.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const READ = (relative) => readFileSync(join(ROOT, relative), 'utf8')

/**
 * The engine's citation rule, reused so the suite can never be looser than the doctor: `source.file` must be
 * one of the files `instructionFiles()` returns and a regular file on disk. The old guard here was a second
 * copy of the rule: it accepted any `^INSTRUCTIONS(\.md|/)` path that existed, so an `INSTRUCTIONS/sub/x.md`
 * citation passed that guard while the doctor rejected it.
 */
const CITABLE_FILES = instructionFiles(ROOT)
function citationRejected(file) {
  if (!CITABLE_FILES.has(file)) return true
  try {
    return !statSync(join(ROOT, file)).isFile()
  } catch {
    return true
  }
}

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

/**
 * Like `withContext`, but with the upstream preset pinned for the call: the fidelity check reads it from disk (the
 * installed dsh), and a mutation test must exercise the comparison on any box, installed or not.
 */
async function withPinnedPreset(overrides, fn) {
  const previous = process.env.DSH_PRESET_ROOT
  const dir = mkdtempSync(join(tmpdir(), 'wheelchair-agent-preset-'))
  mkdirSync(join(dir, 'presets'), { recursive: true })
  writeFileSync(join(dir, 'presets', 'standard.patch.yml'), UPSTREAM)
  process.env.DSH_PRESET_ROOT = dir
  try {
    return await withContext(overrides, fn)
  } finally {
    if (previous === undefined) delete process.env.DSH_PRESET_ROOT
    else process.env.DSH_PRESET_ROOT = previous
    rmSync(dir, { recursive: true, force: true })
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
      DSH_SUPERAGENT_PLUGIN_DIR: join(ROOT, 'dsh-superagent'),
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

/**
 * The upstream preset the replica is compared with. `subspv.preset-verbatim` resolves it from the installed
 * dsh (this machine, CI, any checkout); a box with no global dsh install reports it as a finding, so the golden
 * run names that as a known discrepancy instead of pretending the check passed.
 */
const INSTALLED_PRESET = findInstalledPreset()
const PRESET_FOUND = INSTALLED_PRESET.source !== ''
/**
 * The upstream table the fidelity check compares against, for the mutation runs: the installed dsh where there is
 * one, else the copy `preset/profiles/wca-subspv.patch.yml` restates (the copy has to keep the upstream ids anyway,
 * and the golden run above still names `subspv.preset-verbatim` red on a box with no dsh).
 */
const UPSTREAM_PRESET =
  INSTALLED_PRESET.source !== '' ? INSTALLED_PRESET.source : READ('preset/profiles/wca-subspv.patch.yml')
const UPSTREAM = UPSTREAM_PRESET.slice(UPSTREAM_PRESET.indexOf('- id: preset-standard'))
const KNOWN_FAILURES = [
  ...BASE_FAILURES,
  // The tool-set checks must pass on this checkout. A red there is real drift between INSTRUCTIONS, the
  // registered tools and the scan lists; the mutations below prove each list is what makes its check pass.
  ...(PRESET_FOUND ? [] : ['subspv.preset-verbatim']),
].sort()
const ctx = makeContext()
try {
  const report = await runChecks(ctx)

  assert.deepEqual(report.failures.map(item => item.id).sort(), KNOWN_FAILURES, 'the golden run reports exactly the known discrepancies')
  assert.deepEqual(report.warnings.map(item => item.id).sort(), KNOWN_WARNINGS, 'no check warns any more')
  assert.equal('stale' in report, false, 'the engine has no stale state: provenance is never looked up')
  assert.equal('uncovered' in report, false, 'the engine has no coverage ledger')
  assert.equal(report.ok, false)
  assert.equal(report.checks.length, 48, 'the check inventory changed; update the golden test deliberately')

  // Every row cites one of the engine's INSTRUCTIONS files and the operator sentence the check was written
  // from. The file is a structural fact and must exist; the sentence is provenance, shown as the operator
  // wrote it. It is deliberately not compared with the file: rewording INSTRUCTIONS is a documentation
  // edit, not a doctor failure, so one changed character must not turn the suite red.
  for (const row of report.checks) {
    assert.ok(!citationRejected(row.source.file), `${row.id} cites ${row.source.file}, which the doctor would reject`)
    assert.ok(row.source.quote.length > 0, `${row.id} carries its operator sentence`)
  }

  // Every registered check, including the project-only one a full run does not execute, cites one of the
  // engine's INSTRUCTIONS files. The engine turns a broken citation into a failing row; this static pass also
  // covers `project.mode`, which the default 46-row report never reaches.
  for (const check of CHECKS) {
    assert.ok(!citationRejected(check.source.file), `${check.id} cites ${check.source.file}, which the doctor would reject`)
  }

  // The whitelist must be the engine's, not regex-plus-existsSync: this traversal spelling names a real file
  // under INSTRUCTIONS/ that the old guard accepted while the engine does not list it. Reverting to that loose
  // pair makes the last assertion pass instead of fail, so this probe is what keeps the two in step.
  const traversal = 'INSTRUCTIONS/../INSTRUCTIONS/4_agent.md'
  assert.ok(existsSync(join(ROOT, traversal)), 'the probe names a file that exists on disk')
  assert.equal(CITABLE_FILES.has(traversal), false, 'the engine whitelist does not list the traversal spelling')
  assert.equal(citationRejected(traversal), true, 'the suite rejects a citation the doctor rejects')
  const github = report.checks.find(item => item.id === 'deploy.github-repository')
  assert.equal(github.source.file, 'INSTRUCTIONS/audit.md')
  assert.match(github.source.quote, /worker在哪个subspv项目就是哪个仓/, 'the citation is the archived operator record')

  // --- the ledger availability check fails closed with a remedy when the binary cannot run ---
  const missingLedger = await withContext({ wcaToolsBin: join(tmpdir(), 'no-such-wca-tools') }, runChecks)
  const missingLedgerRow = missingLedger.checks.find(item => item.id === 'ledger.wca-tools-version')
  assert.equal(missingLedgerRow.status, 'fail', 'a missing wca-tools must fail the ledger check')
  assert.match(missingLedgerRow.finding, /WCA_TOOLS_BIN|reinstall/, 'the finding tells the operator how to fix it')

  // --- mutation 1: remove a documented event -> the set check names the missing id, by id (not by count) ---
  const hookDoc = READ('INSTRUCTIONS/hook.md').split('\n').filter(line => !line.startsWith('- `inbox.merged`')).join('\n')
  const noMerged = await withContext({ read: mutated('INSTRUCTIONS/hook.md', () => hookDoc) }, runChecks)
  const mergedRow = noMerged.failures.find(item => item.id === 'hooks.event-set')
  assert.ok(mergedRow, 'deleting a documented event must turn hooks.event-set red')
  assert.match(mergedRow.finding, /inbox\.merged/, 'the finding names the drifted id')

  // --- mutation 2: the scan list, not a hard-coded file, is what covers queue-status.js ---
  // queue_wca_status stays defined in its module; only the module is removed from the list the check
  // scans. That must turn the check red (naming the tool), and restoring the list must restore the pass.
  const queueStatusIndex = SPV_TOOL_FILES.indexOf('src/spv/queue-status.js')
  assert.notEqual(queueStatusIndex, -1, 'SPV_TOOL_FILES names the module that registers queue_wca_status')
  SPV_TOOL_FILES.splice(queueStatusIndex, 1)
  try {
    const withoutQueueStatus = await withContext({}, runChecks)
    const statusRow = withoutQueueStatus.failures.find(item => item.id === 'spv.tool-set')
    assert.ok(statusRow, 'dropping queue-status.js from the spv scan list must turn spv.tool-set red')
    assert.match(statusRow.finding, /queue_wca_status/, 'the finding names the tool the scan list would miss')
  } finally {
    SPV_TOOL_FILES.splice(queueStatusIndex, 0, 'src/spv/queue-status.js')
  }
  const restoredSpv = await withContext({}, runChecks)
  assert.equal(
    restoredSpv.failures.some(item => item.id === 'spv.tool-set'),
    false,
    'restoring queue-status.js to the spv scan list restores the pass',
  )

  // The same contract on the subspv side: a module that registers a shared tool must be in its list.
  const dispatchIndex = SUBSPV_TOOL_FILES.indexOf('src/spv/dispatch.js')
  assert.notEqual(dispatchIndex, -1, 'SUBSPV_TOOL_FILES names the module that registers message_worker')
  SUBSPV_TOOL_FILES.splice(dispatchIndex, 1)
  try {
    const withoutDispatch = await withContext({}, runChecks)
    const dispatchRow = withoutDispatch.failures.find(item => item.id === 'subspv.tool-set')
    assert.ok(dispatchRow, 'dropping dispatch.js from the subspv scan list must turn subspv.tool-set red')
    assert.match(dispatchRow.finding, /message_worker/, 'the finding names the tool the scan list would miss')
  } finally {
    SUBSPV_TOOL_FILES.splice(dispatchIndex, 0, 'src/spv/dispatch.js')
  }
  const restoredSubspv = await withContext({}, runChecks)
  assert.equal(
    restoredSubspv.failures.some(item => item.id === 'subspv.tool-set'),
    false,
    'restoring dispatch.js to the subspv scan list restores the pass',
  )

  // An unreadable spv tool module is a finding, not a pass: the list names it and the check must say so.
  const ghostSpvRun = await withContext({ read: mutated('src/spv/queue-status.js', () => null) }, runChecks)
  const ghostSpvRow = ghostSpvRun.failures.find(item => item.id === 'spv.tool-set')
  assert.ok(ghostSpvRow, 'an unreadable spv tool module must turn spv.tool-set red')
  assert.match(ghostSpvRow.finding, /src\/spv\/queue-status\.js/, 'the finding names the module, not a count')

  // --- mutation 2b: re-enable one removed native tool group -> subspv.native-tools-off names it ---
  const profileTemplate = 'preset/profiles/wca-subspv.patch.yml'
  const goalRowText = [
    '      - id: tool-goal',
    '        name: "@deepseek-ai/dsh-tool-goal"',
    '        disabled: true',
  ].join('\n')
  const enabledGoal = READ(profileTemplate).replace(goalRowText, '      - id: tool-goal\n        name: "@deepseek-ai/dsh-tool-goal"')
  assert.notEqual(enabledGoal, READ(profileTemplate), 'the tool-goal row is disabled in the template')
  const goalRun = await withPinnedPreset({ read: mutated(profileTemplate, () => enabledGoal) }, runChecks)
  const goalOff = goalRun.failures.find(item => item.id === 'subspv.native-tools-off')
  assert.ok(goalOff, 're-enabling a removed tool group must turn subspv.native-tools-off red')
  assert.match(goalOff.finding, /tool-goal/, 'the finding names the re-enabled group')

  // Removing the whole preset-standard override puts every native group back; the check must say so.
  const noPreset = READ(profileTemplate).replace(/\n- id: preset-standard\n[\s\S]*$/, '\n')
  assert.notEqual(noPreset, READ(profileTemplate), 'the template carries the preset-standard override')
  const presetRun = await withPinnedPreset({ read: mutated(profileTemplate, () => noPreset) }, runChecks)
  const presetOff = presetRun.failures.find(item => item.id === 'subspv.native-tools-off')
  assert.ok(presetOff, 'dropping the preset override must turn subspv.native-tools-off red')
  assert.match(presetOff.finding, /preset-standard/, 'the finding names the missing override')

  // --- mutation 2c: damage the replica -> subspv.preset-verbatim names what changed ---
  // The review's own mutation: delete `- id: tool-fs` from the copy and the session loses read/write/edit while
  // every other check stays green. The fidelity gate must name the missing id instead.
  const fsRow = '      - id: tool-fs\n        name: "@deepseek-ai/dsh-tool-fs"\n'
  const noFs = READ(profileTemplate).replace(fsRow, '')
  assert.notEqual(noFs, READ(profileTemplate), 'the replica carries the tool-fs row')
  const fsRun = await withPinnedPreset({ read: mutated(profileTemplate, () => noFs) }, runChecks)
  const fsMiss = fsRun.failures.find(item => item.id === 'subspv.preset-verbatim')
  assert.ok(fsMiss, 'deleting a required replica id must turn subspv.preset-verbatim red')
  assert.match(fsMiss.finding, /missing from the replica: tool-fs/, 'the finding names the missing id')

  // Swapping two rows keeps every id but changes what runs around what; the order assertion must react.
  const jobsRows = '      - id: tool-jobs\n        name: "@deepseek-ai/dsh-tool-jobs"\n'
  const scheduleRows = '      - id: tool-schedule\n        name: "@deepseek-ai/dsh-tool-schedule"\n        disabled: true\n'
  const swapped = READ(profileTemplate)
    .replace(jobsRows, '\u0000')
    .replace(scheduleRows, jobsRows)
    .replace('\u0000', scheduleRows)
  assert.notEqual(swapped, READ(profileTemplate), 'the replica carries both rows in upstream order')
  const swapRun = await withPinnedPreset({ read: mutated(profileTemplate, () => swapped) }, runChecks)
  const swapRow = swapRun.failures.find(item => item.id === 'subspv.preset-verbatim')
  assert.ok(swapRow, 'reordering replica rows must turn subspv.preset-verbatim red')
  assert.match(swapRow.finding, /out of order/, 'the finding says the copy is out of order')

  // A row that keeps its id but loads a different plugin is the silent variant: the id set still matches.
  const renamedName = READ(profileTemplate).replace(
    'name: "@deepseek-ai/dsh-tool-fs"',
    'name: "@deepseek-ai/dsh-tool-fs-search"',
  )
  assert.notEqual(renamedName, READ(profileTemplate))
  const renamedRun = await withPinnedPreset({ read: mutated(profileTemplate, () => renamedName) }, runChecks)
  const renamedNameRow = renamedRun.failures.find(item => item.id === 'subspv.preset-verbatim')
  assert.ok(renamedNameRow, 'a row that loads a different plugin must turn subspv.preset-verbatim red')
  assert.match(renamedNameRow.finding, /no longer load the upstream plugin/, 'the finding names the renamed row')

  // --- mutation 2d: the real subspv tool modules are read, and a missing one fails loudly ---
  // `readRepoFile` answers null for a missing file, and `null + '…'` used to become the string "null…", which the
  // old `tools === ''` guard never caught. A module that cannot be read must be a finding, not a pass.
  const ghostRun = await withContext({ read: mutated('src/spv/subspv-tools.js', () => null) }, runChecks)
  const ghostRow = ghostRun.failures.find(item => item.id === 'subspv.tool-set')
  assert.ok(ghostRow, 'an unreadable subspv tool module must turn subspv.tool-set red')
  assert.match(ghostRow.finding, /src\/spv\/subspv-tools\.js/, 'the finding names the module, not a count')

  // The tool-set check reads the module that actually declares the tools: emptying it must be drift, not a pass.
  const noHostTools = await withContext(
    { read: (relative) => (relative === 'src/spv/subspv-tools.js' ? '' : READ(relative)) },
    runChecks,
  )
  assert.ok(
    noHostTools.failures.some(item => item.id === 'subspv.tool-set'),
    'the check reads the real subspv module, so emptying it must fail',
  )

  // --- mutation 2e: the tool-list heading is renamed -> the list is still found, not silently empty ---
  // The operator edits `4_agent.md` by hand; the review renamed this heading and hit a hard FAIL. A renamed
  // heading must still yield the tool table, so the check keeps auditing instead of passing on an empty list.
  for (const heading of ['新增的 `wheelchair-agent` 自定义工具：', '## 自定义工具:', 'wheelchair-agent 工具:']) {
    const renamedHeading = await withContext(
      { read: mutated('INSTRUCTIONS/4_agent.md', text => text.replace('新增的wheelchair_agent工具：', heading)) },
      runChecks,
    )
    assert.equal(
      renamedHeading.checks.map(item => `${item.id}:${item.status}`).join(),
      report.checks.map(item => `${item.id}:${item.status}`).join(),
      `renaming the tool heading to ${heading} must not change any verdict`,
    )
    assert.equal(
      renamedHeading.failures.some(item => item.id === 'subspv.tool-set'),
      false,
      `renaming the tool heading to ${heading} must still find the six tools`,
    )
  }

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

    // A profile that still links the pre-vendoring ~/opt copy (or any other path) is a real finding.
    const wcaFile = join(aligned.dshHome, 'profiles', 'wca', 'package.json')
    const wcaText = readFileSync(wcaFile, 'utf8')
    const wcaManifest = JSON.parse(wcaText)
    wcaManifest.dependencies['dsh-superagent'] = 'link:/outside/dsh-superagent'
    writeFileSync(wcaFile, `${JSON.stringify(wcaManifest, null, 2)}\n`)
    const foreign = await runChecks(aligned)
    const foreignRow = foreign.checks.find(item => item.id === 'profiles.dsh-superagent')
    assert.equal(foreignRow.status, 'fail', 'a profile link outside the vendored checkout must fail')
    assert.match(foreignRow.finding, /instead of the vendored/, foreignRow.finding)
    writeFileSync(wcaFile, wcaText)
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
  // Rewording is anchored on the bullet, never on the operator's exact sentence: that sentence is provenance,
  // and pinning it here would re-introduce the run-time matching this design removes.
  const agentDoc = READ('INSTRUCTIONS/4_agent.md')
  const spvBullet = agentDoc.split('\n').find(line => line.startsWith('- `dispatch_worker`:'))
  assert.ok(spvBullet, 'the spv工具 section still has its dispatch_worker bullet')
  const sentenceEnd = spvBullet.indexOf('。')
  assert.ok(sentenceEnd > 0, 'the dispatch_worker bullet still has a sentence')
  const rewordedBullet = `${spvBullet.slice(0, sentenceEnd)}（措辞无关）${spvBullet.slice(sentenceEnd)}`
  assert.notEqual(rewordedBullet, spvBullet)
  const rewordedAgent = await withContext(
    { read: mutated('INSTRUCTIONS/4_agent.md', text => text.replace(spvBullet, rewordedBullet)) },
    runChecks,
  )
  assert.deepEqual(STATUSES(rewordedAgent), STATUSES(report), 'reworded prose must not change any verdict')
  assert.equal('stale' in rewordedAgent, false)

  const deletedAgent = await withContext(
    { read: mutated('INSTRUCTIONS/4_agent.md', text => text.replace(`${spvBullet}\n`, '')) },
    runChecks,
  )
  assert.deepEqual(
    deletedAgent.checks.map(item => item.id),
    report.checks.map(item => item.id),
    'a deleted sentence must not skip any check',
  )
  const deletedToolRow = deletedAgent.failures.find(item => item.id === 'spv.tool-set')
  assert.ok(deletedToolRow, 'deleting the whole dispatch_worker bullet must turn spv.tool-set red')
  assert.match(deletedToolRow.finding, /drifted: .*dispatch_worker/, 'the finding names the drifted tool')
  assert.equal('stale' in deletedAgent, false, 'a deleted sentence must not create stale checks')

  // --- citation guard: a missing or non-INSTRUCTIONS source file is a FAIL, with its provenance ---
  const guarded = findCheck('state.data-root')
  assert.equal(report.checks.find(item => item.id === 'state.data-root').status, 'pass', 'a real citation passes')
  const realSourceFile = guarded.source.file
  try {
    guarded.source.file = 'INSTRUCTIONS/does-not-exist.md'
    const forged = await withContext({}, runChecks)
    const forgedRow = forged.checks.find(item => item.id === 'state.data-root')
    assert.equal(forgedRow.status, 'fail', 'a check citing a missing file must FAIL, not pass or go stale')
    assert.match(forgedRow.finding, /INSTRUCTIONS\/does-not-exist\.md does not exist/)
    assert.equal(forgedRow.source.file, 'INSTRUCTIONS/does-not-exist.md', 'the forged provenance is still printed')
    assert.equal(forged.ok, false)
    assert.equal('stale' in forged, false)

    guarded.source.file = 'src/shared/box.js'
    const outside = await withContext({}, runChecks)
    const outsideRow = outside.checks.find(item => item.id === 'state.data-root')
    assert.equal(outsideRow.status, 'fail', 'a check citing a repo file outside INSTRUCTIONS must FAIL')
    assert.match(outsideRow.finding, /src\/shared\/box\.js is not an INSTRUCTIONS file/)

    const projectCheck = findCheck('project.mode')
    const realProjectFile = projectCheck.source.file
    const projectGuardHome = makeContext()
    try {
      mkdirSync(join(projectGuardHome.projectsRoot, 'tools/demo/.git'), { recursive: true })
      projectCheck.source.file = 'INSTRUCTIONS/does-not-exist.md'
      const forgedProject = await runChecks({ ...projectGuardHome, project: 'tools/demo' })
      assert.equal(forgedProject.checks.length, 1, 'a project run executes project.mode only')
      assert.equal(forgedProject.checks[0].id, 'project.mode')
      assert.equal(forgedProject.checks[0].status, 'fail', 'the project-only check is inside the guard too')
      assert.match(forgedProject.checks[0].finding, /does-not-exist\.md/)
      assert.equal(forgedProject.ok, false)
    } finally {
      projectCheck.source.file = realProjectFile
      projectGuardHome.cleanup()
    }
  } finally {
    guarded.source.file = realSourceFile
  }

  // --- the quote is never compared: a sentence the file does not contain changes no verdict ---
  const quoted = findCheck('state.data-root')
  const realQuote = quoted.source.quote
  try {
    quoted.source.quote = '这句话不在 INSTRUCTIONS.md 里，doctor 也不该去找它'
    const unknownQuote = await withContext({}, runChecks)
    assert.deepEqual(STATUSES(unknownQuote), STATUSES(report), 'an unknown quote must not change any verdict')
    assert.equal(unknownQuote.ok, report.ok)
    assert.equal(
      unknownQuote.checks.find(item => item.id === 'state.data-root').source.quote,
      quoted.source.quote,
      'the quote is reported verbatim, without a lookup',
    )
    assert.equal('stale' in unknownQuote, false)
  } finally {
    quoted.source.quote = realQuote
  }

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
