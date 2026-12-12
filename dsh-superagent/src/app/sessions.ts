/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { ROUTER_PRESET, WORKER_PRESET } from './presets.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export { ROUTER_PRESET, WORKER_PRESET } from './presets.ts'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/**
 * The context-management tools billion-context registers in the Host plane. They exist only when that plugin is
 * installed, so neither preset names a bili package and a deployment without it is untouched: a Session allows each
 * of these only after the tools registry reports it.
 */
const BILI_TOOLS = ['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache', 'acp_read_original_image']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/** The subset of DSH's compaction service this plugin drives: one request now for one agent, failing soft on every error. */
type CompactionEngine = { compactNow?: (agent: unknown, signal: AbortSignal, commandId?: unknown) => Promise<unknown> }
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Condenses Session history: a worker's before its next Assignment (`compact`), and the orchestrator's once its context pressure reaches `eval.compactRatio` of its window (`compactOrchestratorIfNeeded`).
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  /** The preset each worker Session effectively runs, which the preset guard restores instead of the default. */
  private readonly workerPresets = new Map<string, string>()
  /** Whether an automatic orchestrator compaction is in flight; at most one may run at a time. */
  private orchestratorCompacting = false
  /**
   * Whether the orchestrator may compact again once the interval has passed: it starts armed, and a successful
   * compaction disarms it until the measured pressure has been seen below the threshold again.
   */
  private orchestratorArmed = true
  /** When the last automatic orchestrator compaction was attempted, successful or not, in epoch milliseconds. */
  private orchestratorLastAttemptAt = 0
  /** The last orchestrator check outcome logged, so a steady state does not repeat its line on every tick. */
  private orchestratorOutcome?: string
  /** Whether the one-shot warning for a missing pressure measurement has been logged. */
  private orchestratorUnmeasuredLogged = false
  /** Whether the one-shot notice for a profile without a compaction service has been logged. */
  private orchestratorDisabledLogged = false
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.workerPresets.delete(agent.id)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { this.trackWorker(agent); await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is. A worker keeps the preset its ticket chose, or the
    // one creation could validate, because a ticket may name a preset the profile does not register.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        if (!agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        const restore = (ours: string) => { if (preset !== ours) presets.select(agent, ours).catch(() => {}) }
        // The main Session always runs the router preset, without waiting on the registry.
        if (sessionId === this.host.masterId) { restore(ROUTER_PRESET); return }
        const ticket = ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
        if (!ticket) return
        const tracked = this.workerPresets.get(sessionId)
        if (tracked !== undefined) { restore(tracked); return }
        // A restored worker may have no tracked preset and a stored name creation fell back from: validate it as creation
        // would before forcing it, then keep the effective preset for later selections.
        void this.wantedPreset('worker', ticket.execution?.agentPreset).then(ours => {
          this.workerPresets.set(sessionId, ours)
          restore(ours)
        }).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /**
   * Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools,
   * sets `danger-full-access` permissions, and renames it to `title`. A worker is created with `agentPreset` when the profile
   * registers it, else with the worker preset; the main Session keeps the router preset.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', agentPreset?: string): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId), created = false, wanted: string | undefined
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml), or another the profile
      // registers that this ticket named.
      wanted = await this.wantedPreset(role, agentPreset)
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id, agentPreset: wanted })
      created = true
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    if (role === 'worker') {
      // Track what the worker really runs: a stored ticket name may be one creation had to fall back from.
      const preset = created ? wanted : this.selectedPreset(result.agent)
      if (preset) this.workerPresets.set(id, preset)
    }
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /**
   * Archive an ended ticket's worker Session so the sidebar stays readable, without giving up a byte of it: the
   * workspace registry only records the id in its global archive set, and the session log stays on disk exactly
   * where it was. That is the intent — the residue is visual, not archival: nothing is deleted, and `revive()`
   * puts the Session back when it is needed again.
   *
   * Archiving also stops whatever the Session still reports as activity, because the ticket has ended: a worker
   * that is no longer being driven must not leave a background job behind, and the registry refuses to archive a
   * Session with activity rather than hiding it. A Session that was never created (a ticket that failed before
   * launch) is not an error worth reporting.
   */
  async archive(id: string): Promise<void> {
    try {
      await this.ctx.workspaceRegistry.archiveSession(id as SessionId, { stopActivity: true })
    } catch (error) {
      if ((error as { name?: string }).name === 'WorkspaceUnknownSessionError') return
      this.ctx.logger.warn('dsh-superagent could not archive Session %s: %s', id, String(error))
    }
  }
  /**
   * Unarchive a Session before anything wakes it. An archived Session refuses new steps, and a follow-up on an
   * ended ticket legitimately wakes the same worker Session, so every wake-up path revives it first; when the
   * Session is not archived this is a no-op.
   */
  async revive(id: string): Promise<void> {
    try {
      await this.ctx.workspaceRegistry.unarchiveSession(id as SessionId)
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not unarchive Session %s: %s', id, String(error))
    }
  }
  /**
   * Condense a worker Session's earlier history before a new Assignment wakes it.
   *
   * A worker Session is per ticket and keeps its whole history, so a ticket that has served several Assignments
   * carries all of them into the next one. Work from a finished run is mostly irrelevant to the new request, and
   * the whole of it is paid for on every request of the new run.
   *
   * Fails soft in every direction: no live agent, a busy Session, a summarizer failure or a cancelled signal all leave
   * the Assignment to proceed with the context it has. A profile without a compaction service logs one informational skip
   * for the launch instead of a failure. Compaction is an optimisation, never a precondition for work.
   *
   * @param id - worker Session id.
   * @param options.minTokens - skip when measured context pressure is below this, 0 to always compact.
   * @param options.signal - cancellation, normally the host lifetime.
   * @returns whether a compaction request was made.
   */
  async compact(id: string, options: { minTokens?: number, signal?: AbortSignal } = {}): Promise<boolean> {
    // One line per attempt: the Ticket and Session it is about, the measured pressure (or `unknown`), and the outcome.
    const ticketId = ticketOfSession(id) ?? 'unknown'
    const agent = this.ctx.agents.get(id as SessionId)
    if (agent === undefined) {
      this.ctx.logger.info('dsh-superagent compact: skipped worker Session %s (ticket %s): no live Session; context pressure unknown',
        id, ticketId)
      return false
    }
    // Measure every attempt, not only when a floor is set, so the log states the pressure the decision was made on.
    const pressure = this.workerPressure(agent)
    const shown = pressure ?? 'unknown'
    const engine = this.ctx.get('compaction') as CompactionEngine | undefined
    if (typeof engine?.compactNow !== 'function') {
      this.ctx.logger.info('dsh-superagent compact: skipped worker Session %s (ticket %s): compaction is disabled in this profile; '
        + 'context pressure %s', id, ticketId, shown)
      return false
    }
    const minTokens = Math.max(0, Number(options.minTokens ?? 0))
    if (minTokens > 0 && pressure !== undefined && pressure < minTokens) {
      this.ctx.logger.info('dsh-superagent compact: skipped worker Session %s (ticket %s): context pressure %s tokens is below '
        + 'compactMinTokens %s', id, ticketId, pressure, minTokens)
      return false
    }
    const signal = options.signal ?? new AbortController().signal
    try {
      await engine.compactNow(agent, signal)
      this.ctx.logger.info('dsh-superagent compact: compacted worker Session %s (ticket %s) before its next Assignment at %s tokens '
        + 'of context pressure', id, ticketId, shown)
      return true
    } catch (error) {
      // busy / changed / summarizer / commit failures are all "the Assignment proceeds with what it has".
      this.ctx.logger.warn('dsh-superagent compact: failed for worker Session %s (ticket %s) at %s tokens of context pressure: %s',
        id, ticketId, shown, String(error))
      return false
    }
  }
  /**
   * A worker Session's measured context pressure in tokens, or `undefined` when the token meter cannot report it. A
   * measurement that throws is treated the same as an absent one: the optimisation must not block the Assignment.
   */
  private workerPressure(agent: Agent): number | undefined {
    try {
      const meter = this.ctx.get('tokenMeter') as { measure?: (session: unknown) => unknown } | undefined
      const measured = meter?.measure?.(agent.session) as { pressure?: { tokens?: number }, pressureTokens?: number } | undefined
      const pressure = Number(measured?.pressure?.tokens ?? measured?.pressureTokens)
      return Number.isFinite(pressure) ? pressure : undefined
    } catch { return undefined }
  }
  /**
   * Condense the orchestrator Session once its measured context pressure reaches `eval.compactRatio` of its context
   * window. Off by default: ratio 0 returns before measuring anything. A deployment that enables it front-runs the
   * generic automatic compaction, which a preset may already provide.
   *
   * Only the main Session is considered; workers keep their "compact before the next Assignment" path (`compact`).
   * Reads both settings from Store on every call, so a saved Settings block applies without a restart, and fails
   * soft in every direction: an absent meter, a busy Session, a summary failure or a cancelled signal only leave the
   * Session as it is. A profile without a compaction service gets one informational skip, not a failure per tick.
   * Compaction is an optimisation, never a precondition.
   *
   * @param options.signal - cancellation, normally the host lifetime.
   */
  async compactOrchestratorIfNeeded(options: { signal?: AbortSignal } = {}): Promise<void> {
    const { compactRatio, compactMinIntervalMs } = this.host.store.settings().eval
    // 0 disables the check: do not even measure, so a deployment that does not want it pays nothing.
    if (compactRatio <= 0) return
    const signal = options.signal ?? this.host.lifetime
    if (signal.aborted) return
    // Resolve the engine before measuring and before any failure wording: a profile without it has compaction disabled,
    // which is a steady state, not a failed attempt.
    const engine = this.ctx.get('compaction') as CompactionEngine | undefined
    if (typeof engine?.compactNow !== 'function') {
      if (!this.orchestratorDisabledLogged) {
        this.orchestratorDisabledLogged = true
        this.ctx.logger.info('dsh-superagent compact: skipped orchestrator Session %s: compaction is disabled in this profile',
          this.host.masterId)
      }
      return
    }
    this.orchestratorDisabledLogged = false
    const agent = this.ctx.agents.get(this.host.masterId as SessionId)
    if (agent === undefined) {
      this.logOrchestratorOutcome('absent', 'info', 'dsh-superagent compact: skipped orchestrator Session %s: the main Session '
        + 'is not loaded', this.host.masterId)
      return
    }
    const measured = this.orchestratorPressure(agent)
    if (measured === undefined) {
      if (!this.orchestratorUnmeasuredLogged) {
        this.orchestratorUnmeasuredLogged = true
        this.ctx.logger.info('dsh-superagent compact: skipped orchestrator Session %s: the token meter reports no pressure and '
          + 'context-window measurement', this.host.masterId)
      }
      return
    }
    this.orchestratorUnmeasuredLogged = false
    const { pressureTokens, contextWindow } = measured
    const threshold = compactRatio * contextWindow
    const percent = Math.round(pressureTokens / contextWindow * 1000) / 10
    if (pressureTokens < threshold) {
      // The pressure fell below the threshold, so the next crossing may compact again.
      this.orchestratorArmed = true
      this.logOrchestratorOutcome('below', 'info', 'dsh-superagent compact: skipped orchestrator Session %s at %s%% context '
        + 'pressure: below the %s%% threshold', this.host.masterId, percent, Math.round(compactRatio * 1000) / 10)
      return
    }
    // After a successful compaction the pressure sample can stay at its old value until the next request reports
    // the compacted history; require a fresh below-threshold sample before another compaction.
    if (!this.orchestratorArmed) return
    const now = Date.now()
    const remaining = compactMinIntervalMs - (now - this.orchestratorLastAttemptAt)
    if (remaining > 0) {
      this.logOrchestratorOutcome('interval', 'info', 'dsh-superagent compact: skipped orchestrator Session %s at %s%% context '
        + 'pressure: %sms of its %sms minimum interval remain', this.host.masterId, percent, remaining, compactMinIntervalMs)
      return
    }
    if (this.orchestratorCompacting) return
    this.orchestratorCompacting = true
    this.orchestratorLastAttemptAt = now
    try {
      try {
        await engine.compactNow(agent, signal)
      } catch (error) {
        // busy / changed / summarizer / commit failures are retried on a later tick; the interval keeps that from flooding.
        this.orchestratorOutcome = 'failed'
        this.ctx.logger.warn('dsh-superagent compact: failed orchestrator Session %s at %s%% context pressure: %s',
          this.host.masterId, percent, String(error))
        return
      }
      this.orchestratorArmed = false
      this.orchestratorOutcome = 'compacted'
      try {
        this.host.store.set(KV.runtime.orchestratorCompaction, { at: new Date().toISOString(), pressureTokens, contextWindow,
          ratio: compactRatio })
      } catch (error) {
        // The compaction itself succeeded; a failed durable note must not turn it into a retry.
        this.ctx.logger.warn('dsh-superagent compact: compacted orchestrator Session %s but could not record it: %s',
          this.host.masterId, String(error))
      }
      this.ctx.logger.info('dsh-superagent compact: compacted orchestrator Session %s at %s%% context pressure (%s of %s tokens, '
        + 'ratio %s)', this.host.masterId, percent, pressureTokens, contextWindow, compactRatio)
    } finally {
      this.orchestratorCompacting = false
    }
  }
  /**
   * The main Session's measured prompt-side pressure and context window, both from the context-pressure projection
   * the token meter registers. `tokenMeter.measure()` reports a current total but no context window, and a missing
   * half must not fall back to a guessed threshold; return undefined instead.
   */
  private orchestratorPressure(agent: Agent): { pressureTokens: number, contextWindow: number } | undefined {
    if (this.ctx.get('tokenMeter') === undefined) return undefined
    try {
      const projections = this.ctx.get('sessionProjections') as
        { stateOf?: (session: unknown, key: string) => unknown } | undefined
      const state = projections?.stateOf?.(agent.session, 'contextPressure') as
        { pressureTokens?: unknown, contextWindow?: unknown } | undefined
      const pressureTokens = state?.pressureTokens, contextWindow = state?.contextWindow
      if (typeof pressureTokens !== 'number' || !Number.isFinite(pressureTokens) || pressureTokens < 0) return undefined
      if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined
      return { pressureTokens, contextWindow }
    } catch { return undefined }
  }
  /** Logs an orchestrator check outcome once while it stays the same, so a 2-second tick cannot flood the log. */
  private logOrchestratorOutcome(outcome: string, level: 'info' | 'warn', message: string, ...args: unknown[]): void {
    if (this.orchestratorOutcome === outcome) return
    this.orchestratorOutcome = outcome
    this.ctx.logger[level](message, ...args)
  }
  /** The preset a role gets when its ticket names none: the bundle's worker or router preset. */
  private defaultPreset(role: 'orchestrator' | 'worker'): string { return role === 'worker' ? WORKER_PRESET : ROUTER_PRESET }
  /**
   * The preset a worker Session is created with: `agentPreset`, the preset a Ticket's Trigger named, when the profile's preset
   * registry lists it and it is not broken; else the role's default. Only an explicitly named preset is validated: the main
   * Session's default is used as it is, without reading the registry while the Host activates its rows. A registry that cannot
   * be read, or a preset it does not register or marks broken, logs a warning and uses the role's default rather than failing
   * the ticket; with no registry at all, the named preset is used unvalidated.
   */
  private async wantedPreset(role: 'orchestrator' | 'worker', agentPreset?: string): Promise<string> {
    const fallback = this.defaultPreset(role), requested = agentPreset?.trim()
    // The main Session's default needs no validation, and startup must not wait on the registry while the Host is activating.
    if (role === 'orchestrator' || !requested) return fallback
    const registry = this.ctx.get('agentPresets') as { list?: () => Promise<{ id: string; broken?: boolean }[]> } | undefined
    if (typeof registry?.list !== 'function') return requested
    let presets: { id: string; broken?: boolean }[]
    try { presets = await registry.list() }
    catch (error) {
      this.ctx.logger.warn('dsh-superagent could not read the agent preset registry, so this Session uses %s: %s', fallback, String(error))
      return fallback
    }
    const found = presets.find(preset => preset.id === requested)
    if (found && !found.broken) return requested
    if (requested === fallback) {
      this.ctx.logger.warn('dsh-superagent agent preset %s is %s, and no other default is available for this role', requested,
        found ? 'broken' : 'not registered')
      return fallback
    }
    this.ctx.logger.warn('dsh-superagent agent preset %s is %s; this Session uses %s instead', requested,
      found ? 'broken' : 'not registered', fallback)
    return fallback
  }
  /** Seeds the tracked effective preset of a worker Session created outside `ensure`, such as one DSH restores after a restart. */
  private trackWorker(agent: Agent): void {
    const ticketId = ticketOfSession(agent.id)
    if (ticketId === undefined || this.workerPresets.has(agent.id)) return
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return
    this.workerPresets.set(agent.id, this.selectedPreset(agent) ?? ticket.execution?.agentPreset ?? WORKER_PRESET)
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      binding.disposers.push(this.allowTools(agent, ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * The preset a Session runs: as DSH's preset registry last selected it, read through the session projection on a DSH whose
   * registry has no `presetForSession`, else as it was created; undefined when it cannot be read.
   */
  private selectedPreset(agent: Agent): string | undefined {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      const preset = selected ?? agent.session.header.agentPreset
      return typeof preset === 'string' ? preset : undefined
    } catch { return undefined }
  }
  /** Whether a Session runs the router preset; `standard`, the safer caps, when unreadable. */
  private routed(agent: Agent): boolean { return this.selectedPreset(agent) === ROUTER_PRESET }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor).
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    return [this.allowTools(agent, WORK_TOOLS), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * Restrict `agent` to the inherited tools in `keep`, plus billion-context's once the Host has registered them.
   * billion-context fetches and registers its tools after its proxy is up, which can be after a Session is decorated,
   * so the listener is installed before the first application and the restriction is reapplied on `tools/change`.
   * The new restriction is applied before the old one is released, so a failed refresh leaves the Session constrained;
   * its names suppress re-entry from its own restriction change, and a parent rebind is picked up on the next apply.
   * A deployment without the plugin never sees those names, and `tools.restrict` never receives a name the registry
   * does not know. Read inherited tools through the parent scope, which includes the preset's tools: the global view
   * misses preset tools, and the agent's own view includes local tools such as subagent, which restrict refuses to
   * name.
   */
  private allowTools(agent: Agent, keep: readonly string[]): () => void {
    let release: (() => void) | undefined
    let applied: string | undefined
    let applying = false
    const apply = () => {
      if (applying) return
      const parent = scopeParentOf(agent)
      const allow = [...keep, ...BILI_TOOLS].filter(name => agent.ctx.tools.get(name, parent))
      const signature = allow.join('\u0000')
      if (signature === applied) return
      applying = true
      try {
        const next = agent.ctx.tools.restrict({ allow })
        applied = signature
        const previous = release
        release = next
        previous?.()
      } finally { applying = false }
    }
    const refresh = () => {
      try { apply() } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not refresh the tool allow list of Session %s: %s', agent.id, String(error))
      }
    }
    const off = agent.ctx.on('tools/change', refresh)
    try { apply() } catch (error) { off(); throw error }
    return () => { off(); release?.() }
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { this.workerPresets.clear(); for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
