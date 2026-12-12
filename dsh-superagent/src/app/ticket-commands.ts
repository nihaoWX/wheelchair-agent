/** Turns a queue `ticket-command` record into the person's stop request and reports the Engine's outcome as a notice. */
import { key, liveTicket, reasonText, type Outcome, type OutboundMessage, type Outbox as OutboxPort, type ReceiveResult, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

/** What a ticket command did, kept by its record id so a replayed command is answered from its first outcome. */
export interface TicketCommandOutcome {
  /** The Trigger the record became. */
  triggerId: string
  /** The Ticket the record names, once one is known. */
  ticketId?: string
  /** `dispatched` until a Decision is recorded; then what the Engine decided the person's request was. */
  state: 'dispatched' | 'stopped' | 'refused'
  /** Why it was refused, as its notice says it. */
  detail?: string
  at: string
}

/** What the coordinator reads, writes, and hands to the Engine. */
export interface TicketCommandsHost {
  readonly store: Pick<Store, 'triggers' | 'tickets' | 'decisions' | 'get' | 'set'>
  readonly outbox: Pick<OutboxPort, 'send'>
  /** Hands a Trigger to the Engine; a pass request follows a `stored` result. */
  receive(trigger: Trigger): ReceiveResult
  /** Records the person's stop through the Engine's own decision path, so the stop does not wait for a Session. */
  decide(triggerId: string, outcome: Outcome): unknown
  now?(): string
}

const now = (): string => new Date().toISOString()

/**
 * Executes a Source's `ticket-command` records as a person's stop request.
 *
 * A record's text is the person's own words, so the Trigger keeps them, reaches the Ticket's Thread as a human message,
 * and then goes through the Engine's own stop path (`decide`) at once: the stop is the person's command, not something a
 * Session must remember to route. The same record id is answered once, from the outcome it stored, and a record without
 * text is refused before it becomes a request. The outcome is queued as a `notice` on the record's Channel, so the writer
 * of the queue receives it.
 */
export class TicketCommands {
  constructor(private readonly host: TicketCommandsHost) {}

  /**
   * Recognizes a `ticket-command` record and dispatches its `stop`, or passes any other Trigger to the Engine unchanged.
   * The stored outcome is read first: a finished command is answered once, a `dispatched` one is resumed rather than
   * deduplicated, and a stored Trigger without an outcome (a crash between `receive` and `record`) is resumed too. A
   * refusal is reported once on the record's Channel; the record is never dropped silently.
   */
  receive(trigger: Trigger): ReceiveResult {
    if (trigger.meta.kind !== 'ticket-command') return this.host.receive(trigger)
    const previous = this.host.store.get(KV.ticketCommands.outcome(trigger.id))
    // The outcome is read before the Trigger: a finished command is answered once, while a dispatched one may be a crash
    // replay whose decision never landed. (A stored Trigger with no outcome is the window between `receive` and `record`.)
    if (previous && previous.state !== 'dispatched') return 'filtered'
    // The record id is the Trigger id: a replay is the same command, never a second request, and the stored Trigger's
    // own words are the command's words even when the replay file is different.
    const stored = this.host.store.triggers.get(trigger.id)
    const text = (stored?.text ?? trigger.text).trim()
    if (!text) return this.refuse(trigger, 'the command has no text')
    const meta = stored?.meta ?? trigger.meta
    if (meta.action !== 'stop') return this.refuse(trigger, `unsupported ticket command "${String(meta.action ?? '')}"`)
    const ticketId = typeof meta.ticket === 'string' ? meta.ticket.trim() : ''
    if (!ticketId) return this.refuse(trigger, 'the command names no ticket')
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return this.refuse(trigger, 'the stop never reached the Engine and the ticket is gone', ticketId)
    // The crash may have come after the stop landed: the decision is recorded while the command outcome and its notice
    // are not. Report what the Ticket records instead of deciding a second time.
    if (stored && !liveTicket(ticket)) {
      const ended = ticket.ended?.outcome ?? 'unknown'
      const stopped = ended === 'stopped'
      const detail = stopped ? undefined : `the stop never reached the Engine and the ticket is gone (ended as ${ended})`
      this.answer(trigger, stopped ? 'stopped' : 'refused', detail, ticketId)
      this.record(trigger, { ticketId, state: stopped ? 'stopped' : 'refused', ...detail ? { detail } : {} })
      return 'duplicate'
    }
    if (!liveTicket(ticket)) return this.refuse(trigger, 'the ticket has already ended', ticketId)
    // A person's stop belongs on the ticket's own Thread, where its worker and the main Session read its messages: the
    // queue record's own thread is only where the person wrote the command.
    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    if (!origin) return this.refuse(trigger, 'the ticket has no Thread to receive the request', ticketId)
    trigger.text = text
    trigger.threads = origin.threads
    let result: ReceiveResult = 'duplicate'
    if (!stored) {
      result = this.host.receive(trigger)
      if (result === 'filtered') return this.refuse(trigger, 'the Source did not accept the request', ticketId)
      // `duplicate` here means another writer stored the same Trigger between the check and the call; the decision is
      // still this command's to record.
    }
    // Two phases: `dispatched` is durable before the decision, so a crash before `Engine.decide` is resumed by the
    // replay (see above), and a crash after it is settled from the Ticket's outcome.
    this.record(trigger, { ticketId, state: 'dispatched' })
    // The person's command is the decision: record the stop now, through the same Engine path orchestrator_route uses,
    // so a Session that never reads the follow-up can never leave the ticket running.
    try {
      this.host.decide(trigger.id, { kind: 'stop', ticketId, reason: text })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.answer(trigger, 'refused', detail, ticketId)
      this.record(trigger, { ticketId, state: 'refused', detail })
    }
    return result
  }

  /** Reports a Decision that covered a ticket command on the Channel the record came from, and keeps its outcome. */
  decided(decisionId: string): void {
    const decision = this.host.store.decisions.get(decisionId)
    if (!decision) return
    for (const triggerId of decision.triggerIds) {
      const trigger = this.host.store.triggers.get(triggerId)
      if (!trigger || trigger.meta.kind !== 'ticket-command') continue
      const previous = this.host.store.get(KV.ticketCommands.outcome(triggerId))
      if (previous && previous.state !== 'dispatched') continue
      const ticketId = decision.ticketId
        ?? (typeof trigger.meta.ticket === 'string' ? trigger.meta.ticket.trim() || undefined : undefined)
      const stopped = decision.kind === 'stop'
      const detail = stopped ? undefined
        : decision.kind === 'accept' ? 'the request was routed as new work instead of stopping the ticket'
          : reasonText(decision.reason) || `the Engine recorded ${decision.kind}`
      this.answer(trigger, stopped ? 'stopped' : 'refused', detail, ticketId)
      this.record(trigger, { ...ticketId ? { ticketId } : {}, state: stopped ? 'stopped' : 'refused', ...detail ? { detail } : {} })
    }
    // A stop the main Session routed with the ticket's origin Trigger still ends this ticket: answer its command, or the
    // writer would never hear of a stop that happened and a replay would keep answering "dispatched".
    if (decision.kind === 'stop' && decision.ticketId) this.settle(decision.ticketId)
  }

  /** Answers every dispatched command of `ticketId` whose own decision did not name it. */
  private settle(ticketId: string): void {
    for (const triggerId of this.host.store.get(KV.ticketCommands.commands(ticketId)) ?? []) {
      const trigger = this.host.store.triggers.get(triggerId)
      if (!trigger || trigger.meta.kind !== 'ticket-command') continue
      const previous = this.host.store.get(KV.ticketCommands.outcome(triggerId))
      if (previous?.state !== 'dispatched') continue
      this.answer(trigger, 'stopped', undefined, ticketId)
      this.record(trigger, { ticketId, state: 'stopped' })
    }
  }

  /** Queues the person's record as refused, keeps the reason, and hands the Source no Trigger. */
  private refuse(trigger: Trigger, detail: string, ticketId?: string): ReceiveResult {
    this.answer(trigger, 'refused', detail, ticketId)
    this.record(trigger, { ...ticketId ? { ticketId } : {}, state: 'refused', detail })
    return 'filtered'
  }

  /** Queues one notice for the record, on the Channel it came from; the record id makes a replay keep the first. */
  private answer(trigger: Trigger, state: 'stopped' | 'refused', detail: string | undefined, ticketId: string | undefined): void {
    const channel = trigger.channel
    if (!channel) return
    const text = trigger.text.trim()
    const reason = text ? state === 'stopped' ? `: ${text}` : `. The person's reason: ${text}` : '.'
    const notice = state === 'stopped'
      ? `Stopped ticket ${ticketId ?? '(unknown)'} at the person's request${reason}`
      : `Could not stop ticket ${ticketId ?? '(unknown)'}: ${detail ?? 'the request was not applied'}${reason}`
    this.host.outbox.send({ id: key('ticket-command-notice', trigger.id), channel, kind: 'notice', text: notice,
      ...ticketId ? { ticketId } : {} } satisfies OutboundMessage)
  }

  /** Keeps an outcome by the record id; the first one is the answer a replay gets. */
  private record(trigger: Trigger, outcome: Omit<TicketCommandOutcome, 'triggerId' | 'at'>): void {
    this.host.store.set(KV.ticketCommands.outcome(trigger.id), { triggerId: trigger.id, at: this.host.now?.() ?? now(), ...outcome })
    // Indexed by Ticket so a later stop of that Ticket, decided from another Trigger, still finds the command.
    if (outcome.state === 'dispatched' && outcome.ticketId) {
      const key = KV.ticketCommands.commands(outcome.ticketId)
      const indexed = this.host.store.get(key) ?? []
      if (!indexed.includes(trigger.id)) this.host.store.set(key, [...indexed, trigger.id])
    }
  }
}
