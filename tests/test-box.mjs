#!/usr/bin/env node
/**
 * tests/test-box.mjs — offline evidence for the `wca-box` mailbox (first batch).
 *
 * Covers the contract the ticket names:
 *   - the shell `src/shared/box.js` resolves `<data root>/wca-box` and never writes there itself;
 *   - `add` / `list` / `search` / `get` / `resolve` / `set` / `reopen` / `remind` / `stats` keep the shapes
 *     the Rust core documents, `resolve` and `reopen` are idempotent, and `search` is case-insensitive;
 *   - the per-section state model: anomaly open/read/resolved/auto, todo open/resolved, only open reminds,
 *     manual writes refuse auto while auto can be corrected, and the seven-day sweep runs on list/remind;
 *   - a later successful run of the same ticket settles its earlier anomalies as auto
 *     (`src/spv/inbox/recoveries.js`), while a failure after that success stays open;
 *   - `remind` reports each new unresolved entry exactly once and advances the cursor; a resolved entry
 *     is not reported, and reopening it makes it report again;
 *   - a `detail` longer than 1 KB is truncated by the core and says how much it dropped;
 *   - the CLI runs all eight subcommands, prints `--json` envelopes, and three malformed invocations
 *     exit 2 (usage) instead of writing anything;
 *   - a repeated anomaly for the same ticket merges into the existing open/read entry inside a
 *     sliding 24 h window (`count`/`lastAt`, `merged: true`), while todo/no-ticket/settled entries
 *     and occurrences past the window still create a new entry;
 *   - the `wca_box_list` / `wca_box_add` / `wca_box_resolve` tools (the same definitions the spv and
 *     subspv tables carry) put the reminder first on list, do not repeat it, and resolve idempotently;
 *   - `defineSpvTools` exposes all three, and every tool it returns declares an `output` block, which
 *     `ctx.tools.register` requires.
 *
 * Everything runs in a `mkdtemp` sandbox with `HOME`, `WHEELCHAIR_AGENT_HOME` and
 * `DSH_SUPERAGENT_STATE_DIR` pinned inside it; the operator's real data root is never read or written.
 *
 * Usage: node tests/test-box.mjs
 * Exit status: 0 when every assertion passes, 1 otherwise.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DETAIL_LIMIT,
  KIND_ANOMALY,
  addEntry,
  getEntry,
  listEntries,
  remind,
  reminderText,
  reopenEntry,
  resolveBoxRoot,
  resolveEntry,
  searchEntries,
  stats,
  autoResolveTicket,
} from '../src/shared/box.js'
import { boxAddTool, boxListTool, boxResolveTool } from '../src/shared/box-tools.js'
import { recordRecoveries, succeededTickets } from '../src/spv/inbox/recoveries.js'
import { updateEntry } from '../src/spv/liveness/box-update.js'
import { ensureCard, mustFailCard } from '../src/spv/liveness/interrupt.js'
import { defineSpvTools } from '../src/spv/tools.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(REPO, 'bin', 'wheelchair-agent.mjs')
const SANDBOXES = []
const DAY_MS = 24 * 60 * 60 * 1000

/** An ISO stamp `offsetMs` before the real clock, so entries stay recent for the lazy sweep. */
function recent(offsetMs) {
  return new Date(Date.now() - offsetMs).toISOString()
}

let passed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  throw new Error(`${name}${detail === undefined ? '' : `: ${detail}`}`)
}

async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-box-test-'))
  SANDBOXES.push(base)
  const box = {
    base,
    home: join(base, 'home'),
    root: join(base, 'data'),
    state: join(base, 'state'),
  }
  for (const dir of [box.home, box.state]) await mkdir(dir, { recursive: true })
  box.env = {
    HOME: box.home,
    DSH_HOME: join(box.home, '.dsh'),
    WHEELCHAIR_AGENT_HOME: box.root,
    DSH_SUPERAGENT_STATE_DIR: box.state,
  }
  return box
}

/** Run the CLI with a fake HOME and no inherited queue override. */
function cli(box, args) {
  const env = { ...process.env, ...box.env }
  delete env.SPV_QUEUE_DIR
  return spawnSync(process.execPath, [CLI, ...args], { cwd: box.base, encoding: 'utf8', env })
}

/** Every line of box.jsonl as an object. */
async function readBox(root) {
  const text = await readFile(join(root, 'wca-box', 'box.jsonl'), 'utf8')
  return text
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line))
}

async function testResolve() {
  const box = await sandbox()
  const resolved = resolveBoxRoot({ env: box.env })
  check('the mailbox lives under the data root', resolved.dir === join(box.root, 'wca-box'), resolved.dir)
  check('the shell does not create the directory', !(await stat(join(box.root, 'wca-box')).then(() => true, () => false)))
}

async function testAddListSearch() {
  const box = await sandbox()
  const root = box.root
  check('a detail is not written before an add', !(await stat(join(root, 'wca-box')).then(() => true, () => false)))
  const first = await addEntry(root, { kind: KIND_ANOMALY, title: 'prepare exited 137', detail: 'OOMKilled' })
  check('add returns an id with the box prefix', /^box-\d+-[0-9a-f]{16}$/.test(first.id), first.id)
  check('add returns the open status and createdAt', first.status === 'open' && typeof first.createdAt === 'string')
  check('add keeps the metadata it was given', first.detail === 'OOMKilled')
  const lines = await readBox(root)
  check('one entry is one JSON line', lines.length === 1 && lines[0].id === first.id)
  const second = await addEntry(root, { kind: 'todo', title: 'wire the error injection', project: 'tools/alpha' })
  const listed = await listEntries(root, {})
  check('list defaults to open entries, newest first', listed.total === 2 && listed.entries[0].id === second.id, JSON.stringify(listed.entries.map(entry => entry.id)))
  check('list filters by kind', (await listEntries(root, { kind: 'todo' })).entries.map(entry => entry.id).join() === second.id)
  check('list filters by project', (await listEntries(root, { project: 'tools/alpha' })).entries.length === 1)
  check('list honours the limit', (await listEntries(root, { limit: 1 })).entries.length === 1)
  const found = await searchEntries(root, { query: 'OOMK' })
  check('search matches detail case-insensitively', found.entries.length === 1 && found.entries[0].id === first.id, JSON.stringify(found))
  check('search matches title too', (await searchEntries(root, { query: 'WIRE THE' })).entries.length === 1)
  check('search of an absent word is empty', (await searchEntries(root, { query: 'nothing-like-this' })).entries.length === 0)
  const fetched = await getEntry(root, first.id)
  check('get returns the same entry', fetched.id === first.id && fetched.title === 'prepare exited 137')
  await assert.rejects(() => getEntry(root, 'box-1-nope'), error => error.code === 'not_found')
}

async function testResolveIdempotent() {
  const box = await sandbox()
  const root = box.root
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'flaky install' })
  const once = await resolveEntry(root, { id: entry.id, by: 'spv', note: 'cleaned the cache' })
  check('resolve marks the entry resolved and records who', once.changed === true && once.entry.status === 'resolved')
  check('resolve keeps the note as the resolution', once.entry.resolution === 'cleaned the cache', JSON.stringify(once.entry))
  const again = await resolveEntry(root, { id: entry.id, by: 'subspv' })
  check('a second resolve changes nothing', again.changed === false && again.entry.status === 'resolved')
  check('the second resolve keeps the first resolution', again.entry.resolution === 'cleaned the cache')
  const lines = await readBox(root)
  check('the resolved entry is stored resolved', lines[0].status === 'resolved')
  check('the resolved entry disappears from the default list', (await listEntries(root, {})).entries.length === 0)
  check('status all still shows it', (await listEntries(root, { status: 'all' })).entries.length === 1)
  const reopened = await reopenEntry(root, { id: entry.id, by: 'spv' })
  check('reopen makes it open again', reopened.changed === true && reopened.entry.status === 'open')
  check('reopen clears the resolution', reopened.entry.resolution === undefined && reopened.entry.resolvedAt === undefined, JSON.stringify(reopened.entry))
  check('reopening an open entry changes nothing', (await reopenEntry(root, { id: entry.id })).changed === false)
}

async function testExpectedRevision() {
  const box = await sandbox()
  const root = box.root
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'two writers, one entry' })
  const read = await getEntry(root, entry.id)
  check('a read carries the content revision expected by a guarded write', /^[0-9a-f]{16}$/.test(read.revision), String(read.revision))

  const guarded = await resolveEntry(root, { id: entry.id, status: 'read', expected: read.revision })
  check('a matching revision lets the write through', guarded.changed === true && guarded.entry.status === 'read')
  await assert.rejects(
    () => resolveEntry(root, { id: entry.id, expected: read.revision }),
    error => error.code === 'conflict' &&
      error.message.includes("current status: 'read'") &&
      error.message.includes('nothing was written'),
  )
  check('the stale resolve left the entry in the newer state', (await getEntry(root, entry.id)).status === 'read')
  await assert.rejects(
    () => reopenEntry(root, { id: entry.id, expected: read.revision }),
    error => error.code === 'conflict' && error.message.includes("current status: 'read'"),
  )
  const unconditional = await resolveEntry(root, { id: entry.id })
  check('omitting expected keeps the old unconditional resolve', unconditional.changed === true && unconditional.entry.status === 'resolved')

  const actorEntry = await addEntry(root, { kind: KIND_ANOMALY, title: 'spv wrote this', actor: 'spv' })
  check('add persists the actor it is given', actorEntry.actor === 'spv')
  const tool = boxAddTool({ boxRoot: () => root, actor: 'subspv:tools/alpha' })
  await tool.execute({ kind: 'todo', title: 'a subspv tool wrote this' })
  const written = (await readBox(root)).at(-1)
  check('the subspv add tool records subspv:<project> as the actor', written.actor === 'subspv:tools/alpha', JSON.stringify(written))
  const legacy = { id: 'box-1-0000000000000000', kind: 'anomaly', status: 'open', title: 'old line', detail: '', createdAt: '2025-01-01T00:00:00.000Z' }
  await writeFile(join(root, 'wca-box', 'box.jsonl'), `${(await readFile(join(root, 'wca-box', 'box.jsonl'), 'utf8')).trimEnd()}\n${JSON.stringify(legacy)}\n`)
  const old = await getEntry(root, legacy.id)
  check('an entry without actor still reads after the field was added', old.title === 'old line' && old.actor === undefined, JSON.stringify(old))
}

