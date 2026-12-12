/** The ticket-command queue Source and its consumer: a file alone stops the ticket, every outcome is answered once, and a command for a gone Ticket is archived once. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { key, threadKey, type Ticket, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { consumeTicketCommands, ticketCommandKind, watchTicketCommands } from '../src/sources/ticket-command.ts'
import { startRuntime, feishu, type Host } from './fixtures/host.ts'

/** The wheelchair-agent Source that reads `pending/`: its `spv` id must coexist with this queue's `ticket-command` id. */
const wheelchairSpv: SourceKind<Record<string, never>> = {
  kind: 'spv', title: { zh: '本机队列', en: 'Local queue' }, description: { zh: '', en: '' }, health: ['spv'],
  schema: z.object({}).strict(), fields: [],
}
/** The wheelchair-agent `spv` kind's `actor` field, which the queue Source reads its operator identity from. */
const actorSpv: SourceKind<{ actor: string }> = {
  kind: 'spv', title: { zh: '本机队列', en: 'Local queue' }, description: { zh: '', en: '' }, health: ['spv'],
  schema: z.object({ actor: z.string().default('operator') }).strict(), fields: [],
}

let hosts: Host[] = []
let stops: (() => Promise<void>)[] = []

/** A Runtime with the real queue Source installed, its queue enabled, and the spv queue's policy allowing `allowed`. */
async function boot(directory?: string, allowed = 'operator'): Promise<Host> {
  const h = await startRuntime(undefined, directory)
  hosts.push(h)
  h.runtime.sources.register(ticketCommandKind)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, 'ticket-command': { enabled: true, config: { pollSeconds: 0.05 } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources,
      spv: { allowed: [{ id: allowed, name: 'local operator' }], admission: {} } } } })
  return h
}

/** The stop Decision the command's Trigger produced on the Ticket's own Thread. */
function stopDecision(h: Host, ticket: Ticket) {
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  return h.runtime.store.decisions.byThread(threadKey(origin.threads[0]!))
    .find(decision => decision.kind === 'stop' && decision.ticketId === ticket.id)
}

/** Starts the queue poll loop; the returned function stops it. */
function watch(h: Host): () => Promise<void> {
  const controller = new AbortController()
  const running = watchTicketCommands(h.runtime.context({ kind: 'ticket-command', health: ['ticket-command'] }), controller.signal)
  const stop = async () => { controller.abort(); await running }
  stops.push(stop)
  return stop
}

const queue = (h: Host): string => join(h.directory, 'spv', 'ticket-command')
function commandIn(directory: string, name: string, record: unknown): void {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, name), JSON.stringify(record))
}
function command(h: Host, name: string, record: unknown): void {
  commandIn(queue(h), name, record)
}
const noticeOf = (h: Host, triggerId: string) => h.runtime.store.receipts.get(key('ticket-command-notice', triggerId))

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
  for (const h of hosts.splice(0).reverse()) await h.stop()
})

it('stops a ticket from a queue file alone, without the main Session routing anything', async () => {
  const h = await boot()
  watch(h)
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  command(h, 'stop-1.json', { id: 'stop-1', ticket: ticket.id, action: 'stop', reason: '用户说需求撤了' })
  await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' }), { timeout: 4000 })
  // The spv queue's allowed list authenticates the operator, so the gate is explicit (a stop is only applied at explicit).
  expect(stopDecision(h, ticket)).toMatchObject({ kind: 'stop', ticketId: ticket.id, strength: 'explicit' })
  await h.runtime.sendReplies()
  const notice = noticeOf(h, 'spv:stop-1')!
  expect(notice).toMatchObject({ kind: 'notice', status: 'sent', ticketId: ticket.id })
  expect(notice.text).toContain(`Stopped ticket ${ticket.id}`)
  expect(notice.text).toContain('用户说需求撤了')
  await vi.waitFor(() => expect(existsSync(join(queue(h), 'read', 'stop-1.json'))).toBe(true))
})

