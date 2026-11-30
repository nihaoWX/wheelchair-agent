/**
 * The panel artifact is generated: `webui/src/*.js` is the source layer and `webui/lib/client.js`
 * is the one browser file the host loads. This test keeps the two in step and pins the contract the
 * operator re-checks: the `--check` verdict, the self-describing header with per-source digests,
 * deterministic output, and a clean regeneration from the same sources.
 *
 * It works on throwaway copies (`--root`) so a deliberate source edit never touches the checkout.
 * Run with `node tests/test-webui-build.mjs`.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { minifyClientBundle } from '../build/minify-webui.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const BUILD = join(ROOT, 'build', 'build-webui.mjs')
const ARTIFACT = join(ROOT, 'webui', 'lib', 'client.js')
let PASS = 0
let FAIL = 0

function ok(name) {
  PASS += 1
  process.stdout.write(`ok ${name}\n`)
}
function no(name, detail) {
  FAIL += 1
  process.stdout.write(`not ok ${name}: ${detail}\n`)
}
function check(name, condition, detail = '') {
  if (condition) ok(name)
  else no(name, detail)
}

function runBuild(root, ...args) {
  return spawnSync(process.execPath, [BUILD, ...args, '--root', root], { encoding: 'utf8' })
}

function copyTree() {
  const root = mkdtempSync(join(tmpdir(), 'wheelchair-webui-'))
  mkdirSync(join(root, 'webui', 'lib'), { recursive: true })
  cpSync(join(ROOT, 'webui', 'src'), join(root, 'webui', 'src'), { recursive: true })
  writeFileSync(join(root, 'webui', 'lib', 'client.js'), readFileSync(ARTIFACT))
  return root
}

function normalize(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  return clean.endsWith('\n') ? clean : `${clean}\n`
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The CSS lives in a template literal; byte equality there is a hard requirement. */
function stylesOf(text) {
  const open = 'const STYLES = `'
  const start = text.indexOf(open)
  const end = text.indexOf('`;', start + open.length)
  assert.ok(start !== -1 && end !== -1, 'the artifact holds the STYLES template literal')
  return text.slice(start + open.length, end)
}

/**
 * Template-aware token stream: comments and whitespace are dropped, but every executable token and
 * every template literal's bytes are kept verbatim. Two artifacts with the same stream differ only
 * in comments/indentation, which is exactly what the minifier is allowed to remove.
 */
function lex(text) {
  const tokens = []
  const length = text.length
  let index = 0
  let mode = 'code'
  let quote = ''
  let inClass = false
  let previous = 'none'

  function readString(at) {
    const endQuote = text[at]
    let i = at + 1
    while (i < length) {
      if (text[i] === '\\') { i += 2; continue }
      if (text[i] === endQuote) return i + 1
      i += 1
    }
    throw new Error('unterminated string in artifact')
  }
  function readTemplate(at) {
    let i = at + 1
    while (i < length) {
      if (text[i] === '\\') { i += 2; continue }
      if (text[i] === '`') return i + 1
      if (text[i] === '$' && text[i + 1] === '{') {
        i = readExpression(i + 2)
        continue
      }
      i += 1
    }
    throw new Error('unterminated template in artifact')
  }
  function readExpression(at) {
    let depth = 1
    let i = at
    while (i < length) {
      const ch = text[i]
      if (ch === "'" || ch === '"') { i = readString(i); continue }
      if (ch === '`') { i = readTemplate(i); continue }
      if (ch === '/' && text[i + 1] === '/') { i = text.indexOf('\n', i); if (i === -1) return length; continue }
      if (ch === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2) + 2; continue }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) return i + 1
      }
      i += 1
    }
    throw new Error('unterminated template expression in artifact')
  }

  while (index < length) {
    const char = text[index]
    if (mode === 'string') {
      const end = readString(index - 1)
      tokens.push(`string\u0000${text.slice(index - 1, end)}`)
      index = end
      mode = 'code'
      previous = 'value'
      continue
    }
    if (mode === 'regex') {
      let i = index
      let cls = false
      while (i < length) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === '[') cls = true
        else if (text[i] === ']') cls = false
        else if (text[i] === '/' && !cls) { i += 1; break }
        i += 1
      }
      tokens.push(`regex\u0000${text.slice(index, i)}`)
      index = i
      mode = 'code'
      previous = 'value'
      continue
    }
    if (char === ' ' || char === '\t' || char === '\n') { index += 1; continue }
    if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index)
      index = end === -1 ? length : end
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      assert.notEqual(end, -1, 'unterminated block comment in artifact')
      index = end + 2
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      mode = 'string'
      index += 1
      continue
    }
    if (char === '`') {
      const end = readTemplate(index)
      tokens.push(`template\u0000${text.slice(index, end)}`)
      index = end
      previous = 'value'
      continue
    }
    if (char === '/') {
      if (previous === 'punct') {
        mode = 'regex'
        tokens.push(`regex\u0000${char}`)
        index += 1
        continue
      }
      tokens.push(`punct\u0000${char}`)
      previous = 'punct'
      index += 1
      continue
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1
      while (end < length && /[A-Za-z0-9_$]/.test(text[end])) end += 1
      tokens.push(`word\u0000${text.slice(index, end)}`)
      index = end
      previous = 'value'
      continue
    }
    if (/[0-9]/.test(char)) {
      let end = index + 1
      while (end < length && /[0-9A-Za-z_.]/.test(text[end])) end += 1
      tokens.push(`number\u0000${text.slice(index, end)}`)
      index = end
      previous = 'value'
      continue
    }
    tokens.push(`punct\u0000${char}`)
    previous = /[)\]}]/.test(char) ? 'value' : 'punct'
    index += 1
  }
  return tokens
}

