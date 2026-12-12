#!/usr/bin/env node
/**
 * tests/test-injector.mjs：后台结果注入器的可跑证据。
 *
 * 假依赖部分（`fakeQueue`）覆盖：
 *   - 挂载时已在 outbox 里的旧结果不消费、不注入，并归档进 outbox/read/superseded/（新会话不重放积压，
 *     也不再让它冒充待投递）；
 *   - 还没有 agent 时什么都不消费，agent 出现后补投；
 *   - reply / notice 注入一次，acknowledgement 永不消费；同一 tick 的两条结果都投递；
 *   - 先消费、再注入的顺序，「消费失败一次后下一轮仍能投递」，以及「注入失败（死句柄）后搬回 outbox 再投」；
 *   - 两个注入器抢同一批文件时每条只注入一次（靠 consumeMessage 的返回值去重）；
 *   - 同一个 `id` 被重发时只消费、不重复注入；
 *   - stop() 之后不再消费，包括停在一个已经读了一半的 tick 上。
 *
 * 真文件系统部分（`testRealFilesystem`）用 `src/shared/queue.js` 的 `writeMessage` 与
 * `src/spv/outbox.js` 的 `unreadMessages` / `consumeMessage` 走一遍：挂载前的旧结果移进
 * outbox/read/superseded/（带 who/when/why 标记）、不再计入未读，挂载后的新消息被搬进 outbox/read/
 * 并注入一次。
 *
 * 负断言不用固定 sleep 等「什么都没发生」，而是等注入器真的又跑过一轮（tick / read 计数），
 * 所以空转的注入器不会让断言假通过。
 *
 * 用法：node tests/test-injector.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { dirsOf, ensureDirs, writeMessage } from '../src/shared/queue.js'
import { consumeMessage, unreadMessages } from '../src/spv/outbox.js'
import {
  DEFERRED_REPORT_KEYS_MAX,
  MAX_BODY_CHARS,
  formatResult,
  rememberDeferredKey,
  startResultInjector,
} from '../src/spv/injector.js'
import { waitFor } from './lib/wait.mjs'

/** 测试用的 tick 间隔：足够快，又能让「多跑几轮」的等待保持在毫秒级。 */
const INTERVAL_MS = 20
const TIMEOUT_MS = 2000

// The injector re-reads the panel settings (default state dir) on every tick. Pin that directory to a
// fresh one, so a real `~/.dsh/state/superagent/panel-settings.json` with custom templates/limits can
// never change the injected text these cases assert; restore it when the suite ends.
const HERMETIC_STATE = await mkdtemp(join(tmpdir(), 'wheelchair-agent-injector-state-'))
const SAVED_STATE_DIR = process.env.DSH_SUPERAGENT_STATE_DIR
process.env.DSH_SUPERAGENT_STATE_DIR = HERMETIC_STATE
// Same for our own data root: settings live there now, and the legacy state dir is only a fallback.
const SAVED_HOME = process.env.WHEELCHAIR_AGENT_HOME
process.env.WHEELCHAIR_AGENT_HOME = join(HERMETIC_STATE, 'data')

/**
 * 一套假依赖：outbox 是可变数组，`unread` 记读取次数（证明「真的又跑了一轮」），`consume` 按
 * consumeMessage 的新契约返回 id 或 undefined，`inject` 记录目标 / 文本 / 消息，`events` 记调用顺序。
 *
 * `state.gate` 可以卡住下一次 `unread`：读计数先增加，然后等 gate resolve 才返回列表，用来构造
 * 「tick 已经读到一半」的时序（停掉注入器、或让两条结果落在同一批里）。
 */
