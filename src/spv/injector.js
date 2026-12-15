/**
 * The result injector: a thin shell around the Rust `inject` data plane.
 *
 * The queue scan, baselines, identity/report rules, claim (consume before inject), template
 * rendering, requeue and reply record all live in `crates/wca-core/src/inject.rs`. This file only
 * keeps the dsh interaction and lifecycle:
 *   - resolve the queue targets and the settings snapshot the Rust side needs;
 *   - call `agent.followup(...)` with a `source: {kind: 'wca', form: 'notice', ...}` message;
 *   - on a failed handover ask the core to move the consumed file back (requeue);
 *   - on a successful handover record the reply in the core;
 *   - hold the self-scheduling timer that the plugin's `ctx.effect` stops.
 */
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'

import { dirsOf, injectOp } from '../shared/queue.js'
import { KEY_SPECS, defaultSettings, resolveSettings } from '../shared/settings.js'

/** Polling default, in milliseconds (the panel default comes from KEY_SPECS). */
export const INJECT_INTERVAL_MS = KEY_SPECS['injection.intervalMs'].default

/** Body limit default; moved here for old importers, the real truncation happens in Rust. */
export const MAX_BODY_CHARS = KEY_SPECS['injection.maxBodyChars'].default

/** Lower bound for the polling interval (`setTimeout` faster only spins). */
const MIN_INTERVAL_MS = 50

/** dsh's `notice` summary bound (UTF-16 code units). */
const SUMMARY_MAX_CHARS = 120

/** Only these fields of the resolved settings snapshot are part of the Rust contract. */
function injectionSettings(settings) {
  return {
    templates: { injection: { text: settings?.templates?.injection?.text } },
    effective: {
      'injection.maxBodyChars': settings?.effective?.['injection.maxBodyChars'],
      'injection.intervalMs': settings?.effective?.['injection.intervalMs'],
    },
  }
}

function intervalOf(settings, fallback = INJECT_INTERVAL_MS) {
  const value = Number(settings?.effective?.['injection.intervalMs'])
  return Number.isFinite(value) && value >= MIN_INTERVAL_MS ? value : fallback
}

function boundSummary(summary) {
  const text = String(summary ?? '')
  return text.length <= SUMMARY_MAX_CHARS ? text : `${text.slice(0, SUMMARY_MAX_CHARS - 1)}…`
}

/**
 * Build the one dsh user-message shape every wca injection uses: `role: 'user'`, `source.kind:
 * 'wca'`, `source.form: 'notice'` and a `channel` naming the line (`worker-result`,
 * `subspv-report`, `subspv-question`, `cron-brief`, …). dsh renders unknown source kinds as an
 * injected (not human) row and a `notice` needs `summary`; that is why both are here.
 */
export function wcaMessage({ id, text, channel, summary, thread, ticketId, project } = {}) {
  const line = channel ?? 'worker-result'
  const source = {
    kind: 'wca',
    form: 'notice',
    channel: line,
    summary: boundSummary(summary ?? line),
  }
  if (thread !== undefined && thread !== null && thread !== '') source.thread = String(thread)
  if (ticketId !== undefined && ticketId !== null && ticketId !== '') source.ticketId = String(ticketId)
  if (project !== undefined && project !== null && project !== '') source.project = String(project)
  return { id, role: 'user', content: [{ type: 'text', text }], source }
}

/** Render one result text through the core (kept as a public helper for tests and callers). */
export function formatResult(message, { read, settings } = {}) {
  const snapshot = settings ?? defaultSettings()
  return injectOp({ op: 'format', message, read, settings: injectionSettings(snapshot) }).text
}

function defaultInject(agent, text, message, delivery) {
  agent.followup(
    wcaMessage({
      // Same id the old shell used; `message.id || Date.now()` keeps 0/'' falling back.
      id: 'spv-result-' + (message?.id || Date.now()),
      text,
      channel: delivery?.channel,
      summary: delivery?.summary,
      thread: delivery?.thread,
      ticketId: delivery?.ticketId,
      project: delivery?.project,
    }),
  )
}

/**
 * Start the injector and return the stop function for the plugin fiber.
 *
 * Options keep the old call shape: `dirs`/`queues`/`queuesOf`, `getAgent`, optional `inject`,
 * `logger`, legacy `intervalMs`, `settingsOf`, `home`, `stateDir`, `dataRoot` and fake `timers`.
 * All queue and message state is in the core; `unread`/`consume`/`archive` test seams are gone.
 */