async function testAnomalyMerge() {
  const box = await sandbox()
  const root = box.root
  const firstAt = '2026-03-01T00:00:00.000Z'
  const secondAt = '2026-03-01T01:00:00.000Z'
  const first = await addEntry(root, { kind: KIND_ANOMALY, title: 'job failed', detail: 'first detail', project: 'tools/alpha', ticket: 't-merge', now: firstAt })
  const second = await addEntry(root, { kind: KIND_ANOMALY, title: 'job failed again', detail: 'second detail', project: 'tools/alpha', ticket: 't-merge', now: secondAt })
  check('a repeat within 24h merges and returns merged:true', second.merged === true, JSON.stringify(second))
  check(
    'the merged entry keeps the first report identity and text',
    second.id === first.id && second.createdAt === firstAt && second.title === 'job failed' && second.detail === 'first detail',
    JSON.stringify(second),
  )
  check('the merged entry counts occurrences and moves lastAt', second.count === 2 && second.lastAt === secondAt, JSON.stringify(second))
  const mergedLines = await readBox(root)
  check('a merge keeps one stored line', mergedLines.length === 1 && mergedLines[0].count === 2 && mergedLines[0].lastAt === secondAt, JSON.stringify(mergedLines))
  check('merged is returned but never persisted', mergedLines[0].merged === undefined, JSON.stringify(mergedLines[0]))
  check('the list carries the count', (await listEntries(root, { now: secondAt })).entries[0]?.count === 2)

  // 20 h after `lastAt` is still inside the sliding window: it measures from the last occurrence.
  const thirdAt = '2026-03-01T21:00:00.000Z'
  const third = await addEntry(root, { kind: KIND_ANOMALY, title: 'job failed once more', project: 'tools/alpha', ticket: 't-merge', now: thirdAt })
  check('the window slides from lastAt', third.merged === true && third.count === 3 && third.lastAt === thirdAt, JSON.stringify(third))

  // 25 h after `lastAt` is past the window edge: a new entry, in today's unmerged shape.
  const fourthAt = '2026-03-02T22:00:00.000Z'
  const fourth = await addEntry(root, { kind: KIND_ANOMALY, title: 'job failed after a day', project: 'tools/alpha', ticket: 't-merge', now: fourthAt })
  check(
    'an add past the window starts a new entry',
    fourth.merged === undefined && fourth.id !== first.id && fourth.count === undefined && fourth.createdAt === fourthAt,
    JSON.stringify(fourth),
  )
  check('the past-window add is a second stored line', (await readBox(root)).length === 2)

  const other = await addEntry(root, { kind: KIND_ANOMALY, title: 'different ticket', project: 'tools/alpha', ticket: 't-other', now: secondAt })
  check('a different ticket never merges', other.merged === undefined && other.id !== first.id)
  const todoOnce = await addEntry(root, { kind: 'todo', title: 'todo once', ticket: 't-merge', now: secondAt })
  const todoTwice = await addEntry(root, { kind: 'todo', title: 'todo twice', ticket: 't-merge', now: secondAt })
  check('a repeated todo is a request, never merged', todoOnce.merged === undefined && todoTwice.merged === undefined && todoTwice.id !== todoOnce.id)
  const bareOnce = await addEntry(root, { kind: KIND_ANOMALY, title: 'no ticket one', now: secondAt })
  const bareTwice = await addEntry(root, { kind: KIND_ANOMALY, title: 'no ticket two', now: secondAt })
  check('an anomaly without a ticket never merges', bareOnce.merged === undefined && bareTwice.merged === undefined && bareTwice.id !== bareOnce.id)

  // Rows written before the project field existed have no project: the conservative merge rule leaves
  // them alone, because a project could not be confirmed. Rows with a project but no `count`/`lastAt`
  // (written after project, before this feature) are still readable and gain both on a matching add.
  const legacyBox = await sandbox()
  const legacyRoot = legacyBox.root
  const legacyLine = { id: 'box-legacy-merge', kind: KIND_ANOMALY, status: 'open', title: 'legacy report', detail: 'legacy detail', ticket: 't-legacy', createdAt: '2026-04-01T00:00:00.000Z' }
  await mkdir(join(legacyRoot, 'wca-box'), { recursive: true })
  await writeFile(join(legacyRoot, 'wca-box', 'box.jsonl'), `${JSON.stringify(legacyLine)}\n`)
  const readable = await getEntry(legacyRoot, legacyLine.id, { now: '2026-04-01T01:00:00.000Z' })
  check('a legacy entry reads before count/lastAt exist', readable.count === undefined && readable.lastAt === undefined, JSON.stringify(readable))
  const unmergedLegacy = await addEntry(legacyRoot, { kind: KIND_ANOMALY, title: 'legacy repeat', project: 'tools/legacy', ticket: 't-legacy', now: '2026-04-01T02:00:00.000Z' })
  check(
    'a project-less historical row is never merged into',
    unmergedLegacy.merged === undefined && unmergedLegacy.id !== legacyLine.id,
    JSON.stringify(unmergedLegacy),
  )
  check('the project-less legacy row stays untouched', (await getEntry(legacyRoot, legacyLine.id, { now: '2026-04-01T02:00:00.000Z' })).count === undefined)

  const preMergeLine = { id: 'box-pre-merge', kind: KIND_ANOMALY, status: 'open', title: 'pre merge report', detail: 'pre merge detail', project: 'tools/premerge', ticket: 't-premerge', createdAt: '2026-04-01T00:00:00.000Z' }
  await writeFile(join(legacyRoot, 'wca-box', 'box.jsonl'), `${JSON.stringify(legacyLine)}\n${JSON.stringify(preMergeLine)}\n`)
  const mergedLegacy = await addEntry(legacyRoot, { kind: KIND_ANOMALY, title: 'legacy repeat', project: 'tools/premerge', ticket: 't-premerge', now: '2026-04-01T02:00:00.000Z' })
  check(
    'a project row without count/lastAt receives both on the next matching add',
    mergedLegacy.merged === true && mergedLegacy.id === preMergeLine.id && mergedLegacy.count === 2 && mergedLegacy.lastAt === '2026-04-01T02:00:00.000Z',
    JSON.stringify(mergedLegacy),
  )
  check('the merged pre-feature row keeps its single detail', mergedLegacy.detail === 'pre merge detail')

  // Several qualifying candidates: the one with the greatest last occurrence wins.
  const multiBox = await sandbox()
  const multiRoot = multiBox.root
  await mkdir(join(multiRoot, 'wca-box'), { recursive: true })
  const olderLine = { id: 'box-multi-old', kind: KIND_ANOMALY, status: 'open', title: 'older', project: 'tools/multi', ticket: 't-multi', createdAt: '2026-04-02T00:00:00.000Z' }
  const newerLine = { id: 'box-multi-new', kind: KIND_ANOMALY, status: 'open', title: 'newer', project: 'tools/multi', ticket: 't-multi', createdAt: '2026-04-02T06:00:00.000Z' }
  await writeFile(join(multiRoot, 'wca-box', 'box.jsonl'), `${JSON.stringify(olderLine)}\n${JSON.stringify(newerLine)}\n`)
  const picked = await addEntry(multiRoot, { kind: KIND_ANOMALY, title: 'pick the newest', project: 'tools/multi', ticket: 't-multi', now: '2026-04-02T12:00:00.000Z' })
  check('the candidate with the greatest last occurrence wins', picked.merged === true && picked.id === newerLine.id && picked.count === 2, JSON.stringify(picked))

  // A settled entry means the issue was handled: the next occurrence is a new entry, untouched old.
  const stateBox = await sandbox()
  const stateRoot = stateBox.root
  const resolvedEntry = await addEntry(stateRoot, { kind: KIND_ANOMALY, title: 'resolved before', project: 'tools/state', ticket: 't-resolved', now: '2026-05-01T00:00:00.000Z' })
  await resolveEntry(stateRoot, { id: resolvedEntry.id, now: '2026-05-01T00:30:00.000Z' })
  const afterResolved = await addEntry(stateRoot, { kind: KIND_ANOMALY, title: 'resolved repeat', project: 'tools/state', ticket: 't-resolved', now: '2026-05-01T01:00:00.000Z' })
  check('a resolved entry is not merged into', afterResolved.merged === undefined && afterResolved.id !== resolvedEntry.id, JSON.stringify(afterResolved))
  check('the resolved entry stays untouched', (await getEntry(stateRoot, resolvedEntry.id, { now: '2026-05-01T01:00:00.000Z' })).status === 'resolved')
  const autoEntry = await addEntry(stateRoot, { kind: KIND_ANOMALY, title: 'auto before', project: 'tools/state', ticket: 't-auto', now: '2026-05-02T00:00:00.000Z' })
  await autoResolveTicket(stateRoot, { ticket: 't-auto', now: '2026-05-02T00:30:00.000Z' })
  check('the setup entry is auto', (await getEntry(stateRoot, autoEntry.id, { now: '2026-05-02T01:00:00.000Z' })).status === 'auto')
  const afterAuto = await addEntry(stateRoot, { kind: KIND_ANOMALY, title: 'auto repeat', project: 'tools/state', ticket: 't-auto', now: '2026-05-02T02:00:00.000Z' })
  check('an auto entry is not merged into', afterAuto.merged === undefined && afterAuto.id !== autoEntry.id, JSON.stringify(afterAuto))
  check('the auto entry stays untouched', (await getEntry(stateRoot, autoEntry.id, { now: '2026-05-02T02:00:00.000Z' })).status === 'auto')

  // A backdated add is an earlier occurrence, not this episode repeating: it never merges and must
  // not pull the candidate's lastAt (and therefore its expiry window) backwards.
  const clockBox = await sandbox()
  const clockRoot = clockBox.root
  const clockStart = await addEntry(clockRoot, { kind: KIND_ANOMALY, title: 'clock start', project: 'tools/clock', ticket: 't-clock', now: '2026-03-10T00:00:00.000Z' })
  await addEntry(clockRoot, { kind: KIND_ANOMALY, title: 'clock repeat', project: 'tools/clock', ticket: 't-clock', now: '2026-03-10T01:00:00.000Z' })
  const backdated = await addEntry(clockRoot, { kind: KIND_ANOMALY, title: 'clock backdated', project: 'tools/clock', ticket: 't-clock', now: '2026-03-09T23:00:00.000Z' })
  check(
    'a backdated add never merges',
    backdated.merged === undefined && backdated.id !== clockStart.id && backdated.createdAt === '2026-03-09T23:00:00.000Z',
    JSON.stringify(backdated),
  )
  const clockEntry = await getEntry(clockRoot, clockStart.id, { now: '2026-03-10T02:00:00.000Z' })
  check(
    'a backdated add leaves the last occurrence alone',
    clockEntry.count === 2 && clockEntry.lastAt === '2026-03-10T01:00:00.000Z',
    JSON.stringify(clockEntry),
  )

  // A merged entry stands for its latest occurrence: a success between the first report (T1) and
  // the recurrence (T3) must not settle it, while a success after T3 must.
  const recurBox = await sandbox()
  const recurRoot = recurBox.root
  const t1 = '2026-07-01T00:00:00.000Z'
  const t2 = '2026-07-01T12:00:00.000Z'
  const t3 = '2026-07-02T00:00:00.000Z'
  const t4 = '2026-07-03T00:00:00.000Z'
  const firstReport = await addEntry(recurRoot, { kind: KIND_ANOMALY, title: 'recurring failure', project: 'tools/recur', ticket: 't-recur', eventAt: t1, now: t1 })
  const recurrence = await addEntry(recurRoot, { kind: KIND_ANOMALY, title: 'recurred after success', project: 'tools/recur', ticket: 't-recur', eventAt: t3, now: t3 })
  check(
    'the recurrence merged into the first report',
    recurrence.id === firstReport.id && recurrence.count === 2 && recurrence.lastAt === t3,
    JSON.stringify(recurrence),
  )
  const earlySuccess = await autoResolveTicket(recurRoot, { ticket: 't-recur', before: t2, now: t3 })
  check(
    'a success before the latest occurrence leaves the merged entry open',
    earlySuccess.updated === 0 && (await getEntry(recurRoot, firstReport.id, { now: t3 })).status === 'open',
    JSON.stringify(earlySuccess),
  )
  const lateSuccess = await autoResolveTicket(recurRoot, { ticket: 't-recur', before: t4, now: t4 })
  check(
    'a success after the latest occurrence settles the merged entry',
    lateSuccess.updated === 1 && (await getEntry(recurRoot, firstReport.id, { now: t4 })).status === 'auto',
    JSON.stringify(lateSuccess),
  )

  // Expiry measures the last occurrence: a recurring anomaly whose first report is old but whose
  // lastAt is recent must stay open; a legacy entry with only an old createdAt still expires.
  const expiryBox = await sandbox()
  const expiryRoot = expiryBox.root
  const recurring = await addEntry(expiryRoot, { kind: KIND_ANOMALY, title: 'recurring', project: 'tools/expiry', ticket: 't-expiry', now: '2026-06-01T00:00:00.000Z' })
  // One occurrence per day: each is exactly 24 h after the previous `lastAt`, so the window keeps
  // sliding while `createdAt` stays eight days behind the read below.
  for (let day = 2; day <= 6; day += 1) {
    await addEntry(expiryRoot, { kind: KIND_ANOMALY, title: `recurring day ${day}`, project: 'tools/expiry', ticket: 't-expiry', now: `2026-06-0${day}T00:00:00.000Z` })
  }
  const stillOpen = await getEntry(expiryRoot, recurring.id, { now: '2026-06-09T00:00:00.000Z' })
  check(
    'lastAt keeps a recurring anomaly open past the createdAt window',
    stillOpen.status === 'open' && stillOpen.lastAt === '2026-06-06T00:00:00.000Z' && stillOpen.count === 6,
    JSON.stringify(stillOpen),
  )
  const legacyOld = await addEntry(expiryRoot, { kind: KIND_ANOMALY, title: 'legacy old', now: '2026-06-01T00:00:00.000Z' })
  const expiredNow = await getEntry(expiryRoot, legacyOld.id, { now: '2026-06-09T00:00:00.000Z' })
  check('a legacy entry with only createdAt still expires', expiredNow.status === 'auto' && expiredNow.autoReason === 'expired', JSON.stringify(expiredNow))

  // The tool and CLI surfaces count the occurrences: ×N in text, merged/count in the envelopes.
  const uiBox = await sandbox()
  const uiRoot = uiBox.root
  const addTool = boxAddTool({ boxRoot: () => uiRoot })
  const listTool = boxListTool({ boxRoot: () => uiRoot })
  const toolFirstAt = recent(60 * 60 * 1000)
  const toolSecondAt = recent(30 * 60 * 1000)
  const one = await addTool.execute({ kind: KIND_ANOMALY, title: 'tool anomaly', project: 'tools/tool', ticket: 't-tool', now: toolFirstAt })
  check('a plain add tool result keeps the merged/count shape', one.merged === false && one.count === 1 && one.text.includes('added box-'), JSON.stringify(one))
  const two = await addTool.execute({ kind: KIND_ANOMALY, title: 'tool anomaly again', project: 'tools/tool', ticket: 't-tool', now: toolSecondAt })
  check(
    'the add tool reports a merge with ×N',
    two.merged === true && two.count === 2 && two.text.startsWith(`merged into ${one.id} [anomaly] open`) && two.text.includes('tool anomaly (×2)'),
    JSON.stringify(two),
  )
  const counted = await stats(uiRoot, { now: toolSecondAt })
  check('stats.occurrences sums merged counts while total counts entries', counted.occurrences === 2 && counted.total === 1, JSON.stringify(counted))
  const listed = await listTool.execute({ list: true, status: 'all' })
  check('the list branch renders ×N after the status', listed.text.includes('[anomaly] open ×2  tool anomaly'), listed.text)
  const bare = await listTool.execute({})
  check('the bare summary renders ×N too', bare.text.includes('open ×2  tool anomaly'), bare.text)
  const byId = await listTool.execute({ id: one.id })
  check('the id lookup adds the merged line', byId.text.includes(`merged ×2, last ${toolSecondAt}`), byId.text)
  const totals = JSON.parse((await listTool.execute({ json: true })).text)
  check('the list json branch carries occurrences', totals.occurrences === 2 && totals.unresolved === 1, JSON.stringify(totals))

  const cliBox = await sandbox()
  const cliFirst = cli(cliBox, ['wca-box', 'add', '--kind', 'anomaly', '--title', 'cli one', '--project', 'tools/cli', '--ticket', 't-cli'])
  check('the CLI add exits 0', cliFirst.status === 0, cliFirst.stderr)
  const cliSecond = cli(cliBox, ['wca-box', 'add', '--kind', 'anomaly', '--title', 'cli two', '--project', 'tools/cli', '--ticket', 't-cli', '--json'])
  check('the CLI add --json exits 0', cliSecond.status === 0, cliSecond.stderr)
  const envelope = JSON.parse(cliSecond.stdout)
  check('the CLI add --json envelope shows merged and count', envelope.ok === true && envelope.data.merged === true && envelope.data.count === 2, cliSecond.stdout)
}

