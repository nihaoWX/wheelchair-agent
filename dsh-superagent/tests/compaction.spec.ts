import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Assignment, Ticket } from '../src/core/index.ts'
import { Sessions } from '../src/app/sessions.ts'
import { compactSkipReason, shouldCompactBeforeLaunch } from '../src/executor/dsh.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'

/** One Assignment shape: its state, and the reason the lifecycle recorded when it ended. */
type AssignmentShape = Pick<Assignment, 'state'> & { endedReason?: string }
/** A ticket whose Assignments are `shapes`, oldest first; the last one is the Assignment the launch is about to take. */
const ticket = (...shapes: AssignmentShape[]): Pick<Ticket, 'assignments'> => ({
  assignments: shapes.map((shape, index) => ({ id: `assignment-${index}`, createdAt: `2026-01-01T00:00:0${index}.000Z`,
    ...shape })) as Ticket['assignments'],
})
/** The running Assignment a launch is about to start. */
const RUNNING: AssignmentShape = { state: 'running' }
/** An Assignment that ended cleanly: `end()` deliberately leaves `endedReason` unset. */
const CLEAN: AssignmentShape = { state: 'ended' }
/** An Assignment the lifecycle cut off, with the reason it recorded. */
const ENDED = (endedReason: 'interrupted' | 'superseded' | 'retried' | 'hostRestarted'): AssignmentShape => ({ state: 'ended',
  endedReason })

describe('shouldCompactBeforeLaunch', () => {
  it('does not compact the first launch of a ticket, with no earlier Assignment to clean up after', () => {
    expect(shouldCompactBeforeLaunch(ticket(), true)).toBe(false)
  })

  it('does not compact a same-Assignment restart resume: one running Assignment and no earlier one', () => {
    expect(shouldCompactBeforeLaunch(ticket(RUNNING), true)).toBe(false)
  })

  it('compacts when the previous Assignment ended cleanly', () => {
    expect(shouldCompactBeforeLaunch(ticket(CLEAN, RUNNING), true)).toBe(true)
    expect(shouldCompactBeforeLaunch(ticket({ state: 'ended', endedReason: '' }, RUNNING), true)).toBe(true)
  })

  it('does not compact after an interrupted previous Assignment', () => {
    expect(shouldCompactBeforeLaunch(ticket(ENDED('interrupted'), RUNNING), true)).toBe(false)
  })

  it('does not compact after a superseded previous Assignment', () => {
    expect(shouldCompactBeforeLaunch(ticket(ENDED('superseded'), RUNNING), true)).toBe(false)
  })

  it('does not compact after a retried previous Assignment', () => {
    expect(shouldCompactBeforeLaunch(ticket(ENDED('retried'), RUNNING), true)).toBe(false)
  })

  it('does not compact after a host restart interrupted the previous Assignment', () => {
    expect(shouldCompactBeforeLaunch(ticket(ENDED('hostRestarted'), RUNNING), true)).toBe(false)
  })

  it('honours compactOnReactivate', () => {
    expect(shouldCompactBeforeLaunch(ticket(CLEAN, RUNNING), false)).toBe(false)
  })

  it('is off under the default settings, so a cleanly resumed worker is left alone', () => {
    const defaults = SettingsSchema.parse({})
    expect(defaults.executor.compactOnReactivate).toBe(false)
    expect(shouldCompactBeforeLaunch(ticket(CLEAN, RUNNING), defaults.executor.compactOnReactivate)).toBe(false)
    // The launch's existing skip line carries the requested wording, so it never reaches sessions.compact.
    expect(compactSkipReason(ticket(CLEAN, RUNNING), defaults.executor.compactOnReactivate))
      .toContain('compaction is disabled in this profile')
    expect(compactSkipReason(ticket(CLEAN, RUNNING), true)).toBeUndefined()
  })
})

