/**
 * The doctor engine: run every check and report what failed.
 *
 * Every check carries `source: { file, quote }` — where its rule comes from: the INSTRUCTIONS file and the
 * operator's sentence the check was written from. The sentence is documentation, never a run-time lookup: the
 * engine never looks the quote up in the file, so rewording INSTRUCTIONS cannot make a check stale or skip
 * it. The file itself is a run-time guard: a check that cites a file which does not exist, or is not part of
 * INSTRUCTIONS, FAILs with that provenance rather than being reported as a healthy check. A check is
 * otherwise PASS, FAIL or WARN from the code and local state it audits.
 *
 * There is deliberately no "N INSTRUCTIONS claims not checked" ledger: coverage used to be computed by
 * intersecting each check's located anchor range with INSTRUCTIONS paragraphs, and with anchors gone any
 * coverage number would have to re-introduce exactly the run-time text matching this design removes (and the
 * old number counted paragraphs, not claims). Which claims exist and whether a check covers one is an
 * INSTRUCTIONS-maintenance question tracked in `INSTRUCTIONS/audit.md`; the doctor only states, per check,
 * which sentence it came from, and the test suite proves the named file exists (never that the sentence is
 * still in it — that is the same run-time matching this design removes).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { CHECKS as AGENT_CHECKS } from './checks/agents.js'
import { CHECKS as HOOK_CHECKS } from './checks/hooks.js'
import { CHECKS as INSTRUCTION_CHECKS } from './checks/instructions.js'
import { CHECKS as LEDGER_CHECKS } from './checks/ledger.js'
import { CHECKS as PROJECT_CHECKS } from './checks/project.js'
import { CHECKS as PROMPT_CHECKS } from './checks/prompts.js'
import { CHECKS as RELIABILITY_CHECKS } from './checks/reliability.js'
import { CHECKS as WEBUI_CHECKS } from './checks/webui.js'

/** A doctor defect (a check without provenance, a crashed check) — the CLI exits 2 for it. */
export class DoctorError extends Error {}

/** All checks, in a stable order: CLI commands, then the role/hook/reliability/webui families. */
export const CHECKS = [
  ...INSTRUCTION_CHECKS,
  ...AGENT_CHECKS,
  ...PROMPT_CHECKS,
  ...HOOK_CHECKS,
  ...LEDGER_CHECKS,
  ...RELIABILITY_CHECKS,
  ...WEBUI_CHECKS,
  ...PROJECT_CHECKS,
]

/** One check by id, or `undefined`. */
export function findCheck(id) {
  return CHECKS.find(check => check.id === id)
}

/** Read a checkout file, or `null` when it does not exist. */
export function readRepoFile(root, relative) {
  try {
    return readFileSync(join(root, relative), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return null
    throw error
  }
}

/**
 * The files a check may cite: the root `INSTRUCTIONS.md` plus the top-level markdown docs under
 * `INSTRUCTIONS/`.
 *
 * Read from the checkout, so removing a document turns every check that cites it into a failure instead of
 * leaving a citation to a file that is no longer there. Exported because the test suite's citation guard must
 * use this same whitelist: its regex-and-existsSync copy was looser than the engine, so an existing
 * `INSTRUCTIONS/sub/x.md` passed that guard while the doctor rejected it.
 */
export function instructionFiles(root) {
  const files = new Set(['INSTRUCTIONS.md'])
  try {
    for (const entry of readdirSync(join(root, 'INSTRUCTIONS'))) {
      if (entry.endsWith('.md')) files.add(`INSTRUCTIONS/${entry}`)
    }
  } catch {
    // No INSTRUCTIONS directory: the root document is still citable, and nothing else is.
  }
  return files
}

/** Why `source.file` is not valid provenance, or `null` when it names a real INSTRUCTIONS file. */
function citationProblem(root, file, known) {
  if (!/^INSTRUCTIONS(\.md|\/)/.test(file)) return `source file ${file} is not an INSTRUCTIONS file`
  if (!known.has(file)) {
    return existsSync(join(root, file))
      ? `source file ${file} is not an INSTRUCTIONS file`
      : `source file ${file} does not exist`
  }
  try {
    if (statSync(join(root, file)).isFile()) return null
  } catch {
    return `source file ${file} does not exist`
  }
  return `source file ${file} is not a regular file`
}

const SCAN_EXTENSIONS = /\.(js|mjs|cjs|sh|yml|yaml|rs)$/
const SCAN_DIRS = ['src', 'bin', 'commands', 'preset']
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'target', 'dist', 'coverage'])

