/**
 * Per-ticket status views (#ticket-status-view): `queue_wca_status` and subspv `runtime_status`
 * must answer "which tickets are working / waiting / ready / need a person / failed / queued",
 * derived from the deployment's `orchestrator.sqlite` instead of the subspv slot ledger.
 *
 * The tests use throwaway sqlite stores under `mkdtemp`; the read-only tests snapshot the directory
 * so a write (journal, WAL sidecar, pragma, migration) turns them red.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { dirsOf, ensureDirs, writeMessage } from '../src/shared/queue.js'
import { readTicketStatus } from '../src/shared/tickets.js'
import { dispatchSubspvTask } from '../src/shared/subspv/tasks.js'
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

function ticket({ id, thread = 'main', assignment = 'running', report, deliveredAt, ended, attention, delivery, inputs }) {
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
    ...(attention === undefined ? {} : { attention: { at: at(attention.ago), question: 'which branch?' } }),
    ...(delivery === undefined ? {} : { delivery: { at: at(delivery.ago), state: 'failed' } }),
    ...(inputs === undefined ? {} : { inputs }),
    ...(ended === undefined ? {} : { ended: { at: at(ended.ago), by: 'human', outcome: 'closed' } }),
  }
}

function writeTicketDatabase(file, tickets, { wal = false } = {}) {
  const database = new DatabaseSync(file)
  try {
    if (wal) {
      database.exec('PRAGMA journal_mode=WAL')
      database.exec('PRAGMA wal_autocheckpoint=0')
    }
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
  // Same report, but the worker was woken again afterwards: it is working, not waiting.
  ticket({ id: 'busy-ticket', thread: 'busy-thread', report: { state: 'waiting', ago: 5 * DAY }, deliveredAt: 4 * DAY }),
  ticket({ id: 'blocked-ticket', report: { state: 'blocked', ago: 2 * HOUR } }),
  ticket({ id: 'blocked-two', report: { state: 'blocked', ago: 3 * HOUR } }),
  ticket({ id: 'failed-ticket', report: { state: 'failed', ago: HOUR } }),
  ticket({ id: 'ready-ticket', thread: 'ready-thread', report: { state: 'ready', ago: 30 * MINUTE } }),
  ticket({ id: 'attention-ticket', attention: { ago: 4 * HOUR }, report: { state: 'waiting', ago: 5 * HOUR } }),
  ticket({ id: 'delivery-ticket', delivery: { ago: 2 * HOUR }, report: { state: 'ready', ago: 3 * HOUR } }),
  ticket({ id: 'pending-ticket', assignment: 'pending' }),
  ticket({
    id: 'blocked-replied',
    report: { state: 'blocked', ago: 3 * HOUR },
    inputs: [{ kind: 'trigger', human: true, context: false, at: at(HOUR) }],
  }),
  ticket({
    id: 'failed-replied',
    report: { state: 'failed', ago: 2 * HOUR },
    inputs: [{ kind: 'trigger', human: true, context: false, at: at(HOUR) }],
  }),
  ticket({ id: 'idle-ticket', assignment: 'ended' }),
  ticket({ id: 'ended-new', assignment: 'ended', ended: { ago: HOUR } }),
  ticket({ id: 'ended-old', assignment: 'ended', ended: { ago: 2 * DAY } }),
]
await mkdir(alphaDir, { recursive: true })
const alphaDatabase = join(alphaDir, 'orchestrator.sqlite')
writeTicketDatabase(alphaDatabase, alphaTickets)

await test('tickets.js follows the seven stage buckets and keeps ready out of working', async () => {
  const status = await readTicketStatus(alphaDir, { now: NOW })
  assert.equal(status.available, true)
  assert.equal(status.counts.working, 3, 'only working assignments: busy re-delivery + two replied reports')
  assert.equal(status.counts.running, 3, 'the legacy alias is the same working count, never all open tickets')
  assert.equal(status.counts.waitingForTrigger, 1)
  assert.equal(status.counts.readyForReview, 1)
  assert.equal(status.counts.needsPerson, 4, 'two blocked + attention + failed delivery')
  assert.equal(status.counts.failed, 1)
  assert.equal(status.counts.queued, 1)
  assert.equal(status.counts.idle, 1)
  assert.equal(status.counts.ended, 0, 'ended tickets are omitted by default')

  const byId = Object.fromEntries(status.tickets.map(value => [value.id, value]))
  assert.equal(byId['ready-ticket'].status, 'ready-for-review', 'a ready report is review, not running')
  assert.equal(byId['attention-ticket'].status, 'needs-person')
  assert.equal(byId['delivery-ticket'].status, 'needs-person')
  assert.equal(byId['blocked-ticket'].status, 'needs-person')
  assert.equal(byId['blocked-two'].status, 'needs-person')
  assert.equal(byId['failed-ticket'].status, 'failed')
  assert.equal(byId['pending-ticket'].status, 'queued')
  assert.equal(byId['busy-ticket'].status, 'working', 're-delivery after a waiting report means working')
  assert.equal(byId['blocked-replied'].status, 'working', 'a human reply lifts the blocked hold')
  assert.equal(byId['failed-replied'].status, 'working', 'a human reply lifts the failed hold')
  assert.equal(byId['idle-ticket'].status, 'idle')
  assert.equal(byId['wait-ticket'].thread, 'wait-thread')

  const ended = await readTicketStatus(alphaDir, { now: NOW, includeEnded: true })
  assert.equal(ended.counts.ended, 1, 'only the last 24h of ended tickets are included')
  assert.ok(ended.tickets.some(value => value.id === 'ended-new'))
  assert.ok(!ended.tickets.some(value => value.id === 'ended-old'))
})

await test('tickets.js is read-only and degrades to a reason instead of a zero', async () => {
  const before = await shaOf(alphaDatabase)
  const entries = (await readdir(alphaDir)).sort()
  await readTicketStatus(alphaDir, { now: NOW })
  assert.equal(await shaOf(alphaDatabase), before, 'reading tickets must not write the sqlite file')
  assert.deepEqual((await readdir(alphaDir)).sort(), entries, 'no journal, wal or migration file is created')

  const missingDir = join(box.state, 'missing')
  const missing = await readTicketStatus(missingDir)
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
  const schema = await readTicketStatus(brokenDir)
  assert.equal(schema.available, false)
  assert.match(schema.reason, /ticket/i, 'a schema change is reported, not counted as zero')
})

await test('a WAL database is read from a copy, including from a 0555 directory, with no sidecars left', async () => {
  const dir = join(box.state, 'wal')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'orchestrator.sqlite')
  const writer = new DatabaseSync(file)
  // Keep the writer open so -wal/-shm exist and the database cannot be checkpointed cleanly.
  writer.exec('PRAGMA journal_mode=WAL')
  writer.exec('PRAGMA wal_autocheckpoint=0')
  writer.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  writer.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)').run(
    'wal-ticket',
    JSON.stringify(ticket({ id: 'wal-ticket', report: { state: 'ready', ago: MINUTE } })),
  )
  assert.ok(existsSync(`${file}-wal`), 'the fixture really is a WAL database')
  const before = (await readdir(dir)).sort()
  await chmod(dir, 0o555)
  try {
    const status = await readTicketStatus(dir, { now: NOW })
    assert.equal(status.available, true, 'a WAL database in a read-only directory must still be readable')
    assert.equal(status.tickets.find(value => value.id === 'wal-ticket').status, 'ready-for-review')
    assert.deepEqual((await readdir(dir)).sort(), before, 'the read must not create or remove -wal/-shm')
  } finally {
    await chmod(dir, 0o755)
    writer.close()
  }
})

await test('without node:sqlite the SPV tools still load and report unknown', async () => {
  const toolsUrl = pathToFileURL(join(process.cwd(), 'src/spv/tools.js')).href
  const script = `import { defineSpvTools } from ${JSON.stringify(toolsUrl)}
const tool = defineSpvTools(${JSON.stringify(alphaQueue)}, {}, {}).find(item => item.name === 'queue_wca_status')
const value = await tool.execute({ project: 'tools/alpha' })
if (value.deployments[0].working !== null) { console.error(JSON.stringify(value.deployments[0])); process.exit(3) }
if (!String(value.deployments[0].ticketProblem).includes('node:sqlite')) process.exit(4)
console.log('no-sqlite-ok')`
  const child = spawnSync(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout, /no-sqlite-ok/)
})

await test('queue_wca_status shows the seven buckets and the ticket report state', async () => {
  const tool = defineSpvTools(alphaQueue, {}, {}).find(item => item.name === 'queue_wca_status')
  assert.ok(tool, 'queue_wca_status is mounted')

  const value = await tool.execute({ project: 'tools/alpha' })
  const deployment = value.deployments[0]
  assert.equal(deployment.working, 3)
  assert.equal(deployment.waitingForTrigger, 1)
  assert.equal(deployment.readyForReview, 1)
  assert.equal(deployment.needsPerson, 4)
  assert.equal(deployment.failed, 1)
  assert.equal(deployment.queued, 1)
  assert.equal(value.tickets.length, 12)
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /3 working \(1 waiting-for-trigger, 1 ready-for-review, 4 needs-person, 1 failed, 1 queued\)/)
  assert.match(text, /waiting-for-trigger: wait-thread \(5d\)/)
  const ticketText = tool.output.render({ tickets: true }, value)[0].text
  assert.match(ticketText, /wait-ticket \[waiting-for-trigger\] wait-thread \(5d, report waiting\)/)
  assert.match(ticketText, /ready-ticket \[ready-for-review\] ready-thread \(30m, report ready\)/)
  assert.match(ticketText, /attention-ticket \[needs-person\] main \(4h, report waiting\)/)

  const ended = await tool.execute({ project: 'tools/alpha', includeEnded: true, tickets: true })
  assert.ok(ended.tickets.some(item => item.id === 'ended-new'))
  assert.ok(!ended.tickets.some(item => item.id === 'ended-old'))
  const endedText = tool.output.render({ includeEnded: true, tickets: true, limit: 20 }, ended)[0].text
  assert.match(endedText, /ended-new \[ended\] main \(1h\)/)
})

await test('queue_wca_status shows the oldest subspv pending wait and raises a stuck one', async () => {
  // The subspv queue is `<stateDir>/subspv`, a sibling of the deployment's `spv` queue: the same root
  // `dispatch_subspv` writes and the consumer polls. Ages come from `waiting.js`, so this view and
  // `runtime_status` cannot disagree about what "stuck" means.
  const subspvRoot = join(alphaDir, 'subspv')
  const task = (id, minutes) => ({
    id,
    project: 'tools/alpha',
    thread: 'main',
    goal: 'g',
    acceptance: 'a',
    createdAt: new Date(Date.now() - minutes * MINUTE).toISOString(),
    requestedBy: 'spv',
  })
  const old = await dispatchSubspvTask({ root: subspvRoot, spvProject: 'tools/alpha', task: task('subspv-old', 45) })
  const fresh = await dispatchSubspvTask({ root: subspvRoot, spvProject: 'tools/alpha', task: task('subspv-fresh', 5) })
  assert.equal(old.slot, 'queued-to-subspv')
  assert.equal(fresh.slot, 'queued-to-subspv')

  const tool = defineSpvTools(alphaQueue, {}, {}).find(item => item.name === 'queue_wca_status')
  const value = await tool.execute({ project: 'tools/alpha' })
  // `--project` narrows the list to this deployment; it is the one whose queue this fixture filled.
  const alpha = value.deployments.find(item => item.project === 'tools/alpha')
  assert.equal(alpha.subspv.queued, 2)
  assert.equal(alpha.subspv.oldestId, 'subspv-old')
  assert.equal(alpha.subspv.oldestText, '45m')
  assert.deepEqual(alpha.subspv.overThreshold, ['subspv-old'])
  assert.equal(alpha.subspv.ages.find(age => age.id === 'subspv-old').waitingTooLong, true)

  const text = tool.output.render({}, value)[0].text
  assert.match(text, /; 2 subspv waiting, oldest 45m/, text)
  assert.match(
    text,
    /subspv pending: tools\/alpha — 1 waiting over 30m; oldest subspv-old waited 45m/,
    text,
  )
  assert.equal(alpha.subspv.waitingTooLong, 1)

  // The threshold comes from the same source as the wca-box anomaly, override included: a tiny injected
  // fuse makes both queued tasks stuck and drops a second attention line for them.
  const savedEnv = process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS
  process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS = '1000'
  try {
    const quick = await tool.execute({ project: 'tools/alpha' })
    const group = quick.deployments.find(item => item.project === 'tools/alpha')
    assert.equal(group.subspv.waitingTooLong, 2, 'both queued tasks are older than the 1s fuse')
    assert.deepEqual(group.subspv.overThreshold.sort(), ['subspv-fresh', 'subspv-old'])
    assert.match(tool.output.render({}, quick)[0].text, /subspv pending: tools\/alpha — 2 waiting over 1m; oldest subspv-old waited 45m/)
  } finally {
    if (savedEnv === undefined) delete process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS
    else process.env.WHEELCHAIR_SUBSPV_PENDING_STALE_MS = savedEnv
  }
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
  assert.equal(typeof acked.acknowledgedAt, 'string')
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
  assert.equal(again.acknowledgedAt, undefined, 'no watermark write means no acknowledgedAt')
})

await test('queue_wca_status says unknown, never 0, when the ticket database is missing', async () => {
  const tool = defineSpvTools(betaQueue, {}, {}).find(item => item.name === 'queue_wca_status')
  const value = await tool.execute({ project: 'tools/beta' })
  assert.equal(value.deployments[0].working, null)
  assert.equal(value.deployments[0].waitingForTrigger, null)
  assert.match(value.deployments[0].ticketProblem, /no ticket database/)
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /working unknown \(no ticket database/)
  assert.ok(!/0 working/.test(text), 'an unreadable database must not be reported as zero')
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
  assert.match(text, /tickets: ready \(0 working, 1 waiting-for-trigger \(wait-thread, 5d\), 0 ready-for-review, 0 needs-person, 0 failed, 0 queued\)/)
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
