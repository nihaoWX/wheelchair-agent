/**
 * 自定义工具的输出收敛（#tool-output）：
 *   - outbox 里 185 条 acknowledgement + 15 条结果，`queue_wca_status` 默认 ≤15 行且不出现 ack；
 *     `json` 才给全量，归档后 ack 进 `outbox/acknowledged/`、结果一条不少；
 *   - `wca_box_list` 默认 ≤10 行，只给未解决计数 + 最多 5 条 anomaly；`json` 才给全量；
 *   - 上限是承重的：去掉 ack 过滤/行数截断，下面的行数断言就会红。
 *
 * 全部在 mkdtemp 沙箱里跑：HOME、WHEELCHAIR_AGENT_HOME、DSH_SUPERAGENT_STATE_DIR 都指到临时目录。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { addEntry, listEntries, resolveBoxRoot, resolveEntry } from '../src/shared/box.js'
import { boxListTool } from '../src/shared/box-tools.js'
import { defineSpvTools } from '../src/spv/tools.js'
import { archiveNonDeliverable, unreadMessages } from '../src/spv/outbox.js'
import { dirsOf, ensureDirs, writeMessage } from '../src/shared/queue.js'

const ENV_KEYS = ['WHEELCHAIR_AGENT_HOME', 'DSH_SUPERAGENT_STATE_DIR', 'SPV_QUEUE_DIR', 'HOME', 'DSH_HOME']
const saved = {}
for (const key of ENV_KEYS) saved[key] = process.env[key]

const base = await mkdtemp(join(tmpdir(), 'wca-tool-output-'))
const box = {
  base,
  home: join(base, 'home'),
  dsh: join(base, 'dsh'),
  data: join(base, 'data'),
  state: join(base, 'dsh', 'state', 'superagent'),
  queue: join(base, 'queues', 'alpha', 'spv'),
}
for (const dir of [box.home, box.dsh, box.data, box.state]) await mkdir(dir, { recursive: true })
process.env.HOME = box.home
process.env.DSH_HOME = box.dsh
process.env.WHEELCHAIR_AGENT_HOME = box.data
process.env.DSH_SUPERAGENT_STATE_DIR = box.state
delete process.env.SPV_QUEUE_DIR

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

await writeFile(
  join(box.data, 'deployments.json'),
  JSON.stringify({
    version: 1,
    deployments: [
      {
        project: 'tools/alpha',
        profile: 'superagent',
        stateDir: dirname(box.queue),
        queueDir: box.queue,
        port: null,
        installedSha: null,
      },
      // 19 empty deployments make the default line count cross 15, so raising the cap turns this red.
      ...Array.from({ length: 19 }, (_, index) => ({
        project: `tools/e${index}`,
        profile: 'superagent',
        stateDir: join('/tmp', `wca-e${index}`),
        queueDir: join('/tmp', `wca-e${index}`, 'spv'),
        port: null,
        installedSha: null,
      })),
    ],
  }, null, 2),
)
const statusTool = () => {
  const tool = defineSpvTools(box.state, {}, {}).find(item => item.name === 'queue_wca_status')
  assert.ok(tool, 'queue_wca_status is registered')
  return tool
}

await test('status archives acknowledgements and keeps the default to a summary', async () => {
  const dirs = dirsOf(box.queue)
  await ensureDirs(dirs)
  for (let index = 0; index < 185; index += 1) {
    await writeMessage(dirs, {
      id: `ack-${index}`,
      thread: 'main',
      kind: 'acknowledgement',
      text: `acknowledgement ${index}`,
      at: new Date().toISOString(),
    })
  }
  for (let index = 0; index < 15; index += 1) {
    await writeMessage(dirs, {
      id: `result-${index}`,
      thread: 'main',
      kind: index < 9 ? 'reply' : 'notice',
      text: `result ${index}`,
      at: new Date().toISOString(),
    })
  }

  // 归档前 acknowledgement 就不算未读（CLI status 也走这个函数）。
  assert.equal((await unreadMessages(dirs)).length, 15, 'acknowledgements never count as unread')

  const tool = statusTool()
  const value = await tool.execute({})
  const text = tool.output.render({}, value)[0].text
  assert.ok(text.split('\n').length <= 15, `default status is short:\n${text}`)
  assert.ok(Buffer.byteLength(text) <= 1536, `default status is compact:\n${text}`)
  assert.match(text, /15 unread actionable, 15 undelivered, working unknown/)
  assert.ok(!/0 running/.test(text), 'without a ticket database the count is unknown, not 0')
  assert.ok(!/ack-\d/.test(text), 'acknowledgements are never listed as unread')
  assert.match(text, /not setup: tools\/alpha — deployment has no port/, 'a not-setup deployment is flagged')
  assert.match(text, /… \d+ more; use --thread\/--kind\/--since/, 'overflow says how many and how to expand')

  const full = await tool.execute({ json: true })
  const parsed = JSON.parse(tool.output.render({ json: true }, full)[0].text)
  assert.equal(parsed.unread.length, 15, 'json carries every actionable unread')
  assert.ok(parsed.unread.every(item => item.kind !== 'acknowledgement'))

  const outbox = await readdir(dirs.outbox)
  assert.equal(outbox.filter(name => name.endsWith('.json')).length, 15, 'only results remain in outbox/')
  assert.equal((await readdir(join(dirs.outbox, 'acknowledged'))).length, 185, 'all acknowledgements are archived')
  assert.equal(await archiveNonDeliverable(dirs), 0, 'archiving is idempotent')

  // The old subspv slot ledger still says three tasks; the deployment line must now come from the
  // ticket store, so keeping the ledger here makes a regression back to runningOf() turn this red.
  await mkdir(join(dirname(box.queue), 'subspv'), { recursive: true })
  await writeFile(
    join(dirname(box.queue), 'subspv', 'state.json'),
    JSON.stringify({
      running: ['a', 'b', 'c'],
      waiting: [],
      tasks: {
        a: { state: 'processing' },
        b: { state: 'processing' },
        c: { state: 'queued-to-subspv' },
      },
    }),
  )
  const now = Date.now()
  const database = new DatabaseSync(join(dirname(box.queue), 'orchestrator.sqlite'))
  database.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const insert = database.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)')
  for (const id of ['ticket-1', 'ticket-2']) {
    insert.run(id, JSON.stringify({
      id,
      title: id,
      channels: [{ thread: 'main', address: { thread: 'main' } }],
      assignments: [{
        id: `${id}-a1`,
        state: 'running',
        createdAt: new Date(now - 3_600_000).toISOString(),
        startedAt: new Date(now - 3_600_000).toISOString(),
        report: { state: 'ready', at: new Date(now - 60_000).toISOString() },
      }],
      updatedAt: new Date(now).toISOString(),
    }))
  }
  database.close()
  const running = await tool.execute({})
  assert.match(tool.output.render({}, running)[0].text, /15 unread actionable, 15 undelivered, 0 working \(0 waiting-for-trigger, 2 ready-for-review, 0 needs-person, 0 failed, 0 queued\)/)

  const listed = await tool.execute({ unread: true, limit: 10 })
  const listedText = tool.output.render({ unread: true, limit: 10 }, listed)[0].text
  assert.ok(listedText.split('\n').length <= 40, 'expanded listing still honors the hard cap')
  assert.match(listedText, /… and 5 more \(raise --limit\)/)
})

await test('box list defaults to a short summary and expands only on request', async () => {
  const root = resolveBoxRoot({ env: process.env }).root
  for (let index = 0; index < 12; index += 1) {
    await addEntry(root, { kind: 'anomaly', title: `boom ${index}`, detail: `anomaly ${index}` })
  }
  let resolvedTitle
  for (let index = 0; index < 12; index += 1) {
    const entry = await addEntry(root, { kind: 'todo', title: `todo ${index}` })
    if (index === 11) resolvedTitle = entry.title
  }
  const open = await resolveBoxRoot({ env: process.env }).root
  const todos = (await import('../src/shared/box.js')).listEntries
  const listed = await todos(open, { kind: 'todo', status: 'open', limit: 50 })
  await resolveEntry(root, { id: listed.entries[0].id, note: 'done' })

  const tool = boxListTool({ boxRoot: () => root })
  const value = await tool.execute({})
  const lines = value.text.split('\n')
  assert.ok(lines.length <= 10, `default box list is short:\n${value.text}`)
  assert.match(value.text, /unresolved=23 \(12 anomalies\)/)
  assert.ok(!value.text.includes("resolved 1"), "resolved counts stay out of the default")
  assert.match(value.text, /boom 11/)
  assert.ok(!value.text.includes(resolvedTitle), 'resolved entries stay out of the default')
  assert.equal((await tool.execute({})).new, 0, 'the reminder cursor advanced once')

  const full = JSON.parse((await tool.execute({ json: true })).text)
  assert.equal(full.unresolved, 23)
  assert.equal(full.anomalies.length, 12)
  assert.equal(full.entries.length, 24)
  assert.equal(full.resolved, 1)
  assert.equal(full.truncated, false)

  assert.match(value.text, /… 7 more anomalies; use --all/)

  const all = await tool.execute({ all: true, limit: 20 })
  assert.match(all.text, /20 of 24/)
  assert.ok(all.text.includes(resolvedTitle), '--all includes the resolved entry')

  // 已解决的 anomaly 不能继续算进 failed 提醒：把 12 条里的 1 条 resolve 掉，摘要必须报 11。
  const openAnomalies = await listEntries(root, { kind: 'anomaly', status: 'open', limit: 20 })
  await resolveEntry(root, { id: openAnomalies.entries[0].id, note: 'fixed' })
  const status = statusTool()
  const statusText = status.output.render({}, await status.execute({}))[0].text
  assert.match(statusText, /failed: 11 unresolved worker failure record/)
})

for (const key of ENV_KEYS) {
  if (saved[key] === undefined) delete process.env[key]
  else process.env[key] = saved[key]
}
await rm(base, { recursive: true, force: true })
if (failed) process.exitCode = 1
else console.log('ok (tool output summary)')
