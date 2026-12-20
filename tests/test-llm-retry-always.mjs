#!/usr/bin/env node
/**
 * tests/test-llm-retry-always.mjs — the retry-forever plugin: credit exhaustion retries after the
 * ladder rung, 401 does not, a downstream decision is never overridden, waits are abortable and left
 * without timers, the ladder/tail/provider hint rule the delays, the ledger survives a restart, one
 * summary per consecutive 24h, the kill switch, and the preset/install wiring.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_LADDER,
  DEFAULT_TAIL,
  MAX_TIMER_MS,
  apply,
  classifyFailure,
  delayForAttempt,
  parseDelay,
  retryForeverEnabled,
  waitDelay,
} from '../src/spv/llm-retry-always.js'
import { listEntries } from '../src/shared/box.js'
import { readSpvMessages } from '../src/shared/subspv/messages.js'
import { clearStopMarker, readStopMarker, writeStopMarker } from '../src/shared/llm-retry-stop.js'

/** SPV outbox notices for one section's queue dir: the dispatcher channel (not the user inbox). */
async function outboxCount(queueDir) {
  try {
    return (await readdir(join(queueDir, 'outbox'))).filter(name => name.endsWith('.json') && !name.startsWith('.')).length
  } catch (error) {
    if (error?.code === 'ENOENT') return 0
    throw error
  }
}

const MIN = 60 * 1000
const HOUR = 60 * MIN
const T0 = Date.parse('2026-01-01T00:00:00Z')

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}
const tick = () => new Promise(done => setImmediate(done))

/** Wait until the handler has armed its wait (real mailbox I/O precedes the timer; bounded). */
async function settle(timers) {
  const deadline = Date.now() + 10_000
  while (timers.size === 0 && Date.now() < deadline) await new Promise(done => setTimeout(done, 1))
  assert.ok(timers.size > 0, 'the handler armed its wait')
}