const MASTER = 'orchestrator-1'
const WINDOW = 100_000
const T0 = Date.parse('2026-11-16T00:00:00Z')
interface Pressure { pressureTokens?: number; contextWindow?: number }
/** What a fake token meter returns for a worker Session: a current total, under either shape `compact` reads. */
interface WorkerPressure { pressure?: { tokens?: number }, pressureTokens?: number }
interface HarnessOptions {
  eval?: Partial<Settings['eval']>
  /** Parse the real default Settings instead of the harness's enabled-for-behaviour-test ratio. */
  defaults?: boolean
  pressure?: Pressure
  workerPressure?: WorkerPressure
  measureThrows?: boolean
  tokenMeter?: boolean
  compaction?: boolean
  master?: boolean
  compactNow?: ReturnType<typeof vi.fn>
}
/** A Sessions instance over the main Session, DSH's token meter and context-pressure projection, and fake Store. */
function harness({ eval: evalSettings = {}, defaults = false, pressure = { pressureTokens: 30_000, contextWindow: WINDOW }, workerPressure,
  measureThrows = false, tokenMeter = true, compaction = true, master = true,
  compactNow = vi.fn(async () => undefined) }: HarnessOptions = {}) {
  const kv = new Map<string, unknown>()
  // Existing behaviour tests assume the path is enabled; 0.2 is today's enabled value, and the caller may override it.
  const settings = defaults ? SettingsSchema.parse({}) : SettingsSchema.parse({ eval: { compactRatio: 0.2, ...evalSettings } })
  const logger = { info: vi.fn(), warn: vi.fn() }
  const stateOf = vi.fn(() => pressure)
  const measure = vi.fn(() => { if (measureThrows) throw new Error('meter unavailable'); return workerPressure })
  const masterAgent = { id: MASTER, session: {} }
  const workerAgent = { id: 'worker-ticket-1', session: {} }
  const agents = new Map<string, typeof masterAgent>([...(master ? [[MASTER, masterAgent] as const] : []), ['worker-ticket-1', workerAgent]])
  const get = vi.fn((id: string) => agents.get(id))
  const services: Record<string, unknown> = {
    ...tokenMeter ? { tokenMeter: { measure } } : {},
    ...compaction ? { compaction: { compactNow } } : {},
    sessionProjections: { stateOf },
  }
  const context = {
    agents: { get },
    get: (name: string) => services[name],
    logger,
    on: vi.fn(),
  }
  const store = {
    settings: () => settings,
    get: (key: string) => kv.get(key),
    set: (key: string, value: unknown) => { kv.set(key, value) },
    tickets: { get: vi.fn() },
    keys: vi.fn(() => []),
  }
  const sessions = new Sessions({ context: context as unknown as Context, store: store as never, prompts: {} as never,
    effects: { handle: vi.fn(() => () => {}) } as never, health: {} as never, masterId: MASTER, lifetime: new AbortController().signal,
    closing: () => false, environment: () => [], tools: () => [] })
  const record = () => kv.get(KV.runtime.orchestratorCompaction) as Record<string, unknown> | undefined
  return { sessions, compactNow, logger, stateOf, measure, get, record, masterAgent, workerAgent, kv, settings }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(T0))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('compactOrchestratorIfNeeded', () => {
  it('does not compact below the threshold and says so once', async () => {
    const h = harness({ pressure: { pressureTokens: 10_000, contextWindow: WINDOW } })
    await h.sessions.compactOrchestratorIfNeeded()
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).not.toHaveBeenCalled()
    expect(h.record()).toBeUndefined()
    expect(h.logger.info).toHaveBeenCalledTimes(1)
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compact')
    expect(String(message)).toContain('skipped')
    expect(args).toEqual([MASTER, 10, 20])
  })

  it('compacts once above the threshold and records the measured percentage', async () => {
    const h = harness()
    expect(h.settings.eval.compactRatio).toBe(0.2)
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledTimes(1)
    expect(h.compactNow.mock.calls[0]![0]).toBe(h.masterAgent)
    const [message, ...args] = h.logger.info.mock.calls.at(-1)!
    expect(String(message)).toContain('compact: compacted orchestrator Session')
    expect(String(message)).toContain('at %s%% context pressure')
    expect(args).toEqual([MASTER, 30, 30_000, WINDOW, 0.2])
    expect(h.record()).toMatchObject({ pressureTokens: 30_000, contextWindow: WINDOW, ratio: 0.2, at: new Date(T0).toISOString() })
  })

  it('requires both the interval and a fresh below-threshold crossing before compacting again', async () => {
    const h = harness()
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledTimes(1)
    // The pressure sample can lag behind the compaction; the check waits for it to fall below the threshold.
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledTimes(1)
    // A fresh below-threshold sample re-arms the check.
    h.stateOf.mockReturnValue({ pressureTokens: 5_000, contextWindow: WINDOW })
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledTimes(1)
    // Above the threshold again, but the interval has not passed: still nothing.
    h.stateOf.mockReturnValue({ pressureTokens: 40_000, contextWindow: WINDOW })
    vi.setSystemTime(new Date(T0 + 10_000))
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledTimes(1)
    const interval = h.logger.info.mock.calls.find(([message]) => String(message).includes('minimum interval'))
    expect(interval).toBeDefined()
    expect(String(interval![0])).toContain('compact: skipped orchestrator Session')
    expect(interval!.slice(1)).toEqual([MASTER, 40, 50_000, 60_000])
    // Both conditions now hold.
    vi.setSystemTime(new Date(T0 + 60_001))
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledTimes(2)
  })

  it('never measures when the ratio is 0', async () => {
    const h = harness({ eval: { compactRatio: 0 } })
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.get).not.toHaveBeenCalled()
    expect(h.stateOf).not.toHaveBeenCalled()
    expect(h.compactNow).not.toHaveBeenCalled()
  })

  it('does not compact under the default settings: the ratio is 0 and the check returns before measuring', async () => {
    const h = harness({ defaults: true })
    expect(h.settings.eval.compactRatio).toBe(0)
    await h.sessions.compactOrchestratorIfNeeded()
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).not.toHaveBeenCalled()
    expect(h.get).not.toHaveBeenCalled()
    expect(h.stateOf).not.toHaveBeenCalled()
    expect(h.record()).toBeUndefined()
  })

  it('reads the ratio from Store on every check, so a saved Settings block applies without a restart', async () => {
    const h = harness({ eval: { compactRatio: 0 } })
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).not.toHaveBeenCalled()
    h.settings.eval.compactRatio = 0.2
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledOnce()
  })

  it('keeps at most one compaction in flight', async () => {
    const h = harness({ eval: { compactMinIntervalMs: 0 } })
    let release!: () => void
    h.compactNow.mockImplementation(() => new Promise<void>(resolve => { release = resolve }))
    const first = h.sessions.compactOrchestratorIfNeeded()
    const second = h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).toHaveBeenCalledOnce()
    release()
    await Promise.all([first, second])
    expect(h.compactNow).toHaveBeenCalledOnce()
  })

  it('logs a missing token meter once and retries on later ticks', async () => {
    const h = harness({ tokenMeter: false })
    await h.sessions.compactOrchestratorIfNeeded()
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).not.toHaveBeenCalled()
    expect(h.stateOf).not.toHaveBeenCalled()
    expect(h.logger.info).toHaveBeenCalledTimes(1)
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compact: skipped orchestrator Session')
    expect(String(message)).toContain('reports no pressure and context-window measurement')
    expect(args).toEqual([MASTER])
  })

  it('does nothing without a pressure or context window, logging it once', async () => {
    const h = harness({ pressure: { contextWindow: WINDOW } })
    await h.sessions.compactOrchestratorIfNeeded()
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.compactNow).not.toHaveBeenCalled()
    expect(h.logger.info).toHaveBeenCalledTimes(1)
  })

  it('does not compact without a compaction service, logging one informational skip for the profile', async () => {
    const absent = harness({ compaction: false })
    await absent.sessions.compactOrchestratorIfNeeded()
    await absent.sessions.compactOrchestratorIfNeeded()
    vi.setSystemTime(new Date(T0 + 60_001))
    await absent.sessions.compactOrchestratorIfNeeded()
    expect(absent.compactNow).not.toHaveBeenCalled()
    expect(absent.get).not.toHaveBeenCalled()
    expect(absent.stateOf).not.toHaveBeenCalled()
    // Disabled is a steady state: one informational skip, no warn and no per-tick line.
    expect(absent.logger.warn).not.toHaveBeenCalled()
    expect(absent.logger.info).toHaveBeenCalledTimes(1)
    const [absentMessage, ...absentArgs] = absent.logger.info.mock.calls[0]!
    expect(String(absentMessage)).toContain('compact: skipped orchestrator Session')
    expect(String(absentMessage)).toContain('compaction is disabled in this profile')
    expect(absentArgs).toEqual([MASTER])

    vi.setSystemTime(new Date(T0))
    const busy = harness({ compactNow: vi.fn(async () => { throw new Error('Session is busy') }) })
    await busy.sessions.compactOrchestratorIfNeeded()
    await busy.sessions.compactOrchestratorIfNeeded()
    expect(busy.compactNow).toHaveBeenCalledTimes(1)
    expect(busy.logger.warn).toHaveBeenCalledTimes(1)
    const [busyMessage, ...busyArgs] = busy.logger.warn.mock.calls[0]!
    expect(String(busyMessage)).toContain('compact: failed orchestrator Session')
    expect(busyArgs).toEqual([MASTER, 30, 'Error: Session is busy'])
    vi.setSystemTime(new Date(T0 + 60_001))
    await busy.sessions.compactOrchestratorIfNeeded()
    expect(busy.compactNow).toHaveBeenCalledTimes(2)
    expect(busy.logger.warn).toHaveBeenCalledTimes(2)
  })

  it('never acts on a worker Session', async () => {
    const h = harness({ master: false })
    await h.sessions.compactOrchestratorIfNeeded()
    await h.sessions.compactOrchestratorIfNeeded()
    expect(h.get).toHaveBeenCalledWith(MASTER)
    expect(h.stateOf).not.toHaveBeenCalled()
    expect(h.compactNow).not.toHaveBeenCalled()
    // An absent main Session is said once, in the same one-line-per-attempt style.
    expect(h.logger.info).toHaveBeenCalledOnce()
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compact: skipped orchestrator Session')
    expect(String(message)).toContain('the main Session is not loaded')
    expect(args).toEqual([MASTER])
    // The worker path still compacts the worker Session it is given.
    await h.sessions.compact('worker-ticket-1')
    expect(h.compactNow).toHaveBeenCalledWith(h.workerAgent, expect.any(AbortSignal))
  })
})

