#!/usr/bin/env node
/**
 * tests/test-doctor-cli.mjs — the `wheelchair-agent doctor` operator surface.
 *
 * Covers the modes the operator actually uses: the human report (exit 1 with the known failures), --json,
 * --list, --explain, -h, --project, and the exit-2 contract for a doctor that is itself broken or misused.
 * DSH_HOME is a throwaway home with three profiles, so the result does not depend on this machine's install.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CHECKS, instructionFiles } from '../src/shared/doctor.js'
import { findInstalledPreset } from '../src/shared/doctor/checks/agents.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const READ = (relative) => readFileSync(join(ROOT, relative), 'utf8')

/** The engine's citation rule, so the CLI report is held to the same whitelist as the engine. */
const CITABLE_FILES = instructionFiles(ROOT)
function citationRejected(file) {
  if (!CITABLE_FILES.has(file)) return true
  try {
    return !statSync(join(ROOT, file)).isFile()
  } catch {
    return true
  }
}

function hasTools(files, names) {
  const source = files.map(relative => READ(relative)).join('\n')
  return names.every(name => source.includes(`name: '${name}'`))
}

const SPV_RENAMED = hasTools(['src/spv/tools.js', 'src/spv/ticket-command.js', 'src/shared/box-tools.js'], [
  'dispatch_worker', 'dispatch_subspv', 'message_subspv', 'queue_wca_status', 'stop_ticket',
  'wca_box_list', 'wca_box_add', 'wca_box_resolve',
])
const SUBSPV_RENAMED = hasTools(['src/subspv/tools.js', 'src/spv/ticket-command.js', 'src/shared/box-tools.js'], [
  'dispatch_worker', 'message_spv', 'runtime_status', 'stop_ticket', 'wca_box_list', 'wca_box_add', 'wca_box_resolve',
])
const KNOWN_FAILURES = [
  // `hooks.event-set` left this list when e6ce5d1 documented the two missing hook events.
  'profiles.wca-spv-web',
  ...(SPV_RENAMED ? [] : ['spv.tool-set']),
  ...(SUBSPV_RENAMED ? [] : ['subspv.tool-set']),
  // `subspv.preset-verbatim` compares the replica with the installed dsh; a box with no global install
  // (CI) reports that as a finding rather than pretending the copy is verified.
  ...(findInstalledPreset().source === '' ? ['subspv.preset-verbatim'] : []),
].sort()
const HOME = mkdtempSync(join(tmpdir(), 'wheelchair-agent-doctor-cli-'))
for (const name of ['wca', 'wca-spv-tui', 'wca-subspv']) mkdirSync(join(HOME, 'profiles', name), { recursive: true })
const OUTSIDE = join(HOME, 'outside')
mkdirSync(OUTSIDE, { recursive: true })

function doctor(args, cwd = ROOT) {
  return spawnSync(process.execPath, [join(ROOT, 'bin', 'wheelchair-agent.mjs'), 'doctor', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      DSH_HOME: HOME,
      WHEELCHAIR_AGENT_HOME: join(HOME, 'data'),
      SPV_PROJECTS_ROOT: join(HOME, 'projects'),
    },
  })
}