// 1. The checkout's artifact is current.
const fresh = runBuild(ROOT, '--check')
check('--check exits 0 on the checkout artifact', fresh.status === 0, fresh.stderr.trim())

// 2. Editing one source makes --check fail and names that source.
const edited = copyTree()
writeFileSync(join(edited, 'webui', 'src', 'inbox.js'), `${readFileSync(join(edited, 'webui', 'src', 'inbox.js'), 'utf8')}// probe\n`)
const stale = runBuild(edited, '--check')
check('--check exits non-zero after a source edit', stale.status !== 0, 'expected a stale verdict')
check('--check names the edited source', stale.stderr.includes('webui/src/inbox.js'), stale.stderr)
rmSync(edited, { recursive: true, force: true })

// 3. Missing and extra sources are reported separately.
const broken = copyTree()
rmSync(join(broken, 'webui', 'src', 'icons.js'))
const missing = runBuild(broken, '--check')
check('a missing source is named', missing.status !== 0 && missing.stderr.includes('webui/src/icons.js is missing'), missing.stderr)
writeFileSync(join(broken, 'webui', 'src', 'icons.js'), 'export const ICON_SIZE = 16\n')
writeFileSync(join(broken, 'webui', 'src', 'stray.js'), 'export const STRAY = 1\n')
const extra = runBuild(broken, '--check')
check('an extra source is named', extra.status !== 0 && extra.stderr.includes('webui/src/stray.js is not part of the build'), extra.stderr)
rmSync(broken, { recursive: true, force: true })

// 4. Two generations from the same sources are byte-identical, and match the checkout artifact.
const one = copyTree()
const two = copyTree()
const first = runBuild(one)
const second = runBuild(two)
check('both fresh generations succeed', first.status === 0 && second.status === 0, first.stderr + second.stderr)
const a = readFileSync(join(one, 'webui', 'lib', 'client.js'), 'utf8')
const b = readFileSync(join(two, 'webui', 'lib', 'client.js'), 'utf8')
check('two generations are byte-identical', a === b, 'the two fresh artifacts differ')
check('the checkout artifact equals a fresh generation', a === readFileSync(ARTIFACT, 'utf8'), 'webui/lib/client.js is stale')
rmSync(one, { recursive: true, force: true })
rmSync(two, { recursive: true, force: true })

// 5. The header names every source with a correct digest, and one combined digest.
const artifact = readFileSync(ARTIFACT, 'utf8')
const lines = artifact.split('\n')
check('the artifact starts with the generated header', /^\/\/ GENERATED by build\/build-webui\.mjs from webui\/src\/\{[^}]+\}.*do not edit by hand$/.test(lines[0]), lines[0])
const names = readdirSync(join(ROOT, 'webui', 'src')).filter(name => name.endsWith('.js')).sort()
const entries = lines.filter(line => /^\/\/   .+\.js sha256:[0-9a-f]{64}$/.test(line)).map(line => {
  const m = line.match(/^\/\/   (.+\.js) sha256:([0-9a-f]{64})$/)
  return { name: m[1], hash: m[2] }
})
check('the header lists every source', entries.length === names.length && entries.every(entry => names.includes(entry.name)), `header ${entries.length}, sources ${names.length}`)
check('every header digest matches its source', entries.every(entry => sha256(normalize(readFileSync(join(ROOT, 'webui', 'src', entry.name), 'utf8'))) === entry.hash), 'a source digest differs')
const reported = artifact.match(/^\/\/ sources sha256:([0-9a-f]{64})$/m)?.[1]
const combined = sha256(entries.map(entry => `${entry.name} sha256:${entry.hash}\n`).join(''))
check('the combined digest matches the source list', reported === combined, `${reported} vs ${combined}`)
check('the single browser file has no top-level imports', !/^\s*(?:import|export)\b/m.test(artifact), 'the artifact must stay a loader file')

// 6. The builder rejects source lines that its narrow stripping rules would leave behind.
const leaky = copyTree()
writeFileSync(join(leaky, 'webui', 'src', 'state.js'), `${readFileSync(join(leaky, 'webui', 'src', 'state.js'), 'utf8')}\texport const PROBE = 1\n`)
const leakedExport = runBuild(leaky)
check(
  'a one-tab export fails the build and names its source',
  leakedExport.status !== 0 && leakedExport.stderr.includes('webui/src/state.js:') && leakedExport.stderr.includes('export'),
  leakedExport.stderr.trim() || 'expected a non-zero build',
)
rmSync(leaky, { recursive: true, force: true })

