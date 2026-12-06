import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { DSH_HOME, STATE_DIR, DATA_ROOT, PROJECTS_ROOT, PRESET_DIR, UsageError } from './io.js'
import { CHECKS, DoctorError, findCheck, runChecks } from '../shared/doctor.js'

const USAGE = `wheelchair-agent doctor — verify that INSTRUCTIONS still tells the truth about this checkout

Usage:
  wheelchair-agent doctor [--json] [--project <project>] [--basis-root <path>]
  wheelchair-agent doctor --list
  wheelchair-agent doctor --explain <id> [--basis-root <path>]
  wheelchair-agent doctor -h

Every check is anchored to one sentence in INSTRUCTIONS.md or INSTRUCTIONS/{4_agent,hook,reliability,webui}.md.
The sentence is located again at run time; if it is gone, the check is reported stale and is NOT run, so a
changed standard is never silently replaced by the doctor's own opinion.

Commands:
  (default)         run every check: PASS/FAIL/WARN <id> <finding> ← <file>:<line>
  --list            list every check id, what it verifies, and the INSTRUCTIONS line it is anchored to
  --explain <id>    print one check's basis sentence and its current result
  --json            machine-readable report (checks, failures, warnings, stale bases, uncovered claims)
  --project <name>  run the project-scoped checks for tools/<name> or research/<name>
  --basis-root <p>  read INSTRUCTIONS from checkout <p> instead of the current directory

Exit: 0 every check passed, 1 a check failed or a basis went stale, 2 the doctor itself is broken.

The INSTRUCTIONS files are read from the nearest checkout at or above the current directory; --basis-root
names one explicitly. -h and --list need no checkout, and a checkout with INSTRUCTIONS.md present but a
chapter missing is a stale basis, not a usage error.`

/** Parse the doctor flags. Booleans and value options are mixed, so `options()` is not a fit. */
function parse(argv) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '-h' || word === '--help') {
      parsed.help = true
      continue
    }
    if (word === '--json') {
      parsed.json = true
      continue
    }
    if (word === '--list') {
      parsed.list = true
      continue
    }
    if (word === '--explain' || word === '--project' || word === '--basis-root') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) throw new UsageError(`${word} needs a value`)
      parsed[word === '--basis-root' ? 'basisRoot' : word.slice(2)] = value
      index += 1
      continue
    }
    throw new UsageError(`unknown option ${JSON.stringify(word)} for "doctor"`)
  }
  if (parsed.json && parsed.list) throw new UsageError('--json and --list cannot be combined')
  if (parsed.explain !== undefined && (parsed.json || parsed.list || parsed.project !== undefined)) {
    throw new UsageError('--explain runs a single check; do not combine it with --json/--list/--project')
  }
  return parsed
}

/**
 * The checkout the INSTRUCTIONS files live in.
 *
 * An explicit `--basis-root` must hold INSTRUCTIONS.md: a typo otherwise turns every basis stale, which is
 * exactly the silent "0 checks" report this replaces. Without one, walk up from the current directory so
 * running the installed CLI from a subdirectory of the checkout still works. Outside every checkout there
 * is no basis to read: that is a usage error, not a report full of stale rows.
 */
