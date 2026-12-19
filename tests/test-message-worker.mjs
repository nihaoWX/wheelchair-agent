#!/usr/bin/env node
/**
 * tests/test-message-worker.mjs — `message_worker` on both hosts (spv + subspv), over the real queue.
 *
 * Every case injects `openTickets`, so no orchestrator socket is involved; the queue itself is the real
 * Rust-core layout in a temp root. The properties under test are the ones a model-visible tool must get
 * right: never write without a live worker, deliver to one ticket or broadcast to all, dedupe a retry by
 * attemptKey, refuse an attemptKey whose text changed, and report consumption instead of assuming it.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { messageWorkerTool } from '../src/spv/dispatch.js'
import { defineSpvTools } from '../src/spv/tools.js'
import { defineSubspvTools } from '../src/subspv/tools.js'
import { STOP_COMMAND_WINDOW_MS, stopTicketTool } from '../src/spv/ticket-command.js'
import { waitFor } from './lib/wait.mjs'

const TEMPS = []
let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  TEMPS.push(dir)
  return dir
}

async function queueRoot(prefix = 'wca-mw-queue-') {
  const root = await tempDir(prefix)
  await mkdir(join(root, 'pending'), { recursive: true })
  await mkdir(join(root, 'done'), { recursive: true })
  return root
}

function ticket(id, threads) {
  return { id, threads: threads.map(key => ({ key })) }
}

/** A tool over one temp queue with an injected ticket list. */
function toolOver(root, tickets, extra = {}) {
  return messageWorkerTool({
    resolveTargets: () => [{ project: 'tools/demo', root, entry: null, port: 41000 }],
    openTickets: async () => ({ tickets }),
    consumeTimeoutMs: 40,
    pollMs: 5,
    ...extra,
  })
}

/** `stop_ticket` over one temp queue; the same injections keep the socket out of the test. */
function stopToolOver(root, tickets, extra = {}) {
  return stopTicketTool({
    resolveTargets: () => [{ project: 'tools/demo', root, entry: null, port: 41000 }],
    openTickets: async () => ({ tickets }),
    ...extra,
  })
}

const pending = async root => (await readdir(join(root, 'pending'))).filter(name => name.endsWith('.json'))
const commands = async root =>
  (await readdir(join(root, 'ticket-command')).catch(() => [])).filter(name => name.endsWith('.json'))

async function noLiveChecks() {
  const root = await queueRoot()
  const tool = toolOver(root, [])
  await assert.rejects(() => tool.execute({ text: 'hello' }), /没有在跑的 worker/)
  assert.deepEqual(await pending(root), [], 'a message with no live worker writes nothing')
  const refusal = await tool.execute({ text: 'hello' }).catch(error => error)
  assert.match(refusal.message, /Nothing was queued/)

  // A refused preflight also names the transport problem, so the operator can tell "no ticket" from
  // "the orchestrator is down" without reading logs.
  const down = messageWorkerTool({
    resolveTargets: () => [{ project: 'tools/demo', root, entry: null, port: 41000 }],
    openTickets: async () => ({ tickets: [], error: 'ECONNREFUSED' }),
    consumeTimeoutMs: 20,
    pollMs: 5,
  })
  await assert.rejects(() => down.execute({ text: 'hello' }), /ECONNREFUSED/)

  // The same rule applies to a ticket id that is not live (ended tickets must never be resumed by a message).
  const notLive = toolOver(root, [ticket('t1', ['spv:main'])])
  await assert.rejects(() => notLive.execute({ text: 'hello', ticket: 'ended' }), /没有在跑的 worker/)
  assert.deepEqual(await pending(root), [])
  ok('no live worker: refuses by thread and by ticket, writes nothing, names the transport error')
}