function fakeQueue() {
  const dirs = {
    root: '/fake/spv',
    pending: '/fake/spv/pending',
    done: '/fake/spv/done',
    outbox: '/fake/spv/outbox',
    read: '/fake/spv/outbox/read',
  }
  const state = {
    messages: [],
    agent: undefined,
    consumed: [],
    archived: [],
    injected: [],
    warnings: [],
    events: [],
    reads: 0,
    agentChecks: 0,
    gate: undefined,
  }

  const unread = async () => {
    state.reads += 1
    if (state.gate !== undefined) {
      const release = state.gate
      state.gate = undefined
      await release
    }
    return state.messages.map(message => ({ ...message }))
  }

  const consume = async (_dirs, message) => {
    // 与 consumeMessage 的新契约一致：只有真正搬走文件的那次调用返回 id。
    if (!state.messages.some(item => item.file === message.file)) return undefined
    state.messages = state.messages.filter(item => item.file !== message.file)
    state.consumed.push(message.file)
    state.events.push(`consume:${message.file}`)
    return message.id
  }

  // 基线结果不再留在 outbox：真实实现会 rename 进 outbox/read/superseded/，假依赖只把它移出可变数组。
  const archive = async (_dirs, messages) => {
    let archived = 0
    for (const message of messages) {
      if (!state.messages.some(item => item.file === message.file)) continue
      state.messages = state.messages.filter(item => item.file !== message.file)
      state.archived.push(message.file)
      state.events.push(`archive:${message.file}`)
      archived += 1
    }
    return archived
  }

  const inject = (agent, text, message) => {
    state.injected.push({ agent, text, message })
    state.events.push(`inject:${message.file}`)
  }

  // 没有 agent 的 tick 不读 outbox，所以 getAgent 被调用就是「tick 真的跑过」的信号。
  const getAgent = () => {
    state.agentChecks += 1
    return state.agent
  }

  const logger = { warn: (...args) => state.warnings.push(args.join(' ')) }

  const start = (extra = {}) =>
    startResultInjector({ dirs, getAgent, inject, logger, intervalMs: INTERVAL_MS, unread, consume, archive, ...extra })

  return { dirs, state, unread, consume, inject, getAgent, logger, start }
}

/** 一条假 outbox 消息；`file` 与真实队列里的路径形状一致。 */
function outboxMessage(name, kind, text, extra = {}) {
  return { id: name.replace(/\.json$/, ''), file: join('/fake/spv/outbox', name), kind, text, thread: 't1', ...extra }
}

/** Poll with the last observed value in the timeout; see tests/lib/wait.mjs. */
const poll = (predicate, label, describe, timeoutMs = TIMEOUT_MS) =>
  waitFor(predicate, { timeoutMs, intervalMs: 5, label, describe })

/** 等注入器真的又跑过 n 个 tick（没有 agent 时唯一可观察的「tick 发生过」信号）。 */
async function waitForTicks(state, count) {
  const target = state.agentChecks + count
  await poll(() => state.agentChecks >= target, `${count} more injector tick(s)`, checks => `${checks} check(s)`)
}

/** 等注入器真的又多读了 n 次 outbox（有 agent 时用来证明「又跑了一轮，仍什么都没发生」）。 */
async function waitForReads(state, count) {
  const target = state.reads + count
  await poll(() => state.reads >= target, `${count} more outbox read(s)`, reads => `${reads} read(s)`)
}

/** Async predicates share the same poller (e.g. a real directory read). */
const waitForAsync = (predicate, label, timeoutMs = TIMEOUT_MS) =>
  waitFor(predicate, { timeoutMs, intervalMs: 5, label })

/** 给「停止后不再发生任何事」用：停掉的注入器按设计不再产生可观察信号，只能等一小段时间。 */
const settle = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------- scenarios

/** (a)(b)(c)(f)：基线、没有 agent 时不消费、之后补投、后续 tick 不重复。 */
async function testBaselineAndNoAgent() {
  const q = fakeQueue()
  const existing = outboxMessage('a-existing.json', 'reply', '旧结果，属于更早的会话', { ticketId: 'tk-old' })
  q.state.messages = [existing]
  let stop
  try {
    stop = q.start()
    // 先让挂载基线读完：outbox 里只有更早会话的旧结果，它不是「待投递」消息，不该触发 warn。
    await waitForTicks(q.state, 1)
    assert.deepEqual(
      q.state.warnings.filter(message => message.includes('本会话还没有会话句柄')),
      [],
      'an empty deliverable set does not warn just because the session has no handle yet',
    )
    const early = outboxMessage('b-early.json', 'reply', '还没有会话时到达的答复', { ticketId: 'tk-1' })
    q.state.messages = [existing, early]

    // 没有 agent：等注入器真的跑过三轮，仍然什么都不该发生。
    await waitForTicks(q.state, 3)
    assert.deepEqual(q.state.consumed, [], 'nothing may be consumed while no agent exists')
    assert.deepEqual(q.state.injected, [], 'nothing may be injected while no agent exists')
    // 静默失败是这次要修的另一半：没有会话句柄时必须留一条 warn，但只留一条，不能每轮刷屏。
    assert.deepEqual(
      q.state.warnings.filter(message => message.includes('本会话还没有会话句柄')),
      ['[spv] 本会话还没有会话句柄，结果暂不投递'],
      'an injector without a session agent warns exactly once',
    )
    assert.ok(q.state.archived.includes(existing.file), 'a baseline result is archived out of the outbox')
    assert.ok(!q.state.messages.some(item => item.file === existing.file), 'the archived baseline result is no longer unread')

    q.state.agent = { id: 'fake-agent' }
    await poll(() => q.state.injected.length === 1, 'the post-mount reply to be injected once', n => `${n} injected`)
    assert.deepEqual(q.state.consumed, [early.file], 'only the message newer than the baseline is consumed')
    assert.equal(q.state.injected[0].agent, q.state.agent, 'the result is handed to the session agent')
    assert.match(
      q.state.injected[0].text,
      /^\[spv\] reply on thread "t1" \(ticket tk-1\):$/m,
      'the injected text names the kind, the thread and the ticket',
    )
    assert.ok(q.state.injected[0].text.includes('还没有会话时到达的答复'), 'the injected text carries the body')

    // 挂载前的旧结果既没被消费，也没被注入：它被归档了，不再冒充待投递。
    assert.ok(!q.state.consumed.includes(existing.file), 'a result that pre-dates the mount is never consumed')
    assert.ok(!q.state.injected.some(item => item.message.file === existing.file), 'a result that pre-dates the mount is never injected')

    // 后续 tick 不重复注入同一条。
    await waitForReads(q.state, 2)
    assert.equal(q.state.injected.length, 1, 'a later tick must not inject the same result again')
    assert.equal(q.state.consumed.length, 1)
  } finally {
    stop?.()
  }
}

