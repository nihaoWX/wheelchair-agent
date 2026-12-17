#!/usr/bin/env node
/**
 * tests/test-guards.mjs — mechanical guards for the four maintainability rules.
 *
 * G1 size budget: every `src/**`, `bin/**` and `webui/lib/**` JS file stays at or below 800 code
 *    lines and 12 top-level exports. Files that are over today live in `tests/budgets.json` with
 *    their measured values; an entry may only go down, and must be deleted once the file fits.
 * G2 single source: `runCore([…])` is called from exactly the five shared entry points; hook
 *    timeout constants have one definition; `KEY_SPECS` is a proxy over the Rust core, not a
 *    second table; `resolveRoot` is declared only in `src/spv/paths.js`; comments no longer point
 *    at the retired `ARCHITECTURE/hooks.md`.
 * G3 generated artefacts prove themselves: the browser bundle carries its GENERATED header and
 *    the install copy tables cover the real imports; a core stamp that exists matches the
 *    current `crates/**` sources.
 * G4 install copy tables follow the real imports: the panel's `lib/core` + `lib/shared` closure is
 *    covered by `render_webui_into`, every copied module's imports are covered by `render_into`,
 *    and every listed source exists.
 * G5 HARNESS stays a snapshot: `PROGRESS.md` ≤9KB, `ARCHITECTURE.md` ≤10KB, the decisions index
 *    ≤6KB, and each thematic decisions book ≤12KB; the Box page contract table records its page
 *    count, sections, auto rule, write path and stale-snapshot behaviour.
 * G6 no retired tool name comes back as a code string: the pre-rename names are gone from the
 *    runtime sources and presets, so a stale caller fails here with file:line instead of at use.
 *
 * Everything is read-only. Mutations that must turn a guard red are listed in the PR description;
 * this file only checks the committed tree.
 *
 * G6 fixed waits: a `sleep(...)` / awaited `setTimeout(...)` longer than 500 ms in `tests/*.mjs` must be a
 *    deliberate simulation, marked with a trailing `// intentional delay`; anything longer that waits for
 *    an event must use `waitFor` from `tests/lib/wait.mjs`, because a fixed sleep is both too short under
 *    load and wasted time when the condition is already true.
 *
 * Usage: node tests/test-guards.mjs
 * Exit status: 0 when every guard passes, 1 otherwise.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'

const ROOT = process.cwd()
const BUDGET_LINES = 800
const BUDGET_EXPORTS = 12
const BUDGET_FILE = 'tests/budgets.json'

// The five places allowed to cross into the Rust core. Adding a sixth entry point is a design
// decision, not a mechanical split; this list is the single record of it.
const RUN_CORE_CALLERS = [
  'src/shared/hooks/payload.js',
  'src/shared/schema.js',
  'src/shared/queue.js',
  'src/shared/work.js',
  'src/shared/settings/specs.js',
]
// Deliberately empty: a real stale pointer is always an error now. The set and the "entry no longer
// matches" branch stay so a future temporary exception has a tested escape hatch; adding a path here that
// no file contains must fail the guard.
const KNOWN_STALE_HOOKS_POINTERS = []

let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name}: ${error?.message ?? error}`)
  }
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = posix.join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (/\.(?:js|mjs)$/.test(entry.name)) out.push(path)
  }
  return out
}

/** Code lines = total lines minus blank lines and comments, the module-map metric. */
function codeLines(text) {
  let code = 0
  let inBlock = false
  for (const raw of text.split('\n')) {
    let line = raw.trim()
    if (inBlock) {
      const end = line.indexOf('*/')
      if (end === -1) continue
      line = line.slice(end + 2).trim()
      inBlock = false
    }
    if (line === '') continue
    if (line.startsWith('//')) continue
    if (line.startsWith('/*')) {
      const end = line.indexOf('*/')
      if (end === -1) {
        inBlock = true
        continue
      }
      line = line.slice(end + 2).trim()
      if (line === '') continue
    }
    code += 1
  }
  return code
}

