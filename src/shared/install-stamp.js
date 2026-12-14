/**
 * Install fingerprint and stamp: the semantic comparison behind `install.sh --check` and the
 * cold-install notice.
 *
 * `install.sh` installs a *rendered* copy of this checkout (the preset ymls, the webui package, the
 * thin bin scripts and the Rust core). Comparing that copy byte for byte reports "stale" for a
 * comment-only PR, so every merge queued a cold-install notice. This module defines the one
 * fingerprint both sides use:
 *
 *   - YAML files are compared after a canonical comment-insensitive normalization (the preset uses
 *     `!!js` tags and block scalars, so it is deliberately not parsed as YAML);
 *   - every other file is compared by raw bytes;
 *   - a component digest is sha256 over its sorted `relative-path NUL file-digest LF` lines;
 *   - the stamp (`<data root>/installed.json`) records the component digests of what was installed.
 *
 * Formatting-only YAML edits (indentation, quote style, key order) still change the digest: comments
 * cannot, because that is the class of merge this exists to silence. A comment inside a block scalar
 * *is* content and therefore does change the digest.
 *
 * Pure Node builtins, ESM, no dependencies: `install.sh` copies this file into the installed preset
 * (`src/shared/`) and the webui package (`lib/shared/`), where it must stand alone.
 *
 * CLI (when run as a script):
 *   node src/shared/install-stamp.js fingerprint --preset D --webui D --bin D --core F [--panel F] [--superagent D]
 *   node src/shared/install-stamp.js component <preset|webui|bin|core|panel|superagent> <path> [--core-stamp F]
 *   node src/shared/install-stamp.js write --stamp F --preset D --webui D --bin D --core F \
 *        [--core-stamp F] [--superagent D] --preset-dir P --commit SHA
 *   node src/shared/install-stamp.js verify --stamp F --preset D --webui D --bin D --core F \
 *        [--core-stamp F] [--superagent D]
 *
 * Exit codes: 0 ok; 1 verify found a difference; 2 bad arguments; 3 the stamp is unreadable;
 * 4 the stamp is missing. `fingerprint` prints one compact JSON line on stdout, because
 * `src/spv/inbox.js` parses it.
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CORE_STAMP_FILE, readCoreStamp } from './core-stamp.js'
import { componentOf, vendoredSuperagentFiles } from './vendored-superagent.js'

/** Bumped when the stamp shape (not the file content) changes; a mismatch forces a reinstall once. */
export const INSTALL_STAMP_VERSION = 1
/** Stamp file name under the data root. */
export const INSTALL_STAMP_FILE = 'installed.json'
/** The fixed file name the core component always uses, so the artifact and installed names compare. */
export const CORE_COMPONENT_FILE = 'wheelchair-agent-core'
/** The panel binary installed beside the core. */
const PANEL_COMPONENT_FILE = 'wheelchair-agent-panel'
/** The fixed compatibility names an install places in BIN_DIR, in install order. */
export const BIN_COMPONENT_FILES = ['wheelchair-agent', 'spv', 'superagent-service', 'jobctl', 'wca-tools']
/** The components, in notice/report order. */
export const COMPONENT_NAMES = ['preset', 'webui', 'bin', 'core', 'panel', 'superagent']

/** `sha256:<hex>` for a Buffer/string (text is hashed as UTF-8). */
export function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

/** `sha256:<hex>` for one file's raw bytes. Throws when the file cannot be read. */
export function sha256File(file) {
  return `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`
}

/** The stamp path for a data root. */
export function installStampPath(root) {
  return join(String(root ?? ''), INSTALL_STAMP_FILE)
}

// ------------------------------------------------------------------ YAML normalization

/** The closest character before `index` that is neither a space nor a tab, or '' at line start. */
function previousNonSpace(line, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const char = line[cursor]
    if (char !== ' ' && char !== '\t') return char
  }
  return ''
}

