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
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const READ = (relative) => readFileSync(join(ROOT, relative), 'utf8')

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
  // `hooks.event-set` left this list when e6ce5d1 documented the two missing hook events.
  'profiles.wca-spv-web',
  ...(SPV_RENAMED ? [] : ['spv.tool-set']),
  ...(SUBSPV_RENAMED ? [] : ['subspv.tool-set']),
].sort()
const HOME = mkdtempSync(join(tmpdir(), 'wheelchair-agent-doctor-cli-'))
for (const name of ['wca', 'wca-spv-tui', 'wca-subspv']) mkdirSync(join(HOME, 'profiles', name), { recursive: true })

function doctor(args) {
  return spawnSync(process.execPath, [join(ROOT, 'bin', 'wheelchair-agent.mjs'), 'doctor', ...args], {
    cwd: ROOT,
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
  const list = doctor(['--list'])
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /spv\.tool-set/, '--list names every check')
  assert.match(list.stdout, /INSTRUCTIONS\/4_agent\.md:32/, '--list prints each check\'s basis line')

  const json = doctor(['--json'])
  assert.equal(json.status, 1, 'the known failures exit 1')
  const report = JSON.parse(json.stdout)
  assert.equal(report.ok, false)
  assert.deepEqual(report.failures.map(item => item.id).sort(), KNOWN_FAILURES)
  assert.equal(report.stale.length, 0)
  assert.ok(Array.isArray(report.uncovered) && report.uncovered.length > 0)

  const human = doctor([])
  assert.equal(human.status, 1)
  assert.match(human.stdout, /^FAIL profiles\.wca-spv-web /m, 'one line per check: status, id, finding, anchor')
  assert.match(human.stdout, /← INSTRUCTIONS\/hook\.md:9/, 'the anchor is part of the line')
  assert.match(human.stdout, /in INSTRUCTIONS but not checked:/, 'the uncovered summary is not optional')

  const explain = doctor(['--explain', 'spv.tool-set'])
  assert.equal(explain.status, SPV_RENAMED ? 0 : 1)
  assert.match(explain.stdout, /basis: INSTRUCTIONS\/4_agent\.md:32/)
  assert.match(explain.stdout, new RegExp(`current: ${SPV_RENAMED ? 'PASS' : 'FAIL'} `))
  const help = doctor(['-h'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /doctor — verify that INSTRUCTIONS still tells the truth/)
  assert.match(help.stdout, /spv\.tool-set/, '-h keeps the full check list')

  assert.equal(doctor(['--explain', 'no.such.check']).status, 2, 'an unknown check id is a usage error (exit 2)')
  assert.equal(doctor(['--json', '--list']).status, 2, '--json and --list are exclusive')
  assert.equal(doctor(['--bogus']).status, 2, 'an unknown option exits 2')
  assert.match(doctor(['--bogus']).stderr, /doctor: /, 'exit-2 errors are prefixed with doctor:')

  mkdirSync(join(HOME, 'projects', 'tools', 'demo', '.git'), { recursive: true })
  const project = doctor(['--project', 'tools/demo'])
  assert.equal(project.status, 0, project.stdout + project.stderr)
  assert.match(project.stdout, /PASS project\.mode tools\/demo is a clone/)

  const badProject = doctor(['--project', 'somewhere/else'])
  assert.equal(badProject.status, 1, 'a project outside tools/ and research/ fails the project check')
} finally {
  rmSync(HOME, { recursive: true, force: true })
}

process.stdout.write('doctor cli: ok\n')