it('reads the operator identity from the spv queue instance', async () => {
  const h = await boot()
  // The live wheelchair-agent `spv` kind is installed; a stub with its `actor` field stands in here.
  h.runtime.sources.register(actorSpv)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, spv: { enabled: true, config: { actor: 'night-shift' } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, spv: { allowed: [{ id: 'night-shift' }], admission: {} } } } })
  watch(h)
  const { ticket } = await h.acceptedTicket(feishu('10', '@bot 修一下'))
  command(h, 'stop-10.json', { id: 'stop-10', ticket: ticket.id, action: 'stop', reason: '换班的人说停' })
  await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticket.id)!.ended?.outcome).toBe('stopped'), { timeout: 4000 })
  await h.runtime.sendReplies()
  expect(stopDecision(h, ticket)).toMatchObject({ kind: 'stop', strength: 'explicit' })
  expect(h.runtime.store.get(KV.ticketCommands.outcome('spv:stop-10'))).toMatchObject({ state: 'stopped' })
})

it('refuses a command whose actor is not on the spv allowed list, with a notice', async () => {
  const h = await boot(undefined, 'someone-else')
  watch(h)
  const { ticket } = await h.acceptedTicket(feishu('11', '@bot 修一下'))
  command(h, 'stop-11.json', { id: 'stop-11', ticket: ticket.id, action: 'stop', reason: '未授权的停单' })
  await vi.waitFor(() => expect(noticeOf(h, 'spv:stop-11')).toMatchObject({ status: 'sent' }), { timeout: 4000 })
  const notice = noticeOf(h, 'spv:stop-11')!
  expect(notice.text).toContain(`Could not stop ticket ${ticket.id}`)
  expect(notice.text).toContain('A stop needs an explicit request from a sender on the list')
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(h.runtime.store.get(KV.ticketCommands.outcome('spv:stop-11'))).toMatchObject({ state: 'refused' })
})

it('reports a refused stop from a queue file alone, such as one for an ended ticket', async () => {
  const h = await boot()
  watch(h)
  const { ticket } = await h.acceptedTicket(feishu('2', '@bot 修一下'))
  command(h, 'stop-2.json', { id: 'stop-2', ticket: ticket.id, action: 'stop', reason: '先停' })
  await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticket.id)!.ended?.outcome).toBe('stopped'), { timeout: 4000 })
  command(h, 'stop-3.json', { id: 'stop-3', ticket: ticket.id, action: 'stop', reason: '再停一次' })
  await vi.waitFor(() => expect(noticeOf(h, 'spv:stop-3')).toMatchObject({ status: 'sent' }), { timeout: 4000 })
  const notice = noticeOf(h, 'spv:stop-3')!
  expect(notice.text).toContain(`Could not stop ticket ${ticket.id}`)
  expect(notice.text).toContain('already ended')
  expect(notice.text).toContain('再停一次')
})

it('skips unreadable and non-stop files without stopping the poll, and consumes the stop beside them', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const h = await boot()
  watch(h)
  const { ticket } = await h.acceptedTicket(feishu('3', '@bot 修一下'))
  mkdirSync(queue(h), { recursive: true })
  writeFileSync(join(queue(h), 'broken.json'), '{ not json')
  command(h, 'retry.json', { id: 'retry', ticket: ticket.id, action: 'retry', reason: '再试一次' })
  command(h, 'stop-4.json', { id: 'stop-4', ticket: ticket.id, action: 'stop', reason: '停' })
  await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticket.id)!.ended?.outcome).toBe('stopped'), { timeout: 4000 })
  // The two bad files were reported and left in place; the good one beside them was consumed.
  expect(warn.mock.calls.some(([message]) => String(message).includes('broken.json'))).toBe(true)
  expect(warn.mock.calls.some(([message]) => String(message).includes('retry.json') && String(message).includes('not stop'))).toBe(true)
  expect(existsSync(join(queue(h), 'broken.json'))).toBe(true)
  expect(existsSync(join(queue(h), 'retry.json'))).toBe(true)
  expect(existsSync(join(queue(h), 'read', 'stop-4.json'))).toBe(true)
  expect(h.runtime.store.get(KV.ticketCommands.outcome('spv:stop-4'))).toMatchObject({ state: 'stopped' })
  expect(h.runtime.health['ticket-command']).toMatchObject({ state: 'ready' })
})

