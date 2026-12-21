/**
 * `/subspv-watch` — the SUBSPV host's own plugin: bind one long-lived session to one subspv project.
 *
 * `INSTRUCTIONS.md` gives subspv one session per project, woken only by `dispatch_subspv`. The host
 * process (`wheelchair-agent subspv start`) runs the `wca-subspv` profile, which mounts this plugin; the
 * queue consumer that turns a task file into a prompt is batch 3b and calls the `prompt` entry exposed
 * here. This file therefore does three things and nothing else:
 *
 *   1. on apply, `list` this host's sessions and adopt the one recorded in the ledger
 *      (`<stateDir>/state.json` → `session.id`) ONLY when that id is still listed for this checkout;
 *      otherwise `create` exactly one (never pick "the newest session of this cwd" — that guess once
 *      adopted the deployment's own session and crashed into its write lease);
 *   2. expose `prompt(text)` — hand a piece of text to that session as a user prompt;
 *   3. stay out of the message format: `question`/`report` persistence already has pure functions in
 *      `src/shared/subspv/messages.js` and is wired in 3b.
 *
 * The pure half (`resolveSession`, `promptRequest`, `assistantTexts`) takes the session controller as an
 * argument, so the tests inject a fake and this module never boots dsh.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { PROJECT_PATTERN, projectPathOf } from '../shared/deployments.js'
import { readState, statePathOf, withStateLock, writeState } from '../shared/subspv/state.js'

/** Plugin name used by the profile's plugin row. */
export const NAME = 'subspv-watch'
/** The session controller is the only service this plugin needs. */
export const inject = ['sessionController']

/**
 * The session id recorded for this project, but only when it still names a session of this workspace.
 *
 * A recorded id that has been deleted (or that belongs to another checkout because the ledger was
 * copied) is dropped, so the caller creates a fresh session instead of prompting into nothing. A
 * session listed without a matching `cwd` is never adopted: several dsh processes share one checkout
 * (the deployment's own session lives in the same cwd), and guessing by cwd hits another process's
 * write lease.
 */
export function recordedSession(items, recordedId, project) {
  const wanted = String(recordedId ?? '').trim()
  const wantedCwd = String(project ?? '').trim()
  if (wanted === '' || wantedCwd === '') return null
  const found = items.find(item => item !== null && typeof item === 'object' && String(item.sessionId) === wanted)
  if (found === undefined) return null
  if (typeof found.cwd !== 'string' || found.cwd !== wantedCwd) return null
  return String(found.sessionId)
}

/**
 * Find this project's session: the recorded one when it still exists for this checkout, else null.
 * Adoption (rather than always creating) matters because a host restart must come back into the same
 * conversation, not open a second one — but ONLY the recorded id may be adopted. Never pick a session
 * by cwd: the deployment process runs in the same checkout and holds a write lease on its own session.
 */
export function resolveSession(items, { project, recordedId }) {
  return recordedSession(items, recordedId, project)
}

/**
 * Whether `error` is dsh's "another process owns this session's write handle" conflict.
 *
 * The persistence layer throws `SessionAlreadyOwnedError` ("session \"<id>\" is already owned by an
 * active write handle"); the session controller wraps it into `RemoteError` with code
 * `session/writer-held` and the same message. Such a session is unusable by this host, but it must
 * not fail the whole dispatch: the caller takes a fresh session instead.
 */
export function isWriterHeld(error) {
  if (error === null || error === undefined) return false
  const name = typeof error?.name === 'string' ? error.name : ''
  const code = typeof error?.code === 'string' ? error.code : ''
  if (name === 'SessionAlreadyOwnedError' || code === 'session/writer-held') return true
  const message = typeof error?.message === 'string' ? error.message : String(error)
  return /already owned by an active write handle/i.test(message)
}

/**
 * The `prompt` request shape the session controller documents; one text part, queue mode.
 *
 * dsh's `SessionController.prompt(request, signal)` accepts no `source`: it stamps the queued
 * prompt with `{kind: 'user', rpcId: request.requestId}` itself. The internal `commands.prompt`
 * overload takes a source but is not part of the controller API, so a subspv prompt stays a user
 * prompt and cannot carry the wca `kind`/`form`/`channel`; see `ARCHITECTURE/local-source.md`.
 */
export function promptRequest({ sessionId, text, requestId = `subspv-${randomUUID()}` }) {
  return {
    requestId,
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text }],
  }
}

/** Every assistant message's plain text in one `follow` batch, newest last. */
function assistantTextOf(frame) {
  if (frame === null || typeof frame !== 'object') return ''
  if (frame.type !== 'event' || frame.event?.type !== 'assistant/message') return ''
  const content = frame.event.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('')
    .trim()
}

export function assistantTexts(frames) {
  const texts = []
  for (const frame of frames ?? []) {
    const text = assistantTextOf(frame)
    if (text !== '') texts.push(text)
  }
  return texts
}