/** The run of non-space characters before `index` (skipping spaces), or '' at line start. */
function previousToken(line, index) {
  let end = index - 1
  while (end >= 0 && (line[end] === ' ' || line[end] === '\t')) end -= 1
  let start = end
  while (start >= 0 && line[start] !== ' ' && line[start] !== '\t') start -= 1
  return line.slice(start + 1, end + 1)
}

/**
 * Does a quote at `index` open a quoted scalar, or is it plain content?
 *
 * YAML opens a quoted scalar only at the start of a node: after `:`, `-`, `[`, `{`, `,`, `?`, after a
 * tag/anchor/alias token (`!!str 'a'`, `&a "b"`), or at line start. An apostrophe inside a plain
 * scalar (`note: it's fine`) is content, so a `#` after it still begins a comment.
 */
function quoteStartsScalar(line, index) {
  const previous = previousNonSpace(line, index)
  if (
    previous === '' ||
    previous === ':' ||
    previous === '-' ||
    previous === '[' ||
    previous === '{' ||
    previous === ',' ||
    previous === '?'
  ) {
    return true
  }
  // A flow opener may sit directly against the tag (`[!!str 'a # b'`); ignore it for this test.
  return /^[!&*]/.test(previousToken(line, index).replace(/^[[{,]+/, ''))
}

/**
 * Remove a YAML comment from one physical line.
 *
 * A `#` starts a comment only at line start (after indentation) or after whitespace, and only when
 * it is outside a quoted scalar. Single quotes escape by doubling (`''`); double quotes escape with
 * a backslash. A quote opens a scalar only at a node start (see `quoteStartsScalar`), so apostrophes
 * in plain text do not swallow the rest of the line. Everything else is left untouched.
 */
function stripYamlComment(line) {
  let single = false
  let double = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (double) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === '"') double = false
      continue
    }
    if (single) {
      if (char === "'") {
        if (line[index + 1] === "'") {
          index += 1
          continue
        }
        single = false
      }
      continue
    }
    if (char === '"') {
      if (quoteStartsScalar(line, index)) double = true
      continue
    }
    if (char === "'") {
      if (quoteStartsScalar(line, index)) single = true
      continue
    }
    if (char === '#') {
      if (index === 0) return ''
      const previous = line[index - 1]
      if (previous === ' ' || previous === '\t') return line.slice(0, index)
    }
  }
  return line
}

/**
 * A block-scalar header (`key: |`, `- >-`, `disabled: !!js >-`, `key: |2-`, `key: |+`), or null.
 *
 * Returns the header's indentation and whether chomping keeps trailing blank lines (`+`). The
 * indicator must be the value of a key or a sequence item (optionally behind a tag or anchor token),
 * and may carry a chomping (`-`/`+`) and/or indentation (`1`-`9`) indicator.
 */