export function startResultInjector({
  dirs,
  queues,
  queuesOf,
  getAgent,
  inject = defaultInject,
  logger = console,
  intervalMs = INJECT_INTERVAL_MS,
  settingsOf,
  home,
  stateDir,
  dataRoot,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) },
}) {
  if (typeof getAgent !== 'function') throw new Error('the spv result injector needs getAgent()')
  if (typeof inject !== 'function') throw new Error('the spv result injector needs inject(agent, text, message)')

  const sessionId = randomUUID()

  /** One watch target: `root` is the dedup namespace, `dirs` is that queue's layout. */
  function targetOf(item) {
    if (item?.dirs !== undefined) {
      return {
        project: item.project ?? null,
        root: String(item.root ?? item.dirs.root ?? item.dirs.outbox ?? ''),
        dirs: item.dirs,
        ...(typeof item.stream === 'string' ? { stream: item.stream } : {}),
      }
    }
    const root = String(item?.root ?? '')
    if (root === '') throw new Error('the spv result injector needs { root } or { dirs } for every queue')
    return {
      project: item.project ?? null,
      root,
      dirs: dirsOf(root),
      ...(typeof item.stream === 'string' ? { stream: item.stream } : {}),
    }
  }

  const fixed =
    queues !== undefined
      ? queues.map(targetOf)
      : dirs !== undefined
        ? [targetOf({ dirs })]
        : undefined
  if (fixed === undefined && typeof queuesOf !== 'function') {
    throw new Error('the spv result injector needs dirs, queues or queuesOf()')
  }

  let known = fixed ?? []
  let refreshWarning

  function refreshQueues() {
    if (fixed !== undefined) return fixed
    try {
      known = queuesOf().map(targetOf)
    } catch (error) {
      const message = `[spv] the result injector could not resolve deployment queues: ${error?.message ?? error}`
      if (message !== refreshWarning) {
        refreshWarning = message
        logger?.warn?.(message)
      }
    }
    return known
  }

  function serializeQueues(targets) {
    return targets.map(item => ({
      project: item.project ?? null,
      root: item.root,
      ...(item.dirs !== undefined ? { dirs: item.dirs } : {}),
      ...(item.stream !== undefined ? { stream: item.stream } : {}),
    }))
  }

  let resolvedRoot
  function recordRootOf() {
    if (resolvedRoot !== undefined) return resolvedRoot
    try {
      const value = typeof dataRoot === 'function' ? dataRoot() : dataRoot
      if (typeof value !== 'string' || value === '') return undefined
      resolvedRoot = value
      return resolvedRoot
    } catch {
      return undefined
    }
  }

  // The state path must be stable for the whole session: mount, every take and stop all use the
  // same file. Prefer the data root (per user), then an explicit home, else let the core pick its
  // user-suffixed temp location. Losing this file never makes a tick archive results.
  let stateFile
  let stateFileResolved = false
  function stateFileOf() {
    if (stateFileResolved) return stateFile
    stateFileResolved = true
    const root = recordRootOf()
    const base =
      typeof root === 'string' && root !== ''
        ? join(root, 'state', 'injector')
        : typeof home === 'string' && home !== ''
          ? join(home, '.wheelchair-agent', 'state', 'injector')
          : undefined
    stateFile = base === undefined ? undefined : join(base, `${sessionId}.json`)
    return stateFile
  }

  let lastWarning
  function currentSettings() {
    try {
      const snapshot =
        typeof settingsOf === 'function' ? settingsOf() : resolveSettings({ home, stateDir })
      if (snapshot?.warning !== undefined && snapshot.warning !== lastWarning) {
        lastWarning = snapshot.warning
        logger?.warn?.(`[spv] panel settings ignored: ${snapshot.warning}`)
      }
      return snapshot
    } catch (error) {
      const message = `[spv] panel settings could not be read: ${error?.message ?? error}`
      if (message !== lastWarning) {
        lastWarning = message
        logger?.warn?.(message)
      }
      return defaultSettings()
    }
  }

  // Warnings from the core are per-tick by nature (a parked state, an unreadable queue). Log
  // each distinct warning once per session instead of repeating it every interval; a changed
  // warning (different path/cause) still gets its own line.
  const seenWarnings = new Set()
  function reportWarnings(lines) {
    for (const line of lines ?? []) {
      if (line === undefined || line === null || line === '') continue
      const text = String(line)
      if (seenWarnings.has(text)) continue
      seenWarnings.add(text)
      logger?.warn?.(text)
    }
  }

  // Baselines last returned by mount/take. If the state file is missing (for example because the
  // data root was briefly read-only when mount tried to write it), take rebuilds the state from
  // this memory baseline instead of rebaselining and archiving messages that arrived meanwhile.
  let memoryBaselines

  // Take the mount baseline (and seed the reply record once) before the first tick. A state write
  // failure still returns the baseline (persisted:false), so this shell can hand it back on every
  // later take until the state becomes writable. A real mount failure (the core subprocess cannot
  // run or returns an invalid envelope) leaves `mounted` false and is retried at the top of every
  // tick until it succeeds; messages that arrive in that window become the baseline of the first
  // successful mount, which is the same new-session baseline rule as a process restart.
  let mounted = false
  function mount() {
    try {
      const response = injectOp({
        op: 'mount',
        sessionId,
        queues: serializeQueues(refreshQueues()),
        dataRoot: recordRootOf() ?? null,
        stateFile: stateFileOf() ?? null,
      })
      if (response?.baselines !== null && typeof response?.baselines === 'object') {
        memoryBaselines = response.baselines
      }
      reportWarnings(response?.warnings ?? [])
      mounted = true
      return true
    } catch (error) {
      reportWarnings([
        `[spv] the result injector could not take its baseline: ${error?.message ?? error}`,
      ])
      return false
    }
  }
  mount()

  let busy = false
  let stopped = false
  let timer

  async function tick() {
    if (busy) return
    busy = true
    try {
      // A real mount failure is retried here (once per tick) until it succeeds; while it is
      // failing we do not call take, so the core's state-missing warning never replaces the one
      // mount-failure warning and no queue is touched without a baseline.
      if (!mounted && !mount()) return
      const queues = refreshQueues()
      const settings = currentSettings()
      const agent = getAgent()
      let response
      try {
        const request = {
          op: 'take',
          sessionId,
          queues: serializeQueues(queues),
          agent: agent !== undefined && agent !== null,
          settings: injectionSettings(settings),
          stateFile: stateFileOf() ?? null,
        }
        if (memoryBaselines !== undefined) request.baselines = memoryBaselines
        response = injectOp(request)
      } catch (error) {
        reportWarnings([
          `[spv] the result injector could not read the outbox: ${error?.message ?? error}`,
        ])
        return
      }
      if (response?.baselines !== null && typeof response?.baselines === 'object') {
        memoryBaselines = response.baselines
      }
      reportWarnings(response?.warnings ?? [])
      if (agent === undefined || agent === null) return

      // Every delivery was already claimed by the core. A stop() from inside a callback ends the
      // tick like the old JS loop did: the messages not yet handed over go back to the outbox rather
      // than being injected after teardown (or left stranded in read/).
      for (const delivery of response?.deliveries ?? []) {
        const name = basename(String(delivery.file ?? delivery.message?.id ?? ''))
        if (stopped) {
          let requeued = false
          try {
            requeued =
              injectOp({
                op: 'requeue',
                file: delivery.file,
                readFile: delivery.readFile,
              })?.requeued === true
          } catch {
            requeued = false
          }
          if (!requeued) {
            reportWarnings([
              `[spv] the result injector could not requeue ${name} after stop; kept the consumed copy`,
            ])
          }
          continue
        }
        try {
          inject(agent, delivery.text, delivery.message, delivery)
        } catch (error) {
          let requeued = false
          try {
            requeued =
              injectOp({
                op: 'requeue',
                file: delivery.file,
                readFile: delivery.readFile,
              })?.requeued === true
          } catch {
            requeued = false
          }
          reportWarnings([
            `[spv] the result injector could not hand over ${name}: ${error?.message ?? error}` +
              (requeued ? '; requeued for the next tick' : '; kept the consumed copy'),
          ])
          continue
        }
        const root = recordRootOf()
        if (root === undefined) continue
        try {
          const result = injectOp({
            op: 'delivered',
            dataRoot: root,
            message: delivery.message,
          })
          reportWarnings(result?.warnings ?? [])
        } catch (error) {
          reportWarnings([
            `[spv] warning: reply record: could not record ${delivery.message?.ticketId}: ${error?.message ?? error}`,
          ])
        }
      }
    } catch (error) {
      reportWarnings([
        `[spv] the result injector could not read the outbox: ${error?.message ?? error}`,
      ])
    } finally {
      busy = false
    }
  }

  // Self-scheduling timer: the interval is read again each round, so a panel change applies
  // without a restart. An explicit non-default `intervalMs` remains the old test seam.
  const explicit = Number(intervalMs)
  const legacyInterval =
    Number.isFinite(explicit) && explicit >= 1 && explicit !== INJECT_INTERVAL_MS
      ? explicit
      : undefined
  const schedule = () => {
    if (stopped) return
    const delay = legacyInterval ?? intervalOf(currentSettings())
    timer = timers.setTimeout(() => {
      void tick().finally(schedule)
    }, delay)
    timer?.unref?.()
  }
  schedule()

  return () => {
    stopped = true
    if (timer !== undefined) timers.clearTimeout(timer)
    try {
      injectOp({ op: 'stop', sessionId, stateFile: stateFileOf() ?? null })
    } catch {
      // Removing the session's baseline memory is best-effort; never block teardown on it.
    }
  }
}