it('archives a command for a Ticket that no longer exists on the first round, and does not process it again', async () => {
  const h = await boot()
  const ctx = h.runtime.context({ kind: 'ticket-command', health: ['ticket-command'] })
  const directory = queue(h)
  // A record written before the Ticket was deleted: nothing in the store answers for this id any more.
  commandIn(directory, 'stop-gone.json', { id: 'stop-gone', ticket: 'ticket-deleted', action: 'stop', reason: '工单已删' })
  // First round: the missing Ticket is a terminal outcome, not a record skipped for another poll.
  expect(await consumeTicketCommands(ctx, directory)).toBe(0)
  expect(existsSync(join(directory, 'stop-gone.json'))).toBe(false)
  expect(existsSync(join(directory, 'read', 'stop-gone.json'))).toBe(true)
  const marker = JSON.parse(readFileSync(join(directory, 'read', 'meta', 'stop-gone.json.meta.json'), 'utf8'))
  expect(marker).toMatchObject({ file: 'stop-gone.json', reason: 'missing-ticket', ticket: 'ticket-deleted' })
  // Second round: nothing is left in the queue, so the archived command is not replayed and its marker is not rewritten.
  expect(await consumeTicketCommands(ctx, directory)).toBe(0)
  expect(readdirSync(directory).filter(item => item.endsWith('.json'))).toEqual([])
  expect(h.runtime.store.triggers.get('spv:stop-gone')).toBeUndefined()
  expect(h.runtime.store.get(KV.ticketCommands.outcome('spv:stop-gone'))).toBeUndefined()
  expect(noticeOf(h, 'spv:stop-gone')).toBeUndefined()
  expect(h.runtime.store.tickets.get('ticket-deleted')).toBeUndefined()
})

it('keeps a command queued and warns once when the Ticket lookup itself fails', async () => {
  const h = await boot()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const directory = queue(h)
  commandIn(directory, 'stop-down.json', { id: 'stop-down', ticket: 'ticket-x', action: 'stop', reason: '查询失败' })
  let lookups = 0
  // A lookup that throws is no verdict about the Ticket: the record is not consumed and the next poll retries it.
  const ctx = {
    config: () => undefined,
    tickets: { get: () => { lookups += 1; throw new Error('service unavailable') } },
    triggers: { get: () => undefined },
    receive: () => 'filtered',
  } as unknown as SourceContext
  expect(await consumeTicketCommands(ctx, directory)).toBe(0)
  expect(await consumeTicketCommands(ctx, directory)).toBe(0)
  expect(lookups).toBe(2)
  expect(existsSync(join(directory, 'stop-down.json'))).toBe(true)
  expect(existsSync(join(directory, 'read', 'stop-down.json'))).toBe(false)
  const reported = warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes('stop-down.json'))
  expect(reported).toHaveLength(1)
  expect(reported[0]).toContain('service unavailable')
})

