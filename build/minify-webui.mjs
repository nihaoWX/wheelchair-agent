/**
 * Conservative minification for the generated panel bundle.
 *
 * The artifact is assembled from `webui/src/*.js`, which stays the readable source of truth. This
 * module removes only bytes that cannot change what the browser executes:
 *
 *   1. whole-line `//` comments,
 *   2. whole-line block comments (the opening line holds only the comment),
 *   3. per-line leading indentation, blank lines and trailing whitespace.
 *
 * Nothing else moves: identifiers, operators, spaces between tokens, string bytes and template
 * literal bytes are copied verbatim. That matters because `css-head.js`/`css-tail.js` are template
 * literals holding ~41 KB of CSS, including `url(https://…)` and comment-looking text; a
 * line-oriented stripper would corrupt them. The scanner therefore tracks template literals (and their `${…}`
 * expressions), strings and regex literals, so a `//` inside any of them is content, not a comment.
 *
 * Comments are only removed when they start a line. A block comment that starts a line but closes
 * on a line that still holds code is not a whole-line comment; the builder refuses it rather than
 * guessing where it ends, and the error names the source offset.
 *
 * Output is deterministic and idempotent; the builder passes the same bytes through this function
 * on every run, so `--check` keeps working.
 */

const KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for', 'from', 'function',
  'get', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'of', 'return', 'set', 'static',
  'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
])

// After these words a `/` starts a regex literal, not a division.
const REGEX_AFTER_KEYWORDS = new Set([
  'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return', 'throw',
  'typeof', 'void', 'yield',
])

function canStartRegex(previous) {
  if (previous.type === 'none') return true
  if (previous.type === 'keyword') return REGEX_AFTER_KEYWORDS.has(previous.value)
  if (previous.type === 'punct') return ![')', ']', '}', '++', '--'].includes(previous.value)
  return false
}

function lineNumberAt(text, offset) {
  let line = 1
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line += 1
  return line
}

/**
 * Minify code (not a header). `file` only labels errors.
 */