async function singleTicketChecks() {
  const root = await queueRoot()
  const live = [ticket('t1', ['spv:main', 'feishu:chat'])]
  const result = await toolOver(root, live).execute({ text: '  tighten the test  ' })
  assert.equal(result.thread, 'main')
  assert.deepEqual(result.tickets, ['t1'])
  assert.equal(result.state, 'queued')
  assert.equal(result.consumed, false)
  assert.equal(result.duplicate, false)
  assert.match(result.id, /^msg-[0-9a-f]{16}$/, 'the id names the attempt, not the body')
  assert.match(result.dedupeKey, /^[0-9a-f]{32}$/, 'a generated attempt key is stable-shaped')

  const [name] = await pending(root)
  assert.equal(name, `${result.id}.json`)
  const record = JSON.parse(await readFile(join(root, 'pending', name), 'utf8'))
  assert.equal(record.id, result.id)
  assert.equal(record.thread, 'main')
  assert.equal(record.text, 'tighten the test')
  assert.equal(record.actor, 'operator')
  assert.equal(record.source, 'spv_tools')
  assert.equal(record.kind, 'message', 'the task is marked as a liveOnly message, not a dispatch')
  assert.equal(record.project, 'tools/demo')
  assert.equal('ticket' in record, false, 'a thread-only message does not claim a ticket')
  assert.equal('preset' in record, false, 'a message is not a dispatch with a preset')
  assert.equal(record.id, name.slice(0, -'.json'.length), 'the trigger id (file name) is the dedupe id')
  ok('one live ticket: writes the message task once, defaults to main, returns id/thread/tickets')
}

async function broadcastChecks() {
  const root = await queueRoot()
  const live = [ticket('a', ['spv:main']), ticket('b', ['spv:main']), ticket('c', ['spv:other'])]
  const tool = toolOver(root, live)
  const result = await tool.execute({ text: 'everyone: rebase' })
  assert.deepEqual(result.tickets, ['a', 'b'], 'only tickets on the addressed thread are listed')
  const text = tool.output.render({}, result).map(part => part.text).join('\n')
  assert.match(text, /2 tickets \(a, b\)/, 'the rendered result tells the model it broadcast')
  ok('two live tickets on one thread: one file, both ticket ids, render says it broadcast')

  // The same thread in two deployments is not a broadcast: one message cannot be delivered by both,
  // and picking a deployment silently would put the text in the wrong project's queue.
  const firstRoot = await queueRoot('wca-mw-first-')
  const other = await queueRoot('wca-mw-second-')
  const ambiguous = messageWorkerTool({
    resolveTargets: () => [
      { project: 'tools/a', root: firstRoot, entry: null, port: 41001 },
      { project: 'tools/b', root: other, entry: null, port: 41002 },
    ],
    openTickets: async ({ project }) => ({
      tickets: [ticket(project === 'tools/a' ? 'a1' : 'b1', ['spv:main'])],
    }),
    consumeTimeoutMs: 20,
    pollMs: 5,
  })
  await assert.rejects(() => ambiguous.execute({ text: 'hello' }), /pass "ticket"/)
  assert.deepEqual(await pending(firstRoot), [])
  assert.deepEqual(await pending(other), [])
  ok('thread live in two deployments: refuses to guess, writes to neither')
}

async function ticketChecks() {
  const root = await queueRoot()
  const live = [ticket('a', ['spv:main']), ticket('b', ['spv:review'])]
  const tool = toolOver(root, live)
  const result = await tool.execute({ text: 'ship it', ticket: 'b' })
  assert.equal(result.thread, 'review', 'thread is derived from the ticket when omitted')
  assert.deepEqual(result.tickets, ['b'])
  const record = JSON.parse(await readFile(join(root, 'pending', `${result.id}.json`), 'utf8'))
  assert.equal(record.ticket, 'b')
  assert.equal(record.thread, 'review')

  await assert.rejects(
    () => tool.execute({ text: 'wrong thread', ticket: 'a', thread: 'review' }),
    /not subscribed to thread "review"/,
  )
  ok('ticket addressing: derives the ticket thread, keeps ticket in the record, rejects a foreign thread')
}

