/**
 * `/subspv-watch` — the SUBSPV host's own plugin: bind one long-lived session to one subspv project.
 *
 * `INSTRUCTIONS.md` gives subspv one session per project, woken only by `spv_dispatch_subspv`. The host
 * process (`wheelchair-agent subspv start`) runs the `wca-subspv` profile, which mounts this plugin; the
 * queue consumer that turns a task file into a prompt is batch 3b and calls the `prompt` entry exposed
 * here. This file therefore does three things and nothing else:
 *
 *   1. on apply, `list` this host's sessions and either adopt the one recorded in the ledger
 *      (`<stateDir>/state.json` → `session.id`) when it is still there, or `create` exactly one;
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

import { readState, statePathOf, withStateLock, writeState } from '../shared/subspv/state.js'

/** Plugin name used by the profile's plugin row. */
export const NAME = 'subspv-watch'
/** The session controller is the only service this plugin needs. */
export const inject = ['sessionController']

/**
 * The session id recorded for this project, but only when it still names a session of this workspace.
 *
 * A recorded id that has been deleted (or that belongs to another checkout because the ledger was
 * copied) is dropped, so the caller creates a fresh session instead of prompting into nothing.
 */
export function recordedSession(items, recordedId, project) {
  const wanted = String(recordedId ?? '').trim()
  if (wanted === '') return null
  const found = items.find(item => String(item.sessionId) === wanted)
  if (found === undefined) return null
  const wantedCwd = String(project ?? '').trim()
  if (wantedCwd !== '' && typeof found.cwd === 'string' && found.cwd !== wantedCwd) return null
  return String(found.sessionId)
}

/** The newest existing session of `project` that is not a subagent's, or null. */
export function newestSessionOf(items, project) {
  const wanted = String(project ?? '').trim()
  const candidates = items.filter(
    item =>
      item !== null &&
      typeof item === 'object' &&
      item.origin !== 'subagent' &&
      typeof item.cwd === 'string' &&
      item.cwd === wanted,
  )
  if (candidates.length === 0) return null
  candidates.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
  return String(candidates[0].sessionId)
}

/**
 * Find this project's session: the recorded one when it still exists, else the newest existing one of
 * this workspace, else null. Adoption (rather than always creating) matters because a host restart must
 * come back into the same conversation, not open a second one.
 */
export function resolveSession(items, { project, recordedId }) {
  return recordedSession(items, recordedId, project) ?? newestSessionOf(items, project)
}

/** The `prompt` request shape the session controller documents; one text part, queue mode. */
export function promptRequest({ sessionId, text, requestId = `subspv-${randomUUID()}` }) {
  return {
    requestId,
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text }],
  }
}

/** Every assistant message's plain text in one `follow` batch, newest last. */
export function assistantTexts(frames) {
  const texts = []
  for (const frame of frames ?? []) {
    if (frame === null || typeof frame !== 'object') continue
    if (frame.type !== 'event' || frame.event?.type !== 'assistant/message') continue
    const content = frame.event.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter(part => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('')
      .trim()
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

  const listItems = async () => {
    const value = await controller.list({}, undefined)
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

  const bind = async () => {
    const items = await listItems()
    const found = resolveSession(items, { project, recordedId: readRecorded() })
    if (found !== null) {
      if (found !== readRecorded()) await persist(found)
      return found
    }
    const created = await controller.create({ cwd: project })
    const id = String(created.sessionId)
    await persist(id)
    return id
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
        return id
      },
      error => {
        ready = null
        throw error
      },
    )
    return ready
  }

  const prompt = async text => {
    const id = await resolve()
    await controller.prompt(promptRequest({ sessionId: id, text }), undefined)
    return id
  }

  /** Collect the assistant text of one turn: prompt, then read `follow` until the turn ends or times out. */
  const ask = async (text, { timeoutMs = 120_000 } = {}) => {
    const id = await prompt(text)
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), timeoutMs)
    timer.unref?.()
    const frames = []
    try {
      for await (const frame of controller.follow(
        { address: { kind: 'session', sessionId: id }, assistantStream: true },
        abort.signal,
      )) {
        frames.push(frame)
        // A durable assistant message for this turn closes the wait; `follow` never ends by itself.
        if (frame?.type === 'event' && frame.event?.type === 'assistant/message') break
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      clearTimeout(timer)
      abort.abort()
    }
    return { sessionId: id, texts: assistantTexts(frames), frames }
  }

  return {
    resolve,
    prompt,
    ask,
    get sessionId() {
      return sessionId
    },
    get pending() {
      return ready !== null && sessionId === null
    },
  }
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
  // The ledger is batch 2's `<stateDir>/subspv/state.json`: the host passes that directory (its
  // `paths.subspvRoot`). The last-resort fallback keeps a hand-started profile usable by putting the
  // same file beside the project, never inside it.
  const root = stateDir === '' ? join(dirname(project), 'subspv') : stateDir
  const stateFile = statePathOf(root)
  const bindings = createBindings({ controller: ctx.sessionController, project, stateFile, logger: ctx.logger })
  // Start resolving at mount time, not at the first prompt: a host that cannot create its session must
  // say so in its log while it boots, not on the first task 3b delivers.
  ctx.effect(() => {
    bindings.resolve().catch(error => {
      try {
        ctx.logger?.warn?.(`[subspv-watch] could not bind the session for ${project}: ${error?.message ?? error}`)
      } catch {
        // logging is best-effort
      }
    })
  }, 'subspv-watch session')
  // The in-process prompt entry batch 3b calls. It is deliberately not a tool: the model must not be able
  // to talk to a subspv session, and the queue consumer already runs in this process.
  ctx.provide('subspvWatch', {
    project,
    prompt: text => bindings.prompt(String(text)),
    ask: (text, options) => bindings.ask(String(text), options),
    sessionId: () => bindings.sessionId,
  })
  return bindings
}

export { readState, writeState }
