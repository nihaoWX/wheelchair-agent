/**
 * The doctor engine: locate every check's INSTRUCTIONS basis, run the check, and report what is left over.
 *
 * A check is only as good as its basis. The engine re-reads the INSTRUCTIONS file at run time and refuses to
 * run a check whose sentence is gone: reporting "basis changed, needs a human re-read" is honest, inventing
 * the standard from the check code is not.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { MIN_ANCHOR_CHARS, locateAnchor, normalizeWithMap } from './anchor.js'
import { CHECKS as AGENT_CHECKS } from './checks/agents.js'
import { CHECKS as HOOK_CHECKS } from './checks/hooks.js'
import { CHECKS as INSTRUCTION_CHECKS } from './checks/instructions.js'
import { CHECKS as PROJECT_CHECKS } from './checks/project.js'
import { CHECKS as PROMPT_CHECKS } from './checks/prompts.js'
import { CHECKS as RELIABILITY_CHECKS } from './checks/reliability.js'
import { CHECKS as WEBUI_CHECKS } from './checks/webui.js'

/** Every INSTRUCTIONS file the doctor walks. A claim outside these files is not a check. */
export const INSTRUCTION_FILES = [
  'INSTRUCTIONS.md',
  'INSTRUCTIONS/4_agent.md',
  'INSTRUCTIONS/hook.md',
  'INSTRUCTIONS/reliability.md',
  'INSTRUCTIONS/webui.md',
]

/** A doctor defect (bad anchor, crashed check) — the CLI exits 2 for it. */
export class DoctorError extends Error {}

/** All checks, in a stable order: CLI commands, then the role/hook/reliability/webui families. */
export const CHECKS = [
  ...INSTRUCTION_CHECKS,
  ...AGENT_CHECKS,
  ...PROMPT_CHECKS,
  ...HOOK_CHECKS,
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
 * Whitespace-separated blocks of one INSTRUCTIONS file, with their source offsets.
 *
 * A block that is only headings is not a claim (it is the document's table of contents), so it is skipped.
 */
function claimBlocks(text) {
  const blocks = []
  const lines = text.split('\n')
  let offset = 0
  let current = null
  const flush = () => {
    if (current === null) return
    const body = current.lines.filter(line => line.trim() !== '')
    if (body.length > 0 && body.some(line => !/^\s*#/.test(line))) {
      blocks.push({
        start: current.start,
        end: current.end,
        line: current.line,
        text: body.join(' ').replace(/\s+/g, ' ').trim().slice(0, 160),
      })
    }
    current = null
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') {
      flush()
      offset += line.length + 1
      continue
    }
    if (current === null) current = { start: offset, end: offset + line.length, line: index + 1, lines: [] }
    current.lines.push(line)
    current.end = offset + line.length
    offset += line.length + 1
  }
  flush()
  return blocks
}

/** The claims in `file` that no located basis sentence covers. */
function uncoveredClaims(file, text, located) {
  const ranges = located.filter(item => item.file === file)
  return claimBlocks(text)
    .filter(block => !ranges.some(range => range.start < block.end && range.end > block.start))
    .map(block => ({ file, line: block.line, text: block.text }))
}

/**
 * Run every check against `ctx`.
 *
 * Returns `{ ok, checks, failures, warnings, stale, uncovered }`. `ok` is false when a check failed or a basis
 * is stale; warnings are findings that do not, by themselves, mean the claim is broken.
 */
export async function runChecks(rawContext) {
  const ctx = normalizeContext(rawContext)
  const seen = new Set()
  const checks = []
  const failures = []
  const warnings = []
  const stale = []
  const located = []
  const texts = new Map()

  for (const relative of INSTRUCTION_FILES) {
    const text = ctx.read(relative)
    if (typeof text === 'string') texts.set(relative, text)
  }

  // A full run covers the repo-wide claims; `--project` covers the on-disk layout of one project instead.
  const scoped = ctx.project ? CHECKS.filter(check => check.scope === 'project') : CHECKS.filter(check => check.scope !== 'project')
  if (scoped.length === 0) throw new DoctorError(ctx.project ? `no project checks are registered` : 'no repo checks are registered')

  for (const check of scoped) {
    if (typeof check.id !== 'string' || check.id === '') throw new DoctorError('a check has no id')
    if (seen.has(check.id)) throw new DoctorError(`duplicate check id: ${check.id}`)
    seen.add(check.id)
    if (typeof check.run !== 'function') throw new DoctorError(`check ${check.id} has no run()`)
    const basis = check.basis || {}
    if (typeof basis.file !== 'string' || typeof basis.anchor !== 'string') {
      throw new DoctorError(`check ${check.id} has no basis {file, anchor}`)
    }
    if (normalizeWithMap(basis.anchor).text.length < MIN_ANCHOR_CHARS) {
      throw new DoctorError(`check ${check.id}: anchor is shorter than ${MIN_ANCHOR_CHARS} characters`)
    }
    const text = texts.get(basis.file)
    const hit = text === undefined ? null : locateAnchor(text, basis.anchor)
    if (hit === null) {
      stale.push({
        id: check.id,
        basis,
        reason: text === undefined
          ? `basis file ${basis.file} is missing`
          : `sentence not found in ${basis.file}: "${basis.anchor}"`,
      })
      continue
    }
    located.push({ file: basis.file, start: hit.start, end: hit.end })

    let outcome
    try {
      outcome = await check.run(ctx)
    } catch (error) {
      throw new DoctorError(`check ${check.id} crashed: ${error?.message ?? error}`)
    }
    if (!outcome || !['pass', 'fail', 'warn'].includes(outcome.status) || typeof outcome.finding !== 'string') {
      throw new DoctorError(`check ${check.id} returned ${JSON.stringify(outcome)}, expected {status, finding}`)
    }
    const row = {
      id: check.id,
      status: outcome.status,
      finding: outcome.finding,
      describe: check.describe,
      basis: { ...basis, line: hit.line },
      sentence: hit.sentence,
    }
    checks.push(row)
    if (row.status === 'fail') failures.push(row)
    else if (row.status === 'warn') warnings.push(row)
  }

  const uncovered = []
  if (!ctx.project) {
    for (const [file, text] of texts) uncovered.push(...uncoveredClaims(file, text, located))
  }

  return {
    ok: failures.length === 0 && stale.length === 0,
    checks,
    failures,
    warnings,
    stale,
    uncovered,
  }
}