export function minifyCode(source, { file = 'source' } = {}) {
  const output = []
  let line = []
  let index = 0
  let mode = 'code' // code | string | regex | block | template
  let quote = ''
  let inClass = false
  const contexts = [{ type: 'code' }]
  let previous = { type: 'none', value: '' }
  const length = source.length

  // A line is "inside a template" when the template literal is open, including its `${…}`
  // expressions. Every byte there is preserved: the CSS templates are content, and keeping the
  // expression code verbatim too makes "template bytes are identical" a property the test can
  // assert without a second parser.
  function insideTemplate() {
    return contexts.length > 1
  }

  function flushLine() {
    let text = line.join('')
    line = []
    // Trailing whitespace is only stripped while the line belongs to plain code; inside a
    // template literal (or a block comment that spans lines) it is content.
    if (mode === 'code' && !insideTemplate()) text = text.replace(/[ \t]+$/, '')
    if (text === '') {
      if (mode === 'template' || mode === 'block' || insideTemplate()) output.push('\n')
      return
    }
    output.push(text, '\n')
  }

  while (index < length) {
    const char = source[index]

    if (mode === 'string') {
      if (char === '\\') {
        line.push(char)
        if (index + 1 < length) line.push(source[index + 1])
        index += 2
        continue
      }
      line.push(char)
      index += 1
      if (char === quote) {
        mode = 'code'
        previous = { type: 'string' }
      }
      continue
    }

    if (mode === 'regex') {
      if (char === '\\') {
        line.push(char)
        if (index + 1 < length) line.push(source[index + 1])
        index += 2
        continue
      }
      if (char === '\n') {
        throw new Error(`${file}:${lineNumberAt(source, index)}: unterminated regular expression literal`)
      }
      line.push(char)
      index += 1
      if (char === '[') inClass = true
      else if (char === ']') inClass = false
      else if (char === '/' && !inClass) {
        mode = 'code'
        previous = { type: 'regex' }
      }
      continue
    }

    if (mode === 'block') {
      if (char === '\n') {
        flushLine()
        index += 1
        continue
      }
      line.push(char)
      index += 1
      if (char === '*' && source[index] === '/') {
        line.push('/')
        index += 1
        mode = 'code'
      }
      continue
    }

    if (mode === 'template') {
      if (char === '\n') {
        flushLine()
        index += 1
        continue
      }
      if (char === '\\') {
        line.push(char)
        if (index + 1 < length) line.push(source[index + 1])
        index += 2
        continue
      }
      if (char === '`') {
        line.push(char)
        contexts.pop()
        mode = 'code'
        previous = { type: 'template' }
        index += 1
        continue
      }
      if (char === '$' && source[index + 1] === '{') {
        line.push('$', '{')
        contexts.push({ type: 'expr', braces: 0 })
        mode = 'code'
        previous = { type: 'none', value: '' }
        index += 2
        continue
      }
      line.push(char)
      index += 1
      continue
    }

    // mode === 'code'
    if (char === '\n') {
      flushLine()
      index += 1
      continue
    }
    if ((char === ' ' || char === '\t') && line.length === 0 && !insideTemplate()) {
      // Leading indentation: stripped from code lines, kept inside templates and block comments.
      index += 1
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      if (line.length === 0 && !insideTemplate()) {
        // Whole-line line comment: drop the line.
        const end = source.indexOf('\n', index)
        index = end === -1 ? length : end
        continue
      }
      const end = source.indexOf('\n', index)
      line.push(source.slice(index, end === -1 ? length : end))
      index = end === -1 ? length : end
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      if (line.length === 0 && !insideTemplate()) {
        // Whole-line block comment: delete it only when its closing line carries no code.
        const close = source.indexOf('*/', index + 2)
        if (close === -1) {
          throw new Error(`${file}:${lineNumberAt(source, index)}: unterminated block comment`)
        }
        const newline = source.indexOf('\n', close + 2)
        const end = newline === -1 ? length : newline
        const tail = source.slice(close + 2, end)
        if (/\S/.test(tail)) {
          throw new Error(
            `${file}:${lineNumberAt(source, close)}: the block comment opened on line ${lineNumberAt(source, index)} closes on a line that also carries code ` +
            `(${JSON.stringify(source.slice(close + 2, Math.min(end, close + 42)))}) — the minifier only removes whole-line comments, ` +
            'so rewrite it as a trailing comment or move the code to its own line',
          )
        }
        index = end
        continue
      }
      mode = 'block'
      line.push('/', '*')
      index += 2
      continue
    }
    if (char === '/') {
      line.push(char)
      index += 1
      if (canStartRegex(previous)) {
        mode = 'regex'
        inClass = false
      } else {
        previous = { type: 'punct', value: '/' }
      }
      continue
    }
    if (char === "'" || char === '"') {
      mode = 'string'
      quote = char
      line.push(char)
      index += 1
      continue
    }
    if (char === '`') {
      contexts.push({ type: 'template' })
      mode = 'template'
      line.push(char)
      index += 1
      continue
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1
      while (end < length && /[A-Za-z0-9_$]/.test(source[end])) end += 1
      const word = source.slice(index, end)
      line.push(word)
      previous = KEYWORDS.has(word) ? { type: 'keyword', value: word } : { type: 'ident', value: word }
      index = end
      continue
    }
    if (/[0-9]/.test(char)) {
      let end = index + 1
      while (end < length && /[0-9A-Za-z_.]/.test(source[end])) end += 1
      line.push(source.slice(index, end))
      previous = { type: 'number' }
      index = end
      continue
    }
    if ((char === '+' || char === '-') && source[index + 1] === char && previous.type === 'punct' && previous.value === char) {
      line.push(char, char)
      previous = { type: 'punct', value: `${char}${char}` }
      index += 2
      continue
    }
    if (char === '{') {
      const top = contexts[contexts.length - 1]
      if (top.type === 'expr') top.braces += 1
      line.push(char)
      previous = { type: 'punct', value: char }
      index += 1
      continue
    }
    if (char === '}') {
      const top = contexts[contexts.length - 1]
      if (top.type === 'expr') {
        if (top.braces === 0) {
          contexts.pop()
          mode = 'template'
          line.push(char)
          previous = { type: 'punct', value: char }
          index += 1
          continue
        }
        top.braces -= 1
      }
      line.push(char)
      previous = { type: 'punct', value: char }
      index += 1
      continue
    }
    line.push(char)
    previous = { type: 'punct', value: char }
    index += 1
  }

  if (line.length > 0) {
    let text = line.join('')
    if (mode === 'code' && !insideTemplate()) text = text.replace(/[ \t]+$/, '')
    if (text !== '') output.push(text, '\n')
  }
  return output.join('').replace(/\n+$/, '\n')
}

/**
 * Minify a generated bundle: the leading `//` header (generated marker, per-source digests) stays
 * verbatim for `--check` diagnostics; only the body below it is minified.
 */
export function minifyClientBundle(text) {
  const lines = text.split('\n')
  let header = 0
  while (header < lines.length && lines[header].startsWith('//')) header += 1
  const head = header === 0 ? '' : `${lines.slice(0, header).join('\n')}\n`
  return head + minifyCode(lines.slice(header).join('\n'), { file: 'webui/lib/client.js' })
}
