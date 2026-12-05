#!/usr/bin/env node
/**
 * tests/test-doctor-anchor.mjs — the anchor matcher at the heart of `wheelchair-agent doctor`.
 *
 * The point of an anchor is that a small edit must not silently retire a check, and a deleted sentence must
 * never be replaced by the check's own opinion. These cases pin both directions: a re-flowed paragraph still
 * matches (with the original line number), and a sentence that is gone returns null so the caller can report
 * "basis changed, needs a human re-read".
 *
 * 用法：node tests/test-doctor-anchor.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'

import { MIN_ANCHOR_CHARS, locateAnchor, normalizeWithMap } from '../src/shared/doctor/anchor.js'

// A paragraph that was re-flowed by hand: the anchor fragment spans two source lines.
const REFLOWED = [
  '第一句话在这里。',
  '第二句话被排版拆成了',
  '两行，但仍然是同一句。',
  '',
  '第三句话在新的一段。',
].join('\n')

const hit = locateAnchor(REFLOWED, '第二句话被排版拆成了 两行')
assert.ok(hit, 'a re-flowed paragraph must still locate its anchor')
assert.match(hit.sentence, /第二句话/, 'the located sentence starts at the sentence boundary')
assert.match(hit.sentence, /同一句/, 'the located sentence ends at the sentence boundary')
assert.equal(hit.line, 2, 'the reported line is the source line, not the normalised one')

// Punctuation also ends a sentence: the anchor must not inherit the next line's sentence.
const punctuation = '配置在 settings.json 里。外观有流体和简洁两种。'
const second = locateAnchor(punctuation, '外观有流体和简洁两种')
assert.ok(second)
assert.equal(second.sentence, '外观有流体和简洁两种。')

// A deleted sentence is stale, never "close enough".
assert.equal(locateAnchor(REFLOWED, '这句话已经被删掉了'), null)

// Whitespace normalisation keeps a stable index map back into the source.
const collapsed = normalizeWithMap('a\n\n  b\tc')
assert.equal(collapsed.text, 'a b c')
assert.equal(collapsed.map.length, collapsed.text.length)
assert.equal(collapsed.map[2], 5, 'the space maps at the first whitespace run, so line numbers stay honest')

assert.ok(MIN_ANCHOR_CHARS >= 4, 'anchors must be long enough to mean something')

process.stdout.write('doctor anchor: ok\n')