describe('compact (worker path)', () => {
  const ID = 'worker-ticket-1'
  const TICKET = 'ticket-1'

  it('logs the ticket, Session, measured pressure and outcome when it compacts', async () => {
    const h = harness({ workerPressure: { pressure: { tokens: 42_000 } } })
    await expect(h.sessions.compact(ID, { minTokens: 1_000 })).resolves.toBe(true)
    expect(h.compactNow).toHaveBeenCalledOnce()
    expect(h.compactNow).toHaveBeenCalledWith(h.workerAgent, expect.any(AbortSignal))
    expect(h.measure).toHaveBeenCalledOnce()
    expect(h.logger.warn).not.toHaveBeenCalled()
    expect(h.logger.info).toHaveBeenCalledOnce()
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compact')
    expect(String(message)).toContain('compacted')
    expect(args).toEqual([ID, TICKET, 42_000])
  })

  it('skips below compactMinTokens, logging both numbers and not calling compactNow', async () => {
    const h = harness({ workerPressure: { pressureTokens: 500 } })
    await expect(h.sessions.compact(ID, { minTokens: 1_000 })).resolves.toBe(false)
    expect(h.compactNow).not.toHaveBeenCalled()
    expect(h.measure).toHaveBeenCalledOnce()
    expect(h.logger.info).toHaveBeenCalledOnce()
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compact')
    expect(String(message)).toContain('skipped')
    expect(String(message)).toContain('compactMinTokens')
    expect(args).toEqual([ID, TICKET, 500, 1_000])
  })

  it('fails softly with a warning when compactNow throws', async () => {
    const h = harness({ workerPressure: { pressureTokens: 7_000 },
      compactNow: vi.fn(async () => { throw new Error('Session is busy') }) })
    await expect(h.sessions.compact(ID)).resolves.toBe(false)
    expect(h.logger.info).not.toHaveBeenCalled()
    expect(h.logger.warn).toHaveBeenCalledOnce()
    const [message, ...args] = h.logger.warn.mock.calls[0]!
    expect(String(message)).toContain('compact')
    expect(String(message)).toContain('failed')
    expect(args).toEqual([ID, TICKET, 7_000, 'Error: Session is busy'])
  })

  it('skips when the compaction service is absent, still reporting the measured pressure', async () => {
    const h = harness({ compaction: false, workerPressure: { pressureTokens: 9_000 } })
    await expect(h.sessions.compact(ID)).resolves.toBe(false)
    expect(h.measure).toHaveBeenCalledOnce()
    expect(h.logger.warn).not.toHaveBeenCalled()
    expect(h.logger.info).toHaveBeenCalledOnce()
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compact')
    expect(String(message)).toContain('skipped')
    expect(String(message)).toContain('compaction is disabled in this profile')
    expect(args).toEqual([ID, TICKET, 9_000])
  })

  it('skips when the worker Session is not loaded, with unknown pressure', async () => {
    const h = harness()
    await expect(h.sessions.compact('worker-ticket-2')).resolves.toBe(false)
    expect(h.measure).not.toHaveBeenCalled()
    expect(h.logger.info).toHaveBeenCalledOnce()
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compact')
    expect(String(message)).toContain('skipped')
    expect(String(message)).toContain('no live Session')
    expect(args).toEqual(['worker-ticket-2', 'ticket-2'])
  })

  it('still compacts, at unknown pressure, when the meter cannot measure', async () => {
    const h = harness({ measureThrows: true })
    await expect(h.sessions.compact(ID)).resolves.toBe(true)
    expect(h.compactNow).toHaveBeenCalledOnce()
    expect(h.logger.info).toHaveBeenCalledOnce()
    const [message, ...args] = h.logger.info.mock.calls[0]!
    expect(String(message)).toContain('compacted')
    expect(args).toEqual([ID, TICKET, 'unknown'])
  })
})