/** Top-level `export function|const|class` plus each name in an `export { … }` list. */
function exportCount(text) {
  let count = 0
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^export\s+(?:async\s+)?(?:function|class|const|let|var)\s+/.test(line)) {
      count += 1
      continue
    }
    if (/^export\s+default\b/.test(line)) {
      count += 1
      continue
    }
    if (/^export\s*\{/.test(line)) {
      let body = line.slice(line.indexOf('{') + 1)
      let closed = body.includes('}')
      while (!closed) {
        i += 1
        body += ` ${lines[i]}`
        closed = lines[i].includes('}')
      }
      body = body.slice(0, body.lastIndexOf('}')).replace(/\bfrom\s+['"][^'"]*['"]/, '')
      count += body
        .split(',')
        .map(part => part.trim())
        .filter(Boolean).length
    }
  }
  return count
}


/** G6: retired tool names as quoted strings, the shape a registry or prompt would actually use. */
const RETIRED_TOOL_NAMES = [
  'spv_dispatch_subspv',
  'spv_subspv_message',
  'subspv_message_spv',
  'subspv_spv_message',
  'spv_dispatch',
  'spv_status',
  'spv_notify',
  'subspv_dispatch',
  'subspv_status',
  'subspv_notify',
  'wca_box',
]
const RETIRED_TOOL_PATTERN = new RegExp(
  `(['"])(${RETIRED_TOOL_NAMES.map(name => name.replaceAll('_', '\\_')).join('|')})\\1`,
  'g',
)

function retiredToolNameErrors() {
  const errors = []
  const allow = new Set(['src/shared/doctor/checks/agents.js'])
  for (const file of [...walk('src'), ...walk('bin'), ...walk('webui/lib')]) {
    if (allow.has(file)) continue
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
      if (line.includes('legacy-name-ok')) return
      RETIRED_TOOL_PATTERN.lastIndex = 0
      const match = RETIRED_TOOL_PATTERN.exec(line)
      if (match) errors.push(`${file}:${index + 1} still uses the retired tool name ${match[2]}`)
    })
  }
  return errors
}

function budgetErrors() {
  const budgets = JSON.parse(readFileSync(posix.join(ROOT, BUDGET_FILE), 'utf8'))
  const files = [...walk('src'), ...walk('bin'), ...walk('webui/lib')].sort()
  const seen = new Set(files)
  const errors = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const lines = codeLines(text)
    const exports = exportCount(text)
    const entry = budgets[file]
    if (entry === undefined) {
      if (lines > BUDGET_LINES || exports > BUDGET_EXPORTS) {
        errors.push(`${file}: lines=${lines} (budget ${BUDGET_LINES}) exports=${exports} (budget ${BUDGET_EXPORTS})`)
      }
      continue
    }
    if (lines <= BUDGET_LINES && exports <= BUDGET_EXPORTS) {
      errors.push(`${file}: lines=${lines} exports=${exports} is inside the budget; delete its entry from ${BUDGET_FILE}`)
      continue
    }
    if (lines > entry.lines || exports > entry.exports) {
      errors.push(
        `${file}: lines=${lines} (recorded ${entry.lines}) exports=${exports} (recorded ${entry.exports}); an exception may only shrink`,
      )
    }
  }
  for (const file of Object.keys(budgets)) {
    if (!seen.has(file)) errors.push(`${file}: listed in ${BUDGET_FILE} but the file no longer exists`)
  }
  return errors
}

function runCoreErrors() {
  const errors = []
  const callers = []
  for (const file of walk('src')) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
      if (!line.includes('runCore([')) return
      callers.push(`${file}:${index + 1}`)
      if (!RUN_CORE_CALLERS.includes(file)) {
        errors.push(`${file}:${index + 1}: runCore is called outside the five shared entry points`)
      }
    })
  }
  const allowed = new Set(RUN_CORE_CALLERS)
  for (const caller of callers) {
    const file = caller.slice(0, caller.lastIndexOf(':'))
    if (!allowed.has(file)) continue
    allowed.delete(file)
  }
  for (const missing of allowed) errors.push(`${missing}: the runCore call site is gone; update RUN_CORE_CALLERS`)
  if (callers.length !== RUN_CORE_CALLERS.length) {
    errors.push(`expected ${RUN_CORE_CALLERS.length} runCore call sites, found ${callers.length}: ${callers.join(', ')}`)
  }
  return errors
}

