#!/usr/bin/env node
/**
 * tests/test-outbox-prune.mjs — `undelivered` 只数“投得出去”的结果，以及 `outbox prune` 的安全边界。
 *
 * 覆盖：
 *   - 真文件系统上挂载注入器：挂载前就在 outbox 的结果被移进 `outbox/read/superseded/`，保留原文件名和
 *     who/when/why 标记，`unreadMessages()` 与 `queue_wca_status` 的 `undelivered` 都不再数它；
 *   - `planOutboxPrune()` 只把「工单已结束」或「线程没有 open 工单」的陈旧结果标为 archive，新消息、
 *     open 工单、以及 open 线程上的无 ticketId 消息都保留；
 *   - 工单库读不到时全部保留（unknown 不等于可清理）；
 *   - `applyOutboxPrune()` 才真正搬文件，保留原文件名并把 reason 写进标记；dry-run 一个字节都不动；
 *   - CLI 接线：默认 dry-run，`--apply` 才归档，`--apply` 与 `--dry-run` 同时给出是用法错误（exit 2）。
 *
 * 全部在 mkdtemp 沙箱里跑；`HOME` / `WHEELCHAIR_AGENT_HOME` / `DSH_SUPERAGENT_STATE_DIR` 都指向临时目录。
 *
 * 用法：node tests/test-outbox-prune.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { dirsOf, ensureDirs, writeMessage } from '../src/shared/queue.js'
import { startResultInjector } from '../src/spv/injector.js'
import {
  applyOutboxPrune,
  olderThanCutoff,
  planOutboxPrune,
  pruneTargets,
} from '../src/spv/outbox-prune.js'
import { unreadMessages } from '../src/spv/outbox.js'
import { queueStatusTool } from '../src/spv/queue-status.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(ROOT, 'bin', 'wheelchair-agent.mjs')
const DAY = 86_400_000
const NOW = Date.now()

let passed = 0
function test(name, fn) {
  return (async () => {
    try {
      await fn()
      passed += 1
      console.log(`PASS ${name}`)
    } catch (error) {
      console.error(`FAIL ${name}`)
      console.error(error?.stack ?? error)
      process.exitCode = 1
    }
  })()
}

function ok(name, condition, detail) {
  if (condition === true) return
  throw new Error(`${name}${detail === undefined ? '' : `: ${detail}`}`)
}

async function waitFor(predicate, what, timeoutMs = 3000) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-outbox-prune-'))
  const box = {
    base,
    home: join(base, 'home'),
    dsh: join(base, 'dsh'),
    data: join(base, 'data'),
    stateRoot: join(base, 'state'),
    state: join(base, 'state', 'tools-alpha'),
    queue: join(base, 'state', 'tools-alpha', 'spv'),
  }
  for (const dir of [box.home, box.dsh, box.data, box.state]) await mkdir(dir, { recursive: true })
  box.env = {
    HOME: box.home,
    DSH_HOME: box.dsh,
    WHEELCHAIR_AGENT_HOME: box.data,
    DSH_SUPERAGENT_STATE_DIR: box.stateRoot,
  }
  return box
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

function at(agoMs) {
  return new Date(NOW - agoMs).toISOString()
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function outboxJsonNames(dirs) {
  return (await readdir(dirs.outbox)).filter(name => name.endsWith('.json')).sort()
}

// ------------------------------------------------------------ baseline archive

await test('a pre-mount result is archived and no longer counted as undelivered', async () => {
  const box = await sandbox()
  const dirs = dirsOf(box.queue)
  await ensureDirs(dirs)
  await writeMessage(dirs, {
    id: 'stranded',
    kind: 'reply',
    thread: 'old-thread',
    ticketId: 'tk-gone',
    at: at(30 * DAY),
    text: '这条是 2026-11 的旧结果，会话重启后永远投不出去',
  })
  ok('the result starts in the outbox', (await unreadMessages(dirs)).length === 1)

  const savedEnv = {}
  for (const [key, value] of Object.entries(box.env)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  const injected = []
  const warnings = []
  const stop = startResultInjector({
    dirs,
    getAgent: () => undefined,
    inject: (agent, text, message) => injected.push({ agent, text, message }),
    logger: { warn: (...parts) => warnings.push(parts.join(' ')) },
    intervalMs: 20,
  })
  try {
    await waitFor(async () => existsSync(join(dirs.read, 'superseded', 'stranded.json')), 'the baseline archive')
    ok('nothing is injected from the baseline', injected.length === 0, `${injected.length} injected`)
    ok('the baseline is no longer unread', (await unreadMessages(dirs)).length === 0)
    ok('the original filename is kept', (await readdir(join(dirs.read, 'superseded'))).includes('stranded.json'))
    const marker = await readJson(join(dirs.read, 'superseded', 'meta', 'stranded.json.meta.json'))
    ok('the marker records who', marker.by === 'spv injector', JSON.stringify(marker))
    ok('the marker records when', typeof marker.at === 'string' && Number.isFinite(Date.parse(marker.at)), JSON.stringify(marker))
    ok('the marker records why', /baseline/.test(String(marker.reason)), JSON.stringify(marker))

    const saved = {}
    for (const key of Object.keys(box.env)) {
      saved[key] = process.env[key]
      process.env[key] = box.env[key]
    }
    try {
      const status = queueStatusTool({ config: { queueDir: box.queue } })
      const value = await status.execute({}, { agent: { id: 'status-agent' } })
      ok('undelivered is 0 after the archive', value.deployments[0].undelivered === 0, JSON.stringify(value.deployments[0]))
      const text = status.output.render({}, value)[0].text
      ok('the human status line says 0 undelivered', /\b0 undelivered\b/.test(text), text)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    ok('archiving does not warn', warnings.length === 0, warnings.join(' | '))
  } finally {
    stop()
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(box.base, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------ prune classification

await test('prune classifies ended tickets and dead threads, and dry-run moves nothing', async () => {
  const box = await sandbox()
  const dirs = dirsOf(box.queue)
  await ensureDirs(dirs)
  const db = join(box.state, 'orchestrator.sqlite')
  writeTicketDatabase(db, [
    { id: 't-ended', title: 'ended ticket', thread: 'ended-thread', ended: { at: at(20 * DAY), by: 'human', outcome: 'closed' } },
    { id: 't-open', title: 'open ticket', thread: 'open-thread', createdAt: at(40 * DAY) },
  ])

  const messages = [
    ['ended-old.json', { id: 'ended-old', kind: 'reply', thread: 'ended-thread', ticketId: 't-ended', at: at(10 * DAY) }],
    ['open-old.json', { id: 'open-old', kind: 'reply', thread: 'open-thread', ticketId: 't-open', at: at(10 * DAY) }],
    ['open-new.json', { id: 'open-new', kind: 'reply', thread: 'ended-thread', ticketId: 't-ended', at: at(3_600_000) }],
    ['dead-old.json', { id: 'dead-old', kind: 'notice', thread: 'dead-thread', at: at(10 * DAY) }],
    ['alive-old.json', { id: 'alive-old', kind: 'notice', thread: 'open-thread', at: at(10 * DAY) }],
    ['missing-ticket.json', { id: 'missing-ticket', kind: 'reply', thread: 'dead-thread', ticketId: 't-gone', at: at(10 * DAY) }],
  ]
  for (const [name, message] of messages) await writeMessage(dirs, { ...message, id: name.replace(/\.json$/, '') })

  const cutoff = olderThanCutoff('7d', NOW)
  const plan = await planOutboxPrune({
    targets: [{ project: 'tools/alpha', queueDir: box.queue, stateDir: box.state }],
    cutoff,
  })
  const byName = new Map(plan.entries.map(entry => [entry.name, entry]))
  ok('ended ticket is archived', byName.get('ended-old.json')?.action === 'archive', JSON.stringify(byName.get('ended-old.json')))
  ok('open ticket is kept', byName.get('open-old.json')?.action === 'keep', JSON.stringify(byName.get('open-old.json')))
  ok('new result on an ended ticket is kept', byName.get('open-new.json')?.action === 'keep', JSON.stringify(byName.get('open-new.json')))
  ok('dead thread is archived', byName.get('dead-old.json')?.action === 'archive', JSON.stringify(byName.get('dead-old.json')))
  ok('live thread is kept', byName.get('alive-old.json')?.action === 'keep', JSON.stringify(byName.get('alive-old.json')))
  ok('missing ticket on a dead thread is archived', byName.get('missing-ticket.json')?.action === 'archive', JSON.stringify(byName.get('missing-ticket.json')))
  ok('dry-run leaves every file in the outbox', (await outboxJsonNames(dirs)).length === messages.length)
  await rm(box.base, { recursive: true, force: true })
})

await test('an unavailable ticket database keeps every candidate', async () => {
  const box = await sandbox()
  const dirs = dirsOf(box.queue)
  await ensureDirs(dirs)
  await writeMessage(dirs, { id: 'old', kind: 'reply', thread: 'main', ticketId: 't-1', at: at(30 * DAY) })
  const plan = await planOutboxPrune({
    targets: [{ project: 'tools/alpha', queueDir: box.queue, stateDir: box.state }],
    cutoff: olderThanCutoff('7d', NOW),
  })
  ok('one candidate is listed', plan.entries.length === 1)
  ok('it is kept', plan.entries[0].action === 'keep')
  ok('the reason says the ticket state is unavailable', /ticket state unavailable/.test(plan.entries[0].reason), plan.entries[0].reason)
  await rm(box.base, { recursive: true, force: true })
})

await test('apply archives only the eligible entries and leaves the rest', async () => {
  const box = await sandbox()
  const dirs = dirsOf(box.queue)
  await ensureDirs(dirs)
  writeTicketDatabase(join(box.state, 'orchestrator.sqlite'), [
    { id: 't-ended', title: 'ended ticket', thread: 'ended-thread', ended: { at: at(20 * DAY), by: 'human', outcome: 'closed' } },
    { id: 't-open', title: 'open ticket', thread: 'open-thread', createdAt: at(40 * DAY) },
  ])
  await writeMessage(dirs, { id: 'ended-old', kind: 'reply', thread: 'ended-thread', ticketId: 't-ended', at: at(10 * DAY) })
  await writeMessage(dirs, { id: 'open-old', kind: 'reply', thread: 'open-thread', ticketId: 't-open', at: at(10 * DAY) })
  await writeMessage(dirs, { id: 'dead-old', kind: 'notice', thread: 'dead-thread', at: at(10 * DAY) })

  const plan = await planOutboxPrune({
    targets: [{ project: 'tools/alpha', queueDir: box.queue, stateDir: box.state }],
    cutoff: olderThanCutoff('7d', NOW),
  })
  const archived = await applyOutboxPrune(plan.entries, { at: new Date(NOW).toISOString() })
  ok('two entries are archived', archived === 2, `${archived}`)
  ok('the open result stays in the outbox', (await outboxJsonNames(dirs)).join() === 'open-old.json', (await outboxJsonNames(dirs)).join())
  const superseded = (await readdir(join(dirs.read, 'superseded'))).filter(name => name.endsWith('.json')).sort()
  ok('eligible results keep their original filenames', superseded.join() === 'dead-old.json,ended-old.json', superseded.join())
  const marker = await readJson(join(dirs.read, 'superseded', 'meta', 'ended-old.json.meta.json'))
  ok('the marker records the prune reason', /ticket t-ended ended/.test(marker.reason), marker.reason)
  ok('the marker records the prune command', marker.by === 'wheelchair-agent outbox prune', marker.by)
  ok('the kept result is untouched', existsSync(join(dirs.outbox, 'open-old.json')))
  await rm(box.base, { recursive: true, force: true })
})

// ------------------------------------------------------------ CLI wiring

function cli(box, args) {
  const env = { ...process.env, ...box.env }
  delete env.SPV_QUEUE_DIR
  return spawnSync(process.execPath, [CLI, ...args], { cwd: box.base, encoding: 'utf8', env })
}

await test('the CLI defaults to dry-run and only --apply moves files', async () => {
  const box = await sandbox()
  const dirs = dirsOf(box.queue)
  await ensureDirs(dirs)
  await writeFile(
    join(box.data, 'deployments.json'),
    `${JSON.stringify(
      {
        version: 1,
        deployments: [
          {
            project: 'tools/alpha',
            profile: 'wca',
            stateDir: box.state,
            queueDir: box.queue,
            port: null,
            installedSha: null,
          },
        ],
      },
      null,
      2,
    )}\n`,
  )
  writeTicketDatabase(join(box.state, 'orchestrator.sqlite'), [
    { id: 't-ended', title: 'ended ticket', thread: 'ended-thread', ended: { at: at(20 * DAY), by: 'human', outcome: 'closed' } },
  ])
  await writeMessage(dirs, { id: 'ended-old', kind: 'reply', thread: 'ended-thread', ticketId: 't-ended', at: at(10 * DAY) })

  const dry = cli(box, ['outbox', 'prune', '--json'])
  ok('dry-run exits 0', dry.status === 0, dry.stderr)
  const plan = JSON.parse(dry.stdout)
  ok('dry-run says it is a dry run', plan.dryRun === true, dry.stdout)
  ok('the ended result is eligible', plan.entries.some(entry => entry.name === 'ended-old.json' && entry.action === 'archive'))
  ok('dry-run leaves the file in the outbox', existsSync(join(dirs.outbox, 'ended-old.json')))

  const applied = cli(box, ['outbox', 'prune', '--apply', '--json'])
  ok('apply exits 0', applied.status === 0, applied.stderr)
  const result = JSON.parse(applied.stdout)
  ok('apply reports one archived message', result.archived === 1, applied.stdout)
  ok('apply moves the file', !existsSync(join(dirs.outbox, 'ended-old.json')) && existsSync(join(dirs.read, 'superseded', 'ended-old.json')))

  const contradictory = cli(box, ['outbox', 'prune', '--apply', '--dry-run'])
  ok('--apply and --dry-run together are a usage error', contradictory.status === 2, `${contradictory.status}: ${contradictory.stderr}`)
  ok('the usage error never touches files', existsSync(join(dirs.read, 'superseded', 'ended-old.json')))
  await rm(box.base, { recursive: true, force: true })
})

await test('pruneTargets covers the main and subspv outboxes with the deployment state dir', async () => {
  const box = await sandbox()
  const targets = pruneTargets({
    roots: [{ project: 'tools/alpha', root: box.queue }],
    deployments: [{ project: 'tools/alpha', stateDir: box.state, queueDir: box.queue }],
  })
  ok('two targets are produced', targets.length === 2, JSON.stringify(targets))
  ok('the main outbox is included', targets[0].queueDir === box.queue)
  ok('the subspv outbox is included', targets[1].queueDir === join(dirname(box.queue), 'subspv'))
  ok('both carry the deployment state dir', targets.every(target => target.stateDir === box.state))
  await rm(box.base, { recursive: true, force: true })
})

if (process.exitCode === undefined) {
  console.log(`\n${passed} test(s) passed`)
}