const badImport = copyTree()
writeFileSync(join(badImport, 'webui', 'src', 'inbox.js'), `${readFileSync(join(badImport, 'webui', 'src', 'inbox.js'), 'utf8')}import x from './state.js'\n`)
const unsupportedImport = runBuild(badImport)
check(
  'a default import fails the build and names its source',
  unsupportedImport.status !== 0 && unsupportedImport.stderr.includes('webui/src/inbox.js:'),
  unsupportedImport.stderr.trim() || 'expected a non-zero build',
)
rmSync(badImport, { recursive: true, force: true })

const forward = copyTree()
writeFileSync(join(forward, 'webui', 'src', 'boot.js'), `${readFileSync(join(forward, 'webui', 'src', 'boot.js'), 'utf8')}import { apply } from './entry.js'\n`)
const forwardImport = runBuild(forward)
check(
  'an import of a later ORDER module fails and explains why',
  forwardImport.status !== 0 && forwardImport.stderr.includes('webui/src/boot.js:') && forwardImport.stderr.includes('later in ORDER'),
  forwardImport.stderr.trim() || 'expected a non-zero build',
)
rmSync(forward, { recursive: true, force: true })


// 7. The readable and shipped forms differ only by the minifier's three allowed removals.
const plainRoot = copyTree()
const plainBuild = runBuild(plainRoot, '--no-minify')
check('--no-minify emits the readable concatenation', plainBuild.status === 0, plainBuild.stderr.trim())
const plain = readFileSync(join(plainRoot, 'webui', 'lib', 'client.js'), 'utf8')
const shipped = readFileSync(ARTIFACT, 'utf8')
check('the shipped artifact is not the readable form', plain !== shipped, 'both forms are byte-identical')
check(
  'minifying the readable form reproduces the shipped artifact',
  minifyClientBundle(plain) === shipped,
  'the minifier is not the only transformation between the two forms',
)
check('minification is idempotent', minifyClientBundle(shipped) === shipped, 'a second pass changed bytes')
const readableTokens = lex(plain)
const shippedTokens = lex(shipped)
const firstDifference = readableTokens.findIndex((token, i) => token !== shippedTokens[i])
check(
  'minification changes no executable token',
  readableTokens.length === shippedTokens.length && firstDifference === -1,
  firstDifference === -1 ? `token counts differ: ${readableTokens.length} vs ${shippedTokens.length}` : `first difference at token ${firstDifference}: ${readableTokens[firstDifference]} vs ${shippedTokens[firstDifference]}`,
)
check('the CSS template bytes are identical in both forms', stylesOf(plain) === stylesOf(shipped), 'a template byte changed')
check(
  'the artifact is at least 40 KB smaller than the readable form',
  Buffer.byteLength(shipped) + 40_000 <= Buffer.byteLength(plain),
  `${Buffer.byteLength(shipped)} bytes vs ${Buffer.byteLength(plain)} bytes`,
)
rmSync(plainRoot, { recursive: true, force: true })

// 8. `//` and `/* */` inside the CSS template literals are content, not comments.
const marked = copyTree()
for (const name of ['css-head.js', 'css-tail.js']) {
  const path = join(marked, 'webui', 'src', name)
  const source = readFileSync(path, 'utf8')
  const at = source.indexOf('`') + 1
  assert.ok(at > 0, `${name} holds a template literal`)
  writeFileSync(path, `${source.slice(0, at)}\n\t\t\t// https://keep.example/comment\n\t\t\t/* keep block comment */\n${source.slice(at)}`)
}
const markedBuild = runBuild(marked)
check('the builder accepts comment-looking CSS template content', markedBuild.status === 0, markedBuild.stderr.trim())
const markedArtifact = readFileSync(join(marked, 'webui', 'lib', 'client.js'), 'utf8')
check('a // line inside the CSS template survives minification', markedArtifact.includes('// https://keep.example/comment'), 'the template line was removed as a comment')
check('a /* */ line inside the CSS template survives minification', markedArtifact.includes('/* keep block comment */'), 'the template line was removed as a comment')
rmSync(marked, { recursive: true, force: true })

// 9. A whole-line block comment that closes on a code line is refused, not guessed at.
const mixed = copyTree()
const mixedFile = join(mixed, 'webui', 'src', 'state.js')
writeFileSync(mixedFile, `${readFileSync(mixedFile, 'utf8')}\t\t/* probe\n\t\t   carries code after the close */ const PROBE = 1\n`)
const mixedBuild = runBuild(mixed)
check(
  'a whole-line block comment closing on a code line fails the build',
  mixedBuild.status !== 0 && mixedBuild.stderr.includes('closes on a line that also carries code'),
  mixedBuild.stderr.trim() || 'expected a non-zero build',
)
rmSync(mixed, { recursive: true, force: true })

process.stdout.write(`\n${PASS} passed, ${FAIL} failed\n`)
process.exit(FAIL === 0 ? 0 : 1)