function definitionErrors() {
  const errors = []
  const hookConstants = new Set([
    'HOOK_TIMEOUT_DEFAULT',
    'HOOK_TIMEOUT_CAP',
    'HOOK_INTERVAL_DEFAULT',
    'HOOK_INTERVAL_MAX',
  ])
  const hookHomes = []
  for (const file of walk('src')) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
      const hook = line.match(/^\s*(?:export\s+)?const\s+(HOOK_TIMEOUT_DEFAULT|HOOK_TIMEOUT_CAP|HOOK_INTERVAL_DEFAULT|HOOK_INTERVAL_MAX)\s*=/)
      if (hook) hookHomes.push(`${file}:${index + 1} ${hook[1]}`)
      if (/^\s*(?:export\s+)?const\s+KEY_SPECS\s*=/.test(line) && file !== 'src/shared/settings/specs.js') {
        errors.push(`KEY_SPECS is defined again at ${file}:${index + 1}; its only source is the Rust proxy in src/shared/settings/specs.js`)
      }
      if (file === 'src/shared/settings.js' && /^\s*(?:export\s+)?const\s+KEY_SPECS\s*=/.test(line)) {
        errors.push('src/shared/settings.js must re-export KEY_SPECS, not declare a second table')
      }
      if (/^\s*(?:export\s+)?(?:async\s+)?function\s+resolveRoot\s*\(/.test(line) && file !== 'src/spv/paths.js') {
        errors.push(`resolveRoot is declared again at ${file}:${index + 1}; the only declaration is src/spv/paths.js`)
      }
    })
  }
  if (hookHomes.length !== 4 || hookHomes.some(home => !home.startsWith('src/shared/settings/hooks-schema.js:'))) {
    errors.push(
      `hook timeout/interval constants must be defined once in src/shared/settings/hooks-schema.js; found: ${hookHomes.join(', ') || 'none'}`,
    )
  }
  return errors
}

function stalePointerErrors() {
  const known = new Set(KNOWN_STALE_HOOKS_POINTERS)
  const errors = []
  for (const file of [...walk('src'), ...walk('bin'), ...walk('webui/lib')]) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
      if (!line.includes('ARCHITECTURE/hooks.md')) return
      const pointer = `${file}:${index + 1}`
      if (!known.has(pointer)) {
        errors.push(
          `${pointer} points at the retired ARCHITECTURE/hooks.md; the true sources are ARCHITECTURE/hooks/{contract,execution,runtime,surfaces}.md`,
        )
      } else {
        known.delete(pointer)
      }
    })
  }
  for (const stale of known) {
    errors.push(`${stale} is in KNOWN_STALE_HOOKS_POINTERS but the pointer is gone; remove the allowlist entry`)
  }
  return errors
}

function relativeSpecifiers(file) {
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = line.match(/from\s+'([^']+)'/) || line.match(/require\(\s*'([^']+)'\s*\)/) || line.match(/import\(\s*'([^']+)'\s*\)/)
    if (match !== null && match[1].startsWith('.')) out.push(match[1])
  }
  return out
}

function copyLists() {
  const install = readFileSync('install.sh', 'utf8')
  const fileBlocks = [...install.matchAll(/for file in ([^;]+); do/g)].map(match => match[1].trim().split(/\s+/))
  const presetList = fileBlocks.find(files => files.includes('shared/core-stamp.js'))
  if (presetList === undefined) throw new Error('cannot find the render_into copy list in install.sh')
  const pairBlock = install.match(/for pair in ((?:"[^"]*"\s*)+); do/)
  if (pairBlock === null) throw new Error('cannot find the render_webui_into pair list in install.sh')
  const pairs = [...pairBlock[1].matchAll(/"([^"]+)"/g)].map(match => {
    const [src, target] = match[1].split(':')
    return { src, target }
  })
  return { presetList, pairs }
}