function blockScalarHeader(content) {
  const trimmed = content.replace(/[ \t]+$/, '')
  const match = /[|>](?:[-+][1-9]?|[1-9][-+]?)?(?:[ \t]+#.*)?$/.exec(trimmed)
  if (match === null) return null
  const index = match.index
  const prefix = trimmed.slice(0, index).replace(/[ \t]+$/, '')
  if (prefix === '') return null
  const token = prefix.split(/[ \t]+/).pop()
  const valueStart = prefix.endsWith(':') || token === '-' || token === '?' || /^[!&*]/.test(token)
  // The indicator must be separated from the key: `key: |` is a block scalar, `key:|` is a plain
  // scalar (`a:|`), and `-|`/`?|` are plain text too.
  const separated = trimmed[index - 1] === ' ' || trimmed[index - 1] === '\t'
  if (!valueStart || !separated) return null
  return { indent: /^[ \t]*/.exec(content)[0].length, keep: match[0].includes('+') }
}

/**
 * Canonical, comment-insensitive text for a YAML file.
 *
 * Rules (documented in the module header):
 *   - comments are stripped (outside quotes; `#` at line start or after whitespace);
 *   - blank / whitespace-only lines are dropped outside block scalars;
 *   - inside a block scalar, blank lines followed by more block content are kept (paragraph breaks),
 *     and a `+` header keeps trailing blanks too; otherwise blank lines after the last content line
 *     are dropped (they are not scalar content);
 *   - trailing whitespace is stripped outside block scalars;
 *   - a block scalar's content lines (indentation greater than the header's) are kept verbatim;
 *   - indentation, quotes and key order are otherwise preserved as-is.
 *
 * This deliberately does not parse YAML: the preset uses `!!js` custom tags, which a dependency-free
 * parser would reject. The residual is that formatting-only edits still change the digest.
 */
export function normalizeYaml(text) {
  const source = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
  const lines = source.split('\n')
  // The final empty element is the file's trailing newline, not a blank content line; dropping it lets
  // the "keep" chomping indicator count trailing blank lines exactly.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const kept = []
  let block = null
  let blockBlanks = []
  const keepBlanks = () => {
    if (blockBlanks.length === 0) return
    kept.push(...blockBlanks)
    blockBlanks = []
  }
  for (const line of lines) {
    const trimmed = line.trim()
    const indent = /^[ \t]*/.exec(line)[0].length
    if (block !== null) {
      // Blank lines are buffered: they are only flushed when the block has more content, or when the
      // block uses `|+`/`>+` and therefore keeps trailing blanks.
      if (trimmed === '') {
        blockBlanks.push('')
        continue
      }
      if (indent > block.indent) {
        kept.push(...blockBlanks, line)
        blockBlanks = []
        continue
      }
      if (block.keep) keepBlanks()
      block = null
      blockBlanks = []
    }
    if (trimmed === '') continue
    const content = stripYamlComment(line).replace(/[ \t]+$/, '')
    if (content.trim() === '') continue
    kept.push(content)
    const header = blockScalarHeader(content)
    if (header !== null) block = header
  }
  if (block !== null && block.keep) keepBlanks()
  if (kept.length === 0) return ''
  return `${kept.join('\n')}\n`
}

// -------------------------------------------------------------------- fingerprinting

/** Per-file digest used for one preset file: normalization for YAML, raw bytes otherwise. */
function presetFileDigest(file) {
  if (/\.(?:ya?ml)$/i.test(file)) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return 'missing'
    }
    return sha256Text(normalizeYaml(text))
  }
  try {
    return sha256File(file)
  } catch {
    return 'missing'
  }
}

/** Every regular file under `dir`, recursively; a missing/unreadable directory yields none. */
function walkFiles(dir) {
  const found = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return found
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...walkFiles(full))
    } else if (entry.isFile()) {
      found.push(full)
    } else if (entry.isSymbolicLink()) {
      try {
        if (statSync(full).isFile()) found.push(full)
      } catch {
        // A broken link is not a file; a missing-input sentinel is the honest answer.
      }
    }
  }
  return found
}

/** The `relative-path -> digest` map for a directory; `/`-joined keys, sorted by the caller. */
function filesOfDir(dir, digestOf) {
  const files = {}
  if (typeof dir !== 'string' || dir === '') return files
  for (const file of walkFiles(dir)) {
    const key = relative(dir, file).split(sep).join('/')
    files[key] = digestOf(file)
  }
  return files
}

/**
 * Fingerprint the six install components.
 *
 * Missing directories and files never throw: the preset/webui/bin components hash their (possibly
 * empty) file map, `bin` records the literal string `missing`, and an absent core binary is a
 * `{digest: null, missing: true, files: {}}` sentinel. When `coreStamp` is supplied, the core component
 * also folds in that stamp's Rust-source digest, so a rebuilt source change is visible even when the
 * binary itself did not change.
 */
