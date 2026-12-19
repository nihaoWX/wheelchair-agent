/**
 * 失败不许静默：worker/工单失败 → 先入 `wca-box` 的 anomaly，再立即注入派单方。
 *
 * 每个场景都在临时目录里跑一个假的本部署 HTTP API（`/orchestrator/api/tickets`）与假 `gh`，不碰真实
 * 收件箱、registry 或服务。覆盖：failed report、ended 但没有 report 的中断、同一工单的重复失败合并成
 * 一条带 count 的 anomaly（§2）、幂等（第二轮 0 新增）、
 * subspv 派单（SPV 派写 outbox 的 reply，subspv 派写它的 inbox，均不再写用户收件箱的 `kind: failure`
 * 信），以及投递失败时 anomaly 保持 open、`wca_box` 的 remind 仍能报出来。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addEntry, getEntry, listEntries, remind } from '../src/shared/box.js'
import { pollOnce } from '../src/spv/inbox.js'
import { readItems } from '../src/spv/inbox/items.js'
import { readSpvMessages } from '../src/shared/subspv/messages.js'
import { coreHint, mailboxOp } from '../src/shared/queue.js'
import { alreadyInBox, failuresOf, recordFailures, safeSummary } from '../src/spv/inbox/failures.js'

const PASS = []
function ok(name) {
  PASS.push(name)
  console.log(`PASS ${name}`)
}

const SECRET = 'sk-abcdefgh12345678'
const TOKEN = 'token=supersecret-value'

/** 先把「core 太旧/缺失」说清楚，别让计数断言替它背锅。 */
function probeMailbox() {
  const root = mkdtempSync(join(tmpdir(), 'wca-failure-probe-'))
  try {
    mailboxOp({ root, op: 'stats' })
  } catch (error) {
    const message = String(error?.message ?? error)
    if (/unknown subcommand/i.test(message)) {
      throw coreHint('has no `wca-box` subcommand (this checkout\'s artifact is older than the feature)')
    }
    throw error
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function makeBox() {
  const base = mkdtempSync(join(tmpdir(), 'wca-failure-'))
  return {
    base,
    home: join(base, 'home'),
    data: join(base, 'data'),
    state: join(base, 'state'),
    queue: join(base, 'state', 'spv'),
    subspv: join(base, 'state', 'subspv'),
    projects: join(base, 'projects'),
    inbox: join(base, 'inbox'),
    requests: [],
  }
}

function withEnv(box) {
  const saved = {}
  const values = {
    HOME: box.home,
    WHEELCHAIR_AGENT_HOME: box.data,
    SPV_QUEUE_DIR: box.queue,
    SPV_INBOX_DIR: box.inbox,
    SPV_PROJECTS_ROOT: box.projects,
  }
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function registry(box, port) {
  mkdirSync(box.data, { recursive: true })
  writeFileSync(
    join(box.data, 'deployments.json'),
    `${JSON.stringify(
      {
        version: 1,
        deployments: [
          {
            project: 'tools/alpha',
            profile: 'superagent',
            stateDir: box.state,
            queueDir: box.queue,
            port,
            installedSha: null,
          },
        ],
      },
      null,
      2,
    )}\n`,
  )
}

/** 一张「失败」工单：failed report 与中断各一个任务，外加一个正常停止的任务（不该通知）。 */
function failedTicket() {
  return {
    id: 't1',
    title: 'Alpha 工单',
    state: 'open',
    updatedAt: '2026-12-05T05:00:00.000Z',
    threads: [{ key: 'spv:alpha' }],
    mandate: {
      basis: {
        scope: { queueId: 'q-alpha', project: 'tools/alpha', thread: 'alpha', source: 'spv_tools', actor: 'operator' },
      },
    },
    assignments: [
      {
        id: 'aaaa1111bbbb',
        state: 'running',
        report: { state: 'failed', summary: `LlmError: provider 400\n${SECRET}\n${TOKEN}\nfourth line` },
      },
      { id: 'cccc2222dddd', state: 'ended', endedReason: 'dsh-superagent restarted' },
      { id: 'eeee3333ffff', state: 'ended', endedReason: 'stopped' },
      { id: '999988887777', state: 'ended', endedReason: 'dsh-superagent restarted', report: { state: 'ready', summary: 'done' } },
    ],
  }
}

function subspvTicket() {
  return {
    id: 't2',
    title: 'Beta 工单',
    state: 'open',
    updatedAt: '2026-12-05T05:00:00.000Z',
    mandate: { basis: { scope: { queueId: 'q-beta', project: 'tools/beta', thread: 'beta', source: 'spv_tools' } } },
    assignments: [{ id: '1111aaaa2222', state: 'ended', report: { state: 'failed', summary: 'boom' } }],
  }
}

async function fakeApi(box, { open, ended = [], details }) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    box.requests.push({ url: url.pathname, query: url.searchParams.get('state'), header: request.headers['x-orchestrator-request'] })
    let body
    if (url.pathname === '/orchestrator/api/tickets') {
      const page = url.searchParams.get('state') === 'ended' ? ended : open
      body = { offset: 0, limit: 100, items: page }
    } else {
      const id = decodeURIComponent(url.pathname.slice('/orchestrator/api/tickets/'.length))
      body = details[id] ?? null
    }
    response.statusCode = body === null ? 404 : 200
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  registry(box, port)
  return {
    port,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function ghNeverCalled(box) {
  const file = join(box.base, 'fake-gh.mjs')
  writeFileSync(
    file,
    `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(
      join(box.base, 'gh.log'),
    )}, 'called')\nprocess.stdout.write('[]')\n`,
    { mode: 0o755 },
  )
  return file
}

function itemsIn(box) {
  return readItems(box.inbox).then(items => items)
}

/** SPV 队列 outbox 里的消息（派单方通知）。 */
function spvOutboxMessages(box) {
  const dir = join(box.queue, 'outbox')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.endsWith('.json') && !name.startsWith('.'))
    .sort()
    .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')))
}

async function testPureHelpers() {
  const summary = safeSummary(`first ${SECRET}\n${TOKEN}\nthird\nfourth`)
  assert.ok(!summary.includes(SECRET), `the key is redacted: ${summary}`)
  assert.ok(!summary.includes('supersecret-value'), `the token is redacted: ${summary}`)
  assert.ok(!summary.includes('fourth'), 'only the first lines are kept')
  assert.equal(safeSummary('x'.repeat(1000)).length, 401, 'a long line is clamped with an ellipsis')

  const notices = failuresOf(failedTicket())
  assert.equal(notices.length, 2, 'failed report and ended-without-report are the only failures')
  assert.deepEqual(
    notices.map(notice => notice.assignmentId),
    ['aaaa1111bbbb', 'cccc2222dddd'],
  )
  assert.equal(notices[0].title, 'worker 失败：Alpha 工单 (aaaa1111)')
  assert.equal(notices[1].state, 'ended without report')
  assert.equal(notices[1].thread, 'alpha', 'the thread comes from the dispatch scope, not the prefixed key')
  assert.equal(notices[0].project, 'tools/alpha')
  // Without a mandate project, the clone directory fills in; the management view puts it at the top level.
  const view = { ...failedTicket(), mandate: undefined, directory: '/work/alpha-0123456789ab' }
  assert.equal(failuresOf(view)[0].project, '/work/alpha-0123456789ab')
  const domain = { ...view, directory: undefined, execution: { directory: '/work/nested-0123456789ab' } }
  assert.equal(failuresOf(domain)[0].project, '/work/nested-0123456789ab')
  assert.match(notices[0].detail, /工单：t1 Alpha 工单/)
  assert.match(notices[0].detail, /来源：spv \/ q-alpha/)
  const logs = []
  const legacy = {
    id: 't9',
    title: 'Legacy',
    assignments: [{ id: 'deadbeef0000', state: 'ended' }],
  }
  assert.deepEqual(failuresOf(legacy, { log: line => logs.push(line) }), [], 'an empty endedReason is not guessed as a failure')
  assert.ok(
    logs.some(line => /t9\/deadbeef0000 ended without report and without endedReason; not reported/.test(line)),
    `the legacy ended assignment is warned about: ${JSON.stringify(logs)}`,
  )
  ok('failuresOf classifies failures, warns about unexplained ended assignments, and safeSummary redacts and clamps the report')
}

async function testSpvInjectionAndIdempotency() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(join(box.queue, 'done'), { recursive: true })
  writeFileSync(join(box.queue, 'done', 'q-alpha.json'), '{}')
  const api = await fakeApi(box, {
    open: [{ id: 't1', title: 'Alpha 工单', state: 'open', ended: null, updatedAt: '2026-12-05T05:00:00.000Z' }],
    ended: [
      {
        id: 't0',
        title: 'Old',
        state: 'ended',
        updatedAt: '2000-01-01T00:00:00.000Z',
        ended: { at: '2000-01-01T00:00:00.000Z', outcome: 'cancelled' },
      },
    ],
    details: { t1: failedTicket(), t0: { ...failedTicket(), id: 't0' } },
  })
  try {
    mkdirSync(box.inbox, { recursive: true })
    const gh = ghNeverCalled(box)
    const logs = []
    const first = await pollOnce({ root: box.inbox, projectsRoot: box.projects, gh, log: line => logs.push(line), dataRoot: box.data })
    assert.equal(first.failures, 2, `two notifications were delivered: ${JSON.stringify({ first, requests: box.requests, logs })}`)
    assert.ok(!box.requests.some(request => request.url.endsWith('/t0')), 'tickets ended a week ago are not fetched')
    assert.ok(box.requests.some(request => request.query === 'open' && request.header === '1'))

    const boxEntries = await listEntries(box.data, { status: 'all' })
    // 同一工单的重复异常合并成一条：两个失败都算发生次数，首条失败保持为规范记录（§2）。
    assert.equal(boxEntries.total, 1, 'both same-ticket failures collapse into one wca-box anomaly')
    assert.equal(boxEntries.entries[0].count, 2, 'the merged anomaly counts both failures')
    assert.equal(boxEntries.entries[0].assignment, 'aaaa1111bbbb', 'the first failure stays canonical')
    assert.equal(boxEntries.entries[0].lastAssignment, 'cccc2222dddd', 'the newest merge is the last assignment')
    assert.deepEqual(boxEntries.entries[0].assignments, ['aaaa1111bbbb', 'cccc2222dddd'], 'the merged entry lists both assignments')
    for (const entry of boxEntries.entries) {
      assert.equal(entry.kind, 'anomaly')
      assert.equal(entry.status, 'open')
      assert.equal(entry.project, 'tools/alpha')
      assert.equal(entry.thread, 'alpha')
      assert.equal(entry.source, 'spv:q-alpha')
      assert.match(entry.detail, /任务：/)
      assert.ok(!entry.detail.includes(SECRET), 'the box detail is redacted')
      assert.ok(!entry.detail.includes('supersecret-value'), 'the box detail hides tokens')
    }

    // 失败通知不再写操作者收件箱（user-inbox）：两条都进 SPV 队列的 outbox，由注入器交给 SPV 会话。
    assert.deepEqual(await itemsIn(box), [], 'no failure letter is written to the user inbox any more')
    const outbox = spvOutboxMessages(box)
    assert.equal(outbox.length, 2, `two dispatcher notices were delivered: ${JSON.stringify(logs)}`)
    assert.ok(outbox.every(message => message.kind === 'reply' && message.source === 'spv' && message.thread === 'alpha'))
    assert.ok(outbox.every(message => message.ticketId === 't1'))
    assert.ok(outbox.every(message => !String(message.text).includes(SECRET)), 'the notice body is redacted')
    assert.ok(outbox.every(message => /已先记入 wca-box：box-/.test(message.text)), 'the body names the anomaly id')
    assert.ok(outbox.every(message => /派单方：spv（q-alpha）/.test(message.text)), 'the body names the dispatcher')
    const recorded = outbox.map(message => message.text.match(/已先记入 wca-box：([^\n（]+)/)?.[1])
    assert.equal(new Set(recorded).size, 1, `both notices point at the same merged anomaly: ${JSON.stringify(recorded)}`)
    assert.deepEqual(
      outbox.map(message => message.id).sort(),
      ['failure-t1-aaaa1111bbbb', 'failure-t1-cccc2222dddd'],
      'the deterministic id names the failure (ticket + assignment)',
    )
    assert.ok(outbox.every(message => /worker 失败：Alpha 工单/.test(message.text)))

    const cursor = JSON.parse(readFileSync(join(box.data, 'records', 'failure-notices.json'), 'utf8'))
    assert.deepEqual(Object.keys(cursor.handled).sort(), ['t1:aaaa1111bbbb', 't1:cccc2222dddd'])
    assert.deepEqual(cursor.seen, { t1: '2026-12-05T05:00:00.000Z' }, 'the cursor remembers the ticket updatedAt')

    const detailsBefore = box.requests.filter(request => request.url.startsWith('/orchestrator/api/tickets/')).length
    const second = await pollOnce({ root: box.inbox, projectsRoot: box.projects, gh, log: line => logs.push(line), dataRoot: box.data })
    assert.equal(second.failures, 0, 'the second poll injects nothing')
    assert.equal(
      box.requests.filter(request => request.url.startsWith('/orchestrator/api/tickets/')).length,
      detailsBefore,
      'an unchanged ticket is not fetched again (steady state is 0 detail requests)',
    )
    assert.equal((await listEntries(box.data, { status: 'all' })).total, 1, 'the box keeps one merged anomaly')
    assert.equal((await listEntries(box.data, { status: 'all' })).entries[0].count, 2, 'and the merge count is not bumped twice')
    assert.equal(spvOutboxMessages(box).length, 2, 'the dispatcher outbox stays at two notices')
    assert.deepEqual(await itemsIn(box), [], 'the user inbox stays empty')
    ok('a failed worker enters wca-box first, is injected once, and the second poll is a no-op')
  } finally {
    await api.close()
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testSubspvChannel() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(join(box.subspv, 'done'), { recursive: true })
  writeFileSync(join(box.subspv, 'done', 'q-beta.json'), '{}')
  mkdirSync(box.inbox, { recursive: true })
  const api = await fakeApi(box, {
    open: [{ id: 't2', title: 'Beta 工单', state: 'open', ended: null, updatedAt: '2026-12-05T05:00:00.000Z' }],
    details: { t2: subspvTicket() },
  })
  try {
    const counts = await pollOnce({ root: box.inbox, projectsRoot: box.projects, gh: ghNeverCalled(box), dataRoot: box.data })
    assert.equal(counts.failures, 1)
    // subspv 派出的失败写进 subspv 队列 `inbox/`（数字文件名），由 subspv-consumer 交给会话；用户收件箱不写。
    const messages = await readSpvMessages(box.subspv)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].dispatcher, 'subspv')
    assert.equal(messages[0].source, 'subspv:q-beta')
    assert.equal(messages[0].thread, 'beta')
    assert.equal(messages[0].ticketId, 't2')
    assert.equal(messages[0].assignmentId, '1111aaaa2222')
    assert.match(messages[0].body, /Beta 工单/)
    assert.match(messages[0].body, /派单方：subspv（q-beta）/, 'the body names the subspv dispatcher')
    assert.match(messages[0].body, /已先记入 wca-box：box-/)
    assert.equal(messages[0].id, 'failure-t2-1111aaaa2222')
    assert.deepEqual(await itemsIn(box), [], 'no failure letter is written to the user inbox')
    const entry = (await listEntries(box.data, { status: 'all' })).entries[0]
    assert.equal(entry.source, 'subspv:q-beta')
    ok('a subspv-dispatched failure keeps its title and is recorded once in the subspv inbox')
  } finally {
    await api.close()
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testInjectionFailureStaysOpen() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(join(box.queue, 'done'), { recursive: true })
  writeFileSync(join(box.queue, 'done', 'q-alpha.json'), '{}')
  // SPV 队列的 outbox 是一个普通文件：`write-message` 的 mkdir 必然失败，模拟「派单方通道暂时写不进去」。
  const outboxFile = join(box.queue, 'outbox')
  writeFileSync(outboxFile, 'not a directory')
  const api = await fakeApi(box, {
    open: [{ id: 't1', title: 'Alpha 工单', state: 'open', ended: null, updatedAt: '2026-12-05T05:00:00.000Z' }],
    details: { t1: failedTicket() },
  })
  try {
    const logs = []
    const counts = await pollOnce({ root: box.inbox, projectsRoot: box.projects, gh: ghNeverCalled(box), log: line => logs.push(line), dataRoot: box.data })
    assert.equal(counts.failures, 0, 'no notification was written')
    assert.ok(logs.some(line => /stays open, injection to spv failed/.test(line)), `the failure is logged: ${JSON.stringify(logs)}`)
    const entries = (await listEntries(box.data, { status: 'open' })).entries
    assert.equal(entries.length, 1, 'the two same-ticket failures are one merged anomaly')
    assert.equal(entries[0].count, 2, 'and the merged anomaly still counts both failures')
    assert.ok(entries.every(entry => entry.status === 'open'), 'a failed injection never resolves the anomaly')

    const reminded = await remind(box.data)
    assert.equal(reminded.new, 1, 'wca_box remind reports the un-injected merged anomaly')
    assert.equal(reminded.unresolvedAnomalies, 1)

    const again = await pollOnce({ root: box.inbox, projectsRoot: box.projects, gh: ghNeverCalled(box), log: () => {}, dataRoot: box.data })
    assert.equal(again.failures, 0, 'the cursor prevents a duplicate notification on the next poll')
    assert.equal((await listEntries(box.data, { status: 'all' })).total, 1)
    ok('a failed injection keeps the anomaly open for wca_box remind and is not duplicated')
  } finally {
    await api.close()
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testRejected400EndIsNotified() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    const now = '2026-02-01T00:00:00.000Z'
    // The exact upstream refusal from docs/PITFALLS/worker-400-invalid-request-error-images.md:
    // a worker turn (or a report) blocked on HTTP 400 invalid_request_error. The request is never
    // retryable, so the dispatcher must still be told once.
    const refusal =
      'LlmError: Command Code 请求失败（HTTP 400）（错误类型：invalid_request_error）：服务端拒绝了本次请求，请检查模型、套餐和请求设置。   (PROVIDER_HTTP_ERROR, status 400)'
    const ticket = {
      id: 't400',
      title: '400 rejected ticket',
      updatedAt: now,
      mandate: { basis: { scope: { project: 'tools/alpha', thread: 'panel-dispatch-ledger', queueId: 'spv:q-alpha' } } },
      assignments: [
        {
          id: 'aaaa1111bbbb',
          state: 'ended',
          startedAt: '2026-01-01T00:00:00.000Z',
          endedAt: now,
          endedReason: refusal,
          report: { state: 'blocked', summary: refusal, at: now },
        },
      ],
    }
    const notices = failuresOf(ticket, { spvQueueDir: box.queue, subspvQueueDir: box.subspv })
    assert.equal(notices.length, 1, 'a blocked report whose text is the 400 refusal is a failure notice')
    assert.match(notices[0].title, /worker 请求被拒（400）：400 rejected ticket/)
    assert.match(notices[0].detail, /invalid_request_error/)
    const counts = await recordFailures({
      tickets: [ticket],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      log: () => {},
      now,
    })
    assert.equal(counts.recorded, 1)
    assert.equal(counts.injected, 1)
    const entries = (await listEntries(box.data, { status: 'all', now })).entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].kind, 'anomaly')
    assert.equal(entries[0].ticket, 't400')
    // One notice to the dispatcher's own channel, not a user-inbox failure letter.
    const outbox = readdirSync(join(box.queue, 'outbox')).filter(name => name.endsWith('.json'))
    assert.equal(outbox.length, 1)
    const notice = JSON.parse(readFileSync(join(box.queue, 'outbox', outbox[0]), 'utf8'))
    assert.equal(notice.kind, 'reply')
    assert.equal(notice.ticketId, 't400')
    assert.match(notice.text, /已先记入 wca-box：box-/)
    assert.deepEqual(existsSync(box.inbox) ? readdirSync(box.inbox).filter(name => name.endsWith('.json')) : [], [], 'the user inbox stays untouched')
    // Second poll is a no-op (cursor), and a blocked report that is NOT a 400 refusal is not a notice.
    const again = await recordFailures({
      tickets: [ticket],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      log: () => {},
      now,
    })
    assert.equal(again.recorded, 0)
    assert.equal(again.injected, 0)
    const waiting = { ...ticket, id: 't401', assignments: [{ ...ticket.assignments[0], endedReason: 'waiting for the human', report: { state: 'blocked', summary: '等待操作者确认', at: now } }] }
    assert.equal(failuresOf(waiting, { spvQueueDir: box.queue, subspvQueueDir: box.subspv }).length, 0, 'an ordinary blocked report stays out of the failure scan')
    ok('400 invalid_request_error blocked/waiting end: one anomaly + one dispatcher notice, no user-inbox letter')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testRecoveryAfterFailure() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(join(box.queue, 'done'), { recursive: true })
  writeFileSync(join(box.queue, 'done', 'q-alpha.json'), '{}')
  mkdirSync(box.inbox, { recursive: true })
  // Keep the seeded failure recent relative to the poll's real clock: the lazy sweep must not turn it
  // into `auto` before the recovery pass gets to compare the ready report's time against it.
  const earlier = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const readyAt = new Date().toISOString()
  const recovered = await addEntry(box.data, {
    kind: 'anomaly',
    title: 'earlier failure on t9',
    ticket: 't9',
    eventAt: earlier,
    now: earlier,
  })
  const failed = await addEntry(box.data, {
    kind: 'anomaly',
    title: 'earlier failure on t8',
    ticket: 't8',
    eventAt: earlier,
    now: earlier,
  })
  const ticket = (id, report) => ({
    id,
    title: `Ticket ${id}`,
    state: 'open',
    updatedAt: readyAt,
    mandate: { basis: { scope: { queueId: 'q-alpha', project: 'tools/alpha', thread: 'alpha', source: 'spv_tools' } } },
    assignments: [{ id: `${id}-assignment`, state: 'ended', endedAt: readyAt, report }],
  })
  const details = {
    t9: ticket('t9', { state: 'ready', summary: 'done', at: readyAt }),
    t8: ticket('t8', { state: 'failed', summary: 'still broken', at: readyAt }),
  }
  const api = await fakeApi(box, {
    open: [
      { id: 't9', title: 'Ticket t9', state: 'open', ended: null, updatedAt: readyAt },
      { id: 't8', title: 'Ticket t8', state: 'open', ended: null, updatedAt: readyAt },
    ],
    details,
  })
  try {
    const first = await pollOnce({ root: box.inbox, projectsRoot: box.projects, gh: ghNeverCalled(box), dataRoot: box.data })
    assert.equal(first.recoveries, 1, `the ready ticket settles its earlier anomaly: ${JSON.stringify(first)}`)
    assert.equal((await getEntry(box.data, recovered.id)).status, 'auto', 'the earlier t9 anomaly is auto')
    assert.equal((await getEntry(box.data, failed.id)).status, 'open', 'the failed t8 anomaly stays open')

    const second = await pollOnce({ root: box.inbox, projectsRoot: box.projects, gh: ghNeverCalled(box), dataRoot: box.data })
    assert.equal(second.recoveries, 0, `a second poll recovers nothing: ${JSON.stringify(second)}`)
    assert.equal((await getEntry(box.data, recovered.id)).status, 'auto', 'the settled anomaly stays auto')
    assert.equal((await getEntry(box.data, failed.id)).status, 'open', 'the failed anomaly stays open')
    ok('a later ready report settles the earlier anomaly once, and a failed report never settles')
  } finally {
    await api.close()
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}


async function testStaleBoxDoesNotMarkOrDuplicate() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    mkdirSync(box.inbox, { recursive: true })
    await addEntry(box.data, { kind: 'anomaly', title: 'unrelated expired candidate', now: '2026-01-01T00:00:00.000Z' })
    mkdirSync(join(box.data, 'wca-box'), { recursive: true })
    writeFileSync(join(box.data, 'wca-box', 'box.lock'), `${process.pid}\n`)
    const now = '2026-02-01T00:00:00.000Z'
    const started = Date.now()
    const busy = await recordFailures({
      tickets: [failedTicket()],
      dataRoot: box.data,
      inboxRoot: box.inbox,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      log: () => {},
      now,
    })
    assert.ok(Date.now() - started < 1000, 'a stale snapshot returns without waiting for the writer lock')
    assert.equal(busy.recorded, 0, 'a stale snapshot records nothing')
    assert.equal(busy.injected, 0, 'and injects nothing')
    assert.equal((await listEntries(box.data, { status: 'all', now })).entries.length, 1, 'no anomaly is created from the stale snapshot')
    rmSync(join(box.data, 'wca-box', 'box.lock'))
    const retry = await recordFailures({
      tickets: [failedTicket()],
      dataRoot: box.data,
      inboxRoot: box.inbox,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      log: () => {},
      now,
    })
    assert.equal(retry.recorded, 2, `the retry records both failures: ${JSON.stringify(retry)}`)
    assert.equal(retry.injected, 2, 'and injects both notices')
    const after = (await listEntries(box.data, { status: 'all', now })).entries
    assert.equal(after.length, 2, 'the trigger plus one merged failure anomaly')
    assert.equal(after.find(entry => entry.ticket === 't1').count, 2, 'both failures are counted on the merged anomaly')
    ok('a stale box snapshot makes the failure scan retry instead of marking or duplicating it')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testMergedEntryAnswersEveryAssignment() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    const now = '2026-02-01T00:00:00.000Z'
    await addEntry(box.data, {
      kind: 'anomaly', title: 'first direct failure', project: 'tools/alpha', ticket: 't-direct', assignment: 'a-1', now,
    })
    await addEntry(box.data, {
      kind: 'anomaly', title: 'second direct failure', project: 'tools/alpha', ticket: 't-direct', assignment: 'a-2', now: '2026-02-01T01:00:00.000Z',
    })
    const first = await alreadyInBox(box.data, { ticketId: 't-direct', assignmentId: 'a-1' }, '2026-02-01T02:00:00.000Z')
    const second = await alreadyInBox(box.data, { ticketId: 't-direct', assignmentId: 'a-2' }, '2026-02-01T02:00:00.000Z')
    const otherTicket = await alreadyInBox(box.data, { ticketId: 't-other', assignmentId: 'a-1' }, '2026-02-01T02:00:00.000Z')
    const otherProject = await alreadyInBox(box.data, { ticketId: 't-direct', assignmentId: 'a-2', project: 'tools/beta' }, '2026-02-01T02:00:00.000Z')
    const sameProject = await alreadyInBox(box.data, { ticketId: 't-direct', assignmentId: 'a-2', project: 'tools/alpha' }, '2026-02-01T02:00:00.000Z')
    const unknown = await alreadyInBox(box.data, { ticketId: 't-direct', assignmentId: 'a-3' }, '2026-02-01T02:00:00.000Z')
    assert.equal(first.present, true, 'the canonical assignment finds the merged card')
    assert.equal(second.present, true, 'the later assignment finds the same merged card')
    assert.equal(otherTicket.present, false, 'a different ticket with the same assignment id does not match')
    assert.equal(otherProject.present, false, 'a different non-empty project with the same ticket and assignment does not match')
    assert.equal(sameProject.present, true, 'the same project still matches')
    assert.equal(unknown.present, false, 'an assignment that was never recorded does not match')

    // The first failure could have no assignment at all; the merged card then has only `assignments`
    // and must still answer for the assignment that did arrive.
    await addEntry(box.data, {
      kind: 'anomaly', title: 'first without assignment', project: 'tools/alpha', ticket: 't-noassign', now,
    })
    await addEntry(box.data, {
      kind: 'anomaly', title: 'assignment arrives', project: 'tools/alpha', ticket: 't-noassign', assignment: 'n-1', now: '2026-02-01T01:00:00.000Z',
    })
    const noCanonical = await alreadyInBox(box.data, { ticketId: 't-noassign', assignmentId: 'n-1' }, '2026-02-01T02:00:00.000Z')
    assert.equal(noCanonical.present, true, 'a card with no canonical assignment still answers from assignments')
    ok('a merged anomaly answers yes for every assignment it absorbed, and only for its ticket')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function main() {
  probeMailbox()
  await testPureHelpers()
  await testSpvInjectionAndIdempotency()
  await testSubspvChannel()
  await testInjectionFailureStaysOpen()
  await testRejected400EndIsNotified()
  await testRecoveryAfterFailure()
  await testStaleBoxDoesNotMarkOrDuplicate()
  await testMergedEntryAnswersEveryAssignment()
  console.log(`\n${PASS.length} passed`)
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