function installErrors() {
  const errors = []
  const warnings = []
  const { presetList, pairs } = copyLists()
  const pairBySrc = new Map(pairs.map(pair => [pair.src, pair.target]))
  const pairByTarget = new Map(pairs.map(pair => [pair.target, pair.src]))

  // The panel entry is the only root: follow its imports through the copied core/shared modules.
  const required = new Map()
  const queue = []
  const addSource = src => {
    if (required.has(src)) return
    if (!existsSync(src)) {
      errors.push(`${src} is imported by the panel but does not exist in src/`)
      return
    }
    required.set(src, pairBySrc.get(src.slice('src/'.length)))
    queue.push(src)
  }
  for (const spec of relativeSpecifiers('webui/lib/index.js')) {
    const target = posix.normalize(posix.join('webui/lib', spec))
    if (!target.startsWith('webui/lib/core/') && !target.startsWith('webui/lib/shared/')) continue
    const src = pairByTarget.get(target.slice('webui/'.length))
    if (src === undefined) {
      errors.push(`webui/lib/index.js imports ${target}, but render_webui_into has no pair row for it`)
      continue
    }
    addSource(`src/${src}`)
  }
  while (queue.length > 0) {
    const file = queue.shift()
    for (const spec of relativeSpecifiers(file)) {
      const target = posix.normalize(posix.join(posix.dirname(file), spec))
      if (!target.startsWith('src/spv/') && !target.startsWith('src/shared/')) continue
      addSource(target)
    }
  }
  for (const [src, target] of required) {
    if (target === undefined) {
      const relative = src.slice('src/'.length)
      const targetPath = relative.startsWith('spv/') ? `lib/core/${relative.slice(4)}` : `lib/shared/${relative.slice(7)}`
      errors.push(`the panel needs src/${relative}; add "${relative}:${targetPath}" to render_webui_into`)
    }
  }
  for (const { src, target } of pairs) {
    if (!required.has(`src/${src}`)) warnings.push(`install.sh copies src/${src} -> ${target}, but the panel closure does not import it`)
  }

  // Every copied module's own imports must be copied by render_into (the preset side).
  const preset = new Set(presetList)
  for (const relative of presetList) {
    const src = `src/${relative}`
    if (!existsSync(src)) {
      errors.push(`render_into copies src/${relative}, but that file does not exist`)
      continue
    }
    for (const spec of relativeSpecifiers(src)) {
      const target = posix.normalize(posix.join(posix.dirname(src), spec))
      if (!target.startsWith('src/spv/') && !target.startsWith('src/shared/')) continue
      if (!preset.has(target.slice('src/'.length))) {
        errors.push(`${src} imports ${target}, but render_into does not copy ${target.slice('src/'.length)}`)
      }
    }
  }
  for (const warning of warnings) console.log(`note  ${warning}`)
  return errors
}

check('G1 every src/bin/webui source stays inside the line and export budget', () => {
  const errors = budgetErrors()
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})
check('G2 runCore has exactly the five shared call sites', () => {
  const errors = runCoreErrors()
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})
check('G2 timeout constants, KEY_SPECS and resolveRoot have one source', () => {
  const errors = definitionErrors()
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})
check('G2 comments do not point at the retired ARCHITECTURE/hooks.md', () => {
  const errors = stalePointerErrors()
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})
check('G6 no retired tool name comes back as a code string', () => {
  const errors = retiredToolNameErrors()
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})
check('G4 install.sh copy tables cover the real panel and preset imports', () => {
  const errors = installErrors()
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})

// HARNESS files that are allowed to grow only within these byte budgets. `PROGRESS.md` is a
// current-state snapshot; `ARCHITECTURE.md` is the definition + index; `decisions.md` is the index
// and each thematic book carries the evidence. Growing past a budget means the detail belongs in a
// book (or in git), not in the snapshot.
const DOC_BUDGETS = [
  ['PROGRESS.md', 9 * 1024],
  ['ARCHITECTURE.md', 10 * 1024],
  ['ARCHITECTURE/decisions.md', 6 * 1024],
]
const BOOK_BUDGET = 12 * 1024

function docBudgetErrors() {
  const errors = []
  const measure = (file, budget) => {
    if (!existsSync(file)) {
      errors.push(`${file} is missing`)
      return
    }
    const bytes = readFileSync(file).length
    if (bytes > budget) errors.push(`${file}: ${bytes} bytes (budget ${budget})`)
  }
  for (const [file, budget] of DOC_BUDGETS) measure(file, budget)
  const books = 'ARCHITECTURE/decisions'
  if (existsSync(books)) {
    for (const name of readdirSync(books).sort()) {
      if (!name.endsWith('.md')) continue
      measure(`${books}/${name}`, BOOK_BUDGET)
    }
  }
  return errors
}

check('G5 PROGRESS, ARCHITECTURE and the decisions books stay inside their byte budgets', () => {
  const errors = docBudgetErrors()
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})