async function dedupeChecks() {
  const root = await queueRoot()
  const live = [ticket('a', ['spv:main'])]
  const tool = toolOver(root, live)
  const first = await tool.execute({ text: 'only once', attemptKey: 'attempt-1' })
  assert.equal((await pending(root)).length, 1)

  // The same attemptKey + same text is a retry: same id, no second file. Once the first file was
  // consumed, the retry reports it as consumed instead of pretending to deliver again.
  const duplicateWhilePending = await tool.execute({ text: 'only once', attemptKey: 'attempt-1' })
  assert.equal(duplicateWhilePending.id, first.id)
  assert.equal(duplicateWhilePending.duplicate, true)
  assert.equal(duplicateWhilePending.consumed, false)
  assert.equal((await pending(root)).length, 1)

  await rename(
    join(root, 'pending', `${first.id}.json`),
    join(root, 'done', `${first.id}.json`),
  )
  const duplicateAfterConsume = await tool.execute({ text: 'only once', attemptKey: 'attempt-1' })
  assert.equal(duplicateAfterConsume.id, first.id)
  assert.equal(duplicateAfterConsume.duplicate, true)
  assert.equal(duplicateAfterConsume.consumed, true)
  assert.equal(duplicateAfterConsume.state, 'consumed')
  assert.equal((await pending(root)).length, 0)

  // A quarantined record (`done/<id>.json.bad`) was also taken out of the queue; the retry must report
  // that, not "missing" (the orchestrator quarantines what it cannot read).
  await rename(join(root, 'done', `${first.id}.json`), join(root, 'done', `${first.id}.json.bad`))
  const quarantined = await tool.execute({ text: 'only once', attemptKey: 'attempt-1' })
  assert.equal(quarantined.duplicate, true)
  assert.equal(quarantined.consumed, true)
  assert.equal(quarantined.state, 'consumed')

  // Same key with different text must fail instead of writing a second file: the id is claimed by the
  // first writer, so the retry reads that record, sees different text, and reports the conflict.
  await assert.rejects(
    () => tool.execute({ text: 'changed text', attemptKey: 'attempt-1' }),
    /already used on thread "main"/,
  )
  assert.equal((await pending(root)).length, 0)

  // Without attemptKey, two identical texts are two intentional messages.
  const one = await tool.execute({ text: 'again' })
  const two = await tool.execute({ text: 'again' })
  assert.notEqual(one.id, two.id)
  assert.equal((await pending(root)).length, 2)
  ok('attemptKey: one delivery per key, explicit duplicate result, changed text rejected, omitted key is fresh')
}

async function consumptionChecks() {
  const root = await queueRoot()
  const live = [ticket('a', ['spv:main'])]
  const tool = toolOver(root, live, { consumeTimeoutMs: 2000, pollMs: 5 })
  const running = tool.execute({ text: 'steer now' })

  // The orchestrator's consume is a rename out of pending/; simulate it while the tool is waiting.
  const [name] = await waitFor(
    async () => {
      const names = await pending(root)
      return names.length > 0 ? names : undefined
    },
    { label: 'the message file in pending/' },
  )
  await rename(join(root, 'pending', name), join(root, 'done', name))
  const result = await running
  assert.equal(result.consumed, true)
  assert.equal(result.state, 'consumed')
  ok('consumption: a rename into done/ is reported as consumed while the tool waits')
}