/** (d)(e)：notice 也注入，acknowledgement 永不注入/消费；归档由真实文件系统用例覆盖。 */
async function testNoticeAndAcknowledgement() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    stop = q.start()
    await waitForTicks(q.state, 1)

    const notice = outboxMessage('n-notice.json', 'notice', '需要操作者决定用哪个端口', { ticketId: 'tk-2' })
    q.state.messages = [notice]
    await poll(() => q.state.injected.length === 1, 'the notice to be injected')
    assert.match(
      q.state.injected[0].text,
      /^\[spv\] notice on thread "t1" \(ticket tk-2\):$/m,
      'a notice header names the kind and thread, not a cause',
    )
    assert.ok(q.state.injected[0].text.includes('需要操作者决定用哪个端口'), 'a notice carries the body too')

    const ack = outboxMessage('k-ack.json', 'acknowledgement', '接单了', { ticketId: 'tk-3' })
    q.state.messages = [ack]
    await waitForReads(q.state, 2)
    assert.equal(q.state.injected.length, 1, 'an acknowledgement is not a result')
    assert.ok(!q.state.consumed.includes(ack.file), 'an acknowledgement is never consumed')
    assert.ok(!q.state.injected.some(item => item.message.file === ack.file), 'an acknowledgement is never injected')
    assert.deepEqual(q.state.warnings, [], 'a healthy run logs no warning')
  } finally {
    stop?.()
  }
}

/** 同一 tick 里的 reply + notice 都要投递。 */
async function testTwoResultsInOneTick() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    stop = q.start()
    await waitForTicks(q.state, 1)

    // 卡住下一次读取，确保两条消息出现在注入器读到的同一批里。
    let release
    q.state.gate = new Promise(resolve => { release = resolve })
    const reply = outboxMessage('r-one.json', 'reply', '第一条答复')
    const notice = outboxMessage('n-two.json', 'notice', '第二条需要决策')
    q.state.messages = [reply, notice]
    await waitForReads(q.state, 1) // 这一轮已经进入 unread 并卡在 gate 上
    release()

    await poll(() => q.state.injected.length === 2, 'both results from one tick')
    assert.deepEqual(q.state.consumed.sort(), [notice.file, reply.file].sort(), 'both results are consumed')
    assert.equal(q.state.injected.length, 2, 'both results are injected')
  } finally {
    stop?.()
  }
}

/** 同一 taskId 在一轮里出现两条 report（synthetic 占位 + 真 report）只注入真 report。 */
async function testOneReportPerTaskInATick() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    stop = q.start()
    await waitForTicks(q.state, 1)

    let release
    q.state.gate = new Promise(resolve => { release = resolve })
    const synthetic = outboxMessage('100.json', 'report', 'spv: 这一轮结束了，没有收到 report。', { taskId: 'task-1', synthetic: true })
    const real = outboxMessage('101.json', 'report', '补发：真答复', { taskId: 'task-1' })
    const other = outboxMessage('102.json', 'report', '另一单的答复', { taskId: 'task-2' })
    q.state.messages = [synthetic, real, other]
    await waitForReads(q.state, 1)
    release()

    await poll(() => q.state.injected.length === 2, 'one report per task in one tick')
    assert.deepEqual(
      q.state.consumed.sort(),
      [synthetic.file, real.file, other.file].sort(),
      'both copies are consumed, so neither is injected again next tick',
    )
    assert.deepEqual(
      q.state.injected.map(entry => entry.message.taskId).sort(),
      ['task-1', 'task-2'],
      'only one report per taskId is injected',
    )
    assert.equal(
      q.state.injected.find(entry => entry.message.taskId === 'task-1').message.file,
      real.file,
      'the real answer wins over the synthetic placeholder',
    )
  } finally {
    stop?.()
  }
}

