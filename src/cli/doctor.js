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

Every check cites where it came from: an INSTRUCTIONS file (the root INSTRUCTIONS.md or a top-level
INSTRUCTIONS/*.md document) and the operator sentence, copied verbatim into the check. The citation is
provenance, not a run-time lookup — the sentence is never searched for, so rewording the prose cannot make a
check stale or skip it. Structural declarations a check audits (tool names, hook event sets, …) are still read
back from INSTRUCTIONS and compared, so deleting one can FAIL that check. The cited file (\`source.file\`) must
exist as a real INSTRUCTIONS file, or the check FAILs with that provenance instead of reporting a result.
Otherwise a check is PASS, FAIL or WARN from the code and local state it audits.

Commands:
  (default)         run every check: PASS/FAIL/WARN <id> <finding> ← <file> "<quote>"
  --list            list every check id, what it verifies, and its source
  --explain <id>    print one check's source quote and its current result
  --json            machine-readable report (checks, failures, warnings)
  --project <name>  run the project-scoped checks for tools/<name> or research/<name>
  --basis-root <p>  read the checkout from <p> instead of the current directory (the flag name is historical:
                    checks read the checkout's files, not just INSTRUCTIONS)

Exit: 0 every check passed, 1 a check failed, 2 the doctor itself is broken.

The checkout is found at the nearest directory at or above the current directory that has INSTRUCTIONS.md;
--basis-root names one explicitly. -h and --list need no checkout.`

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
 * The checkout the checks audit.
 *
 * An explicit `--basis-root` must hold INSTRUCTIONS.md, the checkout's marker file: a typo otherwise turns the
 * run into "this is not a checkout" confusion. Without one, walk up from the current directory so running the
 * installed CLI from a subdirectory of the checkout still works. Outside every checkout there is no checkout
 * to audit: that is a usage error, not a report full of skipped checks.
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

/** The provenance suffix every text row carries: the source file and the operator's sentence. */
function sourceText(source) {
  return `← ${source.file} "${source.quote}"`
}

function printList() {
  for (const check of CHECKS) {
    process.stdout.write(`${check.id}  ${check.describe}  ${sourceText(check.source)}\n`)
  }
}

function printHelp() {
  process.stdout.write(`${USAGE}\n\nChecks:\n`)
  for (const check of CHECKS) {
    process.stdout.write(`  ${check.id}  ${check.describe}  ${sourceText(check.source)}\n`)
  }
}

/** One row line, in the format the operator reads: status, id, finding, source. */
function rowLine(row) {
  return `${row.status.toUpperCase()} ${row.id} ${row.finding} ${sourceText(row.source)}`
}

function printReport(report) {
  const lines = []
  for (const row of report.checks) lines.push(rowLine(row))
  lines.push('')
  lines.push(`${report.checks.length} checks: ${report.failures.length} failed, ${report.warnings.length} warnings`)
  if (report.failures.length) {
    lines.push('', 'failures:')
    for (const row of report.failures) lines.push(`  ${row.id}: ${row.finding} ${sourceText(row.source)}`)
  }
  if (report.warnings.length) {
    lines.push('', 'warnings:')
    for (const row of report.warnings) lines.push(`  ${row.id}: ${row.finding} ${sourceText(row.source)}`)
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

async function printExplanation(check, parsed) {
  const report = await runChecks(context(parsed))
  const row = report.checks.find(item => item.id === check.id)
  const lines = [
    check.id,
    `what: ${check.describe}`,
    `source: ${check.source.file}`,
    `quote: ${check.source.quote}`,
  ]
  if (row) {
    lines.push(`current: ${row.status.toUpperCase()} ${row.finding}`)
  } else {
    lines.push('current: NOT RUN (this check is not part of a full run)')
  }
  process.stdout.write(`${lines.join('\n')}\n`)
  return row ? (row.status === 'fail' ? 1 : 0) : 0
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