function basisRoot(parsed) {
  if (parsed.basisRoot !== undefined) {
    const root = resolve(parsed.basisRoot)
    if (!existsSync(join(root, 'INSTRUCTIONS.md'))) {
      throw new UsageError(
        `no INSTRUCTIONS.md in ${root}: --basis-root must name the checkout that holds INSTRUCTIONS.md`,
      )
    }
    return root
  }
  const cwd = resolve(process.cwd())
  let dir = cwd
  for (;;) {
    if (existsSync(join(dir, 'INSTRUCTIONS.md'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new UsageError(
    `no INSTRUCTIONS.md in ${cwd} (or its parents): run doctor from the tool's checkout, or pass ` +
      '--basis-root <path>',
  )
}

/** Build the context every check receives. Only reads the checkout and the local dsh home. */
function context(parsed) {
  const root = basisRoot(parsed)
  return {
    root,
    dshHome: DSH_HOME,
    profileDir: join(DSH_HOME, 'profiles'),
    dataRoot: DATA_ROOT,
    stateDir: STATE_DIR,
    project: parsed.project ?? '',
    projectsRoot: PROJECTS_ROOT,
    env: process.env,
    presetRoot: PRESET_DIR,
  }
}

function printList() {
  for (const check of CHECKS) {
    process.stdout.write(`${check.id}  ${check.describe}  ← ${check.basis.file}:${check.basis.line}\n`)
  }
}

function printHelp() {
  process.stdout.write(`${USAGE}\n\nChecks:\n`)
  for (const check of CHECKS) {
    process.stdout.write(`  ${check.id}  ${check.describe}  ← ${check.basis.file}:${check.basis.line}\n`)
  }
}

/** One row line, in the format the operator reads: status, id, finding, anchor. */
function rowLine(row) {
  return `${row.status.toUpperCase()} ${row.id} ${row.finding} ← ${row.basis.file}:${row.basis.line}`
}

function printReport(report) {
  const lines = []
  for (const row of report.checks) lines.push(rowLine(row))
  lines.push('')
  lines.push(
    `${report.checks.length} checks: ${report.failures.length} failed, ` +
    `${report.warnings.length} warnings, ${report.stale.length} stale bases, ` +
    `${report.uncovered.length} INSTRUCTIONS claims not checked`,
  )
  if (report.failures.length) {
    lines.push('', 'failures:')
    for (const row of report.failures) lines.push(`  ${row.id}: ${row.finding}`)
  }
  if (report.stale.length) {
    lines.push('', 'stale bases (needs a human re-read):')
    for (const row of report.stale) lines.push(`  ${row.id}: ${row.reason}`)
  }
  if (report.warnings.length) {
    lines.push('', 'warnings:')
    for (const row of report.warnings) lines.push(`  ${row.id}: ${row.finding}`)
  }
  if (report.uncovered.length) {
    lines.push('', 'in INSTRUCTIONS but not checked:')
    for (const row of report.uncovered) lines.push(`  ${row.file}:${row.line} ${row.text}`)
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

async function printExplanation(check, parsed) {
  const report = await runChecks(context(parsed))
  const row = report.checks.find(item => item.id === check.id)
  const stale = report.stale.find(item => item.id === check.id)
  const lines = [
    check.id,
    `what: ${check.describe}`,
    `basis: ${check.basis.file}:${check.basis.line} "${check.basis.anchor}"`,
  ]
  if (row) {
    lines.push(`sentence: ${row.sentence}`)
    lines.push(`current: ${row.status.toUpperCase()} ${row.finding}`)
  } else if (stale) {
    lines.push(`current: STALE ${stale.reason}`)
  } else {
    lines.push('current: NOT RUN (this check is not part of a full run)')
  }
  process.stdout.write(`${lines.join('\n')}\n`)
  return row ? (row.status === 'fail' ? 1 : 0) : stale ? 1 : 0
}

/** `doctor`：按 INSTRUCTIONS 的每条可机判声明跑一次检查。 */
async function commandDoctor(argv) {
  const parsed = parse(argv)
  if (parsed.help) {
    printHelp()
    process.exit(0)
  }
  if (parsed.list) {
    printList()
    process.exit(0)
  }
  if (parsed.explain !== undefined) {
    const check = findCheck(parsed.explain)
    if (check === undefined) throw new UsageError(`unknown check id: ${JSON.stringify(parsed.explain)}`)
    process.exit(await printExplanation(check, parsed))
  }
  const report = await runChecks(context(parsed))
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    printReport(report)
  }
  process.exit(report.ok ? 0 : 1)
}

export { commandDoctor, DoctorError }
