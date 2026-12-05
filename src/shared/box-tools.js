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
export function boxListTool({ boxRoot }) {
  return {
    name: 'wca_box_list',
    description:
      'Read the wheelchair-agent mailbox shared by spv and subspv: the open items and the runtime anomaly ' +
      'records. Every call first returns the reminder for unresolved anomalies recorded since this mailbox was ' +
      'last looked at (it starts with `<wca_box_anomalies unresolved=N>` and lists each one once; the cursor ' +
      'moves, so a second call does not repeat them), then the query you asked for. Call it with no arguments ' +
      'to see what is unresolved and whether anything new landed; pass id to read one entry, query for a ' +
      'case-insensitive substring of title/detail, or list:true for the whole open list. This tool never writes: ' +
      'record an entry with wca_box_add and close one with wca_box_resolve. Do not try to edit the mailbox files ' +
      'directly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Read one entry by id instead of listing.' },
        query: { type: 'string', description: 'Case-insensitive substring of title or detail.' },
        list: { type: 'boolean', description: 'Return the open entries (the default when no other query is given).' },
        kind: { type: 'string', description: 'Only entries of this kind, e.g. "anomaly"; any string is accepted.' },
        status: { type: 'string', enum: STATE_ENUM, description: 'open (default), resolved, or all.' },
        project: { type: 'string', description: 'Only entries recorded for this project (list form).' },
        limit: { type: 'integer', description: 'At most this many entries (1-200; the core caps it).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'new', 'unresolvedAnomalies'],
        properties: {
          text: { type: 'string', description: 'Reminder (when there is one) followed by the query result.' },
          new: { type: 'integer', description: 'Entries reported for the first time by this call.' },
          unresolvedAnomalies: { type: 'integer', description: 'Open anomalies in the whole box, not just this call.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args = {}) {
      const root = boxRoot()
      const parts = []
      const report = await remind(root)
      const header = reminderText(report)
      if (header !== '') parts.push(header)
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
      } else if (args.list === true || args.kind !== undefined || args.status !== undefined || args.project !== undefined) {
        const listed = await listEntries(root, {
          kind: args.kind,
          status: args.status,
          project: args.project,
          limit: args.limit,
        })
        parts.push(describeEntries(listed.entries, 'no matching entry'))
        parts.push(`${listed.returned} of ${listed.total}`)
      } else {
        // A bare call is the "anything for me?" call: unresolved now, plus the fresh reminder above.
        const listed = await listEntries(root, { status: 'open', limit: args.limit })
        const unresolved = await stats(root)
        parts.push(describeEntries(listed.entries, 'no unresolved entry'))
        parts.push(`unresolved ${unresolved.open}, resolved ${unresolved.resolved}`)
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