/**
 * 基线里的旧真 report 不能把后来到达的 synthetic 永久压掉：旧 report 永远不会注入，不参与这一批的
 * “已经有真答复”判断。
 */
async function testSyntheticAfterBaselineRealReport() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    const oldReal = outboxMessage('090.json', 'report', '基线里的旧真报告', { taskId: 'task-1' })
    q.state.messages = [oldReal]
    stop = q.start()
    await waitForTicks(q.state, 1)

    const synthetic = outboxMessage('100.json', 'report', 'spv: 这一轮结束了，没有收到 report。', {
      taskId: 'task-1',
      synthetic: true,
    })
    q.state.messages = [oldReal, synthetic]
    await poll(() => q.state.injected.length === 1, 'the post-baseline synthetic to be injected')
    assert.equal(q.state.injected[0].message.file, synthetic.file, 'the synthetic is not swallowed by the baseline real report')
    assert.deepEqual(q.state.consumed, [synthetic.file], 'only the new synthetic is consumed')
    assert.ok(q.state.archived.includes(oldReal.file), 'the baseline report is archived instead of consumed')
  } finally {
    stop?.()
  }
}

/**
 * synthetic 先到、真 report 下一 tick 才到：synthetic 先压一轮，真 report 到了就只注入真 report。
 * 不压这一轮会两条都注入。
 */
async function testCrossTickSyntheticThenReal() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    // 拉长 tick，给“synthetic 先到、真 report 后到”留出一个可观察的窗口。
    stop = q.start({ intervalMs: 120 })
    await waitForTicks(q.state, 1)

    const synthetic = outboxMessage('100.json', 'report', 'spv: 这一轮结束了，没有收到 report。', {
      taskId: 'task-1',
      synthetic: true,
    })
    q.state.messages = [synthetic]
    await waitForReads(q.state, 1) // 这一轮读到了 synthetic，只压一轮
    assert.deepEqual(q.state.injected, [], 'a lone synthetic waits one tick for a possible real report')
    assert.deepEqual(q.state.consumed, [], 'the deferred synthetic is not consumed yet')

    const real = outboxMessage('101.json', 'report', '补发：真答复', { taskId: 'task-1' })
    q.state.messages = [synthetic, real]
    await poll(() => q.state.injected.length === 1, 'the real report to win across the tick boundary')
    assert.equal(q.state.injected[0].message.file, real.file, 'only the real report is injected')
    assert.deepEqual(q.state.consumed.sort(), [synthetic.file, real.file].sort(), 'both copies are consumed, so neither is injected again')
  } finally {
    stop?.()
  }
}

/**
 * 宿主重启正好落在「synthetic 先压一轮」那个 tick 里：下一任注入器会把这条 synthetic 当成基线。
 * 基线只跳过非 synthetic 的消息，所以这条兜底仍要注入一次——它是“这一轮没回话”的唯一证据。
 */
async function testBaselineSyntheticIsInjected() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    const oldReply = outboxMessage('090-reply.json', 'reply', '更早会话的答复')
    const synthetic = outboxMessage('100-synthetic.json', 'report', 'spv: 这一轮结束了，没有收到 report。', {
      taskId: 'task-1',
      synthetic: true,
    })
    // 两条都在挂载前就在 outbox 里：都是基线。
    q.state.messages = [oldReply, synthetic]
    stop = q.start()

    await poll(() => q.state.injected.length === 1, 'the baseline synthetic to be injected once')
    assert.equal(q.state.injected[0].message.file, synthetic.file, 'a baseline synthetic close still reaches the session')
    assert.match(q.state.injected[0].text, /\[synthetic: true\]/, 'the injected text marks it as a host-written close')
    assert.deepEqual(q.state.consumed, [synthetic.file], 'the baseline synthetic is consumed')
    assert.ok(q.state.archived.includes(oldReply.file), 'an ordinary baseline reply is archived, never consumed')
    assert.ok(!q.state.messages.some(item => item.file === oldReply.file), 'the archived baseline reply is no longer unread')

    // 仍然只注入一次：后续 tick 不会再看见它。
    await waitForReads(q.state, 2)
    assert.equal(q.state.injected.length, 1, 'the baseline synthetic is not injected twice')
    assert.equal(q.state.consumed.length, 1)
  } finally {
    stop?.()
  }
}

/**
 * `deferredReportKeys` 只增不减会一直占内存：key 只在消息被再次看到时删除，被别的读者消费掉或队列根消失时
 * 没人回来删。按 FIFO 淘汰最旧的 key，代价最多是那次兜底再多等一个 tick。
 */