async function testRemindOnce() {
  const box = await sandbox()
  const root = box.root
  const anomaly = await addEntry(root, { kind: KIND_ANOMALY, title: 'worker crashed' })
  const todo = await addEntry(root, { kind: 'todo', title: 'write the batch-2 consumer' })
  const first = await remind(root)
  check('the first remind reports both new entries', first.new === 2 && first.entries.length === 2, JSON.stringify(first))
  check('the reminder counts the anomalies separately', first.unresolvedAnomalies === 1)
  check('the reminder groups by kind', first.byKind.anomaly === 1 && first.byKind.todo === 1, JSON.stringify(first.byKind))
  check('the summary is one line per entry', first.summary.some(line => line.includes(anomaly.id)) && first.summary.length === 2)
  check('the reminder text starts with the anomaly marker', reminderText(first).startsWith('<wca_box_anomalies unresolved=1>'), reminderText(first))
  const second = await remind(root)
  // `new` is this call's delta; `unresolvedAnomalies` is the whole open box, so the anomaly is still counted.
  check('the second remind reports nothing new', second.new === 0, JSON.stringify(second))
  check('the anomaly count covers the whole open box, not the delta', second.unresolvedAnomalies === 1, JSON.stringify(second))
  check('an empty reminder renders no text', reminderText(second) === '')
  await resolveEntry(root, { id: todo.id })
  await addEntry(root, { kind: KIND_ANOMALY, title: 'another crash' })
  const third = await remind(root)
  check('only the entry added after the cursor is reported', third.new === 1 && third.unresolvedAnomalies === 2, JSON.stringify(third))
  await reopenEntry(root, { id: todo.id })
  const fourth = await remind(root)
  // Reopening re-arms the reminder: the cursor forgets the id, so the entry is new once more.
  check('reopening an already reported entry re-reports it', fourth.new === 1 && fourth.entries[0].id === todo.id, JSON.stringify(fourth))
  // ... but an entry resolved before it was ever reported is still unseen, so reopening it reports it once.
  const late = await addEntry(root, { kind: KIND_ANOMALY, title: 'resolved before the first look' })
  await resolveEntry(root, { id: late.id })
  const beforeReopen = await remind(root)
  check('an entry resolved before being reported is silent', beforeReopen.new === 0, JSON.stringify(beforeReopen))
  await reopenEntry(root, { id: late.id })
  const afterReopen = await remind(root)
  check('an unseen entry that is reopened is reported', afterReopen.new === 1 && afterReopen.entries[0].id === late.id, JSON.stringify(afterReopen))
  check('three open anomalies are still counted after the cursor advanced', afterReopen.unresolvedAnomalies === 3, JSON.stringify(afterReopen))
  const settled = await remind(root)
  check('a settled box reports no new entries but keeps the count', settled.new === 0 && settled.unresolvedAnomalies === 3 && reminderText(settled) === '', JSON.stringify(settled))
  const counts = await stats(root)
  check('stats counts open and resolved without moving the cursor', counts.open === 4 && counts.resolved === 0, JSON.stringify(counts))
  check('stats names both files', counts.box.endsWith('box.jsonl') && counts.cursor.endsWith('cursor.json'))
}


