#!/usr/bin/env node
/**
 * tests/test-injector.mjs：结果注入器的 **JS 壳** 证据。
 *
 * 数据面（基线、抢占、模板、去重、合成结果延迟、回信记录）的语义测试在 Rust
 * `crates/wca-core/src/inject.rs`；这里只验证 JS 侧仅剩的生命周期与 dsh 动作：
 *   - 每条注入消息都是统一 `source: {kind: 'wca', form: 'notice', channel, summary, ...}`
 *     的用户消息（`role: 'user'`，`content` 一段文本），按 worker / subspv 分 channel；
 *   - `agent.followup(...)` 是默认注入动作，自定义 `inject` 收到 Rust 的 delivery；
 *   - 挂载前已有的旧结果不投递（基线由 Rust 在 mount 时建立），新结果投递一次并搬进 read；
 *   - 没有 agent 时不消费、只告警一次，agent 出现后补投；
 *   - 注入失败时请 core 把已消费文件搬回 outbox（requeue），下一轮重投；
 *   - stop() 之后不再读取；stop() 发生在同一批回调中间时，其余已 claim 的结果被 requeue 回 outbox；
 *   - 部署队列在运行中新增时无需重启即可被下一轮发现。
 *
 * 用法：node tests/test-injector.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { dirsOf, ensureDirs } from '../src/shared/queue.js'
import { wcaMessage, formatResult, startResultInjector } from '../src/spv/injector.js'
import { waitFor } from './lib/wait.mjs'

const INTERVAL_MS = 20
const TIMEOUT_MS = 4000

// The injector re-reads the panel settings from the state dir on every tick. Pin it to a fresh
// empty directory so a real user settings file can never change these assertions.
const HERMETIC_STATE = await mkdtemp(join(tmpdir(), 'wheelchair-agent-injector-state-'))
const SAVED = {
  stateDir: process.env.DSH_SUPERAGENT_STATE_DIR,
  home: process.env.WHEELCHAIR_AGENT_HOME,
}
process.env.DSH_SUPERAGENT_STATE_DIR = HERMETIC_STATE
process.env.WHEELCHAIR_AGENT_HOME = join(HERMETIC_STATE, 'data')

const SANDBOXES = []
async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-injector-'))
  SANDBOXES.push(base)
  const root = join(base, 'spv')
  const dirs = dirsOf(root)
  await ensureDirs(dirs)
  const data = join(base, 'data')
  await mkdir(data, { recursive: true })
  return { base, root, dirs, data }
}

async function write(dir, name, message) {
  await writeFile(join(dir.outbox, name), JSON.stringify(message))
}

const msg = (id, kind, text, extra = {}) => ({
  id, kind, thread: 'main', at: '2026-12-05T06:00:00.000Z', text, ...extra,
})

function fakeAgent() {
  const agent = { followups: [], followup(message) { this.followups.push(message) } }
  return agent
}

function start(box, options = {}) {
  const warnings = []
  const checks = { count: 0 }
  const stop = startResultInjector({
    queues: [{ root: box.root, project: 'tools/demo' }],
    getAgent: () => {
      checks.count += 1
      return options.agent ?? undefined
    },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    intervalMs: INTERVAL_MS,
    home: join(box.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: box.data,
    ...options,
  })
  return { stop, warnings, checks }
}

async function testMessageShape() {
  const message = wcaMessage({
    id: 'spv-result-1',
    text: 'hello',
    channel: 'worker-result',
    summary: 'worker-result: reply on thread "main"',
    thread: 'main',
    ticketId: 'tk-1',
    project: 'tools/demo',
  })
  assert.deepEqual(message, {
    id: 'spv-result-1',
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    source: {
      kind: 'wca',
      form: 'notice',
      channel: 'worker-result',
      summary: 'worker-result: reply on thread "main"',
      thread: 'main',
      ticketId: 'tk-1',
      project: 'tools/demo',
    },
  })
  assert.equal(wcaMessage({ id: 'x', text: 't', channel: 'cron-brief' }).source.summary, 'cron-brief')
  assert.equal(wcaMessage({ id: 'x', text: 't' }).source.channel, 'worker-result')
  const bounded = wcaMessage({ id: 'x', text: 't', channel: 'c', summary: 's'.repeat(300) })
  assert.equal(bounded.source.summary.length, 120)
  assert.ok(bounded.source.summary.endsWith('…'))
  assert.equal('thread' in wcaMessage({ id: 'x', text: 't' }).source, false)
}

async function testDefaultInjectUsesWcaSource() {
  const box = await sandbox()
  const agent = fakeAgent()
  const run = start(box, { agent })
  try {
    await write(box.dirs, 'r1.json', msg('r1', 'reply', 'hello', { ticketId: 'tk-1' }))
    await waitFor(() => agent.followups.length === 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'default inject' })
    const injected = agent.followups[0]
    assert.equal(injected.id, 'spv-result-r1')
    assert.equal(injected.role, 'user')
    assert.deepEqual(injected.content, [{ type: 'text', text: '[spv] reply on thread "main" (ticket tk-1):\nhello' }])
    assert.equal(injected.source.kind, 'wca')
    assert.equal(injected.source.form, 'notice')
    assert.equal(injected.source.channel, 'worker-result')
    assert.equal(injected.source.thread, 'main')
    assert.equal(injected.source.ticketId, 'tk-1')
    assert.equal(injected.source.project, 'tools/demo')
    assert.equal(injected.source.summary, 'worker-result: reply on thread "main" (ticket tk-1) · tools/demo')
    assert.deepEqual(run.warnings, [])
    await readFile(join(box.dirs.read, 'r1.json'), 'utf8')
  } finally {
    run.stop()
  }
}

async function testSubspvChannels() {
  const box = await sandbox()
  const agent = fakeAgent()
  const run = start(box, {
    agent,
    queues: [{ root: box.root, stream: 'subspv', project: 'tools/demo' }],
  })
  try {
    await write(box.dirs, 'report.json', msg('report', 'report', 'report text', { taskId: 'task-1' }))
    await write(box.dirs, 'question.json', msg('question', 'question', undefined, { body: 'which branch?', deadlineAt: '2026-01-01T11:00:00.000Z' }))
    await write(box.dirs, 'reply.json', msg('reply', 'reply', 'reply text', { ticketId: 'tk-1' }))
    await waitFor(() => agent.followups.length === 3, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'three subspv channels' })
    const byId = id => agent.followups.find(message => message.id === `spv-result-${id}`)
    assert.equal(byId('report').source.channel, 'subspv-report')
    assert.equal(byId('question').source.channel, 'subspv-question')
    assert.equal(byId('reply').source.channel, 'subspv-result')
    assert.match(byId('question').content[0].text, /which branch\?/)
    assert.match(byId('question').content[0].text, /\[question deadline: 2026-01-01T11:00:00\.000Z\]/)
    assert.equal(byId('report').source.kind, 'wca')
  } finally {
    run.stop()
  }
}

async function testBaselineIsNotReplayed() {
  const box = await sandbox()
  await write(box.dirs, 'old.json', msg('old', 'reply', 'old result', { ticketId: 'tk-old' }))
  const agent = fakeAgent()
  const run = start(box, { agent })
  try {
    // A new session's synchronous mount baselines everything already in the outbox (the same
    // rule as a process restart); let one tick pass to prove nothing is delivered.
    await waitFor(() => run.checks.count >= 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'first tick' })
    assert.equal(agent.followups.length, 0)
    await waitFor(
      async () => {
        try {
          await readFile(join(box.dirs.read, 'superseded', 'old.json'), 'utf8')
          return true
        } catch {
          return false
        }
      },
      { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'baseline archived' },
    )
    await write(box.dirs, 'new.json', msg('new', 'reply', 'new result', { ticketId: 'tk-new' }))
    await waitFor(() => agent.followups.length === 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'new result' })
    assert.match(agent.followups[0].content[0].text, /new result/)
  } finally {
    run.stop()
  }
}

async function testNoAgentWarnsOnceThenDeliversWhenAgentAppears() {
  const box = await sandbox()
  const agent = fakeAgent()
  const current = { agent: undefined }
  const warnings = []
  const stop = startResultInjector({
    queues: [{ root: box.root, project: 'tools/demo' }],
    getAgent: () => current.agent,
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    intervalMs: INTERVAL_MS,
    home: join(box.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: box.data,
  })
  try {
    await write(box.dirs, 'r1.json', msg('r1', 'reply', 'hello'))
    await waitFor(() => warnings.length === 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'missing-agent warning' })
    assert.match(warnings[0], /还没有会话句柄/)
    // Still in outbox: no agent means no consumption.
    await readFile(join(box.dirs.outbox, 'r1.json'), 'utf8')
    current.agent = agent
    await waitFor(() => agent.followups.length === 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'delivery once agent exists' })
    await new Promise(resolve => setTimeout(resolve, INTERVAL_MS * 3))
    assert.equal(warnings.length, 1, 'the missing-agent warning is emitted once')
  } finally {
    stop()
  }
}

async function testFailedHandoverIsRequeuedAndRetried() {
  const box = await sandbox()
  const agent = fakeAgent()
  let attempts = 0
  const injected = []
  let stop
  const warnings = []
  stop = startResultInjector({
    queues: [{ root: box.root, project: 'tools/demo' }],
    getAgent: () => agent,
    inject: (_agent, text, message, delivery) => {
      attempts += 1
      if (attempts === 1) throw new Error('stale session handle')
      injected.push({ text, message, delivery })
    },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    intervalMs: INTERVAL_MS,
    home: join(box.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: box.data,
  })
  try {
    await write(box.dirs, 'r1.json', msg('r1', 'reply', 'hello'))
    await waitFor(() => injected.length === 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'retry after requeue' })
    assert.equal(attempts, 2)
    assert.equal(injected[0].delivery.channel, 'worker-result')
    assert.ok(warnings.some(line => line.includes('could not hand over r1.json')))
    assert.ok(warnings.some(line => line.includes('requeued for the next tick')))
    await readFile(join(box.dirs.read, 'r1.json'), 'utf8')
    await assert.rejects(readFile(join(box.dirs.outbox, 'r1.json'), 'utf8'), /ENOENT/)
  } finally {
    stop?.()
  }
}

async function testStopStopsTicksAndDoesNotConsume() {
  const box = await sandbox()
  const agent = fakeAgent()
  let checks = 0
  const stop = startResultInjector({
    queues: [{ root: box.root, project: 'tools/demo' }],
    getAgent: () => {
      checks += 1
      return agent
    },
    logger: { warn() {} },
    intervalMs: INTERVAL_MS,
    home: join(box.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: box.data,
  })
  stop()
  const frozen = checks
  await write(box.dirs, 'after-stop.json', msg('after', 'reply', 'after stop'))
  await new Promise(resolve => setTimeout(resolve, INTERVAL_MS * 4))
  assert.equal(checks, frozen, 'no tick after stop')
  assert.equal(agent.followups.length, 0)
  await readFile(join(box.dirs.outbox, 'after-stop.json'), 'utf8')
}

async function testStopInsideCallbackRequeuesTheRestOfTheBatch() {
  const box = await sandbox()
  const agent = fakeAgent()
  const delivered = []
  let stop
  stop = startResultInjector({
    queues: [{ root: box.root, project: 'tools/demo' }],
    getAgent: () => agent,
    inject: (_agent, text, message, delivery) => {
      delivered.push(delivery.messageId)
      if (delivered.length === 1) stop()
    },
    logger: { warn() {} },
    intervalMs: INTERVAL_MS,
    home: join(box.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: box.data,
  })
  await write(box.dirs, 'a.json', msg('a', 'reply', 'first'))
  await write(box.dirs, 'b.json', msg('b', 'reply', 'second'))
  await waitFor(() => delivered.length === 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'first delivery' })
  await waitFor(
    async () => {
      try {
        await readFile(join(box.dirs.outbox, 'b.json'), 'utf8')
        return true
      } catch {
        return false
      }
    },
    { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'the rest of the batch requeued after stop' },
  )
  assert.deepEqual(delivered, ['a'])
  await readFile(join(box.dirs.read, 'a.json'), 'utf8')
  await assert.rejects(readFile(join(box.dirs.read, 'b.json'), 'utf8'), /ENOENT/)
  assert.equal(agent.followups.length, 0, 'the test inject callback replaced followup')
}

async function testQueuesAddedAtRuntimeArePickedUp() {
  const boxA = await sandbox()
  const boxB = await sandbox()
  const agent = fakeAgent()
  const warnings = []
  const queues = [{ root: boxA.root, project: 'tools/a' }]
  const stop = startResultInjector({
    queuesOf: () => queues,
    getAgent: () => agent,
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    intervalMs: INTERVAL_MS,
    home: join(boxA.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: boxA.data,
  })
  try {
    await write(boxA.dirs, 'a.json', msg('a', 'reply', 'from a'))
    await waitFor(() => agent.followups.length === 1, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'first deployment' })

    queues.push({ root: boxB.root, project: 'tools/b' })
    // Like the old shell, the first tick that sees a deployment takes its baseline; write the
    // result after that tick so it is fresh, not backlog.
    await waitFor(() => agent.followups.length === 1 && queues.length === 2, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'queue refresh' })
    await new Promise(resolve => setTimeout(resolve, INTERVAL_MS * 2))
    await write(boxB.dirs, 'b.json', msg('b', 'reply', 'from b'))
    await waitFor(() => agent.followups.length === 2, { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'new deployment' })
    assert.equal(agent.followups[1].source.project, 'tools/b')
  } finally {
    stop()
  }
}

async function testMissingStateRecoversFromTheMemoryBaseline() {
  const box = await sandbox()
  const agent = fakeAgent()
  const warnings = []
  const stop = startResultInjector({
    queues: [{ root: box.root, project: 'tools/demo' }],
    getAgent: () => agent,
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    intervalMs: INTERVAL_MS,
    home: join(box.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: box.data,
  })
  try {
    const stateDir = join(box.data, 'state', 'injector')
    await waitFor(
      async () => (await readdir(stateDir).catch(() => [])).length > 0,
      { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'injector state written' },
    )
    // Simulate a lost state file (tmp cleanup, disk issue): the shell still holds the mount
    // baseline in memory, so take rebuilds the state and delivers the fresh result, not archive it.
    await rm(stateDir, { recursive: true, force: true })
    await write(box.dirs, 'new1.json', msg('new1', 'reply', 'must survive'))
    await waitFor(() => agent.followups.length === 1, {
      timeoutMs: TIMEOUT_MS,
      intervalMs: 5,
      label: 'fresh result delivered after state loss',
    })
    assert.ok(agent.followups[0].content[0].text.includes('must survive'))
    assert.ok(existsSync(join(stateDir)), 'state is rewritten from the memory baseline')
    assert.ok(!existsSync(join(box.dirs.outbox, 'new1.json')), 'result was consumed')
    assert.equal(
      warnings.filter(line => line.includes('state is missing or unreadable')).length,
      0,
      'a recoverable missing state does not spam a warning',
    )
  } finally {
    stop()
  }
}

async function testUnwritableStateRecoversWithoutLosingQueuedResults() {
  const box = await sandbox()
  const agent = fakeAgent()
  const warnings = []
  await write(box.dirs, 'old.json', msg('old', 'reply', 'present at mount'))
  await chmod(box.data, 0o555)
  const stop = startResultInjector({
    queues: [{ root: box.root, project: 'tools/demo' }],
    getAgent: () => agent,
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    intervalMs: INTERVAL_MS,
    home: join(box.base, 'home'),
    stateDir: HERMETIC_STATE,
    dataRoot: box.data,
  })
  try {
    const stateWarning = line => line.includes('could not write its state')
    await waitFor(() => warnings.some(stateWarning), {
      timeoutMs: TIMEOUT_MS,
      intervalMs: 5,
      label: 'unwritable-state warning',
    })
    // Let several ticks run while the data root is read-only: the same warning is logged once.
    await new Promise(resolve => setTimeout(resolve, INTERVAL_MS * 5))
    assert.equal(warnings.filter(stateWarning).length, 1, 'warning is deduplicated across ticks')
    assert.equal(agent.followups.length, 0, 'nothing is consumed while the state is unwritable')
    assert.ok(existsSync(join(box.dirs.outbox, 'old.json')))

    // Permission restored, fresh result queued: the shell retries the state write with the
    // mount baseline it kept in memory. The old result is baseline-archived and the fresh one
    // is delivered exactly once.
    await chmod(box.data, 0o755)
    await write(box.dirs, 'after.json', msg('after', 'reply', 'arrived during mount failure'))
    await waitFor(() => agent.followups.length === 1, {
      timeoutMs: TIMEOUT_MS,
      intervalMs: 5,
      label: 'fresh result delivered after recovery',
    })
    assert.ok(agent.followups[0].content[0].text.includes('arrived during mount failure'))
    assert.ok(existsSync(join(box.dirs.read, 'superseded', 'old.json')))
    assert.ok(!existsSync(join(box.dirs.outbox, 'old.json')))
    assert.ok(!existsSync(join(box.dirs.outbox, 'after.json')))
    const stateDir = join(box.data, 'state', 'injector')
    await waitFor(
      async () => (await readdir(stateDir).catch(() => [])).length > 0,
      { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'state written after recovery' },
    )
    assert.equal(warnings.filter(stateWarning).length, 1, 'warning never repeats after recovery')
  } finally {
    await chmod(box.data, 0o755).catch(() => {})
    stop()
  }
}

async function testRealMountFailureRetriesAndDeliversAfterRecovery() {
  const box = await sandbox()
  const agent = fakeAgent()
  const warnings = []
  await write(box.dirs, 'old.json', msg('old', 'reply', 'present before mount'))
  // Force a real mount failure (the core subprocess cannot be spawned), not a state write
  // failure: hide the built artifact and remove the installed command from PATH while the
  // shell starts and its first ticks retry.
  const core = fileURLToPath(new URL('../build/artifacts/wheelchair-agent-core-linux-x64', import.meta.url))
  const backup = `${core}.injector-test-${process.pid}`
  const savedPath = process.env.PATH
  await rename(core, backup)
  process.env.PATH = '/nonexistent-path-for-injector-test'
  let stop
  try {
    stop = startResultInjector({
      // Pass the resolved layout so startup reaches the real mount call instead of failing
      // earlier while resolving a queue root through the missing core.
      queues: [{ root: box.root, project: 'tools/demo', dirs: box.dirs }],
      getAgent: () => agent,
      logger: { warn: (...args) => warnings.push(args.join(' ')) },
      intervalMs: INTERVAL_MS,
      home: join(box.base, 'home'),
      stateDir: HERMETIC_STATE,
      dataRoot: box.data,
    })
    const mountWarning = line => line.includes('could not take its baseline')
    await waitFor(() => warnings.some(mountWarning), {
      timeoutMs: TIMEOUT_MS,
      intervalMs: 5,
      label: 'mount failure warning',
    })
    // Several failed ticks retry mount, but the same failure warning is logged only once.
    await new Promise(resolve => setTimeout(resolve, INTERVAL_MS * 5))
    assert.equal(warnings.filter(mountWarning).length, 1, 'mount failure warning is deduplicated')
    assert.equal(
      warnings.filter(line => line.includes('state is missing or unreadable')).length,
      0,
      'no take runs while mount is failing',
    )
    assert.equal(agent.followups.length, 0)
    assert.ok(existsSync(join(box.dirs.outbox, 'old.json')))
    // A message that arrives while mount is failing becomes part of the baseline of the first
    // successful mount (same new-session baseline semantics as a restart).
    await write(box.dirs, 'during.json', msg('during', 'reply', 'arrived while mount could not run'))
    await rename(backup, core)
    await waitFor(
      async () => {
        try {
          await readFile(join(box.dirs.read, 'superseded', 'during.json'), 'utf8')
          return true
        } catch {
          return false
        }
      },
      { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'baseline archived after mount retry' },
    )
    assert.ok(existsSync(join(box.dirs.read, 'superseded', 'old.json')))
    assert.equal(agent.followups.length, 0, 'failure-window message is baselined, not delivered')
    await write(box.dirs, 'after.json', msg('after', 'reply', 'after mount recovered'))
    await waitFor(() => agent.followups.length === 1, {
      timeoutMs: TIMEOUT_MS,
      intervalMs: 5,
      label: 'fresh result delivered after mount recovery',
    })
    assert.ok(agent.followups[0].content[0].text.includes('after mount recovered'))
    assert.ok(!existsSync(join(box.dirs.outbox, 'after.json')))
    const stateDir = join(box.data, 'state', 'injector')
    await waitFor(
      async () => (await readdir(stateDir).catch(() => [])).length > 0,
      { timeoutMs: TIMEOUT_MS, intervalMs: 5, label: 'state written after mount retry' },
    )
    assert.equal(warnings.filter(mountWarning).length, 1, 'failure warning never repeats')
  } finally {
    if (existsSync(backup)) await rename(backup, core).catch(() => {})
    process.env.PATH = savedPath
    stop?.()
  }
}

async function testFormatResultHelperUsesRust() {
  const rendered = formatResult(
    { kind: 'reply', thread: 'main', ticketId: 'tk-1', text: 'x'.repeat(130) },
    { settings: { templates: { injection: { text: 'FMT {kind}/{thread}: {body}' } }, effective: { 'injection.maxBodyChars': 100 } } },
  )
  assert.ok(rendered.startsWith('FMT reply/main: '))
  assert.ok(rendered.includes('[truncated after 100 characters]'))
  assert.ok(rendered.startsWith(`FMT reply/main: ${'x'.repeat(100)}`))
}

try {
  testMessageShape()
  await testDefaultInjectUsesWcaSource()
  await testSubspvChannels()
  await testBaselineIsNotReplayed()
  await testNoAgentWarnsOnceThenDeliversWhenAgentAppears()
  await testFailedHandoverIsRequeuedAndRetried()
  await testStopStopsTicksAndDoesNotConsume()
  await testStopInsideCallbackRequeuesTheRestOfTheBatch()
  await testQueuesAddedAtRuntimeArePickedUp()
  await testMissingStateRecoversFromTheMemoryBaseline()
  await testUnwritableStateRecoversWithoutLosingQueuedResults()
  await testRealMountFailureRetriesAndDeliversAfterRecovery()
  await testFormatResultHelperUsesRust()
  process.stdout.write('ok\n')
} catch (error) {
  process.stderr.write(`not ok: ${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  for (const base of SANDBOXES) await rm(base, { recursive: true, force: true })
  await rm(HERMETIC_STATE, { recursive: true, force: true })
  if (SAVED.stateDir === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
  else process.env.DSH_SUPERAGENT_STATE_DIR = SAVED.stateDir
  if (SAVED.home === undefined) delete process.env.WHEELCHAIR_AGENT_HOME
  else process.env.WHEELCHAIR_AGENT_HOME = SAVED.home
}