it('answers a replayed record id once after the Runtime restarts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ticket-command-restart-'))
  const first = await boot(directory)
  const firstId = (await first.acceptedTicket(feishu('5', '@bot 修一下'))).ticket.id
  const stopFirst = watch(first)
  command(first, 'stop-5.json', { id: 'stop-5', ticket: firstId, action: 'stop', reason: '先停' })
  await vi.waitFor(() => expect(first.runtime.store.tickets.get(firstId)!.ended?.outcome).toBe('stopped'), { timeout: 4000 })
  await first.runtime.sendReplies()
  const before = noticeOf(first, 'spv:stop-5')!.text
  // Leave the state directory in place and open it again, as a restart does.
  await stopFirst()
  await first.runtime.stop()
  vi.restoreAllMocks()
  const second = await boot(directory)
  watch(second)
  command(second, 'stop-5-again.json', { id: 'stop-5', ticket: firstId, action: 'stop', reason: '先停' })
  await vi.waitFor(() => expect(existsSync(join(queue(second), 'read', 'stop-5-again.json'))).toBe(true), { timeout: 4000 })
  await second.runtime.sendReplies()
  expect(second.runtime.store.triggers.get('spv:stop-5')).toBeDefined()
  expect(noticeOf(second, 'spv:stop-5')!.text).toBe(before)
  expect(second.runtime.store.tickets.get(firstId)!.ended?.outcome).toBe('stopped')
})

it('re-drives a command whose Trigger was stored before a crash and never decided', async () => {
  const h = await boot()
  watch(h)
  const { ticket } = await h.acceptedTicket(feishu('7', '@bot 修一下'))
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  // The Engine stored the Trigger, then the process died before Engine.decide: no command outcome exists.
  h.runtime.store.triggers.save({ id: 'spv:stop-7', source: 'ticket-command', threads: origin.threads,
    actor: { source: 'spv', id: 'operator' }, human: true, addressed: 'mention', at: '2026-09-09T01:00:00.000Z',
    text: '崩溃后重放', channel: origin.channel!, meta: { kind: 'ticket-command', action: 'stop', ticket: ticket.id } })
  command(h, 'stop-7.json', { id: 'stop-7', ticket: ticket.id, action: 'stop', reason: '崩溃后重放' })
  await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticket.id)!.ended?.outcome).toBe('stopped'), { timeout: 4000 })
  await h.runtime.sendReplies()
  expect(noticeOf(h, 'spv:stop-7')).toMatchObject({ status: 'sent', ticketId: ticket.id })
  expect(h.runtime.store.get(KV.ticketCommands.outcome('spv:stop-7'))).toMatchObject({ state: 'stopped' })
})