function testRememberDeferredKeyBoundsTheSet() {
  const keys = new Set()
  const total = DEFERRED_REPORT_KEYS_MAX + 2
  for (let index = 0; index < total; index += 1) rememberDeferredKey(keys, `root\u0000task-${index}`)
  assert.equal(keys.size, DEFERRED_REPORT_KEYS_MAX, 'the deferred-key set is bounded')
  assert.ok(!keys.has('root\u0000task-0'), 'the oldest key is evicted first')
  assert.ok(!keys.has('root\u0000task-1'), 'the two oldest keys are gone')
  assert.ok(keys.has(`root\u0000task-${total - 1}`), 'the newest key is kept')
  assert.ok(keys.has(`root\u0000task-${total - 2}`), 'and so is the one before it')

  // 已存在的 key 不改大小、也不刷新顺序：再插入一次后最旧的仍在。
  const fresh = new Set()
  rememberDeferredKey(fresh, 'a')
  rememberDeferredKey(fresh, 'b')
  rememberDeferredKey(fresh, 'a')
  assert.equal(fresh.size, 2, 're-remembering an existing key does not grow the set')
  rememberDeferredKey(fresh, 'c', 2)
  assert.deepEqual([...fresh], ['b', 'c'], 'eviction still follows insertion order')

  // 上限本身：非默认 max 也能用。
  const two = new Set()
  rememberDeferredKey(two, 'x', 2)
  rememberDeferredKey(two, 'y', 2)
  rememberDeferredKey(two, 'z', 2)
  assert.deepEqual([...two], ['y', 'z'], 'an explicit max is honoured')
}

/** 必须先消费、再注入。 */
async function testConsumeBeforeInject() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    stop = q.start()
    await waitForTicks(q.state, 1)
    const reply = outboxMessage('o-order.json', 'reply', '顺序')
    q.state.messages = [reply]
    await poll(() => q.state.injected.length === 1, 'the ordered reply')
    assert.deepEqual(
      q.state.events,
      [`consume:${reply.file}`, `inject:${reply.file}`],
      'consume must happen before inject',
    )
  } finally {
    stop?.()
  }
}

/** 一次消费失败只影响那一条：记 warn，继续处理下一条，下一轮再试失败的那条。 */
async function testConsumeFailureRecovers() {
  const q = fakeQueue()
  let failOnce = true
  const flakyConsume = async (dirs, message) => {
    if (failOnce) {
      failOnce = false
      throw new Error('simulated rename failure')
    }
    return q.consume(dirs, message)
  }
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    stop = q.start({ consume: flakyConsume })
    await waitForTicks(q.state, 1)
    const reply = outboxMessage('f-flaky.json', 'reply', '一次消费失败后仍要投递')
    const later = outboxMessage('g-later.json', 'reply', '后面的结果不能被前面卡死')
    q.state.messages = [reply, later]

    await poll(() => q.state.injected.length === 2, 'both results after a transient consume failure', n => `${n} injected of 2; warnings ${JSON.stringify(q.state.warnings)}`)
    assert.ok(
      q.state.warnings.some(line => line.includes(`could not consume ${basename(reply.file)}`)),
      'the consume failure is logged with the message name',
    )
    assert.deepEqual(q.state.consumed.sort(), [later.file, reply.file].sort(), 'the failed message is retried on a later tick')
    assert.equal(q.state.injected.length, 2)
  } finally {
    stop?.()
  }
}

/** stop() 停在一个已经读到一半的 tick 上：不再消费，也不再注入。 */
async function testStopWithInFlightTick() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    stop = q.start()
    await waitForTicks(q.state, 1)

    let release
    q.state.gate = new Promise(resolve => { release = resolve })
    const reply = outboxMessage('i-inflight.json', 'reply', '停掉时正在读的消息')
    q.state.messages = [reply]
    await waitForReads(q.state, 1) // 这一轮已经进入 unread，卡在 gate 上
    stop()
    stop = undefined
    release()

    await settle()
    assert.deepEqual(q.state.consumed, [], 'a stopped injector must not consume')
    assert.deepEqual(q.state.injected, [], 'a stopped injector must not inject')
    assert.ok(q.state.messages.some(item => item.file === reply.file), 'the message is left in the outbox')
  } finally {
    stop?.()
  }
}