try {
  const noCheckout = doctor([], OUTSIDE)
  assert.equal(noCheckout.status, 2, 'outside every checkout doctor is a usage error')
  assert.match(
    noCheckout.stderr,
    /no INSTRUCTIONS\.md in .* \(or its parents\): run doctor from the tool's checkout, or pass --basis-root <path>/,
  )
  assert.equal(noCheckout.stdout, '', 'no check report is printed without a checkout')

  const listOutside = doctor(['--list'], OUTSIDE)
  assert.equal(listOutside.status, 0, '--list needs no basis files')
  assert.match(listOutside.stdout, /spv\.tool-set/)

  const helpOutside = doctor(['-h'], OUTSIDE)
  assert.equal(helpOutside.status, 0, '-h needs no basis files')
  assert.match(helpOutside.stdout, /doctor — verify that INSTRUCTIONS still tells the truth/)

  const list = doctor(['--list'])
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /spv\.tool-set/, '--list names every check')
  assert.match(list.stdout, /← INSTRUCTIONS\/4_agent\.md "/, '--list prints each check\'s source file and sentence')

  const json = doctor(['--json'])
  assert.equal(json.status, 1, 'the known failures exit 1')
  const report = JSON.parse(json.stdout)
  assert.equal(report.ok, false)
  assert.deepEqual(report.failures.map(item => item.id).sort(), KNOWN_FAILURES)
  assert.equal('stale' in report, false, 'the JSON report has no stale state')
  assert.equal('uncovered' in report, false, 'the JSON report has no coverage ledger')
  for (const row of report.checks) {
    assert.ok(!citationRejected(row.source.file), `${row.id} cites ${row.source.file}, which the doctor would reject`)
    assert.ok(row.source.quote.length > 0)
  }
  // The static pass covers `project.mode` too, which the default report never reaches.
  for (const check of CHECKS) {
    assert.ok(!citationRejected(check.source.file), `${check.id} cites ${check.source.file}, which the doctor would reject`)
  }

  const human = doctor([])
  assert.equal(human.status, 1)
  assert.match(human.stdout, /^FAIL profiles\.wca-spv-web /m, 'one line per check: status, id, finding, source')
  assert.match(human.stdout, /← INSTRUCTIONS\/hook\.md "/, 'the source file is part of the line')
  assert.match(human.stdout, /← INSTRUCTIONS\/4_agent\.md "`dispatch_worker`: spv直接派遣worker/, 'the operator sentence is part of the line')
  assert.match(human.stdout, /\b46 checks:/, 'the default report covers every check')

  const fromBasis = doctor(['--basis-root', ROOT], OUTSIDE)
  assert.equal(fromBasis.status, human.status, '--basis-root reproduces the checkout run')
  assert.equal(fromBasis.stdout, human.stdout, '--basis-root reads the same checkout files from outside')

  const empty = join(HOME, 'empty-basis')
  mkdirSync(empty, { recursive: true })
  const emptyBasis = doctor(['--basis-root', empty], OUTSIDE)
  assert.equal(emptyBasis.status, 2, 'a --basis-root without INSTRUCTIONS.md is a usage error')
  assert.match(emptyBasis.stderr, /no INSTRUCTIONS\.md in .*--basis-root must name the checkout/)

  const explain = doctor(['--explain', 'spv.tool-set'])
  assert.equal(explain.status, SPV_RENAMED ? 0 : 1)
  assert.match(explain.stdout, /source: INSTRUCTIONS\/4_agent\.md/)
  assert.match(explain.stdout, /quote: `dispatch_worker`: spv直接派遣worker/)
  assert.match(explain.stdout, new RegExp(`current: ${SPV_RENAMED ? 'PASS' : 'FAIL'} `))
  const explainOutside = doctor(['--explain', 'spv.tool-set', '--basis-root', ROOT], OUTSIDE)
  assert.equal(explainOutside.status, explain.status, '--explain accepts --basis-root')
  assert.equal(explainOutside.stdout, explain.stdout)
  const help = doctor(['-h'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /doctor — verify that INSTRUCTIONS still tells the truth/)
  assert.match(help.stdout, /spv\.tool-set/, '-h keeps the full check list')
  assert.match(
    help.stdout,
    /an INSTRUCTIONS file \(the root INSTRUCTIONS\.md or a top-level/,
    '-h names the citation whitelist the engine enforces',
  )
  assert.match(
    help.stdout,
    /Structural declarations a check audits .* are still read\s+back from INSTRUCTIONS and compared/s,
    '-h says structural declarations are still read back, not that every verdict is code-only',
  )
  assert.match(
    help.stdout,
    /The cited file \(`source\.file`\) must\s+exist as a real INSTRUCTIONS file, or the check FAILs/s,
    '-h states the missing-citation guard',
  )
  assert.doesNotMatch(help.stdout, /purely from the code and local state/, 'the old false claim is gone')

  assert.equal(doctor(['--explain', 'no.such.check']).status, 2, 'an unknown check id is a usage error (exit 2)')
  assert.equal(doctor(['--json', '--list']).status, 2, '--json and --list are exclusive')
  assert.equal(doctor(['--bogus']).status, 2, 'an unknown option exits 2')
  assert.match(doctor(['--bogus']).stderr, /doctor: /, 'exit-2 errors are prefixed with doctor:')

  mkdirSync(join(HOME, 'projects', 'tools', 'demo', '.git'), { recursive: true })
  const project = doctor(['--project', 'tools/demo'])
  assert.equal(project.status, 0, project.stdout + project.stderr)
  assert.match(project.stdout, /PASS project\.mode tools\/demo is a clone/)

  const projectOutside = doctor(['--project', 'tools/demo', '--basis-root', ROOT], OUTSIDE)
  assert.equal(projectOutside.status, 0, projectOutside.stdout + projectOutside.stderr)
  assert.match(projectOutside.stdout, /PASS project\.mode tools\/demo is a clone/)

  const badProject = doctor(['--project', 'somewhere/else'])
  assert.equal(badProject.status, 1, 'a project outside tools/ and research/ fails the project check')
} finally {
  rmSync(HOME, { recursive: true, force: true })
}

process.stdout.write('doctor cli: ok\n')
