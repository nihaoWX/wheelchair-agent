#!/usr/bin/env node
/**
 * tests/test-retry.mjs — the supervisor retry ladder: credit waits do not burn rungs, network does,
 * the ledger survives a restart, `notRetryable` records the exact condition, and one 24h reminder.
 *
 * Orchestrator and provider are stubbed; the mailbox is the real core on a temp data root.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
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
// Reads use a simulated post-event clock: the fixture's 2026-01 timestamps are far in the past, and the
// lazy expiry sweep must not mistake them for wall-clock age.
const READ_AT = iso(T0 + 6 * 24 * 60 * MIN)
const listAt = (root, fields = {}) => listEntries(root, { ...fields, now: READ_AT })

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
  // Each section's dataRoot carries its own queue dirs so the dispatcher-notice counts never leak
  // across sections (production passes the deployment's entry.queueDir / stateDir).
  return tickRetries({
    entry: { port: 9, queueDir: join(dataRoot, 'spv'), stateDir: join(dataRoot, 'state') },
    dataRoot,
    now: iso(now),
    config: CONFIG,
    ...extra,
  })
}

/** 派单方通道（SPV 队列 outbox）里的通知：一条通知一个文件，不再写用户收件箱。 */
async function inboxFiles(dataRoot) {
  const root = join(dataRoot, 'spv', 'outbox')
  try {
    return (await readdir(root)).filter(name => name.endsWith('.json') && !name.startsWith('.'))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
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
    // The display counter counts the waited probe; the ladder rung is untouched.
    assert.equal(record.attempts, 1)
    assert.equal(record.rungs, 0)
    assert.equal(record.nextAt, iso(T0 + MIN + CONFIG.tail))
    assert.equal(record.history.at(-1).event, 'wait')
    let entriesA = (await listAt(a)).entries
    assert.equal(entriesA.length, 1)
    assert.equal(entriesA[0].status, 'open')
    assert.match(entriesA[0].title, /provider-credit/)
    // Attempts 1-3 are silent: no attempt note, no injected notice.
    assert.doesNotMatch(entriesA[0].detail, /第 1 次尝试/)
    assert.equal((await inboxFiles(a)).length, 0)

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
    assert.equal(record.attempts, 2)
    assert.equal(record.nextAt, null)
    entriesA = (await listAt(a, { status: 'all' })).entries
    assert.equal(entriesA.length, 1)
    assert.equal(entriesA[0].status, 'resolved')
    assert.match(entriesA[0].detail, /recovered after 2 attempts/)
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
    const hostNotes = (await listAt(c)).entries.filter(entry => entry.assignment === 'c1')
    assert.equal(hostNotes.length, 1)
    await dueTick(c, T0 + MIN + 15 * MIN, { ticket: runningTicket, postRetryImpl: async () => { postsC += 1 } })
    assert.equal((await listAt(c)).entries.filter(entry => entry.assignment === 'c1').length, 1)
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
    assert.equal(record.attempts, 1)
    const cardsD = (await listAt(d)).entries
    assert.equal(cardsD.length, 1)
    assert.equal(cardsD[0].status, 'open')
    assert.match(cardsD[0].detail, /不会自动重试：Only an open ticket can be retried/)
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
    const body = (await listAt(f)).entries.find(item => item.assignment === 'f1')
    assert.equal(typeof body?.detail, 'string')
    // Two credit probes fired by now (1m and 25h), so the reminder names attempt 2, not 0.
    assert.match(body.detail, /仍在重试中：第 2 次/)
    ok('reminder: exactly one line after 24h of waiting, none on the next 16m tick')

    // G: operator stop leaves a terminal card, not a card promising "重试中".
    const g = join(base, 'g')
    const ticketG = failedTicket({ id: 't7', assignment: 'g1' })
    const SHORT = { ladder: [MIN, MIN], tail: MIN }
    await enqueueRetries({ tickets: [ticketG], dataRoot: g, now: iso(T0), config: SHORT })
    // Build up attempts 1..5 with a network verdict, so the announced title carries the retry suffix.
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const tick = await dueTick(g, T0 + attempt * MIN, {
        config: SHORT,
        ticket: ticketG,
        preflight: async () => ({ result: 'network', reason: 'boom' }),
      })
      assert.equal(tick.due, 1)
    }
    const announced = (await listAt(g, { status: 'all' })).entries
    assert.equal(announced.length, 1)
    assert.match(announced[0].title, /（重试中，下次 \d\d:\d\d）$/)
    assert.equal((await stopRetries({ dataRoot: g, ticketId: 't7', now: iso(T0 + 6 * MIN) })).stopped, 1)
    assert.equal((await readRetries(g)).retries['t7:g1'].stopReason, 'operator stop')
    const gCards = (await listAt(g, { status: 'all' })).entries
    assert.equal(gCards.length, 1)
    assert.doesNotMatch(gCards[0].title, /重试中/, 'a stopped card must not claim it is retrying')
    assert.match(gCards[0].title, /不会自动重试/)
    assert.match(gCards[0].detail, /不会自动重试：operator stop/)
    assert.equal((await dueTick(g, T0 + 7 * MIN, { config: SHORT, ticket: ticketG, preflight: async () => ({ result: 'ok' }) })).due, 0)
    ok('operator stop: a stopped record is never due again and its card turns terminal')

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
    assert.match(text, /attempts=2/)
    assert.match(text, /held:/)
    assert.match(text, /held-x/)
    ok('status text: attempts, cause, next time and held rows')
    // M3: a closed ticket and an assignment that is not waiting for a person never enter the ladder.
    const m3 = join(base, 'm3')
    const closed = { ...failedTicket({ id: 't10' }), ended: { at: iso(T0), reason: 'done' } }
    const stillRunning = {
      id: 't11',
      title: 'Running',
      updatedAt: iso(T0),
      mandate: { basis: { scope: { project: 'tools/demo', thread: 'main', queueId: 'spv:t11' } } },
      assignments: [{ id: 'r1', state: 'running', startedAt: iso(T0) }],
    }
    const skipped = await enqueueRetries({ tickets: [closed, stillRunning], dataRoot: m3, now: iso(T0), config: CONFIG })
    assert.equal(skipped.created, 0)
    assert.deepEqual(Object.keys((await readRetries(m3)).retries), [])
    ok('enqueue: a closed ticket or a non-retryable assignment never enters the ladder')

    // I: ONE interruption card across the ladder — silent first three attempts, one injection from
    // the fourth, the title carries the next time, and success resolves that same entry.
    const i = join(base, 'i')
    const ticketI = failedTicket({ id: 't8', assignment: 'i1' })
    await enqueueRetries({ tickets: [ticketI], dataRoot: i, now: iso(T0), config: CONFIG })
    const creditTick = at => dueTick(i, at, {
      ticket: ticketI,
      preflight: async () => ({ result: 'credit', reason: 'no balance' }),
      postRetryImpl: async () => {
        throw new Error('must not POST while credit is exhausted')
      },
    })
    await creditTick(T0 + MIN)
    await creditTick(T0 + 16 * MIN)
    await creditTick(T0 + 31 * MIN)
    let cards = (await listAt(i)).entries
    assert.equal(cards.length, 1)
    assert.equal(cards[0].status, 'open')
    assert.doesNotMatch(cards[0].title, /重试中/)
    assert.equal((await inboxFiles(i)).length, 0)
    assert.doesNotMatch(cards[0].detail, /第 3 次尝试/)

    await creditTick(T0 + 46 * MIN) // attempt 4
    cards = (await listAt(i)).entries
    assert.equal(cards.length, 1)
    assert.match(cards[0].title, /（重试中，下次 \d\d:\d\d）$/)
    const injectedI = (await inboxFiles(i)).length
    assert.equal(injectedI, 1)
    await creditTick(T0 + 61 * MIN) // attempt 5
    cards = (await listAt(i)).entries
    assert.equal(cards.length, 1)
    assert.equal((await inboxFiles(i)).length, injectedI)
    assert.match(cards[0].detail, /第 4 次尝试/)
    assert.match(cards[0].detail, /第 5 次尝试/)
    record = (await readRetries(i)).retries['t8:i1']
    assert.equal(record.attempts, 5)
    assert.equal(record.cardInjected, true)

    const successI = await dueTick(i, T0 + 76 * MIN, {
      ticket: ticketI,
      preflight: async () => ({ result: 'ok' }),
      postRetryImpl: async () => ({ ok: true, status: 200 }),
    })
    assert.equal(successI.retried, 1)
    cards = (await listAt(i, { status: 'all' })).entries
    assert.equal(cards.length, 1)
    assert.equal(cards[0].status, 'resolved')
    assert.match(cards[0].detail, /recovered after 6 attempts/)
    // A resolved card must not still say it is retrying.
    assert.doesNotMatch(cards[0].title, /重试中/)
    assert.equal((await inboxFiles(i)).length, injectedI)
    ok('one card: silent first three attempts, single injection after 3, title next time, success resolves')

    // J: must-fail — one card left open with the reason and "不会自动重试", no injection.
    const j = join(base, 'j')
    const ticketJ = failedTicket({ id: 't9', assignment: 'j1' })
    await enqueueRetries({ tickets: [ticketJ], dataRoot: j, entry: { queueDir: join(j, 'spv'), stateDir: join(j, 'state') }, now: iso(T0), config: CONFIG })
    const inboxBeforeJ = (await inboxFiles(j)).length
    const refusedJ = await dueTick(j, T0 + MIN, {
      ticket: ticketJ,
      preflight: async () => ({ result: 'ok' }),
      postRetryImpl: async () => ({ ok: false, status: 400, code: 'notRetryable', error: 'model_not_allowed' }),
    })
    assert.equal(refusedJ.stopped, 1)
    const cardsJ = (await listAt(j)).entries
    assert.equal(cardsJ.length, 1)
    assert.equal(cardsJ[0].status, 'open')
    assert.match(cardsJ[0].detail, /不会自动重试：model_not_allowed/)
    assert.equal((await inboxFiles(j)).length, inboxBeforeJ + 1, 'a terminal must-fail now injects one dispatcher notice')
    ok('must-fail: one open card, the exact reason, "不会自动重试", and one dispatcher notice')

    // J2: a late notRetryable (the ladder already announced "next HH:MM") flips the same card to the
    // must-fail wording and drops the retry suffix.
    const j2 = join(base, 'j2')
    const ticketJ2 = failedTicket({ id: 't14', assignment: 'n1' })
    await enqueueRetries({ tickets: [ticketJ2], dataRoot: j2, now: iso(T0), config: CONFIG })
    let probesJ2 = 0
    const tickJ2 = at =>
      dueTick(j2, at, {
        ticket: ticketJ2,
        preflight: async () => (probesJ2++ < 4 ? { result: 'credit', reason: 'no balance' } : { result: 'ok' }),
        postRetryImpl: async () => ({ ok: false, status: 400, code: 'notRetryable', error: 'model_not_allowed' }),
      })
    await tickJ2(T0 + MIN)
    await tickJ2(T0 + 16 * MIN)
    await tickJ2(T0 + 31 * MIN)
    await tickJ2(T0 + 46 * MIN) // attempt 4 announces the next time
    let cardsJ2 = (await listAt(j2)).entries
    assert.match(cardsJ2[0].title, /（重试中，下次 \d\d:\d\d）$/)
    await tickJ2(T0 + 61 * MIN) // attempt 5: provider ok, but the endpoint refuses
    cardsJ2 = (await listAt(j2)).entries
    assert.equal(cardsJ2[0].status, 'open')
    assert.match(cardsJ2[0].title, /（不会自动重试）$/)
    assert.doesNotMatch(cardsJ2[0].title, /重试中/)
    assert.match(cardsJ2[0].detail, /不会自动重试：model_not_allowed/)
    ok('late must-fail: the announced title is stripped and names the must-fail state')

    // L: 100%-fail at enqueue time (a dead key) never enters the ladder; it gets one card with the
    // must-fail note and one dispatcher notice (deterministic id dedupes with the failure scan's).
    const l = join(base, 'l')
    const inboxBeforeL = (await inboxFiles(l)).length
    const authTicket = failedTicket({ id: 't12', assignment: 'l1', summary: 'HTTP 401 invalid api key' })
    const authEnqueue = await enqueueRetries({ tickets: [authTicket], dataRoot: l, entry: { queueDir: join(l, 'spv'), stateDir: join(l, 'state') }, now: iso(T0), config: CONFIG })
    assert.equal(authEnqueue.created, 0)
    assert.equal(authEnqueue.refused, 1)
    assert.deepEqual(Object.keys((await readRetries(l)).retries), [])
    let cardsL = (await listAt(l)).entries
    assert.equal(cardsL.length, 1)
    assert.equal(cardsL[0].status, 'open')
    assert.match(cardsL[0].title, /（不会自动重试）$/)
    assert.doesNotMatch(cardsL[0].title, /重试中/)
    assert.match(cardsL[0].detail, /不会自动重试：密钥无效（auth）/)
    assert.equal((await inboxFiles(l)).length, inboxBeforeL + 1, 'a dead-key enqueue injects one dispatcher notice')
    const authAgain = await enqueueRetries({ tickets: [authTicket], dataRoot: l, entry: { queueDir: join(l, 'spv'), stateDir: join(l, 'state') }, now: iso(T0 + MIN), config: CONFIG })
    assert.equal(authAgain.refused, 0)
    assert.equal((await listAt(l)).entries.length, 1)
    assert.equal((await inboxFiles(l)).length, inboxBeforeL + 1, 'a second enqueue does not notify again')
    ok('enqueue: a dead key is a must-fail card, never a ladder, and never a second entry')

    // L2: the 400 invalid_request_error interruption (docs/PITFALLS/worker-400-invalid-request-error-images.md)
    // is non-retryable (`other` cause), so at enqueue time it gets exactly one anomaly, one must-fail
    // card and one dispatcher notice — and the deterministic failure id dedupes with the failure scan.
    const l2 = join(base, 'l2')
    const refusal =
      'LlmError: Command Code 请求失败（HTTP 400）（错误类型：invalid_request_error）：服务端拒绝了本次请求，请检查模型、套餐和请求设置。   (PROVIDER_HTTP_ERROR, status 400)'
    const ticket400 = failedTicket({ id: 't400', assignment: 'p1', summary: refusal })
    const enq400 = await enqueueRetries({ tickets: [ticket400], dataRoot: l2, entry: { queueDir: join(l2, 'spv'), stateDir: join(l2, 'state') }, now: iso(T0), config: CONFIG })
    assert.equal(enq400.created, 0)
    assert.equal(enq400.refused, 1)
    assert.deepEqual(Object.keys((await readRetries(l2)).retries), [], 'a 400 refusal never enters the ladder')
    const cards400 = (await listAt(l2)).entries
    assert.equal(cards400.length, 1, 'one anomaly for the 400 interruption')
    assert.equal(cards400[0].status, 'open')
    assert.equal(cards400[0].ticket, 't400')
    assert.match(cards400[0].title, /不会自动重试/)
    assert.match(cards400[0].detail, /不会自动重试：其他原因（other）/)
    const noticeFiles400 = await inboxFiles(l2)
    assert.equal(noticeFiles400.length, 1, 'one notice to the dispatcher channel (not the user inbox)')
    assert.equal(noticeFiles400[0], 'failure-t400-p1.json', 'the deterministic failure notice id')
    const notice400 = JSON.parse(await readFile(join(l2, 'spv', 'outbox', noticeFiles400[0]), 'utf8'))
    assert.equal(notice400.kind, 'reply')
    assert.equal(notice400.ticketId, 't400')
    assert.match(notice400.text, /这次中断不会自动重试/)
    assert.match(notice400.text, /已记入 wca-box anomaly：box-/)
    // The same ticket scanned again is already refused and never notified twice.
    const enq400again = await enqueueRetries({ tickets: [ticket400], dataRoot: l2, entry: { queueDir: join(l2, 'spv'), stateDir: join(l2, 'state') }, now: iso(T0 + MIN), config: CONFIG })
    assert.equal(enq400again.refused, 0)
    assert.equal((await inboxFiles(l2)).length, 1)
    ok('400 invalid_request_error: non-retryable at enqueue, one anomaly + one dispatcher notice, never a ladder')

    // M: preflight auth (every slot 401/403) stops instead of waiting the tail forever.
    const m = join(base, 'm')
    const ticketM = failedTicket({ id: 't13', assignment: 'm1' })
    await enqueueRetries({ tickets: [ticketM], dataRoot: m, now: iso(T0), config: CONFIG })
    const authTick = await dueTick(m, T0 + MIN, {
      ticket: ticketM,
      preflight: async () => ({ result: 'credit', auth: true, reason: '密钥无效：所有已探测槽位都返回 401/403' }),
      postRetryImpl: async () => {
        throw new Error('must not POST with a dead key')
      },
    })
    assert.equal(authTick.stopped, 1)
    assert.equal(authTick.waiting, 0)
    const recordM = (await readRetries(m)).retries['t13:m1']
    assert.equal(recordM.state, 'stopped')
    assert.equal(recordM.attempts, 1)
    assert.match(recordM.stopReason, /密钥无效/)
    const cardsM = (await listAt(m)).entries
    assert.equal(cardsM.length, 1)
    assert.match(cardsM[0].detail, /不会自动重试：密钥无效/)
    ok('auth preflight: a dead key stops the ladder with the must-fail note')

    // K: mutation assertion — the success branch is load-bearing. If `resolveRecovered` (and its
    // status write) were deleted, the card above would still be `open`, so this suite would fail.
    assert.equal((await readRetries(i)).retries['t8:i1'].state, 'retried')
    assert.equal((await listAt(i, { status: 'all' })).entries[0].status, 'resolved')
    ok('mutation guard: success must resolve the card (open status fails the suite)')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