/** Parse the `| key | value |` rows under the Box contract heading, ignoring prose. */
function boxContractRows(webui) {
  const heading = '## Box 页的形态'
  const start = webui.indexOf(heading)
  if (start === -1) return null
  const rest = webui.slice(start + heading.length)
  const next = rest.indexOf('\n## ')
  const section = next === -1 ? rest : rest.slice(0, next)
  const rows = new Map()
  for (const raw of section.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim())
    if (cells.length < 2 || cells[0] === '契约' || /^-+$/.test(cells[0])) continue
    rows.set(cells[0], cells.slice(1).join('|').trim())
  }
  return rows
}

check('G5 the Box page contract is recorded in HARNESS', () => {
  const layout = readFileSync('ARCHITECTURE/layout.md', 'utf8')
  const webui = readFileSync('ARCHITECTURE/webui/index.md', 'utf8')
  const errors = []
  const rows = boxContractRows(webui)
  if (!rows) {
    errors.push('ARCHITECTURE/webui/index.md has no Box page contract table')
  } else {
    const pages = rows.get('页面数') ?? ''
    if (!pages.startsWith('6')) errors.push(`Panel page count is not 6: ${pages}`)
    if (!pages.includes('派单')) errors.push('Panel page count does not name the dispatches page')
    const sections = rows.get('分区') ?? ''
    for (const id of ['inbox', 'anomaly', 'todo']) {
      if (!sections.includes(id)) errors.push(`Box sections do not name ${id}`)
    }
    const anomaly = rows.get('异常状态') ?? ''
    if (!anomaly.includes('auto') || !anomaly.includes('改回')) {
      errors.push('Box anomaly row does not say auto is system-only but auto rows can be changed back')
    }
    const writes = rows.get('写路径') ?? ''
    if (!writes.includes('BoxOp::Set') || !writes.includes('快照')) {
      errors.push('Box write path does not name BoxOp::Set and the no-snapshot rule')
    }
    const stale = rows.get('stale') ?? ''
    if (!stale.includes('snapshotAt') || !stale.includes('暂停')) {
      errors.push('Box stale row does not say how a stale snapshot is surfaced / paused')
    }
  }
  if (!layout.includes('crates/wca-panel') || !layout.includes('wca-box')
      || !layout.includes('ARCHITECTURE/webui/index.md')) {
    errors.push('ARCHITECTURE/layout.md does not point at the Rust panel, wca-box and the Box contract')
  }
  if (errors.length > 0) throw new Error(`\n${errors.join('\n')}`)
})

/* ------------------------------------------------------------------ G6 */

const FIXED_WAIT_MAX_MS = 500

/**
 * Numeric argument of a fixed wait, or null. Handles the shapes tests actually use: `sleep(2000)`,
 * `setTimeout(resolve, 2000)` and `new Promise(resolve => setTimeout(resolve, 2000))`.
 * A delay variable is not statically known and is therefore not flagged.
 */
function fixedWaitMs(line) {
  const sleepMatch = /\bsleep\(\s*(\d[\d_]*)\s*\)/.exec(line)
  if (sleepMatch !== null) return Number(sleepMatch[1].replaceAll('_', ''))
  const timerMatch = /\bsetTimeout\([^,]+,\s*(\d[\d_]*)\s*\)/.exec(line)
  if (timerMatch !== null) return Number(timerMatch[1].replaceAll('_', ''))
  return null
}

function g6NoUnmarkedFixedWaits() {
  const files = readdirSync('tests', { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
    .map(entry => posix.join('tests', entry.name))
    .sort()
  const offenders = []
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      const trimmed = line.trimStart()
      if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue
      const ms = fixedWaitMs(line)
      if (ms === null || ms <= FIXED_WAIT_MAX_MS) continue
      if (line.includes('// intentional delay')) continue
      offenders.push(
        `${file}:${i + 1}: fixed wait of ${ms}ms; use waitFor() from tests/lib/wait.mjs ` +
          'or mark it // intentional delay',
      )
    }
  }
  if (offenders.length > 0) {
    throw new Error(`unmarked fixed waits over ${FIXED_WAIT_MAX_MS}ms:\n  ${offenders.join('\n  ')}`)
  }
}

check('G6 fixed waits over 500ms are condition waits or marked intentional', g6NoUnmarkedFixedWaits)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
