/**
 * Basis anchors: the literal INSTRUCTIONS sentence fragment a doctor check is tied to.
 *
 * A check never re-states the standard it verifies — it points at the operator's own sentence. At run time the
 * file is read again, the fragment is located (whitespace-normalised, so a re-flowed paragraph still matches),
 * and the sentence around it becomes the located basis. A fragment that is gone means the standard changed:
 * the check is reported stale and is NOT run.
 *
 * Anchors are deliberately short; a whole sentence would break on any edit. `MIN_ANCHOR_CHARS` keeps a fragment
 * long enough to still be meaningful, and a shorter one is a doctor bug (exit 2), not a stale basis.
 */

/** Shortest accepted anchor, in characters after whitespace normalisation. */
export const MIN_ANCHOR_CHARS = 8

const SENTENCE_END = new Set(['。', '！', '？', '；', '!', '?', ';'])
const WHITESPACE = /\s/

/**
 * Collapse whitespace runs to single spaces and return the map from normalised index to source index.
 *
 * The map is what lets a hit in the normalised text be reported as a real line number: without it a paragraph
 * that re-flowed would still match but the reported line would be the normalised one.
 */
export function normalizeWithMap(text) {
  const source = String(text ?? '')
  const chars = []
  const map = []
  let pendingSpace = false
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (WHITESPACE.test(char)) {
      pendingSpace = chars.length > 0
      continue
    }
    if (pendingSpace) {
      chars.push(' ')
      map.push(index)
      pendingSpace = false
    }
    chars.push(char)
    map.push(index)
  }
  return { text: chars.join(''), map }
}

/** 1-based line number of a source offset. */
export function lineAt(text, index) {
  const source = String(text ?? '')
  let line = 1
  const end = Math.max(0, Math.min(Number(index) || 0, source.length))
  for (let cursor = 0; cursor < end; cursor += 1) {
    if (source[cursor] === '\n') line += 1
  }
  return line
}

/**
 * The sentence containing `[start, end)` in the source text: expand to the previous/next sentence boundary.
 *
 * Paragraphs may re-flow, so the located basis is always reported as a sentence, never as the raw line the
 * fragment happened to sit on.
 */
export function sentenceAt(text, start, end) {
  const source = String(text ?? '')
  let from = Math.max(0, Number(start) || 0)
  let to = Math.min(source.length, Math.max(from, Number(end) || 0))
  while (from > 0 && !SENTENCE_END.has(source[from - 1]) && source[from - 1] !== '\n') from -= 1
  while (to < source.length && !SENTENCE_END.has(source[to]) && source[to] !== '\n') to += 1
  if (to < source.length && SENTENCE_END.has(source[to])) to += 1
  return {
    sentence: source.slice(from, to).replace(/\s+/g, ' ').trim(),
    start: from,
    end: to,
  }
}

/**
 * Locate `anchor` in `text`. Returns `{ sentence, start, end, line }` or `null` when the sentence is gone.
 *
 * Whitespace is normalised on both sides, so an edit that only re-wrapped the paragraph keeps the check alive.
 */
export function locateAnchor(text, anchor) {
  const source = String(text ?? '')
  const needle = normalizeWithMap(anchor).text
  if (needle === '') return null
  const haystack = normalizeWithMap(source)
  const hit = haystack.text.indexOf(needle)
  if (hit < 0) return null
  const start = haystack.map[hit]
  const last = hit + needle.length - 1
  const end = haystack.map[last] + 1
  const sentence = sentenceAt(source, start, end)
  return { ...sentence, line: lineAt(source, sentence.start) }
}