/**
 * Read the source files a check may inspect, keyed by repo-relative path.
 *
 * `src`, `bin`, `commands` and `preset` are walked recursively; `install.sh` and the panel settings core are
 * added explicitly so a claim about them does not depend on those directories.
 */
export function collectRepoFiles(root) {
  const files = {}
  const visit = (relative) => {
    const absolute = join(root, relative)
    let info
    try {
      info = statSync(absolute)
    } catch {
      return
    }
    if (info.isDirectory()) {
      if (SKIP_DIRS.has(relative.split('/').pop())) return
      for (const entry of readdirSync(absolute)) visit(`${relative}/${entry}`)
      return
    }
    if (info.size > 512 * 1024) return
    if (!SCAN_EXTENSIONS.test(relative)) return
    try {
      files[relative] = readFileSync(absolute, 'utf8')
    } catch {
      // A file that vanished between the listing and the read is simply not part of this snapshot.
    }
  }
  for (const dir of SCAN_DIRS) visit(dir)
  for (const file of ['install.sh', 'crates/wca-core/src/settings.rs', 'package.json']) visit(file)
  return files
}

/** `ctx` with every optional field filled in, so a check never has to know how it was invoked. */
function normalizeContext(ctx) {
  const root = ctx.root
  const files = ctx.files ?? collectRepoFiles(root)
  const dshHome = ctx.dshHome ?? join(process.env.HOME ?? '', '.dsh')
  return {
    ...ctx,
    files,
    dshHome,
    profileDir: ctx.profileDir ?? join(dshHome, 'profiles'),
    read: ctx.read ?? ((relative) => files[relative] ?? readRepoFile(root, relative)),
    exists: ctx.exists ?? (absolute => existsSync(absolute)),
  }
}

/**
 * Run every check against `ctx`.
 *
 * Returns `{ ok, checks, failures, warnings }`. `ok` is false when a check failed; warnings are findings that
 * do not, by themselves, mean the claim is broken. Each row repeats the check's `source { file, quote }`.
 */
export async function runChecks(rawContext) {
  const ctx = normalizeContext(rawContext)
  const seen = new Set()
  const checks = []
  const failures = []
  const warnings = []

  // A full run covers the repo-wide claims; `--project` covers the on-disk layout of one project instead.
  const scoped = ctx.project ? CHECKS.filter(check => check.scope === 'project') : CHECKS.filter(check => check.scope !== 'project')
  if (scoped.length === 0) throw new DoctorError(ctx.project ? `no project checks are registered` : 'no repo checks are registered')

  const known = instructionFiles(ctx.root)
  for (const check of scoped) {
    if (typeof check.id !== 'string' || check.id === '') throw new DoctorError('a check has no id')
    if (seen.has(check.id)) throw new DoctorError(`duplicate check id: ${check.id}`)
    seen.add(check.id)
    if (typeof check.run !== 'function') throw new DoctorError(`check ${check.id} has no run()`)
    const source = check.source || {}
    if (typeof source.file !== 'string' || source.file === '' || typeof source.quote !== 'string' || source.quote.trim() === '') {
      throw new DoctorError(`check ${check.id} has no source {file, quote}`)
    }

    const row = {
      id: check.id,
      status: 'fail',
      finding: '',
      describe: check.describe,
      source: { file: source.file, quote: source.quote },
    }
    const problem = citationProblem(ctx.root, source.file, known)
    if (problem) {
      row.finding = problem
    } else {
      let outcome
      try {
        outcome = await check.run(ctx)
      } catch (error) {
        throw new DoctorError(`check ${check.id} crashed: ${error?.message ?? error}`)
      }
      if (!outcome || !['pass', 'fail', 'warn'].includes(outcome.status) || typeof outcome.finding !== 'string') {
        throw new DoctorError(`check ${check.id} returned ${JSON.stringify(outcome)}, expected {status, finding}`)
      }
      row.status = outcome.status
      row.finding = outcome.finding
    }
    checks.push(row)
    if (row.status === 'fail') failures.push(row)
    else if (row.status === 'warn') warnings.push(row)
  }

  return {
    ok: failures.length === 0,
    checks,
    failures,
    warnings,
  }
}
