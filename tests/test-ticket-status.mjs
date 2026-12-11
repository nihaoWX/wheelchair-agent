/**
 * Per-ticket status views (#ticket-status-view): `queue_wca_status` and subspv `runtime_status`
 * must answer "which tickets are running, which wait for a trigger, which are blocked/failed",
 * derived from the deployment's `orchestrator.sqlite` instead of the subspv slot ledger.
 *
 * The tests use throwaway sqlite stores under `mkdtemp`; the read-only test hashes the file before
 * and after a read so a write (journal, pragma, migration) turns it red.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { dirsOf, ensureDirs, writeMessage } from '../src/shared/queue.js'
import { readTicketStatus } from '../src/shared/tickets.js'
import { unreadMessages } from '../src/spv/outbox.js'
import { defineSpvTools } from '../src/spv/tools.js'
import { defineSubspvTools } from '../src/subspv/tools.js'

const ENV_KEYS = ['WHEELCHAIR_AGENT_HOME', 'DSH_SUPERAGENT_STATE_DIR', 'SPV_QUEUE_DIR', 'HOME', 'DSH_HOME']
const saved = {}
for (const key of ENV_KEYS) saved[key] = process.env[key]

const base = await mkdtemp(join(tmpdir(), 'wca-tickets-'))
const box = {
  base,
  home: join(base, 'home'),
  dsh: join(base, 'dsh'),
  data: join(base, 'data'),
  state: join(base, 'dsh', 'state', 'superagent'),
}
for (const dir of [box.home, box.dsh, box.data, box.state]) await mkdir(dir, { recursive: true })
process.env.HOME = box.home
process.env.DSH_HOME = box.dsh
process.env.WHEELCHAIR_AGENT_HOME = box.data
process.env.DSH_SUPERAGENT_STATE_DIR = box.state
delete process.env.SPV_QUEUE_DIR

const NOW = Date.now()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const at = offset => new Date(NOW - offset).toISOString()

let failed = false
async function test(name, fn) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed = true
    console.error(`FAIL ${name}`)
    console.error(error?.stack ?? error)
  }
}

function ticket({ id, thread = 'main', assignment = 'running', report, deliveredAt, ended }) {
  const assignments = assignment === null
    ? []
    : [{
        id: `${id}-a1`,
        state: assignment,
        createdAt: at(8 * DAY),
        startedAt: at(6 * DAY),
        ...(report === undefined ? {} : { report: { state: report.state, at: at(report.ago), summary: `${report.state} report` } }),
        ...(deliveredAt === undefined ? {} : { deliveredAt: at(deliveredAt) }),
      }]
  return {
    id,
    title: `Ticket ${id}`,
    channels: [{ source: 'github', thread, address: { thread } }],
    assignments,
    createdAt: at(9 * DAY),
    updatedAt: at(HOUR),
    ...(ended === undefined ? {} : { ended: { at: at(ended.ago), by: 'human', outcome: 'closed' } }),
  }
}

function writeTicketDatabase(file, tickets) {
  const database = new DatabaseSync(file)
  try {
    database.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const insert = database.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)')
    for (const value of tickets) insert.run(value.id, JSON.stringify(value))
  } finally {
    database.close()
  }
}

// Node's sqlite store is closed between writes, so a normal readFile is enough for hashing.
async function shaOf(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

const alphaDir = join(box.state, 'alpha')
const alphaQueue = join(alphaDir, 'spv')
const betaDir = join(box.state, 'beta')
const betaQueue = join(betaDir, 'spv')
const gammaDir = join(box.state, 'gamma')
const gammaQueue = join(gammaDir, 'subspv')
for (const dir of [alphaQueue, betaQueue]) await mkdir(dir, { recursive: true })
await ensureDirs(dirsOf(alphaQueue))
await ensureDirs(dirsOf(betaQueue))

await writeFile(
  join(box.data, 'deployments.json'),
  JSON.stringify({
    version: 1,
    deployments: [
      { project: 'tools/alpha', profile: 'superagent', stateDir: alphaDir, queueDir: alphaQueue, port: null, installedSha: null },
      { project: 'tools/beta', profile: 'superagent', stateDir: betaDir, queueDir: betaQueue, port: null, installedSha: null },
    ],
  }, null, 2),
)

const alphaTickets = [
  // Waiting: report is back, worker was not re-delivered after it.
  ticket({ id: 'wait-ticket', thread: 'wait-thread', report: { state: 'waiting', ago: 5 * DAY }, deliveredAt: 6 * DAY }),
  // Same report, but the worker was woken again afterwards: it is running, not waiting.
  ticket({ id: 'busy-ticket', thread: 'busy-thread', report: { state: 'waiting', ago: 5 * DAY }, deliveredAt: 4 * DAY }),
  ticket({ id: 'blocked-ticket', report: { state: 'blocked', ago: 2 * HOUR } }),
  ticket({ id: 'failed-ticket', report: { state: 'failed', ago: HOUR } }),
  ticket({ id: 'running-ticket', thread: 'running-thread', report: { state: 'ready', ago: 30 * MINUTE } }),
  ticket({ id: 'idle-ticket', assignment: null }),
  ticket({ id: 'ended-new', assignment: 'ended', ended: { ago: HOUR } }),
  ticket({ id: 'ended-old', assignment: 'ended', ended: { ago: 2 * DAY } }),
]
await mkdir(alphaDir, { recursive: true })
const alphaDatabase = join(alphaDir, 'orchestrator.sqlite')
writeTicketDatabase(alphaDatabase, alphaTickets)

await test('tickets.js classifies the four buckets, busy reports and the ended window', async () => {
  const status = readTicketStatus(alphaDir, { now: NOW })
  assert.equal(status.available, true)
  assert.equal(status.counts.running, 5, 'running counts assignment.state === "running", including waiting tickets')
  assert.equal(status.counts.waitingForTrigger, 1)
  assert.equal(status.counts.blocked, 1)
  assert.equal(status.counts.failed, 1)
  assert.equal(status.counts.idle, 1)
  assert.equal(status.counts.ended, 0, 'ended tickets are omitted by default')
  assert.deepEqual(
    status.tickets.map(value => value.id),
    ['wait-ticket', 'blocked-ticket', 'failed-ticket', 'busy-ticket', 'running-ticket', 'idle-ticket'],
    'waiting/blocked/failed first, then running, then idle',
  )
  assert.equal(status.tickets.find(value => value.id === 'busy-ticket').status, 'running')
  assert.equal(status.tickets.find(value => value.id === 'wait-ticket').thread, 'wait-thread')

  const ended = readTicketStatus(alphaDir, { now: NOW, includeEnded: true })
  assert.equal(ended.counts.ended, 1, 'only the last 24h of ended tickets are included')
  assert.ok(ended.tickets.some(value => value.id === 'ended-new'))
  assert.ok(!ended.tickets.some(value => value.id === 'ended-old'))
})

await test('tickets.js is read-only and degrades to a reason instead of a zero', async () => {
  const before = await shaOf(alphaDatabase)
  const entries = (await readdir(alphaDir)).sort()
  readTicketStatus(alphaDir, { now: NOW })
  assert.equal(await shaOf(alphaDatabase), before, 'reading tickets must not write the sqlite file')
  assert.deepEqual((await readdir(alphaDir)).sort(), entries, 'no journal, wal or migration file is created')

  const missingDir = join(box.state, 'missing')
  const missing = readTicketStatus(missingDir)
  assert.equal(missing.available, false)
  assert.equal(missing.counts, null)
  assert.equal(missing.tickets.length, 0)
  assert.match(missing.reason, /no ticket database/)
  assert.equal(existsSync(join(missingDir, 'orchestrator.sqlite')), false, 'a read never creates the database')

  const brokenDir = join(box.state, 'broken')
  await mkdir(brokenDir, { recursive: true })
  const broken = new DatabaseSync(join(brokenDir, 'orchestrator.sqlite'))
  broken.exec('CREATE TABLE other (id TEXT PRIMARY KEY)')
  broken.close()
  const schema = readTicketStatus(brokenDir)
  assert.equal(schema.available, false)
  assert.match(schema.reason, /ticket/i, 'a schema change is reported, not counted as zero')
})

await test('queue_wca_status derives ticket counts from sqlite and shows the waiting ticket', async () => {
  const tool = defineSpvTools(alphaQueue, {}, {}).find(item => item.name === 'queue_wca_status')
  assert.ok(tool, 'queue_wca_status is mounted')

  const value = await tool.execute({ project: 'tools/alpha' })
  const deployment = value.deployments[0]
  assert.equal(deployment.running, 5)
  assert.equal(deployment.waitingForTrigger, 1)
  assert.equal(deployment.blocked, 1)
  assert.equal(deployment.failed, 1)
  assert.equal(value.tickets.length, 6)
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /5 running \(1 waiting-for-trigger, 1 blocked, 1 failed\)/)
  assert.match(text, /waiting-for-trigger: wait-thread \(5d\)/)
  const ticketText = tool.output.render({ tickets: true }, value)[0].text
  assert.match(ticketText, /wait-ticket \[waiting-for-trigger\] wait-thread \(5d, report waiting\)/)
  assert.match(ticketText, /running-ticket \[running\] running-thread \(6d, report ready\)/)

  const ended = await tool.execute({ project: 'tools/alpha', includeEnded: true, tickets: true })
  assert.ok(ended.tickets.some(item => item.id === 'ended-new'))
  assert.ok(!ended.tickets.some(item => item.id === 'ended-old'))
  const endedText = tool.output.render({ includeEnded: true, tickets: true }, ended)[0].text
  assert.match(endedText, /ended-new \[ended\] main \(1h\)/)
})

await test('queue_wca_status ages and sorts unread results, and ack moves only the cursor', async () => {
  const dirs = dirsOf(alphaQueue)
  await writeMessage(dirs, { id: 'stale-result', thread: 'main', kind: 'reply', text: 'old', at: at(30 * HOUR) })
  await writeMessage(dirs, { id: 'fresh-result', thread: 'main', kind: 'notice', text: 'new', at: at(10 * MINUTE) })
  const tool = defineSpvTools(alphaQueue, {}, {}).find(item => item.name === 'queue_wca_status')

  const listed = await tool.execute({ project: 'tools/alpha', unread: true })
  assert.deepEqual(listed.unread.map(item => item.id), ['stale-result', 'fresh-result'], 'oldest first')
  assert.equal(listed.unread[0].stale, true)
  assert.equal(listed.unread[0].age, '1d6h')
  assert.equal(listed.unread[1].stale, false)
  const text = tool.output.render({ unread: true }, listed)[0].text
  assert.match(text, /stale-result \[reply\] main: old \(1d6h, stale\)/)
  assert.match(text, /fresh-result \[notice\] main: new \(10m\)/)

  const acked = await tool.execute({ project: 'tools/alpha', ack: true, olderThan: '24h' })
  assert.equal(acked.acknowledged, 1)
  const ackedText = tool.output.render({ ack: true, olderThan: '24h' }, acked)[0].text
  assert.match(ackedText, /acknowledged: 1 result\(s\) older than 24h \(cursor moved; files kept\)/)
  assert.equal(existsSync(join(alphaQueue, 'ack.json')), true)
  assert.ok(
    (await unreadMessages(dirs)).some(message => message.id === 'stale-result'),
    'ack keeps the result file for the injector',
  )
  assert.deepEqual(acked.unread.map(item => item.id), ['fresh-result'], 'acked results disappear from the view')

  const again = await tool.execute({ project: 'tools/alpha', ack: true, olderThan: '24h' })
  assert.equal(again.acknowledged, 0, 'a second ack does not count the same result again')
})

await test('queue_wca_status says unknown, never 0, when the ticket database is missing', async () => {
  const tool = defineSpvTools(betaQueue, {}, {}).find(item => item.name === 'queue_wca_status')
  const value = await tool.execute({ project: 'tools/beta' })
  assert.equal(value.deployments[0].running, null)
  assert.equal(value.deployments[0].waitingForTrigger, null)
  assert.match(value.deployments[0].ticketProblem, /no ticket database/)
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /running unknown \(no ticket database/)
  assert.ok(!/0 running/.test(text), 'an unreadable database must not be reported as zero')
})

await test('runtime_status reports subspv tasks and the tickets behind them', async () => {
  await mkdir(gammaDir, { recursive: true })
  writeTicketDatabase(join(gammaDir, 'orchestrator.sqlite'), [alphaTickets[0]])
  for (const dir of [join(gammaQueue, 'pending'), join(gammaQueue, 'done'), join(gammaQueue, 'outbox')]) {
    await mkdir(dir, { recursive: true })
  }
  await writeFile(
    join(gammaQueue, 'pending', 'task-1.json'),
    JSON.stringify({
      id: 'task-1',
      project: 'tools/gamma',
      thread: 'worker-thread',
      goal: 'change the title',
      acceptance: 'tests pass',
      createdAt: at(2 * HOUR),
      requestedBy: 'spv',
    }),
  )
  await writeFile(
    join(gammaQueue, 'state.json'),
    JSON.stringify({
      spvProject: 'tools/gamma',
      running: ['task-1'],
      waiting: [],
      tasks: {
        'task-1': { project: 'tools/gamma', createdAt: at(2 * HOUR), state: 'processing' },
        'task-2': { project: 'tools/gamma', createdAt: at(DAY), state: 'done', reportAt: at(23 * HOUR) },
        'task-3': { project: 'tools/gamma', createdAt: at(3 * DAY), state: 'done', synthetic: true, endedAt: at(2 * DAY) },
      },
    }),
  )

  const tool = defineSubspvTools({ root: gammaQueue, project: 'tools/gamma' }).find(item => item.name === 'runtime_status')
  const value = await tool.execute({})
  assert.equal(value.tasks.length, 3)
  assert.equal(value.tasks[0].id, 'task-1')
  assert.equal(value.tasks[0].thread, 'worker-thread', 'pending file supplies the task thread')
  assert.equal(value.tasks[0].state, 'processing')
  assert.equal(value.tasks.find(task => task.id === 'task-2').reportState, 'ended')
  assert.equal(value.tasks.find(task => task.id === 'task-3').reportState, 'failed', 'host fallback is not a real report')
  assert.equal(value.waitingForTrigger, 1)
  assert.equal(value.ticketsAvailable, true)

  const text = tool.output.render({}, value)[0].text
  assert.match(text, /tickets: ready \(1 running, 1 waiting-for-trigger \(wait-thread, 5d\), 0 blocked, 0 failed\)/)
  assert.match(text, / {2}waiting-for-trigger: wait-thread \(5d\)/)
  const ticketView = tool.output.render({ tickets: true }, value)[0].text
  assert.match(ticketView, / {2}wait-ticket \[waiting-for-trigger\] wait-thread \(5d, report waiting\)/)

  const deltaQueue = join(box.state, 'delta', 'subspv')
  for (const dir of [join(deltaQueue, 'pending'), join(deltaQueue, 'outbox')]) await mkdir(dir, { recursive: true })
  const bare = await defineSubspvTools({ root: deltaQueue, project: 'tools/delta' })
    .find(item => item.name === 'runtime_status').execute({})
  assert.equal(bare.waitingForTrigger, null)
  assert.equal(bare.ticketsAvailable, false)
  assert.equal(bare.components.find(component => component.name === 'tickets').state, 'unknown')
  const bareText = defineSubspvTools({ root: deltaQueue, project: 'tools/delta' })
    .find(item => item.name === 'runtime_status').output.render({}, bare)[0].text
  assert.match(bareText, /tickets: unknown \(no ticket database/)
})

for (const key of ENV_KEYS) {
  if (saved[key] === undefined) delete process.env[key]
  else process.env[key] = saved[key]
}
await rm(base, { recursive: true, force: true })
if (failed) process.exitCode = 1
else console.log('ok (ticket status view)')
