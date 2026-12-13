import { UsageError, load, preview } from './io.js'

const USAGE = `wheelchair-agent wca-box — the spv/subspv mailbox (pending work and anomaly records)

Usage:
  wheelchair-agent wca-box add --kind <kind> --title <text> [--detail <text|@file>] [--project P] [--thread T] [--ticket T] [--actor <who>]
  wheelchair-agent wca-box list [--kind <kind>] [--status open|read|resolved|auto|all] [--project P] [--limit N] [--json]
  wheelchair-agent wca-box search <query> [--kind <kind>] [--status open|read|resolved|auto|all] [--limit N] [--json]
  wheelchair-agent wca-box get <id> [--json]
  wheelchair-agent wca-box resolve <id> [--status open|read|resolved] [--expected <revision>] [--by <who>] [--note <text>]
  wheelchair-agent wca-box reopen <id> [--expected <revision>] [--by <who>] [--note <text>]
  wheelchair-agent wca-box remind [--json]
  wheelchair-agent wca-box stats [--json]

The mailbox is two files under the data root: wca-box/box.jsonl (one entry per line) and
wca-box/cursor.json (the reminder cursor). Every write goes through the Rust core, never this CLI.

Options:
  --json            print the core envelope instead of the one-line-per-entry view
  --kind <kind>     open string; "anomaly" is the first convention, others are allowed
  --status <s>      open (default), read, resolved, auto, or all
  --limit <n>       at most n entries (list/search)
  --detail <text>   free text; "@file" reads the file; the core truncates past 1 KB and says so
  --actor <who>     who writes the entry (default "operator"); spv/subspv tools fill this themselves
  --expected <rev>  revision from a read; a mismatch is a conflict (exit 1) and writes nothing`

/** `--flag value` 只处理带值选项；`--json` 是布尔开关，所以这里单独扫一遍。 */
function splitArgs(argv) {
  const json = argv.includes('--json')
  const rest = argv.filter(word => word !== '--json')
  return { json, rest }
}

/**
 * 只解析 `--flag value`；第一个位置参数若给了 `positional` 键名就收进 `parsed`，其余位置参数是用法错误。
 *
 * `resolve`/`get`/`search` 都是"一个位置参数 + 若干选项"，位置参数放哪里都要接受，所以这里统一处理。
 */
function parse(rest, flags, positional) {
  const parsed = {}
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index]
    const name = flags[word]
    if (name === undefined) {
      if (positional !== undefined && parsed[positional] === undefined && !word.startsWith('-')) {
        parsed[positional] = word
        continue
      }
      throw new UsageError(`unknown option ${JSON.stringify(word)} for "wca-box"`)
    }
    const value = rest[index + 1]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${word} needs a value`)
    parsed[name] = value
    index += 1
  }
  return parsed
}

/** `@file` 取文件路径；不带 `@` 的值就是正文本身，返回 `undefined` 表示"直接当正文用"。 */
function atFile(value) {
  if (!value.startsWith('@')) return undefined
  const file = value.slice(1)
  if (file === '') throw new UsageError('--detail @ needs a file path after "@"')
  return file
}

function printJson(envelope) {
  process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`)
}

function printEntry(entry) {
  // The same anomaly may have occurred several times (`count`); one line still names every entry.
  const occurrences = typeof entry.count === 'number' && entry.count > 1 ? ` ×${entry.count}` : ''
  process.stdout.write(`${entry.id}  ${String(entry.status).padEnd(8)}${occurrences}  [${entry.kind}] ${entry.title}\n`)
}

async function detailText(value) {
  if (value === undefined) return undefined
  const file = atFile(value)
  if (file === undefined) return value
  const { readFile } = await import('node:fs/promises')
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    throw new Error(`cannot read the detail file ${JSON.stringify(file)}: ${error.message}`)
  }
}

/** 六个写/读子命令各自的参数表。 */
const ADD_FLAGS = {
  '--kind': 'kind',
  '--title': 'title',
  '--detail': 'detail',
  '--project': 'project',
  '--thread': 'thread',
  '--ticket': 'ticket',
  '--assignment': 'assignment',
  '--source': 'source',
  '--actor': 'actor',
}
const LIST_FLAGS = { '--kind': 'kind', '--status': 'status', '--project': 'project', '--limit': 'limit' }
const SEARCH_FLAGS = { '--kind': 'kind', '--status': 'status', '--limit': 'limit' }
const RESOLVE_FLAGS = { '--status': 'status', '--expected': 'expected', '--by': 'by', '--note': 'note' }

async function commandAdd(root, argv, json) {
  const parsed = parse(argv, ADD_FLAGS)
  if (parsed.kind === undefined) throw new UsageError('wca-box add needs --kind <kind>')
  if (parsed.title === undefined) throw new UsageError('wca-box add needs --title <text>')
  const { addEntry } = await load('src', 'shared', 'box.js')
  const entry = await addEntry(root, { actor: 'operator', ...parsed, detail: await detailText(parsed.detail) })
  if (json) return printJson({ ok: true, data: entry })
  process.stdout.write(`${entry.id}\n`)
}

