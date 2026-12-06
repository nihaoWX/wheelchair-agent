#!/usr/bin/env node
/**
 * tests/test-retry.mjs — the supervisor retry ladder: credit waits do not burn rungs, network does,
 * the ledger survives a restart, `notRetryable` records the exact condition, and one 24h reminder.
 *
 * Orchestrator and provider are stubbed; the mailbox is the real core on a temp data root.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listEntries } from '../src/shared/box.js'
import {
  enqueueRetries,
  formatRetryRows,
  parseDuration,
  readRetries,
  retryConfig,
  retryKey,
  rungFor,
  statusRetries,
  stopRetries,
  tickRetries,
} from '../src/spv/liveness/retry.js'

const T0 = Date.parse('2026-01-01T00:00:00Z')
const MIN = 60 * 1000
const CONFIG = { ladder: [1 * MIN, 5 * MIN, 15 * MIN], tail: 15 * MIN }
const iso = ms => new Date(ms).toISOString()

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

function failedTicket({ id = 't1', assignment = 'a1', summary = 'insufficient credits', at = T0 } = {}) {
  return {
    id,
    title: `工单 ${id}`,
    updatedAt: iso(at),
    mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: `spv:${id}` } } },
    assignments: [
      {
        id: assignment,
        state: 'ended',
        startedAt: iso(at - MIN),
        endedAt: iso(at),
        report: { state: 'failed', summary, at: iso(at) },
      },
    ],
  }
}

async function dueTick(dataRoot, now, extra) {
  return tickRetries({ entry: { port: 9 }, dataRoot, now: iso(now), config: CONFIG, ...extra })
}

async function main() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-retry-'))
  process.env.WHEELCHAIR_AGENT_HOME = join(base, 'home')
  process.env.SPV_INBOX_DIR = join(base, 'inbox')
  process.env.SPV_QUEUE_DIR = join(base, 'spv')
  process.env.DSH_SUPERAGENT_STATE_DIR = join(base, 'state')
  try {
    assert.equal(parseDuration('15m'), 15 * MIN)
    assert.equal(parseDuration('90s'), 90 * 1000)
    assert.equal(parseDuration('2h'), 2 * 60 * MIN)
    assert.equal(parseDuration('15'), 15 * MIN)
    assert.equal(parseDuration('nope'), null)
    assert.equal(rungFor(1, CONFIG), MIN)
    assert.equal(rungFor(3, CONFIG), 15 * MIN)
    assert.equal(rungFor(4, CONFIG), 15 * MIN)
    assert.equal(rungFor(99, CONFIG), 15 * MIN)
    assert.deepEqual(retryConfig({ env: { SPV_RETRY_LADDER: '2m, 1m', SPV_RETRY_TAIL: '30s' } }), { ladder: [2 * MIN, MIN], tail: 30 * 1000 })
    assert.deepEqual(retryConfig({ env: {}, values: { 'retry.ladder': ['1m'], 'retry.tail': '7m' } }), { ladder: [MIN], tail: 7 * MIN })
    assert.equal(retryKey('t1', 'a1'), 't1:a1')
    ok('schedule: duration parsing, ladder rungs beyond the tail, env and injected settings')

    // A: credit does not burn a rung; the next tick after recovery retries once.
    const a = join(base, 'a')
    const ticketA = failedTicket()
    assert.equal((await enqueueRetries({ tickets: [ticketA], dataRoot: a, now: iso(T0), config: CONFIG })).created, 1)
    assert.equal((await readRetries(a)).retries['t1:a1'].nextAt, iso(T0 + MIN))

    const early = await dueTick(a, T0, { ticket: ticketA, preflight: async () => ({ result: 'ok' }) })
    assert.equal(early.due, 0)

    const credit = await dueTick(a, T0 + MIN, {
      ticket: ticketA,
      preflight: async () => ({ result: 'credit', reason: 'no balance' }),
      postRetryImpl: async () => {
        throw new Error('must not POST while credit is exhausted')
      },
    })
    assert.equal(credit.waiting, 1)
    let record = (await readRetries(a)).retries['t1:a1']
    assert.equal(record.attempts, 0)
    assert.equal(record.nextAt, iso(T0 + MIN + CONFIG.tail))
    assert.equal(record.history.at(-1).event, 'wait')

    let posts = 0
    const recovered = await dueTick(a, T0 + MIN + CONFIG.tail, {
      ticket: ticketA,
      preflight: async () => ({ result: 'ok' }),
      postRetryImpl: async () => {
        posts += 1
        return { ok: true, status: 200 }
      },
    })
    assert.equal(recovered.retried, 1)
    assert.equal(posts, 1)
    record = (await readRetries(a)).retries['t1:a1']
    assert.equal(record.state, 'retried')
    assert.equal(record.attempts, 1)
    assert.equal(record.nextAt, null)
    const entriesA = (await listEntries(a)).entries
    assert.equal(entriesA.length, 1)
    assert.match(entriesA[0].detail, /预检 credit/)
    assert.match(entriesA[0].detail, /重试成功（第 1 次/)
    assert.equal(entriesA[0].ticket, 't1')
    ok('credit: wait on the 15m tail without consuming a rung, then one POST after recovery')

    // B: network consumes the first rung.
    const b = join(base, 'b')
    const ticketB = failedTicket({ id: 't2', assignment: 'b1', summary: 'connect ECONNRESET' })
    await enqueueRetries({ tickets: [ticketB], dataRoot: b, now: iso(T0), config: CONFIG })
    let postsB = 0
    const network = await dueTick(b, T0 + MIN, {
      ticket: ticketB,
      preflight: async () => ({ result: 'network', reason: 'ECONNREFUSED' }),
      postRetryImpl: async () => {
        postsB += 1
        return { ok: true, status: 200 }
      },
    })
    assert.equal(network.waiting, 1)
    assert.equal(postsB, 0)
    record = (await readRetries(b)).retries['t2:b1']
    assert.equal(record.attempts, 1)
    // The ladder is the wait before each attempt: attempt 1 was due at +1m, so attempt 2 is +5m.
    assert.equal(record.nextAt, iso(T0 + MIN + 5 * MIN))
    assert.equal(record.history.at(-1).event, 'retry')

    const networkRecovered = await dueTick(b, T0 + 6 * MIN, {
      ticket: ticketB,
      preflight: async () => ({ result: 'ok' }),
      postRetryImpl: async () => {
        postsB += 1
        return { ok: true, status: 200 }
      },
    })
    assert.equal(networkRecovered.retried, 1)
    assert.equal(postsB, 1)
    assert.equal((await readRetries(b)).retries['t2:b1'].attempts, 2)
    ok('network: consumes the first rung, then waits the second rung before retrying')

    // C: a stale assignment is watched in `host-resume` mode, never POSTed while it is running. The
    // record becomes `recovered` when a new assignment takes over, and retries once it ends failed.
    const c = join(base, 'c')
    await enqueueRetries({
      stale: [{ ticketId: 't3', ticketTitle: 'Running', assignmentId: 'c1', project: 'tools/demo', thread: 'main', cause: 'interrupt' }],
      dataRoot: c,
      now: iso(T0),
      config: CONFIG,
    })
    record = (await readRetries(c)).retries['t3:c1']
    assert.equal(record.mode, 'host-resume')
    let postsC = 0
    let preflightsC = 0
    const runningTicket = { id: 't3', title: 'Running', updatedAt: iso(T0 - MIN), assignments: [{ id: 'c1', state: 'running', startedAt: iso(T0 - MIN) }] }
    const waitingC = await dueTick(c, T0 + MIN, {
      ticket: runningTicket,
      preflight: async () => {
        preflightsC += 1
        return { result: 'ok' }
      },
      postRetryImpl: async () => {
        postsC += 1
        throw new Error('postRetry must not be called for a running assignment')
      },
    })
    assert.equal(waitingC.waiting, 1)
    assert.equal(waitingC.recovered, 0)
    assert.equal(postsC, 0)
    assert.equal(preflightsC, 0)
    record = (await readRetries(c)).retries['t3:c1']
    assert.equal(record.state, 'waiting')
    assert.equal(record.mode, 'host-resume')
    assert.equal(record.nextAt, iso(T0 + MIN + 15 * MIN))
    assert.equal(record.history.at(-1).event, 'host-wait')
    // One host-wait note, and no second one inside 24h.
    const hostNotes = (await listEntries(c)).entries.filter(entry => entry.assignment === 'c1')
    assert.equal(hostNotes.length, 1)
    await dueTick(c, T0 + MIN + 15 * MIN, { ticket: runningTicket, postRetryImpl: async () => { postsC += 1 } })
    assert.equal((await listEntries(c)).entries.filter(entry => entry.assignment === 'c1').length, 1)
    assert.equal(postsC, 0)
    // The host restarts and a new assignment takes over.
    const recoveredC = await dueTick(c, T0 + MIN + 30 * MIN, {
      ticket: { id: 't3', title: 'Running', assignments: [{ id: 'c2', state: 'running', startedAt: iso(T0 + 20 * MIN) }] },
      postRetryImpl: async () => {
        postsC += 1
        throw new Error('no retry after recovery')
      },
    })
    assert.equal(recoveredC.recovered, 1)
    record = (await readRetries(c)).retries['t3:c1']
    assert.equal(record.state, 'recovered')
    assert.equal(record.nextAt, null)
    assert.equal(postsC, 0)
    ok('host-resume: a running stale assignment is watched, not POSTed, and recovers on a new assignment')

    // C2: the same watch retries once the assignment ends failed (mode switches to `retry`).
    const c2 = join(base, 'c2')
    await enqueueRetries({
      stale: [{ ticketId: 't3b', ticketTitle: 'Ended', assignmentId: 'e1', project: 'tools/demo', thread: 'main', cause: 'interrupt' }],
      dataRoot: c2,
      now: iso(T0),
      config: CONFIG,
    })
    let postsC2 = 0
    const endedTicket = { id: 't3b', title: 'Ended', assignments: [{ id: 'e1', state: 'ended', report: { state: 'failed', summary: 'timeout', at: iso(T0 + MIN) } }] }
    const retriedC2 = await dueTick(c2, T0 + MIN, {
      ticket: endedTicket,
      preflight: async () => ({ result: 'ok' }),
      postRetryImpl: async () => {
        postsC2 += 1
        return { ok: true, status: 200 }
      },
    })
    assert.equal(retriedC2.retried, 1)
    assert.equal(postsC2, 1)
    record = (await readRetries(c2)).retries['t3b:e1']
    assert.equal(record.mode, 'retry')
    assert.equal(record.state, 'retried')
    assert.equal(record.attempts, 1)
    ok('host-resume: an ended-failed assignment switches to the normal retry path in the same tick')

    // D: the endpoint's own notRetryable text wins over the local mirror.
    const d = join(base, 'd')
    const ticketD = failedTicket({ id: 't4', assignment: 'd1' })
    await enqueueRetries({ tickets: [ticketD], dataRoot: d, now: iso(T0), config: CONFIG })
    const refused = await dueTick(d, T0 + MIN, {
      ticket: ticketD,
      preflight: async () => ({ result: 'ok' }),
      postRetryImpl: async () => ({ ok: false, status: 400, code: 'notRetryable', error: 'Only an open ticket can be retried, and only when its worker last reported failed or blocked' }),
    })
    assert.equal(refused.stopped, 1)
    record = (await readRetries(d)).retries['t4:d1']
    assert.equal(record.stopReason, 'Only an open ticket can be retried, and only when its worker last reported failed or blocked')
    assert.equal(record.attempts, 0)
    ok('endpoint refusal: the server text is the recorded stop reason')

    // E: a restart keeps the schedule; a future nextAt is not due early.
    const e = join(base, 'e')
    const ticketE = failedTicket({ id: 't5', assignment: 'e1' })
    await enqueueRetries({ tickets: [ticketE], dataRoot: e, now: iso(T0), config: CONFIG })
    assert.equal((await statusRetries({ dataRoot: e })).length, 1)
    assert.equal((await dueTick(e, T0 + 30 * 1000, { ticket: ticketE, preflight: async () => ({ result: 'ok' }) })).due, 0)
    let postsE = 0
    assert.equal((await dueTick(e, T0 + 61 * 1000, {
      ticket: ticketE,
      preflight: async () => ({ result: 'ok' }),
      postRetryImpl: async () => {
        postsE += 1
        return { ok: true, status: 200 }
      },
    })).retried, 1)
    assert.equal(postsE, 1)
    ok('restart: the ledger is the schedule, and a not-yet-due record stays quiet')

    // F: one reminder per consecutive 24h, not one per poll.
    const f = join(base, 'f')
    const ticketF = failedTicket({ id: 't6', assignment: 'f1' })
    await enqueueRetries({ tickets: [ticketF], dataRoot: f, now: iso(T0), config: CONFIG })
    await dueTick(f, T0 + MIN, { ticket: ticketF, preflight: async () => ({ result: 'credit' }) })
    const day = await dueTick(f, T0 + 25 * 60 * MIN, { ticket: ticketF, preflight: async () => ({ result: 'credit' }) })
    assert.equal(day.reminders, 1)
    const reminders = (await readRetries(f)).retries['t6:f1'].history.filter(item => item.event === 'reminder')
    assert.equal(reminders.length, 1)
    const later = await dueTick(f, T0 + 25 * 60 * MIN + 16 * MIN, { ticket: ticketF, preflight: async () => ({ result: 'credit' }) })
    assert.equal(later.reminders, 0)
    assert.equal((await readRetries(f)).retries['t6:f1'].history.filter(item => item.event === 'reminder').length, 1)
    const body = (await listEntries(f)).entries.find(item => item.assignment === 'f1')
    assert.equal(typeof body?.detail, 'string')
    assert.match(body.detail, /仍在重试中：第 0 次/)
    ok('reminder: exactly one line after 24h of waiting, none on the next 16m tick')

    // G: operator stop.
    const g = join(base, 'g')
    const ticketG = failedTicket({ id: 't7', assignment: 'g1' })
    await enqueueRetries({ tickets: [ticketG], dataRoot: g, now: iso(T0), config: CONFIG })
    assert.equal((await stopRetries({ dataRoot: g, ticketId: 't7', now: iso(T0 + MIN) })).stopped, 1)
    assert.equal((await readRetries(g)).retries['t7:g1'].stopReason, 'operator stop')
    assert.equal((await dueTick(g, T0 + 2 * MIN, { ticket: ticketG, preflight: async () => ({ result: 'ok' }) })).due, 0)
    ok('operator stop: a stopped record is never due again')

    // H: `--stop-all` also stops live plugin retries through the shared marker.
    const h = join(base, 'h')
    const env = {
      ...process.env,
      WHEELCHAIR_AGENT_HOME: h,
      SPV_INBOX_DIR: join(h, 'inbox'),
      SPV_QUEUE_DIR: join(h, 'spv'),
      DSH_SUPERAGENT_STATE_DIR: join(h, 'state'),
    }
    const cli = args => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'wheelchair-agent.mjs'), ...args], {
      env,
      encoding: 'utf8',
    })
    const stoppedCli = cli(['retry', '--stop-all'])
    assert.equal(stoppedCli.status, 0, stoppedCli.stderr)
    assert.match(stoppedCli.stdout, /live sessions will stop at their next failure/)
    const marker = JSON.parse(await readFile(join(h, 'records', 'llm-retry-always.stop'), 'utf8'))
    assert.equal(marker.by, 'retry --stop-all')
    assert.ok(Number.isFinite(Date.parse(marker.at)))
    const resumedCli = cli(['retry', '--resume-all'])
    assert.equal(resumedCli.status, 0, resumedCli.stderr)
    assert.match(resumedCli.stdout, /stop marker removed/)
    ok('--stop-all: stops ledger/held and leaves the marker that live plugin retries honour')

    const rows = await statusRetries({ dataRoot: a })
    const text = formatRetryRows(rows, [{ id: 'held-x', kind: 'worker', reason: 'provider-credit', state: 'held', nextAt: iso(T0) }])
    assert.match(text, /t1/)
    assert.match(text, /attempts=1/)
    assert.match(text, /held:/)
    assert.match(text, /held-x/)
    ok('status text: attempts, cause, next time and held rows')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