async function testStateModel() {
  const box = await sandbox()
  const root = box.root
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'degraded', detail: 'see the log' })
  const read = await resolveEntry(root, { id: entry.id, status: 'read', by: 'spv', note: 'seen, not acting' })
  check('read is a stored state, not a resolved alias', read.entry.status === 'read' && read.entry.readNote === 'seen, not acting')
  check('read disappears from the default open list', (await listEntries(root, {})).entries.length === 0)
  check('the read filter finds it', (await listEntries(root, { status: 'read' })).entries[0]?.id === entry.id)
  await assert.rejects(
    () => resolveEntry(root, { id: entry.id, status: 'auto' }),
    error => /system-managed/.test(error.message),
    'a manual resolve must refuse auto',
  )
  check('the refused auto write left the entry read', (await getEntry(root, entry.id)).status === 'read')

  const todo = await addEntry(root, { kind: 'todo', title: 'tidy the queue' })
  await assert.rejects(() => resolveEntry(root, { id: todo.id, status: 'read' }), /no 'read' state/)
  check('todo keeps the two-state model', (await resolveEntry(root, { id: todo.id })).entry.status === 'resolved')

  // The system entry point settles only the anomalies that happened before the success. They are
  // three days and one day old (not both "now"): two open anomalies for one ticket inside the 24 h
  // merge window would now be one entry, and this test needs two distinct reports.
  const older = await addEntry(root, { kind: KIND_ANOMALY, title: 'failed once', ticket: 't-1', eventAt: '2026-01-01T00:00:00.000Z', now: recent(3 * DAY_MS) })
  const later = await addEntry(root, { kind: KIND_ANOMALY, title: 'failed later', ticket: 't-1', eventAt: '2026-01-05T00:00:00.000Z', now: recent(1 * DAY_MS) })
  const settled = await autoResolveTicket(root, {
    ticket: 't-1',
    before: '2026-01-03T00:00:00.000Z',
    reason: 'ticket-succeeded',
    now: '2026-01-04T00:00:00.000Z',
  })
  check('auto-ticket settles one earlier anomaly', settled.updated === 1 && settled.ids[0] === older.id, JSON.stringify(settled))
  check('the later failure remains open', (await getEntry(root, later.id)).status === 'open')
  const auto = await getEntry(root, older.id)
  check('auto records its time and reason', auto.status === 'auto' && auto.autoReason === 'ticket-succeeded' && auto.autoAt === '2026-01-04T00:00:00.000Z')
  check('auto-created by the system can be corrected', (await resolveEntry(root, { id: older.id, status: 'read' })).entry.status === 'read')
  await assert.rejects(
    () => autoResolveTicket(root, { ticket: 't-1', before: 'not-a-date', now: '2026-01-04T00:00:00.000Z' }),
    error => /before must be an ISO timestamp, got/.test(error.message) && !/ending in Z/.test(error.message),
    'before validation describes the accepted ISO timestamps',
  )
  const dateOnlyBefore = await autoResolveTicket(root, { ticket: 't-1', before: '2026-01-03', now: '2026-01-04T00:00:00.000Z' })
  check('a date-only before is accepted as an instant', dateOnlyBefore.updated === 0, JSON.stringify(dateOnlyBefore))

  // Legacy lines (open/resolved only, no eventAt/read fields) still read and transition.
  const legacyDir = join(root, 'wca-box')
  const legacy = [
    { id: 'box-legacy-open', kind: 'anomaly', status: 'open', title: 'old open', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'box-legacy-resolved', kind: 'anomaly', status: 'resolved', title: 'old resolved', resolvedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' },
  ]
  await writeFile(join(legacyDir, 'box.jsonl'), `${legacy.map(line => JSON.stringify(line)).join('\n')}\n`)
  const legacyList = await listEntries(root, { status: 'all', now: '2026-01-02T00:00:00.000Z' })
  check('legacy lines are read without a migration', legacyList.returned === 2 && legacyList.entries.some(line => line.id === 'box-legacy-resolved'))
  check('a legacy open anomaly accepts read', (await resolveEntry(root, { id: 'box-legacy-open', status: 'read' })).entry.status === 'read')
}

async function testUnknownStatus() {
  const box = await sandbox()
  const root = box.root
  const dir = join(root, 'wca-box')
  await mkdir(dir, { recursive: true })
  const lines = [
    { id: 'box-open', kind: 'anomaly', status: 'open', title: 'real open', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'box-done', kind: 'anomaly', status: 'done', title: 'legacy done', createdAt: '2026-01-01T00:00:00.000Z' },
  ]
  await writeFile(join(dir, 'box.jsonl'), `${lines.map(line => JSON.stringify(line)).join('\n')}\n`)
  const counts = await stats(root, { now: '2026-01-02T00:00:00.000Z' })
  check('an unknown status is not counted as open', counts.open === 1 && counts.unknown === 1, JSON.stringify(counts))
  check('an unknown status is not in openByKind', counts.openByKind.anomaly === 1, JSON.stringify(counts.openByKind))
  const listed = await listEntries(root, { status: 'open', now: '2026-01-02T00:00:00.000Z' })
  check('list --status open matches only open', listed.returned === 1 && listed.entries[0].id === 'box-open', JSON.stringify(listed))
  const reminded = await remind(root, { now: '2026-01-02T00:00:00.000Z' })
  check('remind matches stats and list on unknown statuses', reminded.new === 1 && reminded.entries[0].id === 'box-open', JSON.stringify(reminded))
  const all = await listEntries(root, { status: 'all', now: '2026-01-02T00:00:00.000Z' })
  check('list --status all still shows the unknown line', all.returned === 2 && all.entries.some(entry => entry.id === 'box-done'), JSON.stringify(all))
  const tool = await boxListTool({ boxRoot: () => root }).execute({ json: true })
  const payload = JSON.parse(tool.text)
  check('the json branch counts unknown statuses', payload.unknown === 1 && payload.total === 2, tool.text)
}

async function testArchitectureSweepWording() {
  const architecture = await readFile(join(REPO, 'ARCHITECTURE', 'wca-box.md'), 'utf8')
  check(
    'the architecture says the sweep is always on and returns a snapshot when the lock is busy',
    architecture.includes('恒做一次懒清扫') &&
      architecture.includes('max(createdAt, reopenedAt, lastAt)') &&
      !architecture.includes('在调用方给出时钟') &&
      architecture.includes('旧快照'),
    architecture.match(/1\. \*\*过期\*\*[^\n]*/)?.[0] ?? 'missing expiry paragraph',
  )
  check(
    'the architecture lists the reopen fields',
    architecture.includes('`reopenedAt`') && architecture.includes('`reopenedBy`') && architecture.includes('`reopenNote`'),
    architecture.match(/box\.jsonl[^\n]*/)?.[0] ?? 'missing box.jsonl row',
  )
  check(
    'the architecture documents the same-ticket merge (window, key, canonical fields)',
    architecture.includes('## 合并：同一工单的重复异常') &&
      architecture.includes('24 小时') &&
      architecture.includes('滑动') &&
      architecture.includes('`count`') &&
      architecture.includes('`lastAt`'),
    architecture.includes('## 合并') ? 'merge section present but incomplete' : 'missing merge section',
  )
}

async function testReopenResetsExpiry() {
  const box = await sandbox()
  const root = box.root
  const created = '2026-01-02T00:00:00.000Z'
  const now = '2026-02-01T00:00:00.000Z'
  const reopened = await addEntry(root, { kind: KIND_ANOMALY, title: 'reopened old anomaly', now: created })
  const untouched = await addEntry(root, { kind: KIND_ANOMALY, title: 'untouched old anomaly', now: created })
  await resolveEntry(root, { id: reopened.id, now: '2026-01-20T00:00:00.000Z' })
  await reopenEntry(root, { id: reopened.id, by: 'operator', now: '2026-01-31T00:00:00.000Z' })
  const before = await getEntry(root, reopened.id, { now: '2026-01-31T12:00:00.000Z' })
  check('reopen records the new activity time', before.status === 'open' && before.reopenedAt === '2026-01-31T00:00:00.000Z', JSON.stringify(before))

  const listed = await listEntries(root, { status: 'all', now })
  const byId = id => listed.entries.find(entry => entry.id === id)
  check('an old anomaly reopened yesterday stays open', byId(reopened.id)?.status === 'open', JSON.stringify(byId(reopened.id)))
  check('an old anomaly with no reopen still expires', byId(untouched.id)?.status === 'auto' && byId(untouched.id)?.autoReason === 'expired', JSON.stringify(byId(untouched.id)))

  const report = await remind(root, { now })
  check('the reopened anomaly reminds again', report.new === 1 && report.entries[0]?.id === reopened.id, JSON.stringify(report))
}

async function testReadFastPath() {
  const box = await sandbox()
  const root = box.root
  const now = '2026-01-02T00:00:00.000Z'
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'fresh, no sweep needed', now })
  const boxFile = join(root, 'wca-box', 'box.jsonl')
  const lockFile = join(root, 'wca-box', 'box.lock')
  const before = await readFile(boxFile, 'utf8')
  // A live foreign lock: the no-candidate fast path must not even try to take it, or it would wait
  // for the 10s lock timeout and fail with `busy`.
  await writeFile(lockFile, `${process.pid}\n`)
  const started = Date.now()
  const listed = await listEntries(root, { status: 'all', now })
  const elapsed = Date.now() - started
  check(
    'a read with no expired candidate does not contend for box.lock',
    listed.returned === 1 && listed.entries[0].id === entry.id && elapsed < 1000,
    `${elapsed}ms ${JSON.stringify(listed)}`,
  )
  check('a lock-free read does not rewrite the box', (await readFile(boxFile, 'utf8')) === before)
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => listEntries(root, { status: 'all', now })))
  check('concurrent lock-free reads all succeed', concurrent.every(result => result.returned === 1), JSON.stringify(concurrent.map(result => result.returned)))
  await rm(lockFile)
}