async function lockResidueChecks() {
  // A completed message leaves no lock file and no empty `.message-locks/` directory behind.
  const root = await queueRoot()
  const tool = toolOver(root, [ticket('a', ['spv:main'])])
  const first = await tool.execute({ text: 'clean up', attemptKey: 'lock-clean' })
  assert.equal((await readdir(join(root, '.message-locks')).catch(error => error.code)), 'ENOENT',
    'a finished message removes its lock and the empty lock directory')

  // A killed writer leaves an empty lock file; any later call reaps stale ones before taking its own lock.
  await mkdir(join(root, '.message-locks'), { recursive: true })
  const stale = join(root, '.message-locks', 'killed-writer')
  await writeFile(stale, '', 'utf8')
  const old = new Date(Date.now() - 120_000)
  await utimes(stale, old, old)
  const second = await tool.execute({ text: 'after kill', attemptKey: 'lock-after-kill' })
  assert.notEqual(second.id, first.id)
  assert.equal((await readdir(join(root, '.message-locks')).catch(error => error.code)), 'ENOENT',
    'the stale lock from a killed writer is reaped, so no empty file survives')

  // A fresh lock (another live writer) is never removed; the call still writes and leaves that lock alone.
  await mkdir(join(root, '.message-locks'), { recursive: true })
  const fresh = join(root, '.message-locks', 'live-writer')
  await writeFile(fresh, '', 'utf8')
  await tool.execute({ text: 'while another writes', attemptKey: 'lock-live-other' })
  assert.deepEqual(await readdir(join(root, '.message-locks')), ['live-writer'],
    'a fresh lock belongs to a live writer and is kept')
  await rm(join(root, '.message-locks'), { recursive: true, force: true })

  // The same stale-lock reaping holds for stop_ticket's `.ticket-locks/` and leaves no residue after success.
  const stopRoot = await queueRoot()
  const stop = stopToolOver(stopRoot, [ticket('t1', ['spv:main'])])
  await stop.execute({ ticket: 't1', reason: 'stop one' })
  assert.equal((await readdir(join(stopRoot, '.ticket-locks')).catch(error => error.code)), 'ENOENT',
    'a finished stop_ticket call removes its lock and the empty lock directory')
  await mkdir(join(stopRoot, '.ticket-locks'), { recursive: true })
  const stopStale = join(stopRoot, '.ticket-locks', 'killed-writer')
  await writeFile(stopStale, '', 'utf8')
  await utimes(stopStale, old, old)
  await stop.execute({ ticket: 't1', reason: 'stop two' })
  assert.equal((await readdir(join(stopRoot, '.ticket-locks')).catch(error => error.code)), 'ENOENT',
    'stop_ticket reaps a stale lock from a killed writer')
  ok('locks: no empty lock file or lock directory survives a finished call; stale locks are reaped, live locks kept')
}

async function concurrencyChecks() {
  const root = await queueRoot()
  const tool = toolOver(root, [ticket('a', ['spv:main'])])
  // Two writers claim the same attemptKey at once with different text: exactly one file, and the loser
  // reports the conflict instead of delivering a second message.
  const settled = await Promise.allSettled([
    tool.execute({ text: 'left', attemptKey: 'race-1' }),
    tool.execute({ text: 'right', attemptKey: 'race-1' }),
  ])
  const fulfilled = settled.filter(item => item.status === 'fulfilled')
  const rejected = settled.filter(item => item.status === 'rejected')
  assert.equal(fulfilled.length, 1, 'one concurrent writer wins the attemptKey')
  assert.equal(rejected.length, 1)
  assert.match(rejected[0].reason.message, /already used on thread "main"/)
  const names = await pending(root)
  assert.equal(names.length, 1, 'the raced attemptKey produced exactly one message file')
  const raced = JSON.parse(await readFile(join(root, 'pending', names[0]), 'utf8'))
  assert.ok(['left', 'right'].includes(raced.text), 'the file holds one writer\'s complete record')
  assert.equal(raced.id, fulfilled[0].value.id)

  // The same text racing itself is a duplicate, not a conflict: both calls report the same id.
  const sameRoot = await queueRoot()
  const same = toolOver(sameRoot, [ticket('a', ['spv:main'])])
  const both = await Promise.all([
    same.execute({ text: 'twice', attemptKey: 'race-2' }),
    same.execute({ text: 'twice', attemptKey: 'race-2' }),
  ])
  assert.equal(both[0].id, both[1].id)
  assert.equal((await pending(sameRoot)).length, 1)
  ok('concurrency: exclusive create makes one message per attemptKey; the losing writer reports a conflict')
}

async function writeFailureChecks() {
  const root = await tempDir('wca-mw-write-')
  // `pending/` exists as a file, so creating the directory fails. The tool must say nothing was queued
  // without leaking the queue path it was writing to (a bare EACCES/EEXIST would do both wrong).
  await writeFile(join(root, 'pending'), 'not a directory\n', 'utf8')
  const tool = messageWorkerTool({
    resolveTargets: () => [{ project: 'tools/demo', root, entry: null, port: 41000 }],
    openTickets: async () => ({ tickets: [ticket('a', ['spv:main'])] }),
    consumeTimeoutMs: 20,
    pollMs: 5,
  })
  const failure = await tool.execute({ text: 'hello' }).catch(error => error)
  assert.match(failure.message, /Nothing was queued/)
  assert.equal(failure.message.includes(root), false, 'no internal queue path leaks')
  ok('write failure: reports nothing was queued and does not leak the queue path')
}