async function commandList(root, argv, json) {
  const parsed = parse(argv, LIST_FLAGS)
  const { listEntries } = await load('src', 'shared', 'box.js')
  const result = await listEntries(root, {
    ...parsed,
    ...(parsed.limit === undefined ? {} : { limit: Number(parsed.limit) }),
    now: new Date().toISOString(),
  })
  if (json) return printJson({ ok: true, data: result })
  for (const entry of result.entries) printEntry(entry)
  process.stdout.write(`${result.returned} of ${result.total} entries in ${root}\n`)
}

async function commandSearch(root, argv, json) {
  const parsed = parse(argv, SEARCH_FLAGS, 'query')
  if (parsed.query === undefined) throw new UsageError('wca-box search needs a query')
  const { query } = parsed
  const { searchEntries } = await load('src', 'shared', 'box.js')
  const result = await searchEntries(root, {
    query,
    ...parsed,
    ...(parsed.limit === undefined ? {} : { limit: Number(parsed.limit) }),
    now: new Date().toISOString(),
  })
  if (json) return printJson({ ok: true, data: result })
  for (const entry of result.entries) printEntry(entry)
  process.stdout.write(`${result.returned} match(es) for ${JSON.stringify(query)}\n`)
}

async function commandGet(root, argv, json) {
  const { id } = parse(argv, {}, 'id')
  if (id === undefined) throw new UsageError('wca-box get needs an id')
  const { getEntry } = await load('src', 'shared', 'box.js')
  const entry = await getEntry(root, id)
  if (json) return printJson({ ok: true, data: entry })
  printEntry(entry)
  if (entry.count > 1) process.stdout.write(`merged ×${entry.count}, last ${entry.lastAt ?? 'unknown'}\n`)
  if (entry.detail) process.stdout.write(`${entry.detail}\n`)
}

async function commandTransition(root, argv, json, resolve) {
  const parsed = parse(argv, RESOLVE_FLAGS, 'id')
  const { id } = parsed
  if (id === undefined) throw new UsageError(`wca-box ${resolve ? 'resolve' : 'reopen'} needs an id`)
  const { resolveEntry, reopenEntry } = await load('src', 'shared', 'box.js')
  const result = resolve ? await resolveEntry(root, { id, ...parsed }) : await reopenEntry(root, { id, ...parsed })
  if (json) return printJson({ ok: true, data: result })
  printEntry(result.entry)
  process.stdout.write(`${result.changed ? '' : 'already '}${result.entry.status}\n`)
}

async function commandRemind(root, argv, json) {
  const parsed = parse(argv, {})
  const { remind, reminderText } = await load('src', 'shared', 'box.js')
  const report = await remind(root, { now: new Date().toISOString() })
  if (json) return printJson({ ok: true, data: report })
  if (report.new === 0) {
    process.stdout.write('no new entries\n')
    return
  }
  // `reminderText` already renders the header and one `- id  [kind] title` line per entry, so it is the
  // whole reminder; repeating `report.summary` here would print every line twice.
  process.stdout.write(`${reminderText(report)}\n`)
  process.stdout.write(`${report.new} new (${Object.entries(report.byKind).map(([k, n]) => `${k}=${n}`).join(', ')})\n`)
}

async function commandStats(root, argv, json) {
  const parsed = parse(argv, {})
  const { stats } = await load('src', 'shared', 'box.js')
  const counts = await stats(root)
  if (json) return printJson({ ok: true, data: counts })
  process.stdout.write(`box: ${counts.box}\n`)
  process.stdout.write(`cursor: ${counts.cursor}\n`)
  process.stdout.write(`open ${counts.open}, read ${counts.read ?? 0}, auto ${counts.auto ?? 0}, resolved ${counts.resolved}, unknown ${counts.unknown ?? 0}, total ${counts.total}, occurrences ${counts.occurrences ?? counts.total}\n`)
  for (const [kind, count] of Object.entries(counts.openByKind)) {
    process.stdout.write(`  open ${kind}: ${count}\n`)
  }
}

/** `wca-box`：第一个参数是子命令；参数错误一律是退出码 2 的用法错误。 */
async function commandBox(argv) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const command = argv[0]
  const { json, rest } = splitArgs(argv.slice(1))
  const { resolveBoxRoot } = await load('src', 'shared', 'box.js')
  const { root } = resolveBoxRoot()
  const handlers = {
    add: args => commandAdd(root, args, json),
    list: args => commandList(root, args, json),
    search: args => commandSearch(root, args, json),
    get: args => commandGet(root, args, json),
    resolve: args => commandTransition(root, args, json, true),
    reopen: args => commandTransition(root, args, json, false),
    remind: args => commandRemind(root, args, json),
    stats: args => commandStats(root, args, json),
  }
  const handler = handlers[command]
  if (handler === undefined) throw new UsageError(`unknown option ${JSON.stringify(command)} for "wca-box"`)
  await handler(rest)
}

export { commandBox, USAGE as WCA_BOX_USAGE }