/** The ledger text: the whole `state.json`, with only `session` added for an existing file. */
function withSession(ledgerText, session) {
  let value
  if (ledgerText !== null && ledgerText !== '') {
    try {
      value = JSON.parse(ledgerText)
    } catch {
      value = null
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) value = {}
  value.session = session
  return `${JSON.stringify(value, null, 2)}\n`
}

/**
 * The host's runtime state: which session this process bound, and whether `apply` already resolved it.
 *
 * `apply` is synchronous by dsh's contract, while `list`/`create` are async: the plugin starts the
 * resolution immediately and `prompt` awaits it. One promise, one creation — a second concurrent
 * `prompt` during startup waits on the same promise instead of creating a second session.
 */
function createBindings({ controller, project, stateFile, logger }) {
  let ready = null
  let sessionId = null
  // Set when a writer-held session must not be adopted again: the next `bind()` creates a fresh one.
  let forceFresh = false
  // The dispatch task this session is currently working on. Set while `ask()` runs a turn so the
  // `dispatch_worker` tool can stamp the worker's `parent_id` without the model supplying it.
  let activeTaskId = null

  const listItems = async () => {
    // `list`/`prompt` are Remote methods: their last argument is a required `AbortSignal`, not an
    // optional one. Passing `undefined` fails inside the controller with
    // "Cannot read properties of undefined (reading 'throwIfAborted')" — which is exactly what the first
    // real end-to-end run reported, so every call below owns a signal with a session-lifetime abort.
    const value = await controller.list({}, controller.signal ?? new AbortController().signal)
    return Array.isArray(value?.items) ? value.items : []
  }

  const readRecorded = () => {
    try {
      if (!existsSync(stateFile)) return null
      const value = JSON.parse(readFileSync(stateFile, 'utf8'))
      return typeof value?.session?.id === 'string' ? value.session.id : null
    } catch {
      return null
    }
  }

  const bindOnce = async ({ fresh }) => {
    const items = await listItems()
    const recorded = fresh ? null : readRecorded()
    const found = resolveSession(items, { project, recordedId: recorded })
    if (found !== null) {
      if (found !== recorded) await persist(found)
      return found
    }
    const created = await controller.create({ cwd: project })
    const id = String(created.sessionId)
    await persist(id)
    return id
  }

  const bind = async () => {
    try {
      return await bindOnce({ fresh: forceFresh })
    } catch (error) {
      // A recorded session that another process holds with a write handle (the deployment runs in the
      // same checkout) must not fail the dispatch: re-list once and take a brand-new session instead.
      if (!isWriterHeld(error) || forceFresh) throw error
      forceFresh = true
      return await bindOnce({ fresh: true })
    }
  }

  const persist = async id => {
    await withStateLock(stateFile, async () => {
      let text = null
      try {
        text = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null
      } catch {
        text = null
      }
      // Read-modify-write the raw text: the slot ledger has its own writer and must keep its fields.
      const next = withSession(text, { id, createdAt: new Date().toISOString() })
      const { writeFileSync, renameSync } = await import('node:fs')
      writeFileSync(`${stateFile}.session`, next, { encoding: 'utf8', mode: 0o644 })
      renameSync(`${stateFile}.session`, stateFile)
    })
  }

  const resolve = () => {
    if (ready !== null) return ready
    ready = bind().then(
      id => {
        sessionId = id
        forceFresh = false
        return id
      },
      error => {
        ready = null
        throw error
      },
    )
    return ready
  }

  const dropBoundSession = () => {
    ready = null
    sessionId = null
    forceFresh = true
  }

  const prompt = async (text, signal) => {
    const send = id =>
      // A prompt that fails must not leave the caller thinking the turn started: the signal is required by
      // the controller and is also the only way the host can cancel a probe.
      controller.prompt(promptRequest({ sessionId: id, text }), signal ?? new AbortController().signal).then(() => id)
    const id = await resolve()
    try {
      return await send(id)
    } catch (error) {
      if (!isWriterHeld(error)) throw error
      // The bound session is owned by another process's write handle: forget it and retry ONCE on a
      // freshly created session (never the recorded id again). Still held -> throw to the consumer.
      dropBoundSession()
      const fresh = await resolve()
      return await send(fresh)
    }
  }

  /** Collect the assistant text of one turn: prompt, then read `follow` until the turn ends or times out. */
  const ask = async (text, { timeoutMs = 120_000, taskId } = {}) => {
    const previousTaskId = activeTaskId
    if (taskId !== undefined && taskId !== null && String(taskId).trim() !== '') {
      activeTaskId = String(taskId).trim()
    }
    try {
      // One controller for the whole turn: both the submission and the follow stream must be cancellable
      // together, otherwise a timed-out ask still leaves a prompt queued in the session.
      const abort = new AbortController()
      const id = await prompt(text, abort.signal)
      const timer = setTimeout(() => abort.abort(), timeoutMs)
      timer.unref?.()
      const frames = []
      // `follow` starts with a snapshot that REPLAYS history, so a naive "break on any assistant message"
      // ends on the previous turn and reports an empty answer. Only a turn that started after this prompt
      // counts: the snapshot is skipped entirely, and the wait ends on `turn/end`.
      let lastText = ''
      let timedOut = false
      try {
        for await (const frame of controller.follow(
          { address: { kind: 'session', sessionId: id }, assistantStream: true },
          abort.signal,
        )) {
          if (frame?.type === 'snapshot') continue
          if (frame?.type !== 'event') continue
          frames.push(frame)
          // Keep the newest assistant text even when the turn never reaches `turn/end` (timeout): the
          // host uses it as the synthetic report's last words instead of reading the session log.
          if (frame.event?.type === 'assistant/message') {
            const text = assistantTextOf(frame)
            if (text !== '') lastText = text
          }
          if (frame.event?.type === 'turn/end') break
        }
      } catch (error) {
        if (!abort.signal.aborted) throw error
        timedOut = true
      } finally {
        clearTimeout(timer)
        abort.abort()
      }
      return { sessionId: id, texts: assistantTexts(frames), frames, ok: !timedOut, timedOut, lastText }
    } finally {
      activeTaskId = previousTaskId
    }
  }

  return {
    resolve,
    prompt,
    ask,
    currentTaskId: () => activeTaskId ?? '',
    get sessionId() {
      return sessionId
    },
    get pending() {
      return ready !== null && sessionId === null
    },
  }
}

/**
 * The absolute checkout a subspv project name points at.
 *
 * A name (`tools/alpha`) resolves through the deployment registry, which is what `dispatch_subspv`
 * writes into the task. An absolute path is used as-is, so a hand-started host can point at a checkout the
 * registry does not know (tests, a temporary clone). A relative path is a mistake worth reporting.
 */
export function projectCheckout(project, { env = process.env } = {}) {
  const wanted = String(project ?? '').trim()
  if (wanted === '') throw new Error('a subspv host needs a project')
  if (wanted.startsWith('/')) return wanted
  if (!PROJECT_PATTERN.test(wanted)) {
    throw new Error(
      `subspv project ${JSON.stringify(wanted)} is neither an absolute checkout nor a "tools/<name>" / ` +
        '"research/<name>" project name; the host cannot bind a session to it',
    )
  }
  return projectPathOf(wanted, { env })
}

/**
 * Mount the plugin. The config comes from the profile row, which the per-project overlay fills from
 * `WHEELCHAIR_SUBSPV_PROJECT` / `WHEELCHAIR_SUBSPV_STATE_DIR`; nothing here guesses a path.
 */
export function apply(ctx, config = {}) {
  const project = String(config.project ?? process.env.WHEELCHAIR_SUBSPV_PROJECT ?? '').trim()
  const stateDir = String(config.stateDir ?? process.env.WHEELCHAIR_SUBSPV_STATE_DIR ?? '').trim()
  if (project === '') {
    // A host started without a project cannot bind a session; fail loudly instead of serving nothing.
    throw new Error(
      'subspv-watch needs a project: set WHEELCHAIR_SUBSPV_PROJECT (the subspv project checkout) or the ' +
        '`project` config in the wca-subspv overlay',
    )
  }
  // `WHEELCHAIR_SUBSPV_PROJECT` carries the project NAME (`tools/alpha`) because that is the identity the
  // queue, the overlay and `dispatch_subspv` all use. The session controller needs an absolute checkout
  // path instead (`create({cwd})` refuses a name), so resolve the registered deployment's checkout here.
  const checkout = projectCheckout(project)
  // The ledger is `<stateDir>/subspv/state.json`: the host passes the deployment's SPV stateDir (the
  // same value the overlay's consumer/tools join `subspv` onto, and dispatch writes the queue from).
  // The last-resort fallback keeps a hand-started profile usable by putting the same file beside the
  // project, never inside it.
  const root = stateDir === '' ? join(dirname(checkout), 'subspv') : join(stateDir, 'subspv')
  const stateFile = statePathOf(root)
  const bindings = createBindings({ controller: ctx.sessionController, project: checkout, stateFile, logger: ctx.logger })
  // Warm the session up at mount time, but WITHOUT an effect: `ctx.effect` on the plugin's own fiber while
  // it is still loading fails with "cannot create effect on inactive context". Resolution is idempotent and
  // cached in `ready`, so a failed warm-up simply retries on the first real prompt.
  void Promise.resolve()
    .then(() => bindings.resolve())
    .catch(error => {
      try {
        ctx.logger?.warn?.(`[subspv-watch] could not bind the session for ${project}: ${error?.message ?? error}`)
      } catch {
        // logging is best-effort
      }
    })
  // The in-process prompt entry batch 3b calls. It is deliberately not a tool: the model must not be able
  // to talk to a subspv session, and the queue consumer already runs in this process.
  ctx.provide('subspvWatch', {
    project,
    checkout,
    prompt: text => bindings.prompt(String(text)),
    ask: (text, options) => bindings.ask(String(text), options),
    currentTaskId: () => bindings.currentTaskId(),
    sessionId: () => bindings.sessionId,
  })
  return bindings
}

export { readState, writeState }