export function fingerprintComponents({ presetDir, webuiDir, binDir, coreBinary, coreStamp, panelBinary, panelStamp, superagentDir } = {}) {
  const preset = componentOf(filesOfDir(presetDir, presetFileDigest))
  const webui = componentOf(filesOfDir(webuiDir, sha256File))

  const binFiles = {}
  for (const name of BIN_COMPONENT_FILES) {
    const file = typeof binDir === 'string' && binDir !== '' ? join(binDir, name) : ''
    let digest = 'missing'
    if (file !== '') {
      try {
        if (statSync(file).isFile()) digest = sha256File(file)
      } catch {
        digest = 'missing'
      }
    }
    binFiles[name] = digest
  }
  const bin = componentOf(binFiles)

  function artifactComponent(binary, fileName, stampFile) {
    let present = false
    if (typeof binary === 'string' && binary !== '') {
      try {
        present = statSync(binary).isFile()
      } catch {
        present = false
      }
    }
    if (!present) return { digest: null, missing: true, files: {} }
    const files = { [fileName]: sha256File(binary) }
    // `install.sh` passes the artifact stamp explicitly. Including its source digest makes a rebuilt
    // source change visible even when the binary itself did not change (or two stale copies agree).
    if (typeof stampFile === 'string' && stampFile !== '') {
      const stamp = readCoreStamp(stampFile)
      if (stamp !== null) files[CORE_STAMP_FILE] = sha256Text(stamp.sources)
    }
    return { digest: componentOf(files).digest, missing: false, files }
  }

  const core = artifactComponent(coreBinary, CORE_COMPONENT_FILE, coreStamp)
  const panel = artifactComponent(panelBinary, PANEL_COMPONENT_FILE, panelStamp ?? coreStamp)
  const superagent = componentOf(vendoredSuperagentFiles(superagentDir, sha256File))

  return {
    version: INSTALL_STAMP_VERSION,
    components: { preset, webui, bin, core, panel, superagent },
  }
}

/** A component value from a fingerprint/stamp, tolerating a hand-damaged file. */
function componentOfFingerprint(fingerprint, name) {
  const value = fingerprint?.components?.[name]
  return value !== null && typeof value === 'object' ? value : undefined
}

/**
 * Compare the installed stamp with a current fingerprint.
 *
 * `changed` are files present in both with different digests, `added` are only in the current tree,
 * `removed` are only in the installed tree. `count` is the sum; a core binary that is missing on one
 * side and present on the other counts as one change with `coreMissing: true`. `same` is true only
 * when the versions match and no component changed.
 */
export function compareFingerprints(stamp, current) {
  const versionMismatch = stamp?.version !== current?.version
  const changes = []
  for (const component of COMPONENT_NAMES) {
    const installed = componentOfFingerprint(stamp, component)
    const now = componentOfFingerprint(current, component)
    const installedFiles = installed?.files !== null && typeof installed?.files === 'object' ? installed.files : {}
    const nowFiles = now?.files !== null && typeof now?.files === 'object' ? now.files : {}
    const installedPresent = Object.hasOwn(stamp?.components ?? {}, component)
    const nowPresent = Object.hasOwn(current?.components ?? {}, component)
    if (installedPresent !== nowPresent) {
      const named = component === 'panel' ? PANEL_COMPONENT_FILE : CORE_COMPONENT_FILE
      changes.push({
        component,
        count: 1,
        changed: [],
        added: nowPresent ? [named] : [],
        removed: nowPresent ? [] : [named],
        coreMissing: false,
      })
      continue
    }
    const installedMissing = component === 'core' ? installed?.missing === true || installed?.digest === null : false
    const nowMissing = component === 'core' ? now?.missing === true || now?.digest === null : false

    if (component === 'core' && installedMissing !== nowMissing) {
      // A missing core is not a file map difference: name the fixed component file so the notice can
      // still say what differs, and mark it so callers can explain a "core appeared/disappeared" case.
      changes.push({
        component,
        count: 1,
        changed: [],
        added: nowMissing ? [] : [CORE_COMPONENT_FILE],
        removed: nowMissing ? [CORE_COMPONENT_FILE] : [],
        coreMissing: true,
      })
      continue
    }
    if (installedMissing && nowMissing) continue

    const names = new Set([...Object.keys(installedFiles), ...Object.keys(nowFiles)])
    const changed = []
    const added = []
    const removed = []
    for (const name of names) {
      const inInstalled = Object.hasOwn(installedFiles, name)
      const inCurrent = Object.hasOwn(nowFiles, name)
      if (inInstalled && inCurrent) {
        if (installedFiles[name] !== nowFiles[name]) changed.push(name)
      } else if (inCurrent) {
        added.push(name)
      } else {
        removed.push(name)
      }
    }
    changed.sort()
    added.sort()
    removed.sort()
    let count = changed.length + added.length + removed.length
    // The component digest is a hash of the file map, so a differing digest with no per-file
    // difference means a malformed stamp; report it rather than call it "same".
    if (count === 0 && (installed?.digest ?? null) !== (now?.digest ?? null)) count = 1
    if (count > 0) changes.push({ component, count, changed, added, removed, coreMissing: false })
  }
  return { versionMismatch, same: !versionMismatch && changes.length === 0, changes }
}