/** 两个注入器抢同一批文件：每条结果总共只注入一次。 */
async function testTwoConsumers() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  const first = []
  const second = []
  let stopFirst
  let stopSecond
  try {
    const startWith = sink =>
      q.start({
        inject: (agent, text, message) => { sink.push({ agent, text, message }) },
      })
    stopFirst = startWith(first)
    stopSecond = startWith(second)
    // 两个基线都在挂载时取过（列表为空）；再放两条结果让两个注入器去抢。
    // 两个注入器各自排定时器；机器忙时 2s 不够，等宽一点再断言（这里证明的是互斥，不是速度）。
    await poll(() => q.state.agentChecks >= 2, 'both injectors to have ticked once', checks => `${checks} check(s)`, TIMEOUT_MS * 5)
    const reply = outboxMessage('m-reply.json', 'reply', '只能投递一次的答复')
    const notice = outboxMessage('n-notice.json', 'notice', '只能投递一次的通知')
    q.state.messages = [reply, notice]

    await poll(() => first.length + second.length === 2, 'the two results to be injected exactly once in total')
    await waitForReads(q.state, 2)
    assert.equal(first.length + second.length, 2, 'each result is injected once in total, not once per consumer')
    assert.deepEqual(
      [...first, ...second].map(item => item.message.file).sort(),
      [reply.file, notice.file].sort(),
      'both results were delivered',
    )
    assert.equal(q.state.consumed.length, 2, 'each result was consumed exactly once')
  } finally {
    stopFirst?.()
    stopSecond?.()
  }
}

/** 真文件系统：挂载前的消息留在 outbox/，挂载后的消息进 outbox/read/ 并注入一次。 */
async function testRealFilesystem() {
  const root = await mkdtemp(join(tmpdir(), 'wheelchair-agent-injector-'))
  const dirs = dirsOf(root)
  const injected = []
  const state = { ticks: 0 }
  let stop
  try {
    await ensureDirs(dirs)
    await writeMessage(dirs, { id: 'old-reply', thread: 't1', kind: 'reply', text: '旧结果', ticketId: 'tk-old' })
    await writeMessage(dirs, { id: 'old-ack', thread: 't1', kind: 'acknowledgement', text: '接单了' })

    stop = startResultInjector({
      dirs,
      getAgent: () => {
        state.ticks += 1
        return { id: 'real-agent' }
      },
      inject: (agent, text, message) => injected.push({ agent, text, message }),
      logger: { warn: () => {} },
      intervalMs: INTERVAL_MS,
    })
    // 等第一个 tick 真的跑过：能走到 getAgent，说明挂载时的真实 readdir 基线已经读完。
    // 用 tick 计数而不是固定 sleep，顺序才是可证明的。
    await poll(() => state.ticks >= 1, 'the injector to take its baseline')
    assert.deepEqual(await readdir(dirs.read).catch(() => []), ['superseded'], 'the baseline moves under read/, not into read/ top level')
    assert.deepEqual(await readdir(join(dirs.read, 'superseded')), ['meta', 'old-reply.json'], 'the baseline reply keeps its original filename')
    assert.deepEqual(
      (await readdir(dirs.outbox)).filter(name => name.endsWith('.json')),
      [],
      'the acknowledgement and the baseline reply both left outbox/',
    )
    assert.deepEqual(await readdir(join(dirs.outbox, 'acknowledged')), ['old-ack.json'], 'the acknowledgement moved to outbox/acknowledged/')
    const marker = JSON.parse(await readFile(join(dirs.read, 'superseded', 'meta', 'old-reply.json.meta.json'), 'utf8'))
    assert.equal(marker.file, 'old-reply.json', 'the marker names the archived file')
    assert.equal(marker.by, 'spv injector', 'the marker records who archived it')
    assert.equal(typeof marker.at, 'string', 'the marker records when')
    assert.match(marker.reason, /baseline/, 'the marker records why')

    await writeMessage(dirs, { id: 'fresh-reply', thread: 't1', kind: 'reply', text: '新结果正文', ticketId: 'tk-1' })

    await poll(() => injected.length === 1, 'the fresh reply to be injected')
    const outboxNames = await readdir(dirs.outbox)
    assert.ok(!outboxNames.includes('old-reply.json'), 'the baseline reply no longer counts as unread in outbox/')
    assert.ok(!outboxNames.includes('old-ack.json'), 'the acknowledgement no longer counts as unread in outbox/')
    assert.ok(!outboxNames.includes('fresh-reply.json'), 'the fresh reply left outbox/')
    assert.deepEqual((await readdir(dirs.read)).sort(), ['fresh-reply.json', 'superseded'], 'only the fresh reply was consumed into read/ top level')
    assert.match(injected[0].text, /^\[spv\] reply on thread "t1" \(ticket tk-1\):$/m)
    assert.ok(injected[0].text.includes('新结果正文'), 'the injected text carries the body')

    // 直接验证消费原语的新契约：第一次返回 id，第二次返回 undefined（另一个读者抢先）。
    stop()
    stop = undefined
    await writeMessage(dirs, { id: 'consume-later', thread: 't1', kind: 'reply', text: '稍后消费' })
    const remaining = await unreadMessages(dirs)
    const later = remaining.find(message => message.id === 'consume-later')
    assert.ok(later !== undefined, 'a message written after the baseline is still unread')
    assert.equal(await consumeMessage(dirs, later), 'consume-later', 'the first consumer gets the id')
    assert.equal(await consumeMessage(dirs, later), undefined, 'a second consumer gets undefined')
  } finally {
    stop?.()
    await rm(root, { recursive: true, force: true })
  }
}

