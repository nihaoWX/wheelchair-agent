#!/usr/bin/env node
/**
 * tests/test-message-live-only.mjs — a message_worker task is a person-like message for live tickets only.
 *
 * Runs the vendored dsh-superagent core under `node --experimental-transform-types` (the package's own
 * vitest suite needs pnpm/node_modules, which this checkout does not install). It pins the contract the
 * `spv` Source and the tool share:
 *
 *   - `triggerOf` marks a `kind: 'message'` task `liveOnly: true`; an ordinary task stays resumable;
 *   - a `liveOnly` trigger never resumes an ended ticket, adds no input, starts no assignment, and queues
 *     no Eval (nor creates a new ticket) when no live ticket receives it;
 *   - a live ticket — including one waiting on a person after a `blocked` report — receives it as a
 *     human input and the running worker gets it delivered;
 *   - an ordinary human trigger on a person's thread still resumes an ended ticket.
 */
import assert from 'node:assert/strict'

import { Engine, MemoryRepositories, runningAssignment } from '../dsh-superagent/src/core/index.ts'
import { triggerOf } from '../src/superagent/spv.js'

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

const member = { source: 'chat', id: 'alice' }
const threadRef = { source: 'chat', id: 't1' }

function trigger(id, overrides = {}) {
  return {
    id,
    source: 'chat',
    threads: [threadRef],
    actor: member,
    human: true,
    at: `2026-09-23T00:00:${String(id).padStart(2, '0')}Z`,
    text: `message ${id}`,
    channel: { source: 'chat', thread: 't1', address: { message: id } },
    meta: {},
    ...overrides,
  }
}

function harness() {
  const repo = new MemoryRepositories()
  const requests = []
  const launches = []
  const deliveries = []
  const assessor = { request: candidate => requests.push(candidate), release: () => {} }
  const executor = {
    start: (ticket, assignment) => launches.push([ticket.id, assignment.id]),
    deliver: (ticket, assignment) => deliveries.push([ticket.id, assignment.id]),
    stop: () => {},
  }
  const policy = {
    version: 'v1',
    paused: false,
    evalTimeoutMs: 60_000,
    gate: t => (t.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not human' }),
    revalidate: () => true,
    admitsInferred: rules => rules.length > 0,
  }
  const scope = { scope: () => ({ listened: true, observed: false }) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo, scope, policy: () => policy, assessor, executor, outbox, now: () => new Date().toISOString() })

  const settle = () => {
    for (;;) {
      const next = launches.shift()
      if (next) {
        engine.assignmentStarted(next[0], next[1])
        continue
      }
      return
    }
  }
  const pump = () => {
    engine.evaluateDue()
    settle()
  }
  const accept = id => {
    engine.receive(trigger(id))
    pump()
    const candidate = requests.at(-1)
    const decision = engine.decide(candidate.triggers[0].id, {
      kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested', acknowledgement: 'ok', evalId: candidate.evalId,
    })
    settle()
    return decision.ticketId
  }
  return { repo, engine, requests, launches, deliveries, pump, settle, accept }
}

function liveOnlyTrigger(id, overrides = {}) {
  return trigger(id, {
    source: 'spv',
    threads: [{ source: 'spv', id: 'main' }],
    actor: { source: 'spv', id: 'operator' },
    addressed: 'mention',
    liveOnly: true,
    meta: { kind: 'message' },
    ...overrides,
  })
}

function pinnedToChatThread(id, overrides = {}) {
  // A ticket accepted on chat:t1 subscribes to chat:t1; a message_worker trigger reaches that thread.
  return liveOnlyTrigger(id, { threads: [threadRef], ...overrides })
}

function triggerOfChecks() {
  const config = { actor: 'operator' }
  const message = triggerOf(
    { id: 'msg-1', kind: 'message', thread: 'main', text: 'steer', at: '2026-12-19T00:00:00.000Z', source: 'spv_tools' },
    'msg-1.json',
    config,
  )
  assert.equal(message.liveOnly, true, 'a kind:message task becomes a liveOnly trigger')
  assert.equal(message.human, true, 'it stays a human message so workers waiting for a person receive it')
  assert.equal(message.addressed, 'mention')
  assert.equal(message.meta.kind, 'message')

  const task = triggerOf(
    { id: 'uuid-1', thread: 'main', text: 'dispatch', at: '2026-12-19T00:00:00.000Z', source: 'spv_tools' },
    'uuid-1.json',
    config,
  )
  assert.equal('liveOnly' in task, false, 'an ordinary dispatch task is not liveOnly and can still resume its ticket')
  ok('triggerOf: only a kind:message task is marked liveOnly, while remaining human')
}