async function testBusySweepDegradesToSnapshot() {
  const box = await sandbox()
  const root = box.root
  const now = '2026-02-01T00:00:00.000Z'
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'expired while the lock is held', now: '2026-01-02T00:00:00.000Z' })
  const lockFile = join(root, 'wca-box', 'box.lock')
  await writeFile(lockFile, `${process.pid}\n`)
  const started = Date.now()
  const listed = await listEntries(root, { status: 'all', now })
  const elapsed = Date.now() - started
  check(
    'a busy sweep returns the old snapshot instead of busy',
    listed.entries[0]?.id === entry.id && listed.entries[0]?.status === 'open' && elapsed < 1000,
    `${elapsed}ms ${JSON.stringify(listed)}`,
  )
  await rm(lockFile)
  const swept = await listEntries(root, { status: 'all', now })
  check('the next clean read sweeps the candidate', swept.entries[0]?.status === 'auto' && swept.entries[0]?.autoReason === 'expired', JSON.stringify(swept.entries[0]))
}

async function testGetAndStatsSweep() {
  const box = await sandbox()
  const root = box.root
  const created = '2026-01-02T00:00:00.000Z'
  const now = '2026-02-01T00:00:00.000Z'
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'exact get runs the same sweep', now: created })
  const early = await getEntry(root, entry.id, { now: '2026-01-03T00:00:00.000Z' })
  check('an exact get before expiry still sees open', early.status === 'open', JSON.stringify(early))
  const exact = await getEntry(root, entry.id, { now })
  check('an exact get settles the expired entry', exact.status === 'auto' && exact.autoReason === 'expired', JSON.stringify(exact))
  const counted = await stats(root, { now })
  check('stats runs the same sweep', counted.open === 0 && counted.auto === 1, JSON.stringify(counted))
}

async function testUpdateReopenResetsExpiry() {
  const box = await sandbox()
  const root = box.root
  const previousState = process.env.DSH_SUPERAGENT_STATE_DIR
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  try {
    const old = await addEntry(root, { kind: KIND_ANOMALY, title: 'old ladder card', now: '2026-01-02T00:00:00.000Z' })
    await resolveEntry(root, { id: old.id, now: '2026-01-20T00:00:00.000Z' })
    check(
      'the ladder reopens an old card with reopenedAt and reopenedBy',
      (await updateEntry(root, { id: old.id, status: 'open', by: 'liveness', now: '2026-01-31T00:00:00.000Z' })) === true,
    )
    const reopened = await getEntry(root, old.id, { now: '2026-02-01T00:00:00.000Z' })
    check(
      'the ladder reopen is what expiry measures from',
      reopened.status === 'open' && reopened.reopenedAt === '2026-01-31T00:00:00.000Z' && reopened.reopenedBy === 'liveness',
      JSON.stringify(reopened),
    )
    const listed = await listEntries(root, { status: 'all', now: '2026-02-01T00:00:00.000Z' })
    check('the old ladder card stays open after a read', listed.entries[0]?.status === 'open', JSON.stringify(listed.entries[0]))
  } finally {
    if (previousState === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
    else process.env.DSH_SUPERAGENT_STATE_DIR = previousState
  }
}


async function testStaleReadsAreMarked() {
  const box = await sandbox()
  const root = box.root
  const created = '2026-01-02T00:00:00.000Z'
  const now = '2026-02-01T00:00:00.000Z'
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'stale snapshot candidate', now: created })
  const lockFile = join(root, 'wca-box', 'box.lock')
  await writeFile(lockFile, `${process.pid}\n`)
  const listed = await listEntries(root, { status: 'all', now })
  check(
    'a busy list carries stale and snapshotAt',
    listed.stale === true && typeof listed.snapshotAt === 'string' && listed.entries[0]?.status === 'open',
    JSON.stringify(listed),
  )
  const got = await getEntry(root, entry.id, { now })
  check('a busy get is marked stale', got.stale === true && got.snapshotAt === now, JSON.stringify(got))
  const missing = await getEntry(root, 'box-stale-missing', { now })
  check(
    'a busy get does not claim not_found',
    missing.stale === true && missing.id === 'box-stale-missing' && missing.snapshotAt === now,
    JSON.stringify(missing),
  )
  const searched = await searchEntries(root, { query: 'stale', status: 'all', now })
  check('a busy search is marked stale', searched.stale === true && searched.entries[0]?.id === entry.id, JSON.stringify(searched))
  const counted = await stats(root, { now })
  check('busy stats are marked stale', counted.stale === true && counted.snapshotAt === now, JSON.stringify(counted))
  const report = await remind(root, { now })
  check(
    'busy remind degrades to the cursor snapshot instead of throwing',
    report.stale === true && report.snapshotAt === now && Array.isArray(report.entries),
    JSON.stringify(report),
  )
  await rm(lockFile)
  const swept = await listEntries(root, { status: 'all', now })
  check(
    'after the lock is released the same read sweeps and has no stale',
    swept.stale !== true && swept.entries[0]?.status === 'auto' && swept.entries[0]?.autoReason === 'expired',
    JSON.stringify(swept),
  )
  const next = await remind(root, { now })
  check('a clean remind has no stale marker', next.stale !== true, JSON.stringify(next))
}

async function testStaleCallSitesDoNotCreateCards() {
  const box = await sandbox()
  const root = box.root
  const created = '2026-01-02T00:00:00.000Z'
  const now = '2026-02-01T00:00:00.000Z'
  await addEntry(root, { kind: KIND_ANOMALY, title: 'unrelated expired candidate', now: created })
  const lockFile = join(root, 'wca-box', 'box.lock')
  await writeFile(lockFile, `${process.pid}\n`)
  const skipped = await ensureCard({ dataRoot: root, ticketId: 't-stale', assignmentId: 'a-stale', title: 'x', now })
  check('a stale snapshot makes ensureCard skip creation', skipped.stale === true && skipped.id === null, JSON.stringify(skipped))
  const all = await listEntries(root, { status: 'all', now })
  check('the stale call site created no second card', all.entries.length === 1, JSON.stringify(all.entries))
  await rm(lockFile)
  const made = await ensureCard({ dataRoot: root, ticketId: 't-stale', assignmentId: 'a-stale', title: 'x', now })
  check('after the lock is released the same call creates the card', made.created === true && made.id !== null, JSON.stringify(made))
}

async function testUpdateOpenIsNoOp() {
  const box = await sandbox()
  const root = box.root
  const previousState = process.env.DSH_SUPERAGENT_STATE_DIR
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  try {
    const file = join(root, 'wca-box', 'box.jsonl')
    const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'already open', now: '2026-01-02T00:00:00.000Z' })
    const before = await readFile(file, 'utf8')
    const result = await updateEntry(root, { id: entry.id, status: 'open', by: 'liveness', now: '2026-02-01T00:00:00.000Z' })
    const after = await readFile(file, 'utf8')
    check('updateEntry to the current state writes nothing', result === true && before === after, `${before} -> ${after}`)
  } finally {
    if (previousState === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
    else process.env.DSH_SUPERAGENT_STATE_DIR = previousState
  }
}