/** 同一个 id 被重发：消费掉它，但 `outbox/read/` 里已有同名副本，所以不再注入。 */
async function testDuplicateRedelivery() {
  const root = await mkdtemp(join(tmpdir(), 'wheelchair-agent-injector-dup-'))
  const dirs = dirsOf(root)
  const injected = []
  const state = { ticks: 0 }
  let stop
  try {
    await ensureDirs(dirs)
    stop = startResultInjector({
      dirs,
      getAgent: () => {
        state.ticks += 1
        return { id: 'real-agent' }
      },
      inject: (agent, text, message) => injected.push({ agent, text, message }),
      logger: { warn: () => {} },
      intervalMs: INTERVAL_MS,
    })
    await poll(() => state.ticks >= 1, 'the injector to take its baseline')

    const result = { id: 'repeat-reply', thread: 't1', kind: 'reply', text: '第一次投递', ticketId: 'tk-1' }
    await writeMessage(dirs, result)
    await poll(() => injected.length === 1, 'the first delivery')
    assert.deepEqual(await readdir(dirs.read), ['repeat-reply.json'], 'the first delivery is consumed')

    // 服务重发同一个 id：outbox/repeat-reply.json 又出现，outbox/read/ 里已经有上次投递的副本。
    await writeMessage(dirs, { ...result, text: '同一个 id 的重发' })
    // 只看待处理的 .json：outbox/read/ 是消费后总会留下的子目录。
    const pendingNames = async () => (await readdir(dirs.outbox)).filter(name => name.endsWith('.json'))
    await waitForAsync(async () => (await pendingNames()).length === 0, 'the duplicate to be consumed')
    assert.deepEqual(await pendingNames(), [], 'the duplicate is consumed and leaves nothing pending')
    assert.equal(injected.length, 1, 'a same-id redelivery must not be injected twice')
    assert.deepEqual(await readdir(dirs.read), ['repeat-reply.json'], 'the duplicate is consumed, not piled up')
  } finally {
    stop?.()
    await rm(root, { recursive: true, force: true })
  }
}

/** (g)：空正文标记、工单号、超长正文截断与完整文件指针。 */
function testFormatResult() {
  const empty = formatResult({ kind: 'reply', thread: 't9', ticketId: 'tk-9', text: '   \n' })
  assert.ok(empty.includes('(ticket tk-9)'), 'formatResult includes the ticket when present')
  assert.ok(empty.endsWith('(empty message)'), 'formatResult marks an empty body')

  const noticeNoTicket = formatResult({ kind: 'notice', thread: 't9', text: '停了' })
  assert.ok(!noticeNoTicket.includes('ticket'), 'formatResult omits the ticket parenthetical when absent')
  assert.match(noticeNoTicket, /^\[spv\] notice on thread "t9":$/m)

  const synthetic = formatResult({ kind: 'report', thread: 't9', text: '没回话', taskId: 'task-1', synthetic: true })
  assert.ok(synthetic.includes('[synthetic: true]'), 'a synthetic report is marked as synthetic in the injected text')
  assert.ok(!noticeNoTicket.includes('[synthetic: true]'), 'a real result carries no synthetic marker')

  const long = 'x'.repeat(MAX_BODY_CHARS + 50)
  const truncated = formatResult({ kind: 'reply', thread: 't9', text: long }, { read: '/tmp/spv/outbox/read/big.json' })
  assert.ok(
    truncated.includes(`[truncated after ${MAX_BODY_CHARS} characters; full message: /tmp/spv/outbox/read/big.json]`),
    'a long body is truncated and points at the consumed file',
  )
  assert.ok(!truncated.includes(long), 'the full body does not reach the session')

  // 截断按码点计算：正好跨在边界上的 emoji 必须完整保留，不能留下孤立代理项。
  const emoji = '😀'
  const straddling = `${'a'.repeat(MAX_BODY_CHARS - 1)}${emoji}${'b'.repeat(10)}`
  const cut = formatResult({ kind: 'reply', thread: 't9', text: straddling }, { read: '/tmp/spv/outbox/read/emoji.json' })
  assert.ok(
    cut.includes(`[truncated after ${MAX_BODY_CHARS} characters; full message: /tmp/spv/outbox/read/emoji.json]`),
    'the code-point truncation keeps the marker and pointer',
  )
  assert.ok(cut.includes(`${'a'.repeat(MAX_BODY_CHARS - 1)}${emoji}`), 'an emoji straddling the boundary survives intact')
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), 'truncation leaves no lone high surrogate')
  assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), 'truncation leaves no lone low surrogate')
}

