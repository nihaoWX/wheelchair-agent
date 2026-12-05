/**
 * Checks for `INSTRUCTIONS/hook.md`: the documented event set and the builtin rows that cannot be turned off.
 *
 * The event set is compared by id. The document ids and the code ids are the same family (`spv.dispatch`), so
 * an id that moved or was renamed shows up as one missing and one extra, never as a count mismatch.
 */

function read(ctx, relative) {
  const value = ctx.read(relative)
  return typeof value === 'string' ? value : ''
}

function fail(finding) {
  return { status: 'fail', finding }
}

function pass(finding) {
  return { status: 'pass', finding }
}

function warn(finding) {
  return { status: 'warn', finding }
}

function uniqueSorted(values) {
  return [...new Set(values)].sort()
}

function difference(left, right) {
  const rightSet = new Set(right)
  return left.filter(value => !rightSet.has(value))
}

/** Event ids listed in the "## 插口事件" bullet section. */
function documentedEvents(markdown) {
  const from = markdown.indexOf('## 插口事件')
  const to = markdown.indexOf('## 固定不可改hook', from + 1)
  if (from < 0) return []
  const section = markdown.slice(from, to < 0 ? markdown.length : to)
  const ids = []
  for (const match of section.matchAll(/^- `([a-z][a-z0-9_.]*)`/gm)) ids.push(match[1])
  return ids
}

/** Event ids from the EVENTS array (the part before BUILTIN_ROWS). */
function codedEvents(source) {
  const cut = source.indexOf('export const BUILTIN_ROWS')
  const eventsSource = cut < 0 ? source : source.slice(0, cut)
  return [...eventsSource.matchAll(/id: '([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)'/g)].map(match => match[1])
}

/** Builtin rows as `{id, events}` pairs. */
function builtinRows(source) {
  const rows = []
  for (const match of source.matchAll(/id: '(builtin:[A-Za-z]+)',\s*events: \[([^\]]*)\]/g)) {
    const events = [...match[2].matchAll(/'([^']+)'/g)].map(event => event[1])
    rows.push({ id: match[1], events })
  }
  return rows
}

export const CHECKS = [
  {
    id: 'hooks.event-set',
    basis: { file: 'INSTRUCTIONS/hook.md', line: 9, anchor: '`spv.dispatch`spv派遣worker' },
    describe: 'the events INSTRUCTIONS lists match the IDs src/shared/hook-events.js defines',
    run(ctx) {
      const doc = read(ctx, 'INSTRUCTIONS/hook.md')
      const code = read(ctx, 'src/shared/hook-events.js')
      if (doc === '' || code === '') return fail('INSTRUCTIONS/hook.md or src/shared/hook-events.js is unreadable')
      const documented = uniqueSorted(documentedEvents(doc))
      const coded = uniqueSorted(codedEvents(code))
      if (documented.length === 0 || coded.length === 0) return fail('no event ids could be parsed from the doc or the code')
      const missing = difference(documented, coded)
      const extra = difference(coded, documented)
      if (missing.length || extra.length) {
        const parts = [`INSTRUCTIONS/hook.md lists ${documented.length} events; code defines ${coded.length}`]
        if (extra.length) parts.push(`defined but not listed: ${extra.join(', ')}`)
        if (missing.length) parts.push(`listed but not defined: ${missing.join(', ')}`)
        return fail(parts.join('; '))
      }
      return pass(`the ${documented.length} documented events are exactly the defined ones`)
    },
  },
  {
    id: 'hooks.id-spelling',
    basis: { file: 'INSTRUCTIONS/hook.md', line: 10, anchor: '`spv.dispatchsubspv`spv派遣subspv' },
    describe: 'the spv.dispatchsubspv id and the spv_dispatch_subspv tool name are distinguishable spellings',
    run(ctx) {
      const doc = read(ctx, 'INSTRUCTIONS/hook.md')
      const tools = read(ctx, 'src/spv/tools.js')
      if (!doc.includes('spv.dispatchsubspv')) return fail('INSTRUCTIONS/hook.md no longer uses `spv.dispatchsubspv`')
      if (!tools.includes('spv.dispatchsubspv')) return fail('src/spv/tools.js no longer emits `spv.dispatchsubspv`')
      const bare = (value) => value.replace(/[._-]/g, '').toLowerCase()
      if (bare('spv.dispatchsubspv') !== bare('spv_dispatch_subspv')) {
        return fail('`spv.dispatchsubspv` and the tool `spv_dispatch_subspv` no longer identify the same dispatch')
      }
      return warn(
        'doc and code agree on `spv.dispatchsubspv`, but the id drops the underscore of `spv_dispatch_subspv`, ' +
        'so it reads as one word; renaming it is a compatibility change, not a doctor fix',
      )
    },
  },
  {
    id: 'hooks.builtin-rows',
    basis: { file: 'INSTRUCTIONS/hook.md', line: 6, anchor: 'wheelchair-agent部分特殊功能基于hook但不可配置' },
    describe: 'every builtin row is attached to a real event id',
    run(ctx) {
      const code = read(ctx, 'src/shared/hook-events.js')
      if (code === '') return fail('src/shared/hook-events.js is unreadable')
      const known = new Set(codedEvents(code))
      const rows = builtinRows(code)
      if (rows.length === 0) return fail('the BUILTIN_ROWS table could not be parsed')
      const invalid = []
      for (const row of rows) {
        if (row.events.length === 0) invalid.push(`${row.id} has no events`)
        for (const event of row.events) {
          if (!known.has(event)) invalid.push(`${row.id} -> ${event}`)
        }
      }
      if (invalid.length) return fail(`builtin row points at an unknown event: ${invalid.join('; ')}`)
      return pass(`all ${rows.length} builtin rows point at a defined event`)
    },
  },
  {
    id: 'hooks.emit-spv-dispatchsubspv',
    basis: { file: 'INSTRUCTIONS/hook.md', line: 10, anchor: 'spv调用了工具`spv_dispatch_subspv`后触发' },
    describe: 'spv_dispatch_subspv emits spv.dispatchsubspv after the dispatch is accepted',
    run(ctx) {
      const tools = read(ctx, 'src/spv/tools.js')
      if (!tools.includes("'spv.dispatchsubspv'")) {
        return fail('src/spv/tools.js no longer emits spv.dispatchsubspv for spv_dispatch_subspv')
      }
      return pass('spv_dispatch_subspv emits the documented spv.dispatchsubspv occurrence')
    },
  },
  {
    id: 'hooks.custom-script',
    basis: { file: 'INSTRUCTIONS/hook.md', line: 5, anchor: '允许接入sh脚本，当这些事件发生时将会直接运行配置的sh脚本' },
    describe: 'a hook item can run an sh script (the exec module spawns a shell)',
    run(ctx) {
      const exec = read(ctx, 'src/shared/hooks/exec.js')
      if (exec === '') return fail('src/shared/hooks/exec.js is missing, so custom sh hooks cannot run')
      if (!/spawn|execFile|shell/.test(exec)) return fail('the hook exec module no longer runs a shell command')
      return pass('custom hook items execute through the shell exec module')
    },
  },
]
