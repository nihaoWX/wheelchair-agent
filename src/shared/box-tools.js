/**
 * The three mailbox tools — `wca_box_list`, `wca_box_add`, `wca_box_resolve` — shared by the spv
 * and subspv tool tables.
 *
 * Both actors use one mailbox (`<data root>/wca-box/box.jsonl`), so the definitions live in one
 * module rather than once per tool file. Each factory takes the function that resolves the data
 * root, which the two sides resolve differently, and returns plain dsh tool objects: no import of
 * `@deepseek-ai/dsh-tools`, exactly like `src/spv/tools.js` and `src/subspv/tools.js`.
 *
 * The old single tool both read and wrote; that made an accidental `add` possible while a model
 * was only trying to look. Reading (`wca_box_list`) and writing (`wca_box_add`) are separate
 * definitions now, and `wca_box_list` always puts `remind` first: the first call after a new
 * unresolved anomaly reports it and advances the cursor, the next call does not repeat it. That
 * reminder is the whole point of the mailbox — a subspv that never looks, or an spv between
 * tickets, still sees the anomaly once.
 */
import {
  KIND_ANOMALY,
  addEntry,
  getEntry,
  listEntries,
  reopenEntry,
  remind,
  reminderText,
  resolveEntry,
  searchEntries,
  stats,
} from './box.js'

const STATE_ENUM = ['open', 'resolved', 'all']

/** Turn the core's `{entries,total,returned}` into the few lines a model needs. */
function describeEntries(entries, empty) {
  if (entries.length === 0) return empty
  return entries.map(entry => `${entry.id}  [${entry.kind}] ${entry.status}  ${entry.title}`).join('\n')
}

/**
 * `wca_box_list`: the reminder plus one read-only query. Exactly one of id/query/list is the
 * query; no query at all lists the open entries, so a bare call is "what is unresolved, and is
 * there anything new for me". It cannot create an entry: use `wca_box_add` for that.
 */
const DEFAULT_LIST_LINES = 10
const SHOW_ANOMALIES = 5

/** 摘要超过行数就截断，并留一行说明怎么展开。 */
function fitList(lines, maxLines) {
  if (lines.length <= maxLines) return lines
  return [...lines.slice(0, maxLines - 1), `… ${lines.length - maxLines + 1} more line(s); use --all`]
}

/**
 * `wca_box_list`: 默认只给「还有多少没解决 + 少量 anomaly」的摘要，`all`/`id`/`query`/`kind` 等才展开。
 *
 * 默认仍然先 `remind`：信箱的提醒游标要前进，否则一个新的 anomaly 会永远重复。摘要本身只列最多 5 条
 * anomaly；要完整条目（含 resolved）用 `json`。它不能创建条目：用 `wca_box_add`。
 */