async function resumeChecks() {
  // Ended ticket: a liveOnly message reaches nothing, does not resume it, adds no input, and queues no Eval.
  const h = harness()
  const ticketId = h.accept('1')
  h.engine.report(ticketId, { state: 'ready', summary: 'done' })
  assert.ok(h.repo.tickets.get(ticketId).ended, 'the ticket ended with its ready report')
  const assignments = h.repo.tickets.get(ticketId).assignments.length
  const evalsBefore = h.requests.length

  assert.equal(h.engine.receive(pinnedToChatThread('msg-ended')), 'stored')
  h.pump()
  const ended = h.repo.tickets.get(ticketId)
  assert.ok(ended.ended, 'a liveOnly message never resumes an ended ticket')
  assert.equal(ended.assignments.length, assignments, 'no new assignment starts')
  assert.equal(ended.inputs.some(input => input.kind === 'trigger' && input.triggerId === 'msg-ended'), false,
    'the ended ticket receives no input')
  assert.equal(h.requests.length, evalsBefore, 'the message is not queued for Eval')
  assert.deepEqual(h.repo.threads.get('chat:t1').pending, [], 'nothing waits on the thread for Eval')

  // No live ticket at all: a liveOnly message creates no ticket and no Eval on a fresh thread.
  const fresh = harness()
  assert.equal(fresh.engine.receive(liveOnlyTrigger('msg-empty', { threads: [{ source: 'spv', id: 'empty' }] })), 'stored')
  fresh.pump()
  assert.equal(fresh.requests.length, 0, 'a liveOnly trigger with no live ticket is not sent to Eval')
  assert.equal(fresh.repo.tickets.list().length, 0, 'no ticket is created for it')
  assert.deepEqual(fresh.repo.threads.get('spv:empty').pending, [], 'no thread pending work')

  // A requeue attempt also refuses to put a liveOnly trigger on a thread's pending queue.
  const requeue = harness()
  requeue.engine.receive(liveOnlyTrigger('msg-requeue'))
  assert.equal(requeue.engine.reevaluate('msg-requeue'), true)
  assert.deepEqual(requeue.repo.threads.get('spv:main').pending, [], 'queueForEval refuses a liveOnly trigger')
  assert.equal(requeue.requests.length, 0)

  // Live ticket waiting on a person (blocked report): the message is a person reply, so it is delivered to the worker.
  const live = harness()
  const liveId = live.accept('2')
  live.engine.report(liveId, { state: 'blocked', summary: 'need a decision', question: 'A or B?' })
  const deliveredBefore = live.deliveries.length
  live.engine.receive(pinnedToChatThread('msg-live'))
  const ticket = live.repo.tickets.get(liveId)
  const input = ticket.inputs.find(item => item.kind === 'trigger' && item.triggerId === 'msg-live')
  assert.ok(input, 'a live ticket receives the message as an input')
  assert.equal(input.human, true, 'the input keeps its human flag')
  assert.equal(live.deliveries.length, deliveredBefore + 1, 'the running worker gets the message delivered')
  assert.ok(runningAssignment(ticket), 'the ticket stays live')

  // Control: an ordinary human trigger on the ticket's own thread still resumes an ended ticket.
  const control = harness()
  const controlId = control.accept('3')
  control.engine.report(controlId, { state: 'ready', summary: 'done' })
  control.engine.receive(trigger('4'))
  control.pump()
  const resumed = control.repo.tickets.get(controlId)
  assert.equal(resumed.ended, undefined, 'a normal human message still resumes the ended ticket')
  assert.equal(resumed.assignments.length, 2, 'the resumed ticket starts a second assignment')
  ok('liveOnly: never resumes an ended ticket or queues an Eval; still reaches a live ticket and its blocked worker')
}

triggerOfChecks()
await resumeChecks()
process.stdout.write(`\n${passed} checks passed\n`)