it('re-drives a dispatched command, and settles one whose stop landed before its outcome did', async () => {
  const h = await boot()
  watch(h)
  const first = (await h.acceptedTicket(feishu('8', '@bot 修一下'))).ticket
  const firstOrigin = h.runtime.store.triggers.get(first.origin.triggerId)!
  // The process died after the durable `dispatched` write and before Engine.decide.
  h.runtime.store.triggers.save({ id: 'spv:stop-8', source: 'ticket-command', threads: firstOrigin.threads,
    actor: { source: 'spv', id: 'operator' }, human: true, addressed: 'mention', at: '2026-09-09T01:01:00.000Z',
    text: '崩溃在 decide 前', channel: firstOrigin.channel!, meta: { kind: 'ticket-command', action: 'stop', ticket: first.id } })
  h.runtime.store.set(KV.ticketCommands.outcome('spv:stop-8'), { triggerId: 'spv:stop-8', ticketId: first.id, state: 'dispatched', at: '2026-09-09T01:01:00.000Z' })
  command(h, 'stop-8.json', { id: 'stop-8', ticket: first.id, action: 'stop', reason: '崩溃在 decide 前' })
  await vi.waitFor(() => expect(h.runtime.store.tickets.get(first.id)!.ended?.outcome).toBe('stopped'), { timeout: 4000 })
  await h.runtime.sendReplies()
  expect(noticeOf(h, 'spv:stop-8')).toMatchObject({ status: 'sent' })
  expect(h.runtime.store.get(KV.ticketCommands.outcome('spv:stop-8'))).toMatchObject({ state: 'stopped' })
  const stoppedText = noticeOf(h, 'spv:stop-8')!.text
  // Replay the same id on a later poll: the finished outcome answers it once, with no second decision.
  command(h, 'stop-8-again.json', { id: 'stop-8', ticket: first.id, action: 'stop', reason: '崩溃在 decide 前' })
  await vi.waitFor(() => expect(existsSync(join(queue(h), 'read', 'stop-8-again.json'))).toBe(true), { timeout: 4000 })
  await h.runtime.sendReplies()
  expect(noticeOf(h, 'spv:stop-8')!.text).toBe(stoppedText)

  const second = (await h.acceptedTicket(feishu('9', '@bot 再修一下'))).ticket
  const secondOrigin = h.runtime.store.triggers.get(second.origin.triggerId)!
  // The decision landed and ended the ticket, but the process died before the command outcome and notice.
  h.runtime.store.triggers.save({ id: 'spv:stop-9', source: 'ticket-command', threads: secondOrigin.threads,
    actor: { source: 'spv', id: 'operator' }, human: true, addressed: 'mention', at: '2026-09-09T01:02:00.000Z',
    text: '决定已落库', channel: secondOrigin.channel!, meta: { kind: 'ticket-command', action: 'stop', ticket: second.id } })
  h.runtime.store.set(KV.ticketCommands.outcome('spv:stop-9'), { triggerId: 'spv:stop-9', ticketId: second.id, state: 'dispatched', at: '2026-09-09T01:02:00.000Z' })
  await h.route({ kind: 'stop', trigger_id: second.origin.triggerId, ticket_id: second.id })
  await h.runtime.sendReplies()
  expect(noticeOf(h, 'spv:stop-9')).toBeUndefined()
  command(h, 'stop-9.json', { id: 'stop-9', ticket: second.id, action: 'stop', reason: '决定已落库' })
  await vi.waitFor(() => expect(noticeOf(h, 'spv:stop-9')).toMatchObject({ status: 'sent' }), { timeout: 4000 })
  expect(noticeOf(h, 'spv:stop-9')!.text).toContain(`Stopped ticket ${second.id}`)
  expect(h.runtime.store.get(KV.ticketCommands.outcome('spv:stop-9'))).toMatchObject({ state: 'stopped' })
})

it('registers beside the wheelchair-agent spv kind in the same process', async () => {
  const h = await boot()
  // The live wca deployment already registers `spv`; registering it here after boot must still succeed.
  h.runtime.sources.register(wheelchairSpv)
  expect(h.runtime.sources.kind('spv')?.kind).toBe('spv')
  expect(h.runtime.sources.kind('ticket-command')?.kind).toBe('ticket-command')
})

it('answers a dispatched command when the Session stops the ticket from its origin Trigger', async () => {
  const h = await boot()
  const { ticket } = await h.acceptedTicket(feishu('6', '@bot 修一下'))
  const origin = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  const trigger: Trigger = { id: 'spv:stop-6', source: 'ticket-command', threads: origin.threads, actor: { source: 'spv', id: 'operator' },
    human: true, addressed: 'mention', at: '2026-09-09T00:30:00.000Z', text: '用户撤单', channel: origin.channel!,
    meta: { kind: 'ticket-command', action: 'stop', ticket: ticket.id } }
  h.runtime.store.triggers.save(trigger)
  h.runtime.store.set(KV.ticketCommands.outcome(trigger.id), { triggerId: trigger.id, ticketId: ticket.id, state: 'dispatched', at: trigger.at })
  h.runtime.store.set(KV.ticketCommands.commands(ticket.id), [trigger.id])
  // The main Session stops with the ticket's own Trigger, not the command's: the command's writer must still hear of it.
  await h.route({ kind: 'stop', trigger_id: ticket.origin.triggerId, ticket_id: ticket.id })
  await h.runtime.sendReplies()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  const notice = noticeOf(h, trigger.id)!
  expect(notice).toMatchObject({ status: 'sent', ticketId: ticket.id })
  expect(notice.text).toContain(`Stopped ticket ${ticket.id}`)
  expect(h.runtime.store.get(KV.ticketCommands.outcome(trigger.id))).toMatchObject({ state: 'stopped' })
})
