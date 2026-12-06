#!/usr/bin/env node
/**
 * tests/test-llm-retry-always.mjs — the retry-forever plugin: credit exhaustion retries after the
 * ladder rung, 401 does not, a downstream decision is never overridden, waits are abortable and left
 * without timers, the ladder/tail/provider hint rule the delays, the ledger survives a restart, one
 * summary per consecutive 24h, the kill switch, and the preset/install wiring.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
import { clearStopMarker, readStopMarker, writeStopMarker } from '../src/shared/llm-retry-stop.js'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const T0 = Date.parse('2026-01-01T00:00:00Z')

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}
const tick = () => new Promise(done => setImmediate(done))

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
  }
}

const creditFailure = { code: 'PROVIDER_HTTP_402', status: 402, message: 'insufficient credits: top up the account' }

async function main() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-llm-retry-'))
  try {
    // 1. credit exhaustion waits the first rung, logs one attempt, and retries the same request.
    {
      const file = join(base, 'a', 'records', 'llm-retries.json')
      const h = harness({ dataRoot: join(base, 'a'), ledgerFile: file })
      const pending = h.emit({ provider: 'commandcode', model: 'deepseek-v4-pro', failure: creditFailure }, async () => undefined)
      await tick()
      assert.deepEqual(h.timers.delays, [MIN], 'attempt 1 waits 1m by default')
      assert.equal(h.timers.size, 1)
      h.timers.fireAll()
      assert.deepEqual(await pending, { kind: 'retry' })
      assert.match(h.log.info.join('\n'), /attempt 1 for commandcode\/deepseek-v4-pro after 1m/)
      assert.match(h.log.info.join('\n'), /insufficient credits/)
      const ledger = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(ledger.retries['commandcode/deepseek-v4-pro'].attempt, 1)
      assert.equal(ledger.retries['commandcode/deepseek-v4-pro'].lastDelayMs, MIN)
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
      await tick()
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
      await tick()
      first.timers.fireAll()
      assert.deepEqual(await one, { kind: 'retry' })
      const second = harness({ dataRoot: dir, ledgerFile: file })
      const two = second.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
      await tick()
      assert.deepEqual(second.timers.delays, [5 * MIN], 'the second attempt waits 5m after a restart')
      second.timers.fireAll()
      assert.deepEqual(await two, { kind: 'retry' })
      const ledger = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(ledger.retries['p/m'].attempt, 2)
      ok('restart: the ledger re-reads attempt 2 and arms the 5m rung')
    }

    // 7. exactly one "still retrying" summary per consecutive 24h.
    {
      let now = T0
      const h = harness({ dataRoot: join(base, 'f'), now: () => now })
      const run = async () => {
        const pending = h.emit({ provider: 'p', model: 'm', failure: creditFailure }, async () => undefined)
        await tick()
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
      await tick()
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
      assert.equal(classifyFailure({ message: 'something odd' }).retry, false)
      assert.equal(waitDelay(0, undefined, fakeTimers()) instanceof Promise, true)
      assert.equal(MAX_TIMER_MS, 2 ** 31 - 1, 'the timer clamps at setTimeout’s ceiling')
      ok('classification: credit/rate/network/5xx retry; 401/context/413/400/model/plan do not')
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
      await tick()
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
      await tick()
      assert.equal(h.timers.size, 1, 'the retry waits on the first rung')
      writeStopMarker({ dataRoot, by: 'retry --stop-all' })
      h.timers.fireAll()
      assert.equal(await pending, undefined, 'a stop during the wait cancels the retry')
      const ledger = JSON.parse(await readFile(join(dataRoot, 'records', 'llm-retries.json'), 'utf8'))
      assert.equal(ledger.retries['p/m'].attempt, 1)
      assert.match(h.log.info.join('\n'), /stopped by retry --stop-all/)
      ok('stop marker: a stop during the wait clears the pending retry')
    }

    // 11. preset + install wiring: a row in all three profiles, the TUI dependency, the export, the files.
    {
      const root = join(import.meta.dirname, '..')
      for (const profile of ['wca.patch.yml', 'wca-spv-tui.patch.yml', 'wca-spv-web.patch.yml']) {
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
      ok('wiring: three profile rows, the TUI package dependency, the package export and install.sh')
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
