/** The local `ticket-command/` queue as a Source: one file per person's stop command, consumed once and moved to `read/`. */
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { Ticket, Trigger } from '../core/index.ts'
import type { Localized, SourceKind } from './kind.ts'
import { pause } from './poll.ts'
import { health, sourceContext, type SourceContext } from './host.ts'

/** The registry id of the queue Source; the kind is distinct from the wheelchair-agent `spv` kind that reads `pending/`. */
export const SOURCE = 'ticket-command'
/** The Source kind whose queue wrote the record: the command is that person's voice, so the Trigger carries its actor. */
export const SPV_SOURCE = 'spv'
/** The actor id the spv queue uses when its instance names none. */
const DEFAULT_ACTOR = 'operator'
/** The Trigger id prefix the cross-repository record contract fixes for a queue record (`spv:<record id>`). */
export const ID_PREFIX = 'spv'
/** The subdirectory of the wheelchair-spv queue that holds one JSON file per command, beside `pending/`. */
export const DIR = 'ticket-command'
const CONSUMED = 'read'

/** The wheelchair-spv queue directory, `<stateDir>/spv` by default, whose `ticket-command/` sits beside its `pending/`. */
export function queueDirectory(config: TicketCommandConfig, stateDir: string): string {
  return join(config.queueDir?.trim() || join(stateDir, 'spv'), DIR)
}

export const TicketCommandConfigSchema = z.object({
  pollSeconds: z.number().min(0.05).max(3600).default(1),
  /** The wheelchair-spv queue directory whose `ticket-command/` records sit beside its `pending/` and `done/`. */
  queueDir: z.string().trim().optional(),
})
export type TicketCommandConfig = z.infer<typeof TicketCommandConfigSchema>

/** A queue record: the person's own words are `reason`, and only `stop` is executed. */
interface TicketCommandRecord {
  id: string; ticket: string; action: string; reason: string; project?: string; createdAt?: string
}

const text = (record: Record<string, unknown>, key: string): string => {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** Reads a queue file; a missing or empty field makes the whole record unreadable, so it is skipped rather than half-applied. */
export function recordOf(value: unknown): TicketCommandRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = text(record, 'id'), ticket = text(record, 'ticket'), action = text(record, 'action'), reason = text(record, 'reason')
  if (!id || !ticket || !action || !reason) return undefined
  const project = text(record, 'project')
  const createdAt = text(record, 'createdAt')
  return { id, ticket, action, reason, ...project ? { project } : {},
    ...createdAt && Number.isFinite(Date.parse(createdAt)) ? { createdAt } : {} }
}

export const ticketCommandKind: SourceKind<TicketCommandConfig> = {
  kind: SOURCE,
  title: { zh: '本机命令队列', en: 'Local command queue' },
  description: { zh: '轮询 spv 队列目录下 ticket-command/ 的 JSON 命令（与 pending/ 同级）：人的 stop 命令立即停掉该工单，并把结果写回该工单的会话。', en: 'Polls JSON commands under the spv queue\'s ticket-command/ (beside pending/): a person\'s stop command stops the ticket at once and reports the outcome to the ticket\'s conversation.' },
  schema: TicketCommandConfigSchema,
  fields: [{ key: 'pollSeconds', type: 'number', min: 0.05, max: 3600, advanced: true,
    label: { zh: '轮询间隔（秒）', en: 'Poll interval (seconds)' }, hint: { zh: '命令文件出现后最迟多久被处理', en: 'How soon a command file is picked up' } },
  { key: 'queueDir', type: 'text', advanced: true,
    label: { zh: 'spv 队列目录', en: 'spv queue directory' }, hint: { zh: 'wheelchair-spv 的队列目录，默认 <stateDir>/spv；命令在其 ticket-command/ 下，与 pending/ 同级', en: 'The wheelchair-spv queue directory, default <stateDir>/spv; commands are under its ticket-command/, beside pending/' } }],
  health: [SOURCE],
}

export const name = 'dsh-superagent-ticket-command'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(ticketCommandKind), 'spv: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = watchTicketCommands(sourceContext(ctx.orchestrator, ticketCommandKind), controller.signal)
    return async () => { controller.abort(); await running }
  })
}

/**
 * The actor id the spv queue's own Source uses, read from its instance so the command and a queued task name the same
 * person. The policy's allowed list lives under `spv`, so the Trigger must carry that identity rather than the kind's.
 */
function operatorOf(ctx: SourceContext): string {
  const spv = ctx.config<{ actor?: string }>(SPV_SOURCE)
  return typeof spv?.actor === 'string' && spv.actor.trim() ? spv.actor.trim() : DEFAULT_ACTOR
}