async function testMustFailCardEndToEnd() {
  const box = await sandbox()
  const root = box.root
  const previousState = process.env.DSH_SUPERAGENT_STATE_DIR
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  try {
    const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'must-fail card', now: '2026-01-02T00:00:00.000Z' })
  check('the card is reported once before the reopen', (await remind(root, { now: '2026-01-03T00:00:00.000Z' })).new === 1)
  await updateEntry(root, { id: entry.id, status: 'read', now: '2026-01-04T00:00:00.000Z' })
  check(
    'mustFailCard reopens the card end to end',
    (await mustFailCard({ dataRoot: root, cardId: entry.id, reason: 'terminal failure', now: '2026-01-05T00:00:00.000Z' })) === true,
  )
  const raw = (await readFile(join(root, 'wca-box', 'box.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .find(item => item.id === entry.id)
  check(
    'mustFailCard wrote reopenedAt and reopenedBy to box.jsonl',
    raw?.status === 'open' && raw?.reopenedAt === '2026-01-05T00:00:00.000Z' && raw?.reopenedBy === 'liveness',
    JSON.stringify(raw),
  )
    check(
      'the reopened must-fail card is a new reminder again',
      (await remind(root, { now: '2026-01-06T00:00:00.000Z' })).new === 1,
    )
  } finally {
    if (previousState === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
    else process.env.DSH_SUPERAGENT_STATE_DIR = previousState
  }
}

async function testExpirySweep() {
  const box = await sandbox()
  const root = box.root
  const old = await addEntry(root, { kind: KIND_ANOMALY, title: 'stale', now: '2026-01-01T00:00:00.000Z' })
  const young = await addEntry(root, { kind: KIND_ANOMALY, title: 'fresh', now: '2026-01-09T00:00:00.000Z' })
  const todo = await addEntry(root, { kind: 'todo', title: 'old todo', now: '2026-01-01T00:00:00.000Z' })
  const read = await addEntry(root, { kind: KIND_ANOMALY, title: 'already read', now: '2026-01-01T00:00:00.000Z' })
  await resolveEntry(root, { id: read.id, status: 'read' })

  const listed = await listEntries(root, { status: 'all', now: '2026-01-10T00:00:00.000Z' })
  const byId = id => listed.entries.find(entry => entry.id === id)
  check('an eight-day-old anomaly is auto', byId(old.id)?.status === 'auto' && byId(old.id)?.autoReason === 'expired', JSON.stringify(byId(old.id)))
  check('the expiry time is the read time', byId(old.id)?.autoAt === '2026-01-10T00:00:00.000Z')
  check('a young anomaly is untouched', byId(young.id)?.status === 'open')
  check('the sweep does not touch todo', byId(todo.id)?.status === 'open')
  check('the sweep does not touch read', byId(read.id)?.status === 'read')

  // No clock at all still sweeps: the read path falls back to the real clock, so a forgotten `now`
  // cannot silently disable expiry. A separate sandbox keeps the simulated 2026 entries above out of it.
  const noClockBox = await sandbox()
  const realOld = await addEntry(noClockBox.root, {
    kind: KIND_ANOMALY,
    title: 'old against the real clock',
    now: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
  })
  const noClock = await listEntries(noClockBox.root, { status: 'all' })
  const realEntry = noClock.entries.find(entry => entry.id === realOld.id)
  check('a read without an explicit clock still sweeps', realEntry?.status === 'auto' && realEntry?.autoReason === 'expired', JSON.stringify(realEntry))

  const report = await remind(root, { now: '2026-01-10T01:00:00.000Z' })
  check('auto entries do not remind', report.new === 2 && report.unresolvedAnomalies === 1, JSON.stringify(report))
  check('the reminder only names the fresh anomaly and the todo', report.entries.every(entry => entry.id !== old.id))

  // The low-level retry updater accepts read and refuses auto, so the ladder cannot fake a system state.
  // It resolves the legacy state root from the environment, so pin that at this sandbox for the calls.
  const previousState = process.env.DSH_SUPERAGENT_STATE_DIR
  process.env.DSH_SUPERAGENT_STATE_DIR = box.state
  try {
    const ladder = await addEntry(root, { kind: KIND_ANOMALY, title: 'ladder card' })
    check('the retry updater can set read', (await updateEntry(root, { id: ladder.id, status: 'read' })) === true)
    check('the retry updater refuses auto', (await updateEntry(root, { id: ladder.id, status: 'auto' })) === false)
    check('the refused auto update did not change the entry', (await getEntry(root, ladder.id)).status === 'read')
    check('reopening from the ladder clears read', (await updateEntry(root, { id: ladder.id, status: 'open' })) === true)
    check('the reopened ladder card is open', (await getEntry(root, ladder.id)).status === 'open')
  } finally {
    if (previousState === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
    else process.env.DSH_SUPERAGENT_STATE_DIR = previousState
  }
}

async function testRecoveries() {
  const box = await sandbox()
  const root = box.root
  // Three and two days old, not both "now": two unresolved anomalies for one ticket inside the 24 h
  // merge window would collapse into one entry, and this test needs two distinct reports to compare
  // against the success time.
  const older = await addEntry(root, { kind: KIND_ANOMALY, title: 'first failure', ticket: 't-ok', eventAt: '2026-01-01T00:00:00.000Z', now: recent(3 * DAY_MS) })
  const newer = await addEntry(root, { kind: KIND_ANOMALY, title: 'regression after success', ticket: 't-ok', eventAt: '2026-01-03T00:00:00.000Z', now: recent(2 * DAY_MS) })
  const failed = await addEntry(root, { kind: KIND_ANOMALY, title: 'still failing', ticket: 't-fail', eventAt: '2026-01-01T00:00:00.000Z' })
  const blocked = await addEntry(root, { kind: KIND_ANOMALY, title: 'blocked is not success', ticket: 't-blocked', eventAt: '2026-01-01T00:00:00.000Z' })
  const dropped = await addEntry(root, { kind: KIND_ANOMALY, title: 'dropped is success', ticket: 't-dropped', eventAt: '2026-01-01T00:00:00.000Z' })

  const tickets = [
    {
      id: 't-ok',
      assignments: [
        { id: 'a1', state: 'ended', report: { state: 'failed', at: '2026-01-01T00:00:00.000Z' } },
        { id: 'a2', state: 'ended', report: { state: 'ready', at: '2026-01-02T00:00:00.000Z' } },
      ],
    },
    {
      id: 't-fail',
      assignments: [{ id: 'b1', state: 'ended', report: { state: 'failed', at: '2026-01-02T00:00:00.000Z' } }],
    },
    {
      id: 't-blocked',
      assignments: [{ id: 'c1', state: 'ended', report: { state: 'blocked', at: '2026-01-02T00:00:00.000Z' } }],
    },
    {
      id: 't-running',
      assignments: [{ id: 'd1', state: 'running', report: { state: 'ready', at: '2026-01-02T00:00:00.000Z' } }],
    },
    {
      id: 't-dropped',
      assignments: [{ id: 'e1', state: 'ended', report: { state: 'dropped', at: '2026-01-02T00:00:00.000Z' } }],
    },
  ]
  check(
    'only ended ready/dropped assignments are recovery candidates (dropped is success)',
    succeededTickets(tickets).map(item => item.ticketId).sort().join() === 't-dropped,t-ok',
    JSON.stringify(succeededTickets(tickets)),
  )
  const ordered = succeededTickets([
    {
      id: 't-order',
      ended: { at: '2026-01-01T00:00:00.000Z' },
      assignments: [{ state: 'ended', endedAt: '2026-01-03T00:00:00.000Z', report: { state: 'ready', at: '2026-01-02T00:00:00.000Z' } }],
    },
    { id: 't-report-only', assignments: [{ state: 'ended', report: { state: 'ready', at: '2026-01-02T00:00:00.000Z' } }] },
    { id: 't-ticket-end', ended: { at: '2026-01-03T00:00:00.000Z' }, assignments: [{ state: 'ended', report: { state: 'ready' } }] },
  ])
  check(
    'success time uses endedAt, then report.at, then the ticket end',
    ordered.find(item => item.ticketId === 't-order')?.at === '2026-01-03T00:00:00.000Z' &&
      ordered.find(item => item.ticketId === 't-report-only')?.at === '2026-01-02T00:00:00.000Z' &&
      ordered.find(item => item.ticketId === 't-ticket-end')?.at === '2026-01-03T00:00:00.000Z',
    JSON.stringify(ordered),
  )
  const counts = await recordRecoveries({ tickets, dataRoot: root, now: '2026-01-04T00:00:00.000Z' })
  check('two tickets are recovered, including the dropped one', counts.tickets === 2 && counts.settled === 2, JSON.stringify(counts))
  check('the anomaly before the success is auto', (await getEntry(root, older.id)).status === 'auto')
  check('a later regression on the same ticket stays open', (await getEntry(root, newer.id)).status === 'open')
  check('a still-failing ticket stays open', (await getEntry(root, failed.id)).status === 'open')
  check('blocked does not settle an anomaly', (await getEntry(root, blocked.id)).status === 'open')
  check('dropped settles the earlier anomaly as auto', (await getEntry(root, dropped.id)).status === 'auto')

  const cursorFile = join(root, 'records', 'recoveries.json')
  const cursor = JSON.parse(await readFile(cursorFile, 'utf8'))
  check('the recovery cursor records each settled ticket at its success time',
    cursor.settled['t-ok'] === '2026-01-02T00:00:00.000Z' &&
      cursor.settled['t-dropped'] === '2026-01-02T00:00:00.000Z' &&
      cursor.settled['t-fail'] === undefined,
    JSON.stringify(cursor))
  const again = await recordRecoveries({ tickets, dataRoot: root, now: '2026-01-05T00:00:00.000Z' })
  check('a repeated success is idempotent', again.settled === 0 && again.tickets === 0, JSON.stringify(again))
  check('a repeated success is skipped by the cursor instead of rescanned', again.skipped === 2, JSON.stringify(again))

  // A damaged cursor must not silently drop this round: fall back to a full scan and say so.
  await writeFile(cursorFile, '{not json')
  const warnings = []
  const repaired = await recordRecoveries({ tickets, dataRoot: root, now: '2026-01-05T00:00:00.000Z', log: line => warnings.push(line) })
  check('a corrupt cursor falls back to a full scan with one warning',
    warnings.filter(line => line.includes('not a recovery cursor')).length === 1 && repaired.skipped === 0,
    JSON.stringify({ warnings, repaired }))
  check('the fallback rewrites a valid cursor', JSON.parse(await readFile(cursorFile, 'utf8')).settled['t-ok'] === '2026-01-02T00:00:00.000Z')

  // A missing cursor is the same deal: full scan, one warning, cursor recreated.
  await rm(cursorFile)
  const missing = []
  const rescanned = await recordRecoveries({ tickets, dataRoot: root, now: '2026-01-05T00:00:00.000Z', log: line => missing.push(line) })
  check('a missing cursor falls back to a full scan with one warning',
    missing.filter(line => line.includes('is missing')).length === 1 && rescanned.skipped === 0,
    JSON.stringify({ missing, rescanned }))
  check('the fallback recreates the cursor', JSON.parse(await readFile(cursorFile, 'utf8')).settled['t-ok'] === '2026-01-02T00:00:00.000Z')

  // A later success on the same ticket is a new turn: the cursor is older, so it processes again.
  const late = await addEntry(root, { kind: KIND_ANOMALY, title: 'failure after the first success', ticket: 't-ok', eventAt: '2026-01-04T00:00:00.000Z' })
  const laterTickets = tickets.map(ticket => ticket.id === 't-ok'
    ? { ...ticket, assignments: [...ticket.assignments, { id: 'a3', state: 'ended', report: { state: 'ready', at: '2026-01-06T00:00:00.000Z' } }] }
    : ticket)
  const later = await recordRecoveries({ tickets: laterTickets, dataRoot: root, now: '2026-01-07T00:00:00.000Z' })
  check('a later success on the same ticket is not skipped by the cursor', later.settled === 2 && later.skipped === 1, JSON.stringify(later))
  check('the later success settles the anomaly that appeared after the first one', (await getEntry(root, late.id)).status === 'auto')
}

async function testLongDetail() {
  const box = await sandbox()
  const root = box.root
  const long = 'x'.repeat(DETAIL_LIMIT * 2)
  const entry = await addEntry(root, { kind: KIND_ANOMALY, title: 'long detail', detail: long })
  check('a long detail is truncated below twice the limit', entry.detail.length <= DETAIL_LIMIT + 128, String(entry.detail.length))
  check('the truncation says how much was dropped', /truncated \d+ bytes of \d+/.test(entry.detail), entry.detail.slice(-80))
}

async function testCli() {
  const box = await sandbox()

  const added = cli(box, ['wca-box', 'add', '--kind', 'anomaly', '--title', 'CLI add', '--detail', 'from the shell'])
  check('the CLI add exits 0', added.status === 0, added.stderr)
  const id = added.stdout.trim()
  check('the CLI add prints only the id', /^box-\d+-[0-9a-f]{16}$/.test(id), added.stdout)

  const listed = cli(box, ['wca-box', 'list'])
  check('the CLI list shows the entry', listed.status === 0 && listed.stdout.includes('CLI add') && listed.stdout.includes('[anomaly]'), listed.stdout)

  const json = cli(box, ['wca-box', 'list', '--json'])
  check('the CLI --json is the core envelope', json.status === 0 && JSON.parse(json.stdout).ok === true, json.stdout)
  check('the CLI --json carries the entries', JSON.parse(json.stdout).data.entries[0].id === id)

  const got = cli(box, ['wca-box', 'get', id])
  check('the CLI get prints the entry and its detail', got.status === 0 && got.stdout.includes('from the shell'), got.stdout)

  const searched = cli(box, ['wca-box', 'search', 'SHELL'])
  check('the CLI search is case-insensitive', searched.status === 0 && searched.stdout.includes(id), searched.stdout)

  const firstRemind = cli(box, ['wca-box', 'remind'])
  check('the CLI remind prints the anomaly marker', firstRemind.status === 0 && firstRemind.stdout.startsWith('<wca_box_anomalies unresolved=1>'), firstRemind.stdout)
  const secondRemind = cli(box, ['wca-box', 'remind'])
  check('the CLI remind does not repeat', secondRemind.status === 0 && secondRemind.stdout.includes('no new entries'), secondRemind.stdout)

  const addedLine = (await readBox(box.root)).find(line => line.id === id)
  check('the CLI add records operator as the actor by default', addedLine.actor === 'operator', JSON.stringify(addedLine))
  const explicitActor = cli(box, ['wca-box', 'add', '--kind', 'todo', '--title', 'explicit actor', '--actor', 'worker:t-1'])
  check('the CLI --actor overrides the default', explicitActor.status === 0, explicitActor.stderr)
  check('the explicit actor is stored', (await readBox(box.root)).at(-1).actor === 'worker:t-1')

  const resolved = cli(box, ['wca-box', 'resolve', id])
  check('the CLI resolve exits 0', resolved.status === 0 && resolved.stdout.includes('resolved'), resolved.stdout)
  const resolvedAgain = cli(box, ['wca-box', 'resolve', id])
  check('the CLI resolve is idempotent', resolvedAgain.status === 0 && resolvedAgain.stdout.includes('already resolved'), resolvedAgain.stdout)
  const reopened = cli(box, ['wca-box', 'reopen', id])
  check('the CLI reopen exits 0', reopened.status === 0 && reopened.stdout.includes('open'), reopened.stdout)

  const revision = (await getEntry(box.root, id)).revision
  const stale = cli(box, ['wca-box', 'resolve', id, '--expected', '0000000000000000'])
  check('a stale --expected exits 1 and names the current status',
    stale.status === 1 && stale.stderr.includes("current status: 'open'") && stale.stderr.includes('nothing was written'),
    `${stale.status} ${stale.stderr}`)
  check('the stale CLI resolve wrote nothing', (await getEntry(box.root, id)).status === 'open')
  const guarded = cli(box, ['wca-box', 'resolve', id, '--expected', revision])
  check('a matching --expected lets the CLI resolve through', guarded.status === 0 && guarded.stdout.includes('resolved'), guarded.stderr)

  const counted = cli(box, ['wca-box', 'stats'])
  check('the CLI stats prints the counts', counted.status === 0 && counted.stdout.includes('open 1'), counted.stdout)

  // Every CLI surface shows the merged count: the id is the same, the line still names it once.
  const mergedFirst = cli(box, ['wca-box', 'add', '--kind', 'anomaly', '--title', 'repeated', '--project', 'tools/cli', '--ticket', 'cli-merge'])
  const mergedSecond = cli(box, ['wca-box', 'add', '--kind', 'anomaly', '--title', 'repeated again', '--project', 'tools/cli', '--ticket', 'cli-merge'])
  const mergedId = mergedFirst.stdout.trim()
  check(
    'a same-ticket repeat prints the merged id, not a new one',
    mergedFirst.status === 0 && mergedSecond.status === 0 && mergedSecond.stdout.trim() === mergedId,
    `${mergedFirst.stdout}${mergedSecond.stdout}${mergedSecond.stderr}`,
  )
  const mergedList = cli(box, ['wca-box', 'list'])
  check('the CLI list shows the merge count', mergedList.status === 0 && mergedList.stdout.includes('×2'), mergedList.stdout)
  const mergedGet = cli(box, ['wca-box', 'get', mergedId])
  check('the CLI get explains the merge', mergedGet.status === 0 && /merged ×2, last \S+/.test(mergedGet.stdout), mergedGet.stdout)
  const mergedStats = cli(box, ['wca-box', 'stats'])
  check('the CLI stats reports the occurrence sum', mergedStats.status === 0 && /occurrences 4/.test(mergedStats.stdout), mergedStats.stdout)

  // Three malformed invocations: each must be a usage error (exit 2) and must not add an entry.
  const before = (await readBox(box.root)).length
  const missingKind = cli(box, ['wca-box', 'add', '--title', 'no kind'])
  check('an add without --kind is a usage error', missingKind.status === 2, `${missingKind.status} ${missingKind.stderr}`)
  const unknownFlag = cli(box, ['wca-box', 'list', '--nope', 'x'])
  check('an unknown flag is a usage error', unknownFlag.status === 2, `${unknownFlag.status} ${unknownFlag.stderr}`)
  const unknownCommand = cli(box, ['wca-box', 'nonsense'])
  check('an unknown subcommand is a usage error', unknownCommand.status === 2, `${unknownCommand.status} ${unknownCommand.stderr}`)
  check('no malformed call wrote an entry', (await readBox(box.root)).length === before)
  const noQuery = cli(box, ['wca-box', 'search'])
  check('a search without a query is a usage error', noQuery.status === 2, `${noQuery.status} ${noQuery.stderr}`)
  const help = cli(box, ['wca-box', '--help'])
  check('the help exits 0 and names every subcommand', help.status === 0 && ['add', 'list', 'search', 'resolve', 'reopen', 'remind', 'stats'].every(word => help.stdout.includes(word)), help.stdout)
}

async function testTools() {
  const box = await sandbox()
  const boxRoot = () => box.root
  const listTool = boxListTool({ boxRoot })
  const addTool = boxAddTool({ boxRoot })
  const resolveTool = boxResolveTool({ boxRoot })

  check('the list tool is named wca_box_list', listTool.name === 'wca_box_list')
  check('the add tool is named wca_box_add', addTool.name === 'wca_box_add')
  check('the resolve tool is named wca_box_resolve', resolveTool.name === 'wca_box_resolve')
  check('the list tool cannot add', listTool.parameters.properties.add === undefined)
  check(
    'the list tool says a read can settle an expired anomaly to auto',
    /never changes a manual state/.test(listTool.description) &&
      /settle an expired anomaly to auto/.test(listTool.description) &&
      !/never writes/.test(listTool.description),
    listTool.description,
  )
  check(
    'the list tool says every read, including exact id and stats, sweeps',
    listTool.description.includes('every read, including an exact') && listTool.description.includes('`stats`/`json` counts'),
    listTool.description,
  )
  check(
    'the list tool output schema declares no unused read/auto fields',
    listTool.output.schema.properties.read === undefined && listTool.output.schema.properties.auto === undefined,
    JSON.stringify(listTool.output.schema),
  )

  const added = await addTool.execute({ kind: KIND_ANOMALY, title: 'dispatch failed', detail: 'queue locked' })
  check('the add tool reports what it added', added.text.includes('added box-'), JSON.stringify(added))
  const id = (await listEntries(box.root, {})).entries[0].id
  check('the entry added by the tool is the one listed', added.text.includes(id))
  // The add does not move the reminder cursor; the first list after it reports the entry once.
  const quiet = await listTool.execute({})
  check('the first list reports the new entry once', quiet.new === 1 && quiet.unresolvedAnomalies === 1, JSON.stringify(quiet))
  const again = await listTool.execute({})
  check('a second list does not repeat the reminder', again.new === 0 && again.unresolvedAnomalies === 1, JSON.stringify(again))
  check('a bare list shows the unresolved entry', again.text.includes('dispatch failed'), again.text)

  const lockFile = join(box.root, 'wca-box', 'box.lock')
  await writeFile(lockFile, `${process.pid}\n`)
  const busyStart = Date.now()
  const busy = await listTool.execute({ json: true })
  const busyElapsed = Date.now() - busyStart
  check('a busy list tool returns a stale answer instead of throwing', typeof busy.text === 'string' && busy.text.includes('"stale": true'), busy.text)
  check('a busy list tool does not wait for the lock', busyElapsed < 1000, `elapsed ${busyElapsed}ms`)
  const busyIdStart = Date.now()
  const busyId = await listTool.execute({ id })
  const busyIdElapsed = Date.now() - busyIdStart
  check('a busy id lookup returns a stale warning instead of throwing', busyId.text.includes('stale snapshot'), busyId.text)
  check('a busy id lookup does not wait for the lock', busyIdElapsed < 1000, `elapsed ${busyIdElapsed}ms`)
  await rm(lockFile)

  const described = await listTool.execute({ id })
  check('the id branch prints the detail', described.text.includes('queue locked'), described.text)
  const queried = await listTool.execute({ query: 'QUEUE' })
  check('the query branch searches', queried.text.includes(id), queried.text)
  const empty = await listTool.execute({ query: 'no-such-words' })
  check('an empty search says so', empty.text.includes('no entry matches'))
  const listedArguments = await listTool.execute({ status: 'all' })
  check('the filter branch lists', listedArguments.text.includes(id), listedArguments.text)

  const resolved = await resolveTool.execute({ id, by: 'spv', note: 'fixed' })
  check('wca_box_resolve closes the entry', resolved.changed === true && resolved.text.includes('resolved'), JSON.stringify(resolved))
  const twice = await resolveTool.execute({ id })
  check('wca_box_resolve is idempotent', twice.changed === false && twice.text.includes('unchanged'), JSON.stringify(twice))
  const toolEntry = await addEntry(box.root, { kind: KIND_ANOMALY, title: 'tool guarded resolve' })
  const toolRead = await getEntry(box.root, toolEntry.id)
  const guarded = await resolveTool.execute({ id: toolEntry.id, status: 'read', expected: toolRead.revision })
  check('wca_box_resolve accepts a matching expected revision', guarded.changed === true && guarded.text.includes(' is read'))
  await assert.rejects(
    () => resolveTool.execute({ id: toolEntry.id, expected: toolRead.revision }),
    error => error.code === 'conflict' && error.message.includes("current status: 'read'"),
  )
  const reopened = await resolveTool.execute({ id, reopen: true })
  check('wca_box_resolve reopens', reopened.changed === true && reopened.text.includes('open'))
  const afterReopen = await listTool.execute({})
  check('reopening an already reported entry reports it once more', afterReopen.new === 1 && afterReopen.text.includes(id), JSON.stringify(afterReopen))
  await assert.rejects(() => resolveTool.execute({}), /needs an id/)
}

async function testToolTable() {
  const tools = defineSpvTools(undefined, {}, {})
  const names = tools.map(tool => tool.name)
  check('the spv table carries wca_box_list', names.includes('wca_box_list'), names.join())
  check('the spv table carries wca_box_add', names.includes('wca_box_add'))
  check('the spv table carries wca_box_resolve', names.includes('wca_box_resolve'))
  check('the other tools use their new names', names.includes('dispatch_worker') && names.includes('queue_wca_status') && names.includes('dispatch_subspv') && names.includes('message_subspv'))
  check('the spv table no longer carries the old notify tool', !names.includes('spv_notify'))
  for (const tool of tools) {
    check(`tool ${tool.name} declares an output block`, tool.output !== undefined && typeof tool.output.render === 'function')
    check(`tool ${tool.name} declares parameters`, tool.parameters !== undefined && tool.parameters.type === 'object')
  }
  const add = tools.find(tool => tool.name === 'wca_box_add')
  check('wca_box_add requires kind and title', add.parameters.required.includes('kind') && add.parameters.required.includes('title'))
  check('wca_box_add accepts the kinds as an open string', add.parameters.properties.kind.type === 'string')
  const resolve = tools.find(tool => tool.name === 'wca_box_resolve')
  check('wca_box_resolve requires the id', resolve.parameters.required.includes('id'))
  check('wca_box_resolve accepts an optional expected revision', resolve.parameters.properties.expected?.type === 'string')
  const box = await sandbox()
  const spvAdd = boxAddTool({ boxRoot: () => box.root, actor: 'spv' })
  await spvAdd.execute({ kind: 'todo', title: 'table actor' })
  check('the spv add tool records the spv actor', (await readBox(box.root)).at(-1).actor === 'spv')
}

async function testAnomalyMergeProjectAndAssignment() {
  // The merge key includes the project: the same ticket string in two projects is two facts, and a
  // historical row without a project is never merged (the conservative direction both ways).
  const projectBox = await sandbox()
  const projectRoot = projectBox.root
  const alpha = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'alpha failure', project: 'tools/a', ticket: 'same-1', now: '2026-02-01T00:00:00.000Z' })
  const beta = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'beta failure', project: 'tools/b', ticket: 'same-1', now: '2026-02-01T01:00:00.000Z' })
  check('the same ticket in a different project does not merge', beta.merged === undefined && beta.id !== alpha.id, JSON.stringify(beta))
  check('list --project tools/b now finds its own entry', (await listEntries(projectRoot, { project: 'tools/b', now: '2026-02-01T03:00:00.000Z' })).entries.map(entry => entry.id).join() === beta.id)
  check('list --project tools/a only finds alpha', (await listEntries(projectRoot, { project: 'tools/a', now: '2026-02-01T03:00:00.000Z' })).entries.map(entry => entry.id).join() === alpha.id)
  const alphaAgain = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'alpha again', project: 'tools/a', ticket: 'same-1', now: '2026-02-01T02:00:00.000Z' })
  check('the same ticket in the same project still merges', alphaAgain.merged === true && alphaAgain.id === alpha.id && alphaAgain.count === 2, JSON.stringify(alphaAgain))
  check('the merged entry keeps the project', alphaAgain.project === 'tools/a')

  const noProject = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'no project one', ticket: 'same-2', now: '2026-02-01T03:00:00.000Z' })
  const noProjectAgain = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'no project two', ticket: 'same-2', now: '2026-02-01T04:00:00.000Z' })
  check('two project-less rows do not merge', noProjectAgain.merged === undefined && noProjectAgain.id !== noProject.id, JSON.stringify(noProjectAgain))
  const projectAdded = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'project appears', project: 'tools/a', ticket: 'same-2', now: '2026-02-01T05:00:00.000Z' })
  check('a project-less candidate is never merged into', projectAdded.merged === undefined && projectAdded.id !== noProject.id, JSON.stringify(projectAdded))
  const projectFirst = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'project first', project: 'tools/c', ticket: 'same-3', now: '2026-02-01T06:00:00.000Z' })
  const projectMissing = await addEntry(projectRoot, { kind: KIND_ANOMALY, title: 'project missing', ticket: 'same-3', now: '2026-02-01T07:00:00.000Z' })
  check('a project-less add never merges into a project row', projectMissing.merged === undefined && projectMissing.id !== projectFirst.id, JSON.stringify(projectMissing))

  // A merge keeps each assignment: the first stays canonical, the newest is `lastAssignment`, and both
  // are searchable so a later failure of either assignment can still find the card.
  const assignBox = await sandbox()
  const assignRoot = assignBox.root
  const first = await addEntry(assignRoot, { kind: KIND_ANOMALY, title: 'first failure', project: 'tools/alpha', ticket: 't-assign', assignment: 'a-1', now: '2026-02-01T00:00:00.000Z' })
  const second = await addEntry(assignRoot, { kind: KIND_ANOMALY, title: 'second failure', project: 'tools/alpha', ticket: 't-assign', assignment: 'a-2', now: '2026-02-01T01:00:00.000Z' })
  check('two assignments of one ticket merge into one entry', second.id === first.id && second.count === 2, JSON.stringify(second))
  check('the canonical assignment is the first one', second.assignment === 'a-1' && second.lastAssignment === 'a-2', JSON.stringify(second))
  check('the merged entry lists both assignments', Array.isArray(second.assignments) && second.assignments.join() === 'a-1,a-2', JSON.stringify(second.assignments))
  check('search finds the merged entry by the newest assignment', (await searchEntries(assignRoot, { query: 'a-2', now: '2026-02-01T02:00:00.000Z' })).entries[0]?.id === first.id)
  check('search finds the merged entry by the canonical assignment', (await searchEntries(assignRoot, { query: 'a-1', now: '2026-02-01T02:00:00.000Z' })).entries[0]?.id === first.id)

  // A recurrence while the entry is read reopens it, so the reminder reports it again instead of
  // silently absorbing the second failure.
  const readBox = await sandbox()
  const readRoot = readBox.root
  const readFirst = await addEntry(readRoot, { kind: KIND_ANOMALY, title: 'read then failed again', project: 'tools/alpha', ticket: 't-read', now: '2026-02-01T00:00:00.000Z' })
  const firstRemind = await remind(readRoot, { now: '2026-02-01T00:00:00.000Z' })
  check('the first read-recurrence fixture is reported once', firstRemind.new === 1)
  await resolveEntry(readRoot, { id: readFirst.id, status: 'read', now: '2026-02-01T00:30:00.000Z' })
  const reopened = await addEntry(readRoot, { kind: KIND_ANOMALY, title: 'recurred after read', project: 'tools/alpha', ticket: 't-read', now: '2026-02-01T01:00:00.000Z' })
  check(
    'a recurrence reopens a read entry instead of silently absorbing it',
    reopened.id === readFirst.id && reopened.status === 'open' && reopened.count === 2 && reopened.reopenedBy === 'merge',
    JSON.stringify(reopened),
  )
  const secondRemind = await remind(readRoot, { now: '2026-02-01T01:00:00.000Z' })
  check('the reopened recurrence is reported again', secondRemind.new === 1 && secondRemind.unresolvedAnomalies === 1, JSON.stringify(secondRemind))
  check('the reopened reminder carries the ×N count', reminderText(secondRemind).includes('(×2)'), reminderText(secondRemind))

  // A stale revision from before the merge conflicts, and the message says the entry was merged
  // rather than implying the status alone changed.
  const stale = await getEntry(readRoot, readFirst.id, { now: '2026-02-01T01:00:00.000Z' })
  await addEntry(readRoot, { kind: KIND_ANOMALY, title: 'third failure', project: 'tools/alpha', ticket: 't-read', now: '2026-02-01T02:00:00.000Z' })
  await assert.rejects(
    () => resolveEntry(readRoot, { id: readFirst.id, expected: stale.revision, now: '2026-02-01T02:00:00.000Z' }),
    error => error.code === 'conflict' &&
      error.message.includes('3 merged occurrences') &&
      error.message.includes('nothing was written'),
    'a merged entry explains the conflict as a merge',
  )
}

const started = new Date()
try {
  await testResolve()
  await testAddListSearch()
  await testResolveIdempotent()
  await testExpectedRevision()
  await testAnomalyMerge()
  await testAnomalyMergeProjectAndAssignment()
  await testRemindOnce()
  await testStateModel()
  await testUnknownStatus()
  await testArchitectureSweepWording()
  await testReopenResetsExpiry()
  await testReadFastPath()
  await testBusySweepDegradesToSnapshot()
  await testGetAndStatsSweep()
  await testUpdateReopenResetsExpiry()
  await testStaleReadsAreMarked()
  await testStaleCallSitesDoNotCreateCards()
  await testUpdateOpenIsNoOp()
  await testMustFailCardEndToEnd()
  await testExpirySweep()
  await testRecoveries()
  await testLongDetail()
  await testCli()
  await testTools()
  await testToolTable()
  process.stdout.write(`ok (${passed} checks, ${Date.now() - started.getTime()}ms)\n`)
} catch (error) {
  process.stderr.write(`not ok: ${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  for (const base of SANDBOXES) await rm(base, { recursive: true, force: true })
}
