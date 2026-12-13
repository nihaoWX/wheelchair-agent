#!/usr/bin/env node
/**
 * 结束不许静默：每一次**结束的** assignment 都要通知派它的人，恰好一次（`#113`）。
 *
 * 假 HTTP API + 假 `gh` + 临时数据根，覆盖：
 *   - 纯选择器 `endNoticesOf()`：有回信的结束不通知、`failed` 留给 `#107`、无 report 的中断留给 `#107`、
 *     干净结束（`dropped` / `ready` / `blocked`）出一条，正文是报告前两行且脱敏；
 *   - 第一次扫描只播种：历史工单不补发，`seededAt` 写进游标；
 *   - 播种后新结束的 assignment 恰好一封信，第二轮 0 新增，`wca-box` 里不添 anomaly；
 *   - worker 自己回过信（注入记录里 `at >= startedAt`）→ 0 条；
 *   - 游标丢了但确定性消息 id 还在派单方目录 → 不写第二封；
 *   - subspv 派出的结束写进 subspv 队列 `inbox/`，`subspv-consumer` 的 `pollOnce()` 交给会话一次，
 *     第二次不再重复（`deliveredAt`）；
 *   - 注入器把真正注入过的结果记进 `records/spv-replies.json`，并只在第一次挂载时从 `outbox/read/` 播种。
 *
 * 用法：node tests/test-inbox-end-notices.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listEntries } from '../src/shared/box.js'
import { dirsOf, ensureDirs, writeMessage } from '../src/shared/queue.js'
import { readSpvMessages } from '../src/shared/subspv/messages.js'
import { pollOnce as pollInbox } from '../src/spv/inbox.js'
import { endNoticesOf, readEndCursor, recordEndNotices } from '../src/spv/inbox/ends.js'
import { pollOnce as pollSubspv } from '../src/spv/subspv-consumer.js'
import { startResultInjector } from '../src/spv/injector.js'
import { readReplies } from '../src/spv/replies.js'

const PASS = []
function ok(name) {
  PASS.push(name)
  console.log(`PASS ${name}`)
}

const SECRET = 'sk-abcdefgh12345678'
const TOKEN = 'token=supersecret-value'

function makeBox() {
  const base = mkdtempSync(join(tmpdir(), 'wca-end-'))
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

/** 一张随参数变化的工单：`assignments` 由调用方给，`queueId` 决定派单方。 */
function ticket({ id = 't1', updatedAt, assignments, queueId = 'q-alpha', thread = 'alpha', endedReason = null } = {}) {
  return {
    id,
    title: 'Alpha 工单',
    state: 'open',
    updatedAt,
    mandate: { basis: { scope: { queueId, project: 'tools/alpha', thread, source: 'spv_tools' } } },
    assignments,
  }
}

function dropped(id, startedAt = '2026-12-05T05:00:00.000Z') {
  return {
    id,
    state: 'ended',
    startedAt,
    endedAt: '2026-12-05T05:30:00.000Z',
    report: { state: 'dropped', summary: `Follow-up already satisfied elsewhere.\n${SECRET}\n${TOKEN}\nthird line`, at: '2026-12-05T05:30:00.000Z' },
  }
}

async function fakeApi(box, { open, details }) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    box.requests.push({ url: url.pathname, query: url.searchParams.get('state') })
    let body
    if (url.pathname === '/orchestrator/api/tickets') {
      body = { offset: 0, limit: 100, items: url.searchParams.get('state') === 'ended' ? [] : open }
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
  return { port, close: () => new Promise(resolve => server.close(resolve)) }
}

/** 本轮假 `gh`：被调用会留下证据，`gh pr list` 返回空列表。 */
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