export function boxListTool({ boxRoot }) {
  return {
    name: 'wca_box_list',
    description:
      'Read the wheelchair-agent mailbox shared by spv and subspv. The default is a short summary: how many ' +
      'entries are unresolved, how many of those are anomalies, and at most five open anomaly lines. It also ' +
      'advances the reminder cursor, so a new unresolved anomaly is reported once. The default never lists ' +
      'resolved entries. Pass `id` to read one entry, `query` for a case-insensitive substring, `kind`/`status`/' +
      '`project`/`limit`/`all` to list entries (open by default; `all` still honors them), or `json` for the full ' +
      'structured mailbox. This tool never writes: record an entry with wca_box_add and close one with ' +
      'wca_box_resolve. Do not edit the mailbox files directly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Read one entry by id instead of summarizing.' },
        query: { type: 'string', description: 'Case-insensitive substring of title or detail.' },
        list: { type: 'boolean', description: 'List open entries instead of the summary.' },
        all: { type: 'boolean', description: 'List up to `limit` entries (open by default) instead of the summary.' },
        kind: { type: 'string', description: 'Only entries of this kind, e.g. "anomaly"; any string is accepted.' },
        status: { type: 'string', enum: STATE_ENUM, description: 'open (default), resolved, or all.' },
        project: { type: 'string', description: 'Only entries recorded for this project (list form).' },
        limit: { type: 'integer', description: 'At most this many entries (1-200; the core caps it).' },
        json: { type: 'boolean', description: 'Return the full mailbox report (entries plus counts) as JSON.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'new', 'unresolvedAnomalies'],
        properties: {
          text: { type: 'string', description: 'Summary or query result; JSON when `json` is set.' },
          new: { type: 'integer', description: 'Entries reported for the first time by this call.' },
          unresolvedAnomalies: { type: 'integer', description: 'Open anomalies in the whole box, not just this call.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const root = boxRoot()
      const report = await remind(root)
      if (args.json === true) {
        const [listed, anomalies, totals] = await Promise.all([
          listEntries(root, { status: 'all' }),
          listEntries(root, { kind: KIND_ANOMALY, status: 'open' }),
          stats(root),
        ])
        return {
          text: JSON.stringify(
            {
              new: report.new,
              unresolvedAnomalies: report.unresolvedAnomalies,
              unresolved: totals.open,
              resolved: totals.resolved,
              total: listed.total,
              returned: listed.entries.length,
              truncated: listed.total > listed.entries.length,
              entries: listed.entries,
              anomalies: anomalies.entries,
            },
            null,
            2,
          ),
          new: report.new,
          unresolvedAnomalies: report.unresolvedAnomalies,
        }
      }
      const parts = []
      if (args.id !== undefined) {
        const entry = await getEntry(root, String(args.id))
        const body = entry.detail === undefined ? '' : `\n${entry.detail}`
        parts.push(`${entry.id}  [${entry.kind}] ${entry.status}  ${entry.title}${body}`)
      } else if (args.query !== undefined) {
        const found = await searchEntries(root, {
          query: String(args.query),
          kind: args.kind,
          status: args.status,
          limit: args.limit,
        })
        parts.push(describeEntries(found.entries, `no entry matches ${JSON.stringify(args.query)}`))
      } else if (
        args.list === true ||
        args.all === true ||
        args.kind !== undefined ||
        args.status !== undefined ||
        args.project !== undefined ||
        args.limit !== undefined
      ) {
        const listed = await listEntries(root, {
          kind: args.kind,
          status: args.status ?? (args.all === true ? 'all' : 'open'),
          project: args.project,
          limit: args.limit ?? 20,
        })
        parts.push(describeEntries(listed.entries, 'no matching entry'))
        parts.push(`${listed.returned} of ${listed.total}`)
      } else {
        // 裸调用是「现在还有什么没解决」：一行总数、少量 anomaly，再加这次新出现的提醒。
        const lines = []
        if (report.new > 0) lines.push(`new since last look: ${report.new}`)
        const [anomalies, totals] = await Promise.all([
          listEntries(root, { kind: KIND_ANOMALY, status: 'open', limit: SHOW_ANOMALIES }),
          stats(root),
        ])
        lines.push(`unresolved=${totals.open} (${report.unresolvedAnomalies} anomalies)`)
        for (const entry of anomalies.entries) {
          lines.push(`  ${entry.id}  [${entry.kind}] ${entry.status}  ${entry.title}`)
        }
        if (report.unresolvedAnomalies > anomalies.entries.length) {
          lines.push(`  … ${report.unresolvedAnomalies - anomalies.entries.length} more anomalies; use --all`)
        }
        parts.push(fitList(lines, DEFAULT_LIST_LINES).join('\n'))
      }
      if (parts.length === 0) parts.push('the mailbox is empty')
      return { text: parts.join('\n'), new: report.new, unresolvedAnomalies: report.unresolvedAnomalies }
    },
  }
}

/**
 * `wca_box_add`: append exactly one entry. It does not read back the box or move the reminder
 * cursor; the next `wca_box_list` reports the entry once if it is an unresolved anomaly.
 */
export function boxAddTool({ boxRoot }) {
  return {
    name: 'wca_box_add',
    description:
      'Append one entry to the wheelchair-agent mailbox shared by spv and subspv. Use it for a to-do, a ' +
      'runtime anomaly, or the decision taken after a subspv question expires; the reminder in ' +
      '`wca_box_list` reports each unresolved anomaly once. One call writes exactly one entry; it does not ' +
      'list, search, or resolve anything. Keep the title to one line, put the reproduction or rationale in ' +
      'detail, and close the entry later with wca_box_resolve.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'title'],
      properties: {
        kind: { type: 'string', description: 'Open string; "anomaly" is the first convention, "todo" is common.' },
        title: { type: 'string', description: 'One line the reminder shows verbatim.' },
        detail: { type: 'string', description: 'Free text, truncated past 1 KB.' },
        project: { type: 'string' },
        thread: { type: 'string' },
        ticket: { type: 'string' },
        assignment: { type: 'string' },
        source: { type: 'string' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'text', 'status'],
        properties: {
          id: { type: 'string' },
          text: { type: 'string', description: 'The entry id, kind, title and its initial status.' },
          status: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const root = boxRoot()
      const entry = await addEntry(root, { ...args, source: args.source ?? 'wca_box_add' })
      return {
        id: entry.id,
        text: `added ${entry.id} [${entry.kind}] ${entry.status}  ${entry.title}`,
        status: entry.status,
      }
    },
  }
}

/** `wca_box_resolve`: close (or reopen) one entry. Idempotent, so a repeated call is not an error. */
export function boxResolveTool({ boxRoot }) {
  return {
    name: 'wca_box_resolve',
    description:
      'Close an entry in the wheelchair-agent mailbox (or reopen it with reopen:true). Marking an ' +
      'already-resolved entry resolved again is not an error and changes nothing. The anomaly reminder counts ' +
      'only unresolved entries, so the next `wca_box_list` call stops reporting this one. The cursor remembers ' +
      'ids already reported, so reopening an entry that was already reported does not report it again; reopening ' +
      'one that was resolved before its first report does. Pass note to record why. Use wca_box_list to find the ' +
      'id first.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'The entry id from wca_box_list or the CLI.' },
        by: { type: 'string', description: 'Who resolves it, e.g. "spv" or "subspv:<project>".' },
        note: { type: 'string', description: 'Why; stored on the entry as the resolution text.' },
        reopen: { type: 'boolean', description: 'Reopen instead of resolve.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'changed'],
        properties: {
          text: { type: 'string', description: 'The entry id, its new state and title.' },
          changed: { type: 'boolean', description: 'False when it already had the requested state.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const root = boxRoot()
      const id = String(args.id ?? '').trim()
      if (id === '') throw new Error('wca_box_resolve needs an id')
      const result = args.reopen === true
        ? await reopenEntry(root, { id, by: args.by, note: args.note })
        : await resolveEntry(root, { id, by: args.by, note: args.note })
      const entry = result.entry
      const verb = entry.status === 'resolved' ? 'resolved' : 'open'
      return {
        text: `${entry.id} is ${verb}${result.changed ? '' : ' (unchanged)'}  [${entry.kind}] ${entry.title}`,
        changed: result.changed,
      }
    },
  }
}