/** Fake timers: inspect the armed delays and fire them on demand (`size` detects leaks). */
function fakeTimers() {
  let seq = 0
  const pending = new Map()
  const delays = []
  return {
    delays,
    setTimeout(fn, ms) {
      const id = ++seq
      pending.set(id, { fn, ms })
      delays.push(ms)
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
    fireAll() {
      const due = [...pending.values()]
      pending.clear()
      for (const timer of due) timer.fn()
    },
    get size() {
      return pending.size
    },
  }
}

/** Mount the plugin over a fake cordis ctx and expose the hook + the captured disposer. */
function harness({ timers = fakeTimers(), ...config } = {}) {
  const handlers = new Map()
  const log = { info: [], warn: [] }
  let disposer
  const ctx = {
    logger: {
      info: (...parts) => log.info.push(parts.join(' ')),
      warn: (...parts) => log.warn.push(parts.join(' ')),
    },
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    effect(factory) {
      disposer = factory()
    },
  }
  apply(ctx, { ...config, timers, logger: ctx.logger })
  return {
    timers,
    log,
    dispose: () => disposer?.(),
    emit(payload, next) {
      const handler = handlers.get('agent/request-error')
      assert.ok(handler, 'the plugin registers agent/request-error')
      return handler(payload, next)
    },
    emitTurnStopping(payload) {
      const handler = handlers.get('agent/turn-stopping')
      assert.ok(handler, 'the plugin registers agent/turn-stopping')
      return handler(payload)
    },
  }
}

const creditFailure = { code: 'PROVIDER_HTTP_402', status: 402, message: 'insufficient credits: top up the account' }

async function main() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-llm-retry-'))
  process.env.WHEELCHAIR_AGENT_HOME = join(base, 'home')
  process.env.SPV_INBOX_DIR = join(base, 'inbox')
  process.env.SPV_QUEUE_DIR = join(base, 'spv')
  process.env.SPV_QUEUE_DIR = join(base, 'spv')
  process.env.DSH_SUPERAGENT_STATE_DIR = join(base, 'state')
  try {
    // 1. credit exhaustion waits the first rung, logs one attempt, and retries the same request.
    {
      const file = join(base, 'a', 'records', 'llm-retries.json')
      const h = harness({ dataRoot: join(base, 'a'), ledgerFile: file })
      const pending = h.emit({ provider: 'commandcode', model: 'deepseek-v4-pro', failure: creditFailure }, async () => undefined)
      await settle(h.timers)
      assert.deepEqual(h.timers.delays, [MIN], 'attempt 1 waits 1m by default')
      assert.equal(h.timers.size, 1)
      h.timers.fireAll()
      assert.deepEqual(await pending, { kind: 'retry' })
      assert.match(h.log.info.join('\n'), /attempt 1 for commandcode\/deepseek-v4-pro after 1m/)
      assert.match(h.log.info.join('\n'), /insufficient credits/)
      const ledger = JSON.parse(await readFile(file, 'utf8'))
      const entry = Object.values(ledger.retries).find(item => item.model === 'deepseek-v4-pro')
      assert.equal(entry.attempt, 1)
      assert.equal(entry.lastDelayMs, MIN)
      ok('credit: waits 1m, logs attempt 1, returns a retry decision and records it')
    }

    // 2. an invalid credential is a configuration error: no retry, one warning naming it.
    {
      const h = harness({ dataRoot: join(base, 'b') })
      const result = await h.emit({
        provider: 'commandcode',
        model: 'm',
        failure: { code: 'INVALID_CREDENTIAL', status: 401, message: 'invalid api key' },
      }, async () => undefined)
      assert.equal(result, undefined)
      assert.equal(h.timers.size, 0)
      assert.match(h.log.warn.join('\n'), /not retrying commandcode\/m: INVALID_CREDENTIAL/)
      ok('401 INVALID_CREDENTIAL: no retry, one warning that names the reason')
    }

    // 3. a decision from the layers below is never overridden.
    {
      const h = harness({ dataRoot: join(base, 'c') })
      const decided = { kind: 'retry', source: 'downstream' }
      const result = await h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => decided)
      assert.equal(result, decided)
      assert.equal(h.timers.size, 0, 'no wait is scheduled when downstream decided')
      assert.deepEqual(h.log.info, [])
      ok('downstream decision: returned unchanged, no extra wait or log line')
    }

    // 4. the request's own signal cancels the wait and leaves no timer behind.
    {
      const h = harness({ dataRoot: join(base, 'd') })
      const controller = new AbortController()
      const pending = h.emit({
        provider: 'p', model: 'm', signal: controller.signal, failure: creditFailure,
      }, async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.size, 1)
      controller.abort()
      assert.equal(await pending, undefined)
      assert.equal(h.timers.size, 0, 'the abort cleared the pending timer')
      ok('abort: the wait resolves undefined and no fake timer is left pending')
    }

    // 5. the ladder is 1m/5m/15m then 15m forever; a short provider hint wins, a long one is ignored.
    {
      assert.deepEqual(DEFAULT_LADDER, ['1m', '5m', '15m'])
      assert.equal(DEFAULT_TAIL, '15m')
      const waits = [1, 2, 3, 4, 100].map(attempt => delayForAttempt(attempt))
      assert.deepEqual(waits, [MIN, 5 * MIN, 15 * MIN, 15 * MIN, 15 * MIN])
      assert.equal(delayForAttempt(1, { providerRetryAfterMs: 30_000 }), 30_000)
      assert.equal(delayForAttempt(2, { providerRetryAfterMs: 20 * MIN }), 5 * MIN, 'a hint past 15m is ignored')
      assert.equal(delayForAttempt(4, { providerRetryAfterMs: 15 * MIN }), 15 * MIN)
      assert.deepEqual(
        [1, 2, 3].map(attempt => delayForAttempt(attempt, { ladder: ['2m'], tail: '7m' })),
        [2 * MIN, 7 * MIN, 7 * MIN],
      )
      assert.equal(parseDelay('90s'), 90_000)
      assert.equal(parseDelay('15'), 15 * MIN)
      assert.equal(parseDelay('nope'), null)
      ok('delays: ladder then tail forever, provider hint bounded by 15m, configurable ladder')
    }

    // 6. restart: the ledger keeps counting attempts and the next rung.
    {
      const dir = join(base, 'e')
      const file = join(dir, 'records', 'llm-retries.json')
      const first = harness({ dataRoot: dir, ledgerFile: file })
      const one = first.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      await settle(first.timers)
      first.timers.fireAll()
      assert.deepEqual(await one, { kind: 'retry' })
      const second = harness({ dataRoot: dir, ledgerFile: file })
      const two = second.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      await settle(second.timers)
      assert.deepEqual(second.timers.delays, [5 * MIN], 'the second attempt waits 5m after a restart')
      second.timers.fireAll()
      assert.deepEqual(await two, { kind: 'retry' })
      const ledger = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(Object.values(ledger.retries).find(item => item.model === 'm').attempt, 2)
      ok('restart: the ledger re-reads attempt 2 and arms the 5m rung')
    }

    // 7. exactly one "still retrying" summary per consecutive 24h.
    {
      let now = T0
      const h = harness({ dataRoot: join(base, 'f'), now: () => now })
      const run = async () => {
        const pending = h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
        await settle(h.timers)
        h.timers.fireAll()
        return pending
      }
      await run()
      assert.doesNotMatch(h.log.info.join('\n'), /still retrying/, 'the first attempt is not a summary')
      now = T0 + 23 * HOUR
      await run()
      assert.doesNotMatch(h.log.info.join('\n'), /still retrying/)
      now = T0 + 25 * HOUR
      await run()
      assert.match(h.log.info.join('\n'), /still retrying p\/m — attempt 3/)
      now = T0 + 26 * HOUR
      await run()
      assert.equal((h.log.info.join('\n').match(/still retrying/g) ?? []).length, 1, 'not again after one hour')
      now = T0 + 50 * HOUR
      await run()
      assert.equal((h.log.info.join('\n').match(/still retrying/g) ?? []).length, 2)
      ok('visibility: one summary per consecutive 24h, not once per attempt')
    }

    // 8. the kill switch turns retries off without touching the failure classification.
    {
      assert.equal(retryForeverEnabled({ retryForever: false }), false)
      assert.equal(retryForeverEnabled({ retryForever: '0' }), false)
      assert.equal(retryForeverEnabled({}, { WHEELCHAIR_LLM_RETRY_FOREVER: '0' }), false)
      assert.equal(retryForeverEnabled({}, {}), true)
      const h = harness({ dataRoot: join(base, 'g'), retryForever: false })
      const result = await h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      assert.equal(result, undefined)
      assert.equal(h.timers.size, 0)
      ok('kill switch: retryForever false (and WHEELCHAIR_LLM_RETRY_FOREVER=0) disables retries')
    }

    // 9. disposal aborts a wait that is in flight.
    {
      const h = harness({ dataRoot: join(base, 'i') })
      const pending = h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.size, 1)
      h.dispose()
      assert.equal(await pending, undefined)
      assert.equal(h.timers.size, 0)
      ok('dispose: an in-flight wait is aborted and its timer cleared')
    }

    // 10. classification covers every class the task requires, and refuses the permanent ones.
    {
      assert.equal(classifyFailure({ message: 'insufficient credits' }).cause, 'credit')
      assert.equal(classifyFailure({ message: '额度不足' }).cause, 'credit')
      assert.equal(classifyFailure({ status: 429, message: 'rate limit' }).retry, true)
      assert.equal(classifyFailure({ code: 'TIMEOUT', message: 'read timed out' }).retry, true)
      assert.equal(classifyFailure({ code: 'TRANSPORT', message: 'ECONNRESET' }).retry, true)
      assert.equal(classifyFailure({ status: 502, message: 'bad gateway' }).retry, true)
      assert.equal(classifyFailure({ code: 'CONTEXT_WINDOW_EXCEEDED' }).retry, false)
      assert.equal(classifyFailure({ status: 413 }).retry, false)
      assert.equal(classifyFailure({ status: 400, message: 'invalid tool schema' }).retry, false)
      assert.match(classifyFailure({ status: 400, message: 'invalid tool schema' }).reason, /400-class/)
      assert.match(classifyFailure({ message: 'model gpt-x not found' }).reason, /model|400-class/)
      assert.equal(classifyFailure({ message: 'plan not allowed for this account' }).retry, false)
      // dsh maps an exhausted account quota to QUOTA/402: the credit class, not a must-fail.
      const quota = classifyFailure({ code: 'QUOTA', status: 402, message: 'Payment Required' })
      assert.equal(quota.retry, true)
      assert.equal(quota.cause, 'credit')
      assert.equal(classifyFailure({ code: 'ACCOUNT_QUOTA', message: 'account quota exhausted' }).cause, 'credit')
      assert.equal(classifyFailure({ message: 'something odd' }).retry, false)
      assert.equal(waitDelay(0, undefined, fakeTimers()) instanceof Promise, true)
      assert.equal(MAX_TIMER_MS, 2 ** 31 - 1, 'the timer clamps at setTimeout’s ceiling')
      ok('classification: credit/rate/network/5xx retry; 401/context/413/400/model/plan do not')
    }

    // 10a. Upstream pressure (token limit / empty response / reasoning stall, and the provider's
    // "still failed after N automatic retries" wording) retries a bounded number of times (6) and
    // then becomes a must-fail card with exactly one dispatcher notice; 400 is never retried.
    {
      assert.equal(classifyFailure({ code: 'OUTPUT_TOKEN_LIMIT' }).retry, true)
      assert.deepEqual(classifyFailure({ code: 'OUTPUT_TOKEN_LIMIT' }), { retry: true, cause: 'output_token_limit', bounded: true })
      assert.equal(classifyFailure({ code: 'EMPTY_RESPONSE' }).retry, true)
      assert.equal(classifyFailure({ code: 'REASONING_LIMIT' }).retry, true)
      assert.equal(classifyFailure({ message: 'Command Code 请求在 3 次自动重试后仍失败，请稍后再试' }).bounded, true)
      assert.equal(classifyFailure({ message: 'still failed after 3 retries' }).bounded, true)
      // The exact upstream refusal (docs/PITFALLS/worker-400-invalid-request-error-images.md).
      const refusal = 'LlmError: Command Code 请求失败（HTTP 400）（错误类型：invalid_request_error）：服务端拒绝了本次请求，请检查模型、套餐和请求设置。   (PROVIDER_HTTP_ERROR, status 400)'
      const rejected = classifyFailure({ code: 'PROVIDER_HTTP_ERROR', status: 400, message: refusal })
      assert.equal(rejected.retry, false)
      assert.match(rejected.reason, /400-class/)
      assert.equal(classifyFailure({ code: 'PROVIDER_HTTP_ERROR', message: refusal }).retry, false, 'the text alone still means a 400 request error')

      const dataRoot = join(base, 'pressure')
      const queueDir = join(base, 'queue-pressure')
      const h = harness({ dataRoot, spvQueueDir: queueDir, subspvQueueDir: join(base, 'subspv-pressure') })
      const payload = { agent: { session: { id: 'sess-pressure' } }, turn: { id: 'turn-p' }, step: 1, provider: 'commandcode', model: 'm', failure: { code: 'OUTPUT_TOKEN_LIMIT', status: 0, message: 'max output tokens reached' } }
      // Attempts 1..6 wait and retry.
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        const pending = h.emit(payload, async () => undefined)
        await settle(h.timers)
        h.timers.fireAll()
        assert.deepEqual(await pending, { kind: 'retry' }, `pressure attempt ${attempt} retries`)
      }
      assert.equal(await outboxCount(queueDir), 1, 'one injection from attempt 4, not before')
      // Attempt 7 is the bound: terminal card, one more dispatcher notice, no timer, no more attempts.
      const last = await h.emit(payload, async () => undefined)
      assert.equal(last, undefined, 'the bounded pressure failure stops after 6 attempts')
      assert.equal(h.timers.size, 0, 'no further timer')
      const cards = (await listEntries(dataRoot, { status: 'all' })).entries
      assert.equal(cards.length, 1, 'the same card')
      assert.equal(cards[0].status, 'open')
      assert.match(cards[0].title, /（不会自动重试）$/)
      assert.match(cards[0].detail, /不会自动重试：output_token_limit.*重试 6 次/)
      assert.equal(await outboxCount(queueDir), 2, 'the terminal failure sends one more dispatcher notice')
      // A 400 invalid_request_error never retries and sends exactly one notice.
      const dataRoot400 = join(base, 'rejected400')
      const queue400 = join(base, 'queue-400')
      const h400 = harness({ dataRoot: dataRoot400, spvQueueDir: queue400, subspvQueueDir: join(base, 'subspv-400') })
      const stop = await h400.emit({
        agent: { session: { id: 'sess-400' } },
        turn: { id: 'turn-400' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: { code: 'PROVIDER_HTTP_ERROR', status: 400, message: refusal },
      }, async () => undefined)
      assert.equal(stop, undefined)
      assert.equal(h400.timers.size, 0)
      const cards400 = (await listEntries(dataRoot400, { status: 'all' })).entries
      assert.equal(cards400.length, 1)
      assert.equal(cards400[0].status, 'open')
      assert.match(cards400[0].detail, /不会自动重试：400-class request error.*invalid_request_error/s)
      assert.equal(await outboxCount(queue400), 1, 'one dispatcher notice for the 400 refusal')
      const notice = JSON.parse(await readFile(join(queue400, 'outbox', (await readdir(join(queue400, 'outbox'))).find(name => name.endsWith('.json'))), 'utf8'))
      assert.equal(notice.kind, 'reply')
      assert.match(notice.text, /这次中断不会自动重试/)
      assert.match(notice.text, /已记入 wca-box anomaly：box-/)
      ok('pressure: token-limit/empty/reasoning retry up to 6 then must-fail + one notice; 400 invalid_request_error never retries and notifies once')
    }

    // 10b. `retry --stop-all` writes the shared stop marker; a live plugin stops once and says so.
    {
      const dataRoot = join(base, 'stop')
      const written = writeStopMarker({ dataRoot, by: 'retry --stop-all', now: '2026-01-01T00:00:00.000Z' })
      assert.deepEqual(readStopMarker({ dataRoot }), written)
      const h = harness({ dataRoot })
      const first = await h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      assert.equal(first, undefined)
      assert.equal(h.timers.size, 0, 'a stopped plugin never arms a timer')
      assert.match(h.log.info.join('\n'), /stopped by retry --stop-all at 2026-01-01T00:00:00.000Z/)
      assert.equal((h.log.info.join('\n').match(/stopped by retry --stop-all/g) ?? []).length, 1)
      await h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      assert.equal((h.log.info.join('\n').match(/stopped by retry --stop-all/g) ?? []).length, 1, 'logged once per session')
      assert.equal(clearStopMarker({ dataRoot }), true)
      assert.equal(readStopMarker({ dataRoot }), null)
      const resumed = h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.size, 1, 'removing the marker resumes retries')
      h.timers.fireAll()
      assert.deepEqual(await resumed, { kind: 'retry' })
      ok('stop marker: retry --stop-all file stops a live plugin once, --resume-all removes it')
    }

    // 10c. A stop that lands during the wait clears that retry too.
    {
      const dataRoot = join(base, 'stop-wait')
      const h = harness({ dataRoot })
      const pending = h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.size, 1, 'the retry waits on the first rung')
      writeStopMarker({ dataRoot, by: 'retry --stop-all' })
      h.timers.fireAll()
      assert.equal(await pending, undefined, 'a stop during the wait cancels the retry')
      const ledger = JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8'))
      assert.equal(Object.values(ledger.retries).find(item => item.model === 'm').attempt, 1)
      assert.match(h.log.info.join('\n'), /stopped by retry --stop-all/)
      ok('stop marker: a stop during the wait clears the pending retry')
    }

    // 10d. One interruption, three outcomes: a card per (session, request), silent 1-3, the title
    // carries the next time from attempt 4, one injection, success resolves, must-fail stays open.
    {
      const dataRoot = join(base, 'part2')
      // Earlier sections share the sandbox dispatcher queue; isolate this block so its count is exact.
      const queueDir = join(base, 'queue-part2')
      const h = harness({ dataRoot, spvQueueDir: queueDir, subspvQueueDir: join(base, 'subspv-part2') })
      const inboxCount = () => outboxCount(queueDir)
      const payload = {
        agent: { session: { id: 'sess-1' } },
        turn: { id: 'turn-1' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const pending = h.emit(payload, async () => undefined)
        await settle(h.timers)
        h.timers.fireAll()
        assert.deepEqual(await pending, { kind: 'retry' })
      }
      let cards = (await listEntries(dataRoot)).entries
      assert.equal(cards.length, 1, 'one card for the whole request')
      assert.equal(cards[0].status, 'open')
      assert.doesNotMatch(cards[0].title, /重试中/)
      assert.equal(await inboxCount(), 0, 'attempts 1-3 inject nothing')

      for (let attempt = 4; attempt <= 5; attempt += 1) {
        const pending = h.emit(payload, async () => undefined)
        await settle(h.timers)
        h.timers.fireAll()
        assert.deepEqual(await pending, { kind: 'retry' })
      }
      cards = (await listEntries(dataRoot)).entries
      assert.equal(cards.length, 1)
      assert.match(cards[0].title, /（重试中，下次 \d\d:\d\d）$/)
      assert.equal(await inboxCount(), 1, 'exactly one injection after attempt 3')
      assert.match(cards[0].detail, /第 4 次尝试/)
      assert.match(cards[0].detail, /第 5 次尝试/)
      const ledger = JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8'))
      assert.equal(Object.values(ledger.retries).find(item => item.model === 'm').displayAttempts, 5)

      const decided = { kind: 'retry', source: 'downstream' }
      const done = await h.emit(payload, async () => decided)
      assert.equal(done, decided, 'a downstream decision is returned untouched')
      cards = (await listEntries(dataRoot, { status: 'all' })).entries
      assert.equal(cards.length, 1)
      assert.equal(cards[0].status, 'open', 'a decision is not a success: the card stays open until the turn boundary')
      assert.equal(await inboxCount(), 1, 'resolution never injects')

      // The turn boundary is the honest success signal; the recovered count matches the fired
      // attempts (5), not only the attempts this process happened to observe.
      await h.emitTurnStopping({ agent: { session: { id: 'sess-1' } }, turn: { id: 'turn-1' }, signal: new AbortController().signal })
      cards = (await listEntries(dataRoot, { status: 'all' })).entries
      assert.equal(cards[0].status, 'resolved')
      assert.match(cards[0].detail, /recovered after 5 attempts/)
      assert.doesNotMatch(cards[0].title, /重试中/)

      const before = await inboxCount()
      const mustFail = await h.emit({
        agent: { session: { id: 'sess-2' } },
        turn: { id: 'turn-2' },
        step: 1,
        provider: 'p',
        model: 'm',
        failure: { code: 'INVALID_CREDENTIAL', status: 401, message: 'invalid api key' },
      }, async () => undefined)
      assert.equal(mustFail, undefined)
      const all = (await listEntries(dataRoot, { status: 'all' })).entries
      const mustCard = all.find(entry => entry.assignment === 'sess-2:turn-2:1')
      assert.ok(mustCard, 'a must-fail request gets exactly one card')
      assert.equal(mustCard.status, 'open')
      assert.match(mustCard.detail, /不会自动重试：INVALID_CREDENTIAL/)
      assert.equal(await inboxCount(), before + 1, 'a must-fail now sends one dispatcher notice')
      assert.match(mustCard.detail, /不会自动重试：INVALID_CREDENTIAL/)
      ok('plugin: one card per request, silent 1-3, one injection, next-time title, success resolves, must-fail open + notice')
    }

    // 10e. The turn stop boundary is the success signal: no request-error follows a real recovery, so
    // `agent/turn-stopping` resolves the open card for that session/turn. A must-fail card stays open.
    {
      const dataRoot = join(base, 'part3')
      const h = harness({ dataRoot, spvQueueDir: join(base, 'queue-part3'), subspvQueueDir: join(base, 'subspv-part3') })
      const payload = {
        agent: { session: { id: 'sess-3' } },
        turn: { id: 'turn-3' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }
      const pending = h.emit(payload, async () => undefined)
      await settle(h.timers)
      h.timers.fireAll()
      assert.deepEqual(await pending, { kind: 'retry' })
      let cards = (await listEntries(dataRoot)).entries
      assert.equal(cards.length, 1)
      assert.equal(cards[0].status, 'open')

      await h.emitTurnStopping({ agent: { session: { id: 'sess-3' } }, turn: { id: 'turn-3' }, signal: new AbortController().signal })
      cards = (await listEntries(dataRoot, { status: 'all' })).entries
      assert.equal(cards.length, 1)
      assert.equal(cards[0].status, 'resolved')
      assert.match(cards[0].detail, /recovered after 1 attempt,/)
      assert.doesNotMatch(cards[0].title, /重试中/)

      // A cancelled turn must not claim "recovered".
      const h2 = harness({ dataRoot, timers: fakeTimers() })
      const abortPayload = {
        agent: { session: { id: 'sess-4' } },
        turn: { id: 'turn-4' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }
      const pending2 = h2.emit(abortPayload, async () => undefined)
      await settle(h2.timers)
      h2.timers.fireAll()
      assert.deepEqual(await pending2, { kind: 'retry' })
      const controller = new AbortController()
      controller.abort()
      await h2.emitTurnStopping({ agent: { session: { id: 'sess-4' } }, turn: { id: 'turn-4' }, signal: controller.signal })
      cards = (await listEntries(dataRoot, { status: 'all' })).entries
      const aborted = cards.find(entry => entry.assignment === 'sess-4:turn-4:1')
      assert.equal(aborted.status, 'resolved')
      assert.match(aborted.detail, /中断结束（会话已取消）/)
      assert.doesNotMatch(aborted.detail, /recovered after/)

      // Must-fail is not a recovery: turn-stopping must leave it open.
      const must = await h.emit({
        agent: { session: { id: 'sess-5' } },
        turn: { id: 'turn-5' },
        step: 1,
        provider: 'p',
        model: 'm',
        failure: { code: 'INVALID_CREDENTIAL', status: 401, message: 'invalid api key' },
      }, async () => undefined)
      assert.equal(must, undefined)
      await h.emitTurnStopping({ agent: { session: { id: 'sess-5' } }, turn: { id: 'turn-5' }, signal: new AbortController().signal })
      cards = (await listEntries(dataRoot, { status: 'all' })).entries
      const mustCard = cards.find(entry => entry.assignment === 'sess-5:turn-5:1')
      assert.equal(mustCard.status, 'open')
      assert.match(mustCard.detail, /不会自动重试/)
      ok('turn-stopping: a real turn boundary resolves the card, cancellation is neutral, must-fail stays open')
    }

    // 10f. Resolving one interruption resets the ladder for the next one: it must start at 1m, not
    // inherit the resolved interruption's tail position.
    {
      const dataRoot = join(base, 'ladder-reset')
      const h = harness({ dataRoot, spvQueueDir: join(base, 'queue-ladder'), subspvQueueDir: join(base, 'subspv-ladder') })
      const first = {
        agent: { session: { id: 'sess-a' } },
        turn: { id: 'turn-a' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }
      let pending = h.emit(first, async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.delays[0], MIN)
      h.timers.fireAll()
      assert.deepEqual(await pending, { kind: 'retry' })
      await h.emitTurnStopping({ agent: { session: { id: 'sess-a' } }, turn: { id: 'turn-a' }, signal: new AbortController().signal })

      const second = {
        agent: { session: { id: 'sess-b' } },
        turn: { id: 'turn-b' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }
      pending = h.emit(second, async () => undefined)
      await settle(h.timers)
      assert.deepEqual(h.timers.delays, [MIN, MIN], 'a new interruption starts at 1m, not the tail')
      h.timers.fireAll()
      assert.deepEqual(await pending, { kind: 'retry' })
      ok('plugin ladder: resolving an interruption resets the delay for the next one')
    }

    // 10g. Restart hydration: attempts 1..5 across two processes keep one card, one injection and an
    // honest recovered count (the ledger is the only memory a fresh process has).
    {
      const dataRoot = join(base, 'restart-part2')
      const queueDir = join(base, 'queue-restart2')
      const inboxCount = () => outboxCount(queueDir)
      const payload = {
        agent: { session: { id: 'sess-r' } },
        turn: { id: 'turn-r' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }
      const first = harness({ dataRoot, spvQueueDir: queueDir, subspvQueueDir: join(base, 'subspv-restart2') })
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const pending = first.emit(payload, async () => undefined)
        await settle(first.timers)
        first.timers.fireAll()
        assert.deepEqual(await pending, { kind: 'retry' })
      }
      first.dispose()

      const second = harness({ dataRoot, spvQueueDir: queueDir, subspvQueueDir: join(base, 'subspv-restart2') })
      for (let attempt = 3; attempt <= 5; attempt += 1) {
        const pending = second.emit(payload, async () => undefined)
        await settle(second.timers)
        second.timers.fireAll()
        assert.deepEqual(await pending, { kind: 'retry' })
      }
      const cards = (await listEntries(dataRoot)).entries
      assert.equal(cards.length, 1, 'one card across both processes')
      assert.equal(cards[0].status, 'open')
      assert.match(cards[0].title, /（重试中，下次 \d\d:\d\d）$/)
      assert.match(cards[0].detail, /第 4 次尝试/)
      assert.match(cards[0].detail, /第 5 次尝试/)
      assert.doesNotMatch(cards[0].detail, /第 3 次尝试/, 'attempts 1-3 stay silent across the restart')
      assert.equal(await inboxCount(), 1, 'exactly one notice across both processes')
      const ledger = JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8'))
      assert.equal(Object.values(ledger.retries).find(item => item.model === 'm').displayAttempts, 5)
      await second.emitTurnStopping({ agent: { session: { id: 'sess-r' } }, turn: { id: 'turn-r' }, signal: new AbortController().signal })
      const resolved = (await listEntries(dataRoot, { status: 'all' })).entries
      assert.equal(resolved[0].status, 'resolved')
      assert.match(resolved[0].detail, /recovered after 5 attempts/)
      ok('plugin restart: hydration keeps one card, one injection and an honest recovered count')
    }

    // 10h. A must-fail that lands on an already-resolved card must reopen it, not hide the terminal
    // failure behind a "recovered" status.
    {
      const dataRoot = join(base, 'reopen')
      const h = harness({ dataRoot, spvQueueDir: join(base, 'queue-reopen'), subspvQueueDir: join(base, 'subspv-reopen') })
      const payload = {
        agent: { session: { id: 'sess-x' } },
        turn: { id: 'turn-x' },
        step: 1,
        provider: 'p',
        model: 'm',
        failure: creditFailure,
      }
      const pending = h.emit(payload, async () => undefined)
      await settle(h.timers)
      h.timers.fireAll()
      assert.deepEqual(await pending, { kind: 'retry' })
      await h.emitTurnStopping({ agent: { session: { id: 'sess-x' } }, turn: { id: 'turn-x' }, signal: new AbortController().signal })
      let cards = (await listEntries(dataRoot, { status: 'all' })).entries
      assert.equal(cards[0].status, 'resolved')
      assert.match(cards[0].detail, /recovered after 1 attempt,/)

      const must = h.emit({ ...payload, failure: { code: 'INVALID_CREDENTIAL', status: 401, message: 'invalid api key' } }, async () => undefined)
      assert.equal(await must, undefined)
      cards = (await listEntries(dataRoot, { status: 'all' })).entries
      assert.equal(cards.length, 1)
      assert.equal(cards[0].status, 'open', 'the terminal failure reopens the resolved card')
      assert.match(cards[0].detail, /不会自动重试：INVALID_CREDENTIAL/)
      assert.doesNotMatch(cards[0].title, /重试中/)
      ok('must-fail after a resolved card reopens it instead of hiding the terminal failure')
    }

    // 10i. A silent recovery (attempts 1–3) still ends the interruption: even when the box was not
    // writable and no card exists, its ladder entry is forgotten so the NEXT interruption starts at 1m.
    {
      const dataRoot = join(base, 'silent')
      const h = harness({ dataRoot, spvQueueDir: join(base, 'queue-silent'), subspvQueueDir: join(base, 'subspv-silent') })
      // A file where the mailbox directory belongs: card creation fails, the ledger still writes.
      await mkdir(dataRoot, { recursive: true })
      await writeFile(join(dataRoot, 'wca-box'), 'not a directory')
      const payload = {
        agent: { session: { id: 'sess-s' } },
        turn: { id: 'turn-s1' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }
      const first = h.emit(payload, async () => undefined)
      await settle(h.timers)
      assert.deepEqual(h.timers.delays, [MIN], 'the first attempt waits 1m')
      h.timers.fireAll()
      assert.deepEqual(await first, { kind: 'retry' })
      const file = join(dataRoot, 'records', 'llm-retries.json')
      assert.equal(
        Object.values(JSON.parse(await readFile(file, 'utf8')).retries).find(item => item.interruption === 'sess-s:turn-s1:1').attempt,
        1,
      )

      await h.emitTurnStopping({ agent: { session: { id: 'sess-s' } }, turn: { id: 'turn-s1' }, signal: new AbortController().signal })
      assert.equal(
        Object.values(JSON.parse(await readFile(file, 'utf8')).retries).find(item => item.interruption === 'sess-s:turn-s1:1'),
        undefined,
        'a silent recovery forgets the ladder entry even without a card',
      )

      const second = h.emit({ ...payload, turn: { id: 'turn-s2' } }, async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.delays.at(-1), MIN, 'the next interruption starts at 1m, not at the tail')
      h.timers.fireAll()
      assert.deepEqual(await second, { kind: 'retry' })
      ok('silent recovery: no card still forgets the ladder, so the next interruption starts at 1m')
    }

    // 10j. A ledger entry from a DIFFERENT unresolved interruption must not lend its ladder position.
    {
      const dataRoot = join(base, 'inherit')
      
      await mkdir(join(dataRoot, 'records'), { recursive: true })
      await writeFile(
        join(dataRoot, 'records', 'llm-retries.json'),
        `${JSON.stringify({ version: 1, retries: { 'commandcode/m': {
          attempt: 7,
          interruption: 'sess-old:turn-old:1',
          displayAttempts: 7,
          cardId: 'box-old',
          injected: true,
          firstRetryAt: 1,
        } } })}\n`,
      )
      const h = harness({ dataRoot, spvQueueDir: join(base, 'queue-inherit'), subspvQueueDir: join(base, 'subspv-inherit') })
      const pending = h.emit({
        agent: { session: { id: 'sess-new' } },
        turn: { id: 'turn-new' },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      }, async () => undefined)
      await settle(h.timers)
      assert.deepEqual(h.timers.delays, [MIN], 'an unrelated older entry does not make a new interruption wait 5m')
      h.timers.fireAll()
      assert.deepEqual(await pending, { kind: 'retry' })
      const entry = Object.values(JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8')).retries)
        .find(item => item.interruption === 'sess-new:turn-new:1')
      assert.equal(entry.attempt, 1, 'the new interruption gets its own slot instead of inheriting')
      assert.equal(entry.displayAttempts, 1)
      ok('ladder ownership: an unrelated older ledger entry is not inherited')
    }

    // 10k. Two concurrent interruptions for one provider/model own two slots and two ladders; a
    // restart continues each one's own attempt, and resolving one leaves the other alone.
    {
      const dataRoot = join(base, 'concurrent')
      const h = harness({ dataRoot, spvQueueDir: join(base, 'queue-concurrent'), subspvQueueDir: join(base, 'subspv-concurrent') })
      const mk = id => ({
        agent: { session: { id } },
        turn: { id: `turn-${id}` },
        step: 1,
        provider: 'commandcode',
        model: 'm',
        failure: creditFailure,
      })
      const a1 = h.emit(mk('sess-a'), async () => undefined)
      await settle(h.timers)
      h.timers.fireAll()
      assert.deepEqual(await a1, { kind: 'retry' })
      const b1 = h.emit(mk('sess-b'), async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.delays.at(-1), MIN, 'the second interruption starts at its own 1m, not a tail')
      h.timers.fireAll()
      assert.deepEqual(await b1, { kind: 'retry' })
      assert.equal(Object.keys(JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8')).retries).length, 2)

      const a2 = h.emit(mk('sess-a'), async () => undefined)
      await settle(h.timers)
      assert.equal(h.timers.delays.at(-1), 5 * MIN, 'A continues its own rung')
      h.timers.fireAll()
      assert.deepEqual(await a2, { kind: 'retry' })
      const afterA2 = JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8')).retries
      assert.equal(afterA2['sess-a:turn-sess-a:1'].attempt, 2)
      assert.equal(afterA2['sess-b:turn-sess-b:1'].attempt, 1)

      const h2 = harness({ dataRoot })
      const b2 = h2.emit(mk('sess-b'), async () => undefined)
      await settle(h2.timers)
      assert.equal(h2.timers.delays.at(-1), 5 * MIN, 'a restart resumes B at its own second rung')
      h2.timers.fireAll()
      assert.deepEqual(await b2, { kind: 'retry' })

      await h.emitTurnStopping({ agent: { session: { id: 'sess-a' } }, turn: { id: 'turn-sess-a' }, signal: new AbortController().signal })
      const remaining = JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8')).retries
      assert.deepEqual(Object.keys(remaining), ['sess-b:turn-sess-b:1'], 'resolving A leaves B in place')
      ok('concurrent interruptions: one slot and one ladder each, independent resolution and restart')

      // 10l. Two sessions failing together: the ledger is re-read right before the write, so the
      // slower handler cannot drop the other's slot (lost update).
      const shared = join(base, 'shared-ledger')
      const both = harness({ dataRoot: shared })
      const left = both.emit(
        { agent: { session: { id: 'sess-left' } }, turn: { id: 'turn-left' }, step: 1, provider: 'p', model: 'm', failure: creditFailure },
        async () => undefined,
      )
      const right = both.emit(
        { agent: { session: { id: 'sess-right' } }, turn: { id: 'turn-right' }, step: 1, provider: 'p', model: 'm', failure: creditFailure },
        async () => undefined,
      )
      for (let i = 0; i < 50 && both.timers.size < 2; i += 1) await new Promise(resolve => setImmediate(resolve))
      assert.equal(both.timers.size, 2, 'both handlers armed their first rung')
      both.timers.fireAll()
      assert.deepEqual(await left, { kind: 'retry' })
      assert.deepEqual(await right, { kind: 'retry' })
      const merged = JSON.parse(await readFile(join(shared, 'records', 'llm-retries.json'), 'utf8'))
      const slots = Object.entries(merged.retries)
      assert.equal(slots.length, 2, 'one slot per interruption survives the concurrent write')
      assert.deepEqual(slots.map(([, item]) => item.interruption).sort(), ['sess-left:turn-left:1', 'sess-right:turn-right:1'])
      for (const [, item] of slots) {
        assert.equal(item.attempt, 1)
        assert.equal(item.displayAttempts, 1)
      }
      ok('ledger: concurrent sessions neither drop nor inherit each other\'s slot')

      // 10m. A session killed before turn-stopping leaves a slot; older than 7 days it is pruned on
      // the next write, while a recent one stays.
      const old = join(base, 'prune-ledger')
      const oldFile = join(old, 'records', 'llm-retries.json')
      const pruned = harness({ dataRoot: old, ledgerFile: oldFile })
      await mkdir(join(old, 'records'), { recursive: true })
      const stamp = Date.now()
      await writeFile(
        oldFile,
        JSON.stringify({
          version: 1,
          retries: {
            'sess-dead:turn-1:1': { attempt: 4, provider: 'p', model: 'm', lastRetryAt: stamp - 8 * 24 * 60 * 60 * 1000, interruption: 'sess-dead:turn-1:1' },
            'sess-live:turn-1:1': { attempt: 2, provider: 'p', model: 'm', lastRetryAt: stamp - 60 * 1000, interruption: 'sess-live:turn-1:1' },
          },
        }),
      )
      const kept = pruned.emit(
        { agent: { session: { id: 'sess-new' } }, turn: { id: 'turn-new' }, step: 1, provider: 'p', model: 'm', failure: creditFailure },
        async () => undefined,
      )
      await settle(pruned.timers)
      pruned.timers.fireAll()
      assert.deepEqual(await kept, { kind: 'retry' })
      const afterPrune = JSON.parse(await readFile(oldFile, 'utf8'))
      assert.equal(afterPrune.retries['sess-dead:turn-1:1'], undefined, 'an idle slot older than 7 days is gone')
      assert.equal(afterPrune.retries['sess-live:turn-1:1'].attempt, 2, 'a recent slot is kept')
      assert.equal(afterPrune.retries['sess-new:turn-new:1'].attempt, 1)
      ok('ledger: slots untouched for over 7 days are pruned on the next write')
    }

    // 10n. Dispatcher routing is based on verifiable attribution, not a session-id prefix:
    //  - a worker session (`worker-<ticketId>`, created explicitly by dsh-superagent) reads its
    //    ticket from the deployment API (configured entryPort or the registry/env URL) and routes
    //    by the ticket's scope: source/queueId → subspv inbox, else SPV outbox;
    //  - a subspv host session has a REAL controller id `session-<uuid>` recorded in the subspv
    //    ledger `<stateDir>/subspv/state.json` under `session.id` → subspv inbox;
    //  - any other `session-<uuid>` (the SPV host) → SPV outbox.
    {
      const refusal = { code: 'INVALID_CREDENTIAL', status: 401, message: 'invalid api key' }
      const ticket = {
        id: 't1',
        title: 'Sub-dispatched ticket',
        // Real subspv dispatch: `dispatch_worker` stamps source=subspv_tools and the worker task id
        // (which is NOT a subspv queue file) as queueId.
        mandate: { basis: { scope: { project: 'tools/alpha', thread: 'main', queueId: 'q-worker-sub', source: 'subspv_tools' } } },
        assignments: [{ id: 'a1', state: 'running' }],
      }
      const workerPayload = {
        agent: { session: { id: 'worker-t1' } },
        turn: { id: 't1' },
        step: 1,
        provider: 'p',
        model: 'm',
        failure: refusal,
      }

      // (a) subspv-dispatched worker with an EXPLICIT entryPort + injected fetchImpl.
      const dataRootA = join(base, 'route-b1')
      const stateDirA = join(base, 'route-b1-state')
      const spvQueueA = join(stateDirA, 'spv')
      const subspvQueueA = join(stateDirA, 'subspv')
      await mkdir(join(subspvQueueA, 'pending'), { recursive: true })
      await writeFile(join(subspvQueueA, 'pending', 'q-sub.json'), '{}')
      let ticketFetchHits = 0
      const fetchImpl = async url => {
        if (String(url).includes('/orchestrator/api/tickets/t1')) ticketFetchHits += 1
        return { ok: true, status: 200, url: String(url), text: async () => JSON.stringify({ ticket }) }
      }
      const hA = harness({
        dataRoot: dataRootA,
        spvQueueDir: spvQueueA,
        subspvQueueDir: subspvQueueA,
        subspvStateDir: stateDirA,
        entryPort: 43210,
        fetchImpl,
      })
      assert.equal(await hA.emit(workerPayload, async () => undefined), undefined)
      assert.equal(ticketFetchHits, 1, 'B1 mutation guard: the configured entryPort makes the ticket lookup execute')
      const subA = await readSpvMessages(subspvQueueA).catch(() => [])
      assert.equal(subA.length, 1, 'B1: the subspv-dispatched worker notice is written to the subspv inbox')
      assert.equal(subA[0].dispatcher, 'subspv')
      assert.equal(subA[0].id, 'llm-notretryable-t1-worker-t1-t1-1')
      assert.match(subA[0].body, /这次中断不会自动重试/)
      assert.equal(await outboxCount(spvQueueA), 0, 'the SPV outbox stays empty')
      // Re-emitting the same terminal interruption is idempotent (same deterministic id).
      assert.equal(await hA.emit(workerPayload, async () => undefined), undefined)
      assert.equal((await readSpvMessages(subspvQueueA)).length, 1, 'the deterministic id dedupes the second notice')
      ok('routing B1: configured entryPort reads the ticket and sends a subspv worker notice to the subspv inbox')

      // (b) subspv host session with a REAL `session-<uuid>` id, DEFAULT config, matched via the ledger.
      const dataRootB = join(base, 'route-b2')
      const stateDirB = join(base, 'route-b2-state')
      const spvQueueB = join(stateDirB, 'spv')
      const subspvQueueB = join(stateDirB, 'subspv')
      await mkdir(subspvQueueB, { recursive: true })
      const realSession = 'session-cfe2443b-4c1e-4d1e-9d1e-0123456789ab'
      await writeFile(join(subspvQueueB, 'state.json'), `${JSON.stringify({
        spvProject: 'tools/alpha',
        session: { id: realSession, createdAt: '2026-01-01T00:00:00.000Z' },
      })}\n`)
      const hB = harness({ dataRoot: dataRootB, spvQueueDir: spvQueueB, subspvQueueDir: subspvQueueB, subspvStateDir: stateDirB })
      assert.equal(await hB.emit({
        agent: { session: { id: realSession } },
        turn: { id: 'turn-b' },
        step: 1,
        provider: 'p',
        model: 'm',
        failure: refusal,
      }, async () => undefined), undefined)
      const subB = await readSpvMessages(subspvQueueB).catch(() => [])
      assert.equal(subB.length, 1, 'B2: a real session-<uuid> recorded in the subspv ledger routes to the subspv inbox')
      assert.equal(subB[0].dispatcher, 'subspv')
      assert.equal(await outboxCount(spvQueueB), 0, 'the SPV outbox stays empty for the subspv host session')
      ok('routing B2: subspv ledger session.id (real session-<uuid>) with default config routes to the subspv inbox')

      // (c) the SPV host session: a real session-<uuid> NOT in the subspv ledger → SPV outbox.
      const dataRootC = join(base, 'route-b2-spv')
      const stateDirC = join(base, 'route-b2-spv-state')
      const spvQueueC = join(stateDirC, 'spv')
      const subspvQueueC = join(stateDirC, 'subspv')
      await mkdir(join(subspvQueueC, 'pending'), { recursive: true })
      await writeFile(join(subspvQueueC, 'pending', 'q-sub.json'), '{}')
      const hC = harness({ dataRoot: dataRootC, spvQueueDir: spvQueueC, subspvQueueDir: subspvQueueC, subspvStateDir: stateDirC })
      assert.equal(await hC.emit({
        agent: { session: { id: 'session-11111111-2222-4333-8444-555555555555' } },
        turn: { id: 'turn-c' },
        step: 1,
        provider: 'p',
        model: 'm',
        failure: refusal,
      }, async () => undefined), undefined)
      assert.equal(await outboxCount(spvQueueC), 1, 'an unrecorded SPV host session goes to the SPV outbox')
      assert.equal((await readSpvMessages(subspvQueueC).catch(() => [])).length, 0, 'and not to the subspv inbox')
      // A legacy/stub `subspv-` prefixed id with no ledger record is NOT enough: the prefix is no
      // longer the criterion, so it also goes to the SPV outbox (B2 mutation guard: reverting the
      // criterion to `startsWith('subspv-')` makes this assertion red).
      assert.equal(await hC.emit({
        agent: { session: { id: 'subspv-legacy-stub' } },
        turn: { id: 'turn-c2' },
        step: 1,
        provider: 'p',
        model: 'm',
        failure: refusal,
      }, async () => undefined), undefined)
      assert.equal(await outboxCount(spvQueueC), 2, 'a stub subspv- prefix without a ledger record goes to the SPV outbox')
      assert.equal((await readSpvMessages(subspvQueueC).catch(() => [])).length, 0, 'and not to the subspv inbox')
      ok('routing B2: real session-<uuid> / stub ids follow the ledger, not a subspv- prefix')

      // (d) default config for a subspv-dispatched worker: no entryPort passed, the deployment API
      //     port comes from the environment URL (DSH_SUPERAGENT_URL) and real fetch hits a stub HTTP
      //     server; the notice still reaches the subspv inbox (and the SPV-dispatched ticket goes to
      //     the SPV outbox).
      const server = createServer((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1')
        response.statusCode = url.pathname === '/orchestrator/api/tickets/t1' ? 200 : 404
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ ticket }))
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address()
      try {
        const dataRootD = join(base, 'route-b1-default')
        const stateDirD = join(base, 'route-b1-default-state')
        const spvQueueD = join(stateDirD, 'spv')
        const subspvQueueD = join(stateDirD, 'subspv')
        await mkdir(join(subspvQueueD, 'pending'), { recursive: true })
        await writeFile(join(subspvQueueD, 'pending', 'q-sub.json'), '{}')
        const hD = harness({
          dataRoot: dataRootD,
          spvQueueDir: spvQueueD,
          subspvQueueDir: subspvQueueD,
          subspvStateDir: stateDirD,
          env: { ...process.env, DSH_SUPERAGENT_URL: `http://127.0.0.1:${port}` },
        })
        assert.equal(await hD.emit(workerPayload, async () => undefined), undefined)
        const subD = await readSpvMessages(subspvQueueD).catch(() => [])
        assert.equal(subD.length, 1, 'default config resolves the deployment API from the environment URL')
        assert.equal(subD[0].dispatcher, 'subspv')
        assert.equal(await outboxCount(spvQueueD), 0, 'the SPV outbox stays empty')

        // An SPV-dispatched worker (`source: 'spv_tools'`) goes to the SPV outbox with default config.
        const dataRootE = join(base, 'route-spv-worker')
        const stateDirE = join(base, 'route-spv-worker-state')
        const spvQueueE = join(stateDirE, 'spv')
        const subspvQueueE = join(stateDirE, 'subspv')
        const spvTicket = { ...ticket, id: 't2', mandate: { basis: { scope: { project: 'tools/alpha', thread: 'main', queueId: 'q-spv', source: 'spv_tools' } } } }
        const spvServer = createServer((request, response) => {
          const url = new URL(request.url, 'http://127.0.0.1')
          response.statusCode = url.pathname === '/orchestrator/api/tickets/t2' ? 200 : 404
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ ticket: spvTicket }))
        })
        await new Promise(resolve => spvServer.listen(0, '127.0.0.1', resolve))
        const spvPort = spvServer.address().port
        try {
          const hE = harness({
            dataRoot: dataRootE,
            spvQueueDir: spvQueueE,
            subspvQueueDir: subspvQueueE,
            subspvStateDir: stateDirE,
            env: { ...process.env, DSH_SUPERAGENT_URL: `http://127.0.0.1:${spvPort}` },
          })
          assert.equal(await hE.emit({ ...workerPayload, agent: { session: { id: 'worker-t2' } } }, async () => undefined), undefined)
          assert.equal(await outboxCount(spvQueueE), 1, 'an SPV-dispatched worker notice goes to the SPV outbox')
          assert.equal((await readSpvMessages(subspvQueueE).catch(() => [])).length, 0, 'and not to the subspv inbox')
        } finally {
          await new Promise(resolve => spvServer.close(resolve))
        }
      } finally {
        await new Promise(resolve => server.close(resolve))
      }
      ok('routing default config: env URL resolves the ticket; subspv-dispatched → subspv inbox, SPV-dispatched → SPV outbox')
    }

    // 11. preset + install wiring: a row in all four profiles, the TUI dependency, the export, the files.
    {
      const root = join(import.meta.dirname, '..')
      for (const profile of ['wca.patch.yml', 'wca-spv-tui.patch.yml', 'wca-spv-web.patch.yml', 'wca-subspv.patch.yml']) {
        const text = await readFile(join(root, 'preset', 'profiles', profile), 'utf8')
        assert.match(text, /wheelchair-agent\/llm-retry-always/, `${profile} mounts the plugin`)
      }
      const tui = JSON.parse(await readFile(join(root, 'preset', 'profiles', 'wca-spv-tui.package.json'), 'utf8'))
      assert.equal(tui.dependencies['wheelchair-agent'], 'link:@WHEELCHAIR_AGENT@')
      const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
      assert.equal(manifest.exports['./llm-retry-always'], './src/spv/llm-retry-always.js')
      const install = await readFile(join(root, 'install.sh'), 'utf8')
      assert.match(install, /spv\/llm-retry-always\.js/)
      assert.match(install, /spv\/liveness\/service-watch\.js/)
      ok('wiring: four profile rows, the TUI package dependency, the package export and install.sh')
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