/**
 * 死句柄：`inject` 抛错时消息已经被搬进 read/，不搬回就是静默丢消息。文件要被放回 outbox，
 * 换一个活句柄后下一轮只投递一次。
 */
async function testFailedInjectionRequeues() {
  const root = await mkdtemp(join(tmpdir(), 'wheelchair-agent-injector-dead-'))
  const dirs = dirsOf(root)
  const injected = []
  const warnings = []
  let agent = { id: 'dead' }
  let reads = 0
  let stop
  try {
    await ensureDirs(dirs)
    stop = startResultInjector({
      dirs,
      getAgent: () => agent,
      inject: (target, text, message) => {
        if (target.id === 'dead') throw new Error('dead handle')
        injected.push({ text, message })
      },
      logger: { warn: (...args) => warnings.push(args.join(' ')) },
      intervalMs: INTERVAL_MS,
      unread: async (dirsToRead, thread) => {
        reads += 1
        return unreadMessages(dirsToRead, thread)
      },
    })
    await waitForAsync(() => reads > 0, 'the injector to take its baseline')
    await writeMessage(dirs, {
      id: 'dead-reply',
      thread: 't1',
      kind: 'reply',
      text: '死句柄下到达的结果',
      ticketId: 'tk-dead',
    })

    await waitForAsync(
      () => warnings.some(line => line.includes('could not hand over dead-reply.json')),
      'the failed hand-over',
    )
    assert.deepEqual(await readdir(dirs.read), [], 'a failed hand-over leaves no consumed copy behind')
    assert.ok(
      (await readdir(dirs.outbox)).includes('dead-reply.json'),
      'the result is back in the outbox for the next tick',
    )
    assert.equal(injected.length, 0, 'the dead handle received nothing')

    agent = { id: 'live' }
    await waitForAsync(() => injected.length === 1, 'the requeued result on a live handle')
    assert.match(injected[0].text, /死句柄下到达的结果/)
    assert.deepEqual(await readdir(dirs.read), ['dead-reply.json'], 'the retry consumes the restored file once')
    await waitForAsync(
      async () => (await readdir(dirs.outbox)).filter(name => name.endsWith('.json')).length === 0,
      'the outbox to drain',
    )
    assert.equal(injected.length, 1, 'the restored result is delivered exactly once')
  } finally {
    stop?.()
    await rm(root, { recursive: true, force: true })
  }
}

/** stop() 之后不再消费、不再注入。 */
async function testStop() {
  const q = fakeQueue()
  q.state.agent = { id: 'fake-agent' }
  let stop
  try {
    stop = q.start()
    await waitForTicks(q.state, 2)
    stop()
    stop = undefined
    const reply = outboxMessage('s-after-stop.json', 'reply', '停止后的答复')
    q.state.messages = [reply]
    await settle()
    assert.deepEqual(q.state.consumed, [], 'a stopped injector consumes nothing')
    assert.deepEqual(q.state.injected, [], 'a stopped injector injects nothing')
  } finally {
    stop?.()
  }
}

// ------------------------------------------------------------------- main

try {
  await testBaselineAndNoAgent()
  await testNoticeAndAcknowledgement()
  await testTwoResultsInOneTick()
  await testOneReportPerTaskInATick()
  await testSyntheticAfterBaselineRealReport()
  await testCrossTickSyntheticThenReal()
  await testBaselineSyntheticIsInjected()
  await testConsumeBeforeInject()
  await testConsumeFailureRecovers()
  await testStopWithInFlightTick()
  await testTwoConsumers()
  await testRealFilesystem()
  await testFailedInjectionRequeues()
  await testDuplicateRedelivery()
  testFormatResult()
  testRememberDeferredKeyBoundsTheSet()
  await testStop()
  process.stdout.write('ok\n')
} catch (error) {
  process.stderr.write(`not ok: ${error?.message ?? error}\n`)
  process.exitCode = 1
} finally {
  if (SAVED_STATE_DIR === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
  else process.env.DSH_SUPERAGENT_STATE_DIR = SAVED_STATE_DIR
  if (SAVED_HOME === undefined) delete process.env.WHEELCHAIR_AGENT_HOME
  else process.env.WHEELCHAIR_AGENT_HOME = SAVED_HOME
  await rm(HERMETIC_STATE, { recursive: true, force: true })
}