// ---------------------------------------------------------------------------- stamp i/o

/**
 * Atomically write the stamp: a pid-suffixed temporary file in the same directory, chmod 0644, then
 * rename over the target. Prints nothing; the temporary file is removed when the write fails.
 */
export function writeStamp(file, stamp) {
  const target = String(file)
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.tmp.${process.pid}`
  try {
    writeFileSync(temporary, `${JSON.stringify(stamp, null, 2)}\n`, { mode: 0o644 })
    chmodSync(temporary, 0o644)
    renameSync(temporary, target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // Nothing to clean up: the write may have failed before the file existed.
    }
    throw error
  }
}

function validComponent(entry) {
  if (entry === null || typeof entry !== 'object') return false
  if (entry.files === null || typeof entry.files !== 'object') return false
  return entry.digest === null || typeof entry.digest === 'string'
}

/**
 * Read a stamp, tolerating everything: a missing file, invalid JSON, a wrong shape or an unknown
 * version all return null. The caller decides whether that means "old machine" or "corrupt".
 */
export function readStamp(file) {
  let text
  try {
    text = readFileSync(String(file), 'utf8')
  } catch {
    return null
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.version !== INSTALL_STAMP_VERSION) return null
  if (value.components === null || typeof value.components !== 'object') return null
  // `panel` is optional: stamps written before the Rust panel became part of the install predate the
  // component. They still identify the installed commit; `--check` reports the missing panel as a change.
  for (const component of ['preset', 'webui', 'bin', 'core']) {
    if (!validComponent(value.components[component])) return null
  }
  const panel = value.components.panel
  if (panel !== undefined && !validComponent(panel)) return null
  return value
}

// -------------------------------------------------------------------------------- CLI

const USAGE = [
  'usage: node src/shared/install-stamp.js <command> [options]',
  '',
  '  fingerprint --preset D --webui D --bin D --core F [--panel F] [--superagent D] [--core-stamp F]',
  '      print the install fingerprint as one compact JSON line',
  '  component <preset|webui|bin|core|panel|superagent> <path> [--core-stamp F]',
  '      print one component digest ("missing" for an absent core)',
  '  write --stamp F --preset D --webui D --bin D --core F [--panel F] [--superagent D] [--core-stamp F] --preset-dir P --commit SHA',
  '      write the install stamp atomically (prints nothing)',
  '  verify --stamp F --preset D --webui D --bin D --core F [--panel F] [--superagent D] [--core-stamp F]',
  '      exit 0 "same"; exit 1 "changed <components>"; exit 3 unreadable; exit 4 missing',
].join('\n')

/** Parse `--name value` / `--name=value` flags; throws on a missing value or a bare word. */
function parseFlags(argv) {
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--') || arg === '--') throw new Error(`unexpected argument ${JSON.stringify(arg)}`)
    const separator = arg.indexOf('=')
    if (separator !== -1) {
      flags[arg.slice(2, separator)] = arg.slice(separator + 1)
      continue
    }
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`missing value for ${arg}`)
    flags[arg.slice(2)] = value
    index += 1
  }
  return flags
}

/** Read the required location flags; `--panel` and `--superagent` add their components when given. */
function coreStampOf(flags) {
  return typeof flags['core-stamp'] === 'string' ? flags['core-stamp'] : undefined
}

function locationsOf(flags) {
  const missing = ['preset', 'webui', 'bin', 'core'].filter(name => typeof flags[name] !== 'string')
  if (missing.length > 0) throw new Error(`missing ${missing.map(name => `--${name}`).join(', ')}`)
  return {
    presetDir: flags.preset,
    webuiDir: flags.webui,
    binDir: flags.bin,
    coreBinary: flags.core,
    coreStamp: coreStampOf(flags),
    panelBinary: typeof flags.panel === 'string' ? flags.panel : undefined,
    panelStamp: coreStampOf(flags),
    superagentDir: typeof flags.superagent === 'string' ? flags.superagent : undefined,
  }
}

/** Run one CLI command; returns an exit status (and writes to stdout/stderr). */
function runCli(argv) {
  const command = argv[0]
  if (command === undefined) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  try {
    if (command === 'component') {
      const name = argv[1]
      const target = argv[2]
      const rest = argv.slice(3)
      const extra = rest.length === 0 ? {} : parseFlags(rest)
      if (!COMPONENT_NAMES.includes(name) || typeof target !== 'string' || rest.length % 2 !== 0) {
        throw new Error('component needs <preset|webui|bin|core|panel|superagent> <path> [--core-stamp F]')
      }
      if (name === 'core' || name === 'panel') {
        let present = false
        try {
          present = statSync(target).isFile()
        } catch {
          present = false
        }
        if (!present) {
          process.stdout.write('missing\n')
          return 0
        }
      }
      const fingerprint = fingerprintComponents({
        presetDir: name === 'preset' ? target : undefined,
        webuiDir: name === 'webui' ? target : undefined,
        binDir: name === 'bin' ? target : undefined,
        coreBinary: name === 'core' ? target : undefined,
        coreStamp: name === 'core' ? coreStampOf(extra) : undefined,
        panelBinary: name === 'panel' ? target : undefined,
        panelStamp: name === 'panel' ? coreStampOf(extra) : undefined,
        superagentDir: name === 'superagent' ? target : undefined,
      })
      const component = fingerprint.components[name]
      if (component.digest === null) {
        process.stdout.write('missing\n')
      } else {
        process.stdout.write(`${component.digest}\n`)
      }
      return 0
    }

    if (command === 'fingerprint') {
      const fingerprint = fingerprintComponents(locationsOf(parseFlags(argv.slice(1))))
      process.stdout.write(`${JSON.stringify(fingerprint)}\n`)
      return 0
    }

    if (command === 'write') {
      const flags = parseFlags(argv.slice(1))
      if (typeof flags.stamp !== 'string') throw new Error('missing --stamp')
      const locations = locationsOf(flags)
      const fingerprint = fingerprintComponents(locations)
      const presetDir = typeof flags['preset-dir'] === 'string' ? flags['preset-dir'] : ''
      writeStamp(flags.stamp, {
        version: INSTALL_STAMP_VERSION,
        commit: typeof flags.commit === 'string' ? flags.commit : '',
        installedAt: new Date().toISOString(),
        targets: { presetDir },
        components: fingerprint.components,
      })
      return 0
    }

    if (command === 'verify') {
      const flags = parseFlags(argv.slice(1))
      if (typeof flags.stamp !== 'string') throw new Error('missing --stamp')
      const locations = locationsOf(flags)
      if (!existsSync(flags.stamp)) {
        process.stdout.write('missing\n')
        return 4
      }
      const stamp = readStamp(flags.stamp)
      if (stamp === null) {
        process.stdout.write('invalid\n')
        return 3
      }
      const comparison = compareFingerprints(stamp, fingerprintComponents(locations))
      if (comparison.same) {
        process.stdout.write('same\n')
        return 0
      }
      const names = comparison.changes.map(change => change.component)
      if (comparison.versionMismatch) names.unshift('version')
      process.stdout.write(`changed ${names.join(' ')}\n`)
      return 1
    }

    throw new Error(`unknown command ${JSON.stringify(command)}`)
  } catch (error) {
    process.stderr.write(`${USAGE}\n\n${error?.message ?? error}\n`)
    return 2
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = runCli(process.argv.slice(2))
}