async function stopTicketChecks() {
  const root = await queueRoot()
  const tool = stopToolOver(root, [ticket('t1', ['spv:main'])])
  const noReason = await tool.execute({ ticket: 't1' }).catch(error => error)
  assert.match(noReason.message, /reason is required/)
  assert.match(noReason.message, /人的权力/, 'the refusal names whose power a stop is')
  assert.match(noReason.message, /Nothing was queued/)
  assert.deepEqual(await commands(root), [], 'a missing reason writes nothing')

  await assert.rejects(
    () => tool.execute({ ticket: 't1', reason: `too long ${'x'.repeat(20_001)}` }),
    /over the 20000 limit/,
  )
  await assert.rejects(() => tool.execute({ ticket: 't2', reason: '用户要求' }), /is not open/)
  assert.deepEqual(await commands(root), [], 'an ended/unknown ticket writes nothing')
  assert.deepEqual(await pending(root), [], 'nothing lands in the human-message queue')

  const result = await tool.execute({ ticket: 't1', reason: '  用户要求停掉  ' })
  assert.match(result.id, /^cmd-[0-9a-f]{16}$/)
  assert.equal(result.action, 'stop')
  assert.equal(result.queued, true)
  assert.equal(result.duplicate, false)
  assert.equal('consumed' in result, false, 'the tool never claims the orchestrator consumed the record')
  const names = await commands(root)
  assert.deepEqual(names, [`${result.id}.json`], 'the record lands in ticket-command/, not pending/')
  const record = JSON.parse(await readFile(join(root, 'ticket-command', names[0]), 'utf8'))
  assert.deepEqual(Object.keys(record), ['id', 'ticket', 'action', 'reason', 'project', 'createdAt'])
  assert.deepEqual(record, {
    id: result.id,
    ticket: 't1',
    action: 'stop',
    reason: '用户要求停掉',
    project: 'tools/demo',
    createdAt: result.createdAt,
  })
  assert.deepEqual(await pending(root), [], 'the record never enters the human-message pending queue')

  const same = await tool.execute({ ticket: 't1', reason: '用户要求停掉' })
  assert.equal(same.id, result.id, 'same ticket + same reason inside the window returns the earlier command')
  assert.equal(same.duplicate, true)
  assert.equal(same.queued, true)
  assert.equal((await commands(root)).length, 1, 'the duplicate writes no second file')

  const other = await tool.execute({ ticket: 't1', reason: '另一个理由' })
  assert.notEqual(other.id, result.id, 'a different reason is a different command even inside the window')
  assert.equal(other.duplicate, false)
  assert.equal((await commands(root)).length, 2, 'the different reason writes its own record')

  await mkdir(join(root, 'ticket-command', 'read'), { recursive: true })
  for (const name of await commands(root)) {
    await rename(join(root, 'ticket-command', name), join(root, 'ticket-command', 'read', name))
  }
  const afterConsume = await tool.execute({ ticket: 't1', reason: '用户要求停掉' })
  assert.equal(afterConsume.id, result.id, 'deduplication survives the consumer moving the file into read/')
  assert.equal(afterConsume.duplicate, true)
  assert.deepEqual(await commands(root), [], 'the consumed duplicate is not written again')

  let clock = Date.parse('2026-12-11T12:00:00.000Z')
  const windowRoot = await queueRoot()
  const after = stopToolOver(windowRoot, [ticket('t9', ['spv:main'])], { now: () => clock })
  const first = await after.execute({ ticket: 't9', reason: '用户要求停掉' })
  await mkdir(join(windowRoot, 'ticket-command', 'read'), { recursive: true })
  await rename(join(windowRoot, 'ticket-command', `${first.id}.json`), join(windowRoot, 'ticket-command', 'read', `${first.id}.json`))
  clock += STOP_COMMAND_WINDOW_MS
  const later = await after.execute({ ticket: 't9', reason: '用户要求停掉' })
  assert.equal(later.duplicate, false, 'after the window the same reason is a new command')
  assert.equal(later.id, first.id, 'the id digests the command content, not the clock')
  assert.deepEqual(await commands(windowRoot), [`${later.id}.json`], 'the new command writes a fresh record')
  const rendered = after.output.render({}, later).map(part => part.text).join('\n')
  assert.match(rendered, /waiting in ticket-command\//, 'the model is told the record is queued, not consumed')
  assert.match(rendered, /notice on that ticket/, 'the model is told the outcome does not return here')
  ok('stop_ticket: reason mandatory, record goes to ticket-command/, dedupe by ticket+reason, queued is honest')
}

async function hostWiringChecks() {
  const workerRoot = await queueRoot()
  const subspvRoot = await tempDir('wca-mw-subspv-')
  const tickets = [ticket('a', ['spv:main'])]

  // subspv: the tool is mounted into the real tool array, writes the same worker queue, and tags the
  // record with the subspv source so the queue's audit log names the writer.
  const subspvTools = defineSubspvTools({
    root: subspvRoot,
    project: 'tools/demo',
    config: {
      messageTargets: () => [{ project: 'tools/demo', root: workerRoot, entry: null, port: 41003 }],
      openTickets: async () => ({ tickets }),
      messageConsumeTimeoutMs: 30,
      messagePollMs: 5,
    },
  })
  const subspvTool = subspvTools.find(item => item.name === 'message_worker')
  assert.ok(subspvTool, 'subspv mounts message_worker')
  assert.equal(typeof subspvTool.output.render, 'function', 'the dsh output descriptor is present')
  const subspvResult = await subspvTool.execute({ text: 'from the subspv' })
  const subspvRecord = JSON.parse(
    await readFile(join(workerRoot, 'pending', `${subspvResult.id}.json`), 'utf8'),
  )
  assert.equal(subspvRecord.source, 'subspv_tools')

  // spv: same tool from the real array, and the state.agent handle the result injector needs is recorded
  // by the shared wrapper, not by a tool-specific callback.
  const state = {}
  const spvTools = defineSpvTools(undefined, state, {
    queueDir: workerRoot,
    openTickets: async () => ({ tickets }),
    messageConsumeTimeoutMs: 30,
    messagePollMs: 5,
  })
  const spvTool = spvTools.find(item => item.name === 'message_worker')
  assert.ok(spvTool, 'spv mounts message_worker')
  const agent = { id: 'agent-under-test' }
  const spvResult = await spvTool.execute({ text: 'from the spv' }, { agent })
  assert.equal(state.agent, agent, 'the withAgent wrapper remembered the session handle')
  assert.equal(spvResult.thread, 'main')
  assert.equal((await pending(workerRoot)).length, 2)

  // The same two hosts mount stop_ticket; it shares the deployment list (and therefore the queue) with
  // message_worker instead of carrying a second registry-resolution path.
  const subspvStop = subspvTools.find(item => item.name === 'stop_ticket')
  const spvStop = spvTools.find(item => item.name === 'stop_ticket')
  assert.ok(subspvStop && spvStop, 'both hosts expose stop_ticket')
  assert.equal(typeof spvStop.output.render, 'function', 'the stop command carries an output descriptor')
  assert.equal(spvTools.length, 9, 'spv exposes its eight previous tools plus stop_ticket')
  assert.equal(subspvTools.length, 8, 'subspv exposes its seven previous tools plus stop_ticket')
  ok('host wiring: spv/subspv expose stop_ticket, share the queue, keep source tags and the agent handle')
}

async function main() {
  await noLiveChecks()
  await singleTicketChecks()
  await broadcastChecks()
  await ticketChecks()
  await dedupeChecks()
  await consumptionChecks()
  await concurrencyChecks()
  await lockResidueChecks()
  await writeFailureChecks()
  await stopTicketChecks()
  await hostWiringChecks()

  for (const dir of TEMPS) await rm(dir, { recursive: true, force: true })
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