function endMessages(box) {
  const dir = join(box.queue, 'outbox')
  let names
  try {
    names = readdirSync(dir).filter(name => name.startsWith('end-'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return names.map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')))
}

function testPureSelector() {
  const replies = { replies: { t1: { at: '2026-12-05T05:10:00.000Z' } } }
  const args = { spvQueueDir: '/nonexistent', subspvQueueDir: '/nonexistent', endsSince: '' }

  const clean = ticket({ updatedAt: 'x', assignments: [dropped('a1')] })
  const notices = endNoticesOf(clean, { ...args, replies: { replies: {} } })
  assert.equal(notices.length, 1, 'a dropped report without a reply produces one notice')
  assert.equal(notices[0].dispatcher, 'spv')
  assert.equal(notices[0].thread, 'alpha')
  assert.equal(notices[0].id, 'end-t1-a1')
  // Without a mandate project, the clone directory fills in; the management view puts it at the top level.
  const view = { ...clean, mandate: undefined, directory: '/work/alpha-0123456789ab' }
  assert.equal(endNoticesOf(view, { ...args, replies: { replies: {} } })[0].project, '/work/alpha-0123456789ab')
  const domain = { ...view, directory: undefined, execution: { directory: '/work/nested-0123456789ab' } }
  assert.equal(endNoticesOf(domain, { ...args, replies: { replies: {} } })[0].project, '/work/nested-0123456789ab')
  assert.match(notices[0].text, /ended without a reply from the worker \(report: dropped\)/)
  assert.ok(notices[0].text.includes('Follow-up already satisfied elsewhere.'), 'the first summary line is kept')
  assert.ok(!notices[0].text.includes('third line'), 'only two summary lines are kept')
  assert.ok(!notices[0].text.includes(SECRET), 'the key is redacted')
  assert.ok(!notices[0].text.includes('supersecret-value'), 'the token is redacted')

  assert.deepEqual(endNoticesOf(clean, { ...args, replies }), [], 'a reply at or after startedAt suppresses the notice')

  const failed = ticket({ updatedAt: 'x', assignments: [{ ...dropped('a2'), report: { state: 'failed', summary: 'boom' } }] })
  assert.deepEqual(endNoticesOf(failed, { ...args, replies: { replies: {} } }), [], 'a failed report belongs to #107')

  const interrupted = ticket({ updatedAt: 'x', assignments: [{ id: 'a3', state: 'ended', endedReason: 'dsh-superagent restarted' }] })
  assert.deepEqual(endNoticesOf(interrupted, { ...args, replies: { replies: {} } }), [], 'an interrupted ending belongs to #107')

  const old = ticket({ updatedAt: 'x', assignments: [{ ...dropped('a4'), endedAt: '2020-01-01T00:00:00.000Z' }] })
  assert.deepEqual(
    endNoticesOf(old, { ...args, endsSince: '2026-12-01T00:00:00.000Z', replies: { replies: {} } }),
    [],
    'an end before endsSince is not notified (upgrade seeding)',
  )

  const ready = ticket({ updatedAt: 'x', assignments: [{ ...dropped('a5'), report: { state: 'ready', summary: 'done' } }] })
  assert.equal(endNoticesOf(ready, { ...args, replies: { replies: {} } }).length, 1, 'a ready report without a reply also notifies')
  ok('endNoticesOf notifies clean endings without a reply, suppresses replied/failed/interrupted/historical ones')
}

async function testSeedingThenOneNotice() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(join(box.queue, 'done'), { recursive: true })
  writeFileSync(join(box.queue, 'done', 'q-alpha.json'), '{}')
  mkdirSync(box.inbox, { recursive: true })
  const api = await fakeApi(box, {
    open: [{ id: 't1', title: 'Alpha 工单', state: 'open', updatedAt: '2026-12-05T06:00:00.000Z' }],
    details: { t1: ticket({ updatedAt: '2026-12-05T06:00:00.000Z', assignments: [dropped('old00000001')] }) },
  })
  try {
    const gh = ghNeverCalled(box)
    const logs = []
    const first = await pollInbox({ root: box.inbox, projectsRoot: box.projects, gh, log: line => logs.push(line), dataRoot: box.data })
    assert.equal(first.ends, 0, `the first scan only seeds: ${JSON.stringify({ first, logs })}`)
    assert.deepEqual(endMessages(box), [], 'the first scan sends nothing')
    const cursor = await readEndCursor(box.data)
    assert.ok(cursor.seededAt !== '', 'the cursor records when it was seeded')
    assert.deepEqual(Object.keys(cursor.handled), ['t1:old00000001'], 'the visible ending is marked as historical')

    // 新的结束：`updatedAt` 变了，详情会被重新取一次。
    api.box = box
    const next = ticket({ updatedAt: '2026-12-05T06:10:00.000Z', assignments: [dropped('old00000001'), dropped('new00000002')] })
    await api.close()
    const api2 = await fakeApi(box, {
      open: [{ id: 't1', title: 'Alpha 工单', state: 'open', updatedAt: '2026-12-05T06:10:00.000Z' }],
      details: { t1: next },
    })
    try {
      const second = await pollInbox({ root: box.inbox, projectsRoot: box.projects, gh, log: line => logs.push(line), dataRoot: box.data })
      assert.equal(second.ends, 1, `the new ending is notified once: ${JSON.stringify({ second, logs })}`)
      const messages = endMessages(box)
      assert.equal(messages.length, 1, 'exactly one letter reached the SPV outbox')
      assert.equal(messages[0].id, 'end-t1-new00000002')
      assert.equal(messages[0].kind, 'reply', 'the synthesized letter reuses the normal result kind')
      assert.equal(messages[0].ticketId, 't1')
      assert.equal(messages[0].thread, 'alpha')
      assert.match(messages[0].text, /ended without a reply from the worker \(report: dropped\)/)
      assert.equal((await listEntries(box.data, { status: 'all' })).total, 0, 'no wca-box anomaly for a clean ending')

      const third = await pollInbox({ root: box.inbox, projectsRoot: box.projects, gh, log: line => logs.push(line), dataRoot: box.data })
      assert.equal(third.ends, 0, 'the third poll sends nothing')
      assert.equal(endMessages(box).length, 1, 'the outbox still holds exactly one letter')
      ok('the first scan seeds history and a later clean ending is notified exactly once')
    } finally {
      await api2.close()
    }
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testRepliedAndDelivered() {
  const box = makeBox()
  const restore = withEnv(box)
  mkdirSync(join(box.queue, 'outbox'), { recursive: true })
  try {
    // worker 自己回过信：`records/spv-replies.json` 里 at >= startedAt。
    mkdirSync(join(box.data, 'records'), { recursive: true })
    writeFileSync(
      join(box.data, 'records', 'spv-replies.json'),
      `${JSON.stringify({ version: 1, seededAt: '2026-12-01T00:00:00.000Z', replies: { t1: { at: '2026-12-05T05:10:00.000Z', kind: 'reply' } } }, null, 2)}\n`,
    )
    writeFileSync(
      join(box.data, 'records', 'end-notices.json'),
      `${JSON.stringify({ version: 1, seededAt: '2026-12-01T00:00:00.000Z', handled: {} }, null, 2)}\n`,
    )
    const repliedCounts = await recordEndNotices({
      tickets: [ticket({ updatedAt: 'x', assignments: [dropped('a1')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      log: () => {},
    })
    assert.equal(repliedCounts.notified, 0, 'a worker reply suppresses the synthesized letter')
    assert.deepEqual(endMessages(box), [], 'nothing was written to the outbox')

    // 游标丢了，但确定性 id 的信还在 outbox：不写第二封。
    rmSync(join(box.data, 'records', 'spv-replies.json'))
    rmSync(join(box.data, 'records', 'end-notices.json'))
    writeFileSync(
      join(box.queue, 'outbox', 'end-t2-a2.json'),
      `${JSON.stringify({ id: 'end-t2-a2', kind: 'reply', thread: 'alpha', text: 'old letter', at: '2026-12-05T06:00:00.000Z', ticketId: 't2' }, null, 2)}\n`,
    )
    const duplicate = await recordEndNotices({
      tickets: [ticket({ id: 't2', updatedAt: 'x', assignments: [dropped('a2')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      log: () => {},
    })
    assert.equal(duplicate.notified, 0, 'the deterministic id prevents a second letter')
    assert.equal(duplicate.duplicates, 0, 'but the fresh cursor seeds before projecting, so nothing is retried')
    assert.equal(endMessages(box).length, 1, 'the outbox still holds one letter')
    ok('a worker reply and an already-written letter each suppress the synthesized one')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testSubspvDirection() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    // 游标已经播种过（升级完成后的稳态），所以这次结束会真的通知。
    mkdirSync(join(box.data, 'records'), { recursive: true })
    writeFileSync(
      join(box.data, 'records', 'end-notices.json'),
      `${JSON.stringify({ version: 1, seededAt: '2026-12-01T00:00:00.000Z', handled: {} }, null, 2)}\n`,
    )
    mkdirSync(join(box.subspv, 'pending'), { recursive: true })
    writeFileSync(join(box.subspv, 'pending', 'q-beta.json'), '{}')
    const counts = await recordEndNotices({
      tickets: [ticket({ id: 't3', updatedAt: 'x', queueId: 'q-beta', thread: 'beta', assignments: [dropped('a3')] })],
      dataRoot: box.data,
      spvQueueDir: box.queue,
      subspvQueueDir: box.subspv,
      log: () => {},
    })
    assert.equal(counts.notified, 1, 'a subspv-dispatched ending is notified too')
    assert.deepEqual(endMessages(box), [], 'it does not go to the SPV outbox')
    const buffered = await readSpvMessages(box.subspv)
    assert.equal(buffered.length, 1, 'it is buffered on the channel spv_subspv_message uses')
    assert.equal(buffered[0].id, 'end-t3-a3')
    assert.match(buffered[0].body, /ended without a reply from the worker/)

    // subspv-consumer 把它交给会话一次；第二次不再重复。
    const prompts = []
    const watch = { prompt: async text => { prompts.push(text) }, ask: async () => {} }
    const logs = []
    const first = await pollSubspv({ root: box.subspv, project: 'tools/alpha', watch, logger: { warn: line => logs.push(line), info: () => {} } })
    assert.deepEqual(first.inbox, ['end-t3-a3'], `the inbox message is delivered: ${JSON.stringify({ first, logs })}`)
    assert.equal(prompts.length, 1, 'the session saw it once')
    assert.match(prompts[0], /ended without a reply from the worker/)
    const second = await pollSubspv({ root: box.subspv, project: 'tools/alpha', watch, logger: { warn: () => {}, info: () => {} } })
    assert.deepEqual(second.inbox, [], 'the delivered flag prevents a second delivery')
    assert.equal(prompts.length, 1, 'the session still saw it once')
    const stamped = JSON.parse(readFileSync(join(box.subspv, 'inbox', '1.json'), 'utf8'))
    assert.ok(stamped.deliveredAt !== undefined, 'the message file records the delivery')
    ok('a subspv-dispatched ending lands on the subspv channel and is delivered to the session once')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testInjectorRecordAndSeed() {
  const box = makeBox()
  mkdirSync(box.data, { recursive: true })
  // 注入器每轮读面板设置/模板；把三个根都指进临时目录，别让真实设置或「票clone 保护」影响这一条。
  const savedEnv = {}
  for (const [key, value] of Object.entries({
    HOME: box.home,
    WHEELCHAIR_AGENT_HOME: box.data,
    SPV_QUEUE_DIR: box.queue,
    SPV_INBOX_DIR: box.inbox,
    DSH_SUPERAGENT_STATE_DIR: box.state,
  })) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  const restoreEnv = () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const root = join(box.base, 'queue')
  const dirs = dirsOf(root)
  await ensureDirs(dirs)
  // 挂载前已投递的一条回信：种子应该把它写进记录。
  await writeMessage(dirs, { id: 'pre-reply', thread: 't9', kind: 'reply', text: '旧回信', at: '2026-12-01T00:00:00.000Z', ticketId: 'tk-seed' })
  mkdirSync(dirs.read, { recursive: true })
  writeFileSync(
    join(dirs.read, 'pre-reply.json'),
    `${JSON.stringify({ id: 'pre-reply', thread: 't9', kind: 'reply', text: '旧回信', at: '2026-12-01T00:00:00.000Z', ticketId: 'tk-seed' }, null, 2)}\n`,
  )
  rmSync(join(dirs.outbox, 'pre-reply.json'), { force: true })

  const injected = []
  let ticks = 0
  const stop = startResultInjector({
    dirs,
    dataRoot: box.data,
    getAgent: () => {
      ticks += 1
      return { id: 'agent' }
    },
    inject: (agent, text, message) => injected.push({ text, message }),
    logger: { warn: () => {} },
    intervalMs: 20,
  })
  try {
    await waitFor(() => ticks >= 1, 'the injector to take its baseline')
    const seeded = await readReplies(box.data)
    assert.equal(seeded.replies['tk-seed']?.at, '2026-12-01T00:00:00.000Z', 'the pre-existing reply seeds the record')
    assert.ok(seeded.seededAt !== '', 'the record is marked seeded')

    await writeMessage(dirs, { id: 'fresh-reply', thread: 't1', kind: 'reply', text: '新回信', at: '2026-12-05T06:00:00.000Z', ticketId: 'tk-1' })
    await waitFor(() => injected.length === 1, 'the fresh reply to be injected')
    // 注入先发生、记录随后异步写入；等记录，别用「已经注入」冒充「已经记录」。
    await waitFor(
      async () => (await readReplies(box.data)).replies['tk-1']?.at === '2026-12-05T06:00:00.000Z',
      'the injection to be recorded',
    )
    const record = await readReplies(box.data)
    assert.equal(record.replies['tk-1']?.at, '2026-12-05T06:00:00.000Z', 'only a real injection is recorded')
    ok('the injector seeds the reply record from delivered messages and records each real injection')
  } finally {
    stop()
    restoreEnv()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function waitFor(predicate, what, timeoutMs = 3000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const poll = async () => {
      let value
      try {
        value = await predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (value === true) {
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out waiting for ${what}`))
        return
      }
      setTimeout(poll, 10)
    }
    poll()
  })
}

testPureSelector()
await testSeedingThenOneNotice()
await testRepliedAndDelivered()
await testSubspvDirection()
await testInjectorRecordAndSeed()
console.log(`\n${PASS.length} passed`)