/** Polls the queue until `signal` aborts; a failed read is reported on health and never stops the loop. */
export async function watchTicketCommands(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    const config = ctx.config<TicketCommandConfig>(SOURCE)
    if (!config) {
      ctx.report(SOURCE, health('paused', 'sourceOff'))
      await pause(1000, signal)
      continue
    }
    let directory = ''
    try {
      directory = queueDirectory(config, ctx.deployment.stateDir)
      mkdirSync(directory, { recursive: true })
      const count = await consumeTicketCommands(ctx, directory)
      if (!signal.aborted) ctx.report(SOURCE, { state: 'ready', detail: count ? `Consumed ${count} command${count === 1 ? '' : 's'}` : `Watching ${directory}` })
    } catch (error) {
      if (!signal.aborted) ctx.report(SOURCE, { state: 'error', detail: String(error) })
    }
    await pause(config.pollSeconds * 1000, signal)
  }
}

/** Logs one unreadable file once per change of its content, so a broken record is reported without a message per poll. */
const complaints = new Map<string, string>()
function complain(path: string, signature: string, why: string): void {
  if (complaints.get(path) === signature) return
  complaints.set(path, signature)
  console.warn(`[${name}] skipped ${path}: ${why}`)
}

/**
 * One Ticket lookup before the record is handed to the Engine. A Ticket that no longer exists is terminal: the record
 * moves to `read/` with a `missing-ticket` marker instead of being skipped on every poll. A lookup that itself fails
 * (say the service is down) is no verdict about the Ticket: the record stays queued for the next poll, and the same
 * failure is warned about once per file state rather than on every round.
 */
function precheckTicket(
  ctx: SourceContext,
  directory: string,
  file: string,
  signature: string,
  record: TicketCommandRecord,
): Ticket | undefined {
  let ticket: Ticket | undefined
  try {
    ticket = ctx.tickets.get(record.ticket)
  } catch (error) {
    complain(join(directory, file), signature, `could not check Ticket ${record.ticket}: ${String(error)}`)
    return undefined
  }
  if (ticket) return ticket
  archiveMissingTicket(directory, file, record)
  return undefined
}

/**
 * Moves a record whose Ticket no longer exists into `read/`, with the marker that says why, so it is a terminal
 * outcome rather than a queue entry every poll retries. A failed move leaves the record in place (retried next poll)
 * and writes no marker for a record that is not archived yet.
 */
function archiveMissingTicket(directory: string, file: string, record: TicketCommandRecord): void {
  const read = join(directory, CONSUMED)
  const meta = join(read, 'meta')
  try {
    mkdirSync(read, { recursive: true })
    renameSync(join(directory, file), join(read, file))
  } catch (error) {
    console.warn(`[${name}] could not archive ${file} for missing Ticket ${record.ticket}: ${String(error)}`)
    return
  }
  try {
    mkdirSync(meta, { recursive: true })
    writeFileSync(join(meta, `${file}.meta.json`),
      `${JSON.stringify({ file, at: new Date().toISOString(), reason: 'missing-ticket', ticket: record.ticket }, null, 2)}\n`)
  } catch (error) {
    console.warn(`[${name}] archived ${file} for missing Ticket ${record.ticket} without a marker in ${meta}: ${String(error)}`)
  }
  console.warn(`[${name}] archived ${file}: Ticket ${record.ticket} no longer exists`)
}

/** Consumes every readable queue file, returning how many Triggered (a replay included); unreadable files are left in place. */
export async function consumeTicketCommands(ctx: SourceContext, directory: string): Promise<number> {
  const read = join(directory, CONSUMED)
  const actorId = operatorOf(ctx)
  let consumed = 0
  // A stable order by file name; the writer names each file after its record id, so a burst is applied in a fixed order.
  const entries = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const path = join(directory, entry.name)
    const stat = statSync(path)
    const signature = `${stat.mtimeMs}:${stat.size}`
    let value: unknown
    try { value = JSON.parse(readFileSync(path, 'utf8')) } catch { complain(path, signature, 'not JSON'); continue }
    const record = recordOf(value)
    if (!record) { complain(path, signature, 'needs a non-empty id, ticket, action and reason'); continue }
    if (record.action !== 'stop') { complain(path, signature, `action "${record.action}" is not stop`); continue }
    const ticket = precheckTicket(ctx, directory, entry.name, signature, record)
    if (!ticket) continue
    const origin = ctx.triggers.get(ticket.origin.triggerId)
    const channel = origin?.channel
    if (!origin || !channel) { complain(path, signature, `Ticket ${record.ticket} has no origin Trigger or Channel`); continue }
    const trigger: Trigger = { id: `${ID_PREFIX}:${record.id}`, source: SOURCE, threads: origin.threads,
      actor: { source: SPV_SOURCE, id: actorId }, human: true, addressed: 'mention', at: record.createdAt ?? new Date(stat.mtimeMs).toISOString(),
      text: record.reason, channel, meta: { kind: 'ticket-command', action: record.action, ticket: record.ticket,
        ...record.project ? { project: record.project } : {} } }
    try { await ctx.receive(trigger) } catch (error) { complain(path, signature, `receive failed: ${String(error)}`); continue }
    try {
      mkdirSync(read, { recursive: true })
      renameSync(path, join(read, entry.name))
    } catch (error) {
      console.warn(`[${name}] consumed ${path} but could not move it to ${read}: ${String(error)}`)
    }
    consumed += 1
  }
  return consumed
}
