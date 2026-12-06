/**
 * Append the worker's own prompt file to its session system prompt.
 *
 * `INSTRUCTIONS/4_agent.md:107-108` defines the worker and orchestrator prompts as the superagent native
 * prompt followed by one file from `docs/sys_prompts/`. This plugin owns that second half for the worker:
 * a `dsh-superagent-worker` agent (or a `worker-*` session, the executor's session-id convention) gets
 * `<preset>/sys-prompts/<kind>-worker-sys-prompts.md`.
 *
 * Both roles run inside one deployment process and share one profile, so the file cannot be chosen when
 * the profile is rendered. The project kind (`proj-dev` for `tools/*`, `research-task` for `research/*`)
 * arrives from the launch (`WHEELCHAIR_AGENT_PROJECT_KIND`, set by the service manager from
 * `--project-kind`), and the role arrives from the agent itself.
 *
 * Registration is per agent scope, exactly like `dsh-file-reference-local`: the section is added through
 * `agent.ctx.systemPrompt.section` once the agent exists, and the agent's own scope keeps it away from
 * subagents (they run a different preset and have no ticket). A second mount registers a second section
 * with the same name in the same scope, which dsh rejects synchronously — that throw is the duplicate
 * guarantee, so this plugin does not hide it.
 *
 * The prompt file is read at plugin apply time, before any agent turns, and every failure names the path
 * and the repair: a missing or stale install must not degrade into "the agent simply has no role prompt".
 *
 * The orchestrator half is deliberately NOT wired here yet. `dsh-superagent` registers the master prompt
 * with `complete: true` (`src/app/sessions.ts:556`), and `@deepseek-ai/dsh-system-prompt` then keeps only
 * that complete section, dropping same-scope sections
 * (`lib/index.js:381-403`: "listeners cannot add to or replace that scope's system prompt"). The worker
 * has no complete section, so it is delivered. The orchestrator file will go through dsh-superagent's
 * `prompt.append` config once that contract lands; that is a separate change, and the two orchestrator
 * files shipped by this install are waiting for it (see `ARCHITECTURE/sys-prompts.md`).
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PROJECT_KINDS } from '../shared/project-kind.js'
import { SECTION_ORDER, loadPromptFile } from './sys-prompt.js'

/** The section name; unique inside one agent scope. */
export const NAME = 'wheelchair-agent:agent-sys-prompt'

/** Agents are looked up through the registry; their scopes supply `systemPrompt`. */
export const inject = ['agents']

/** The installed preset root: this file lives in `<preset>/src/spv/`. */
export const PRESET_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The roles carried by the superagent presets. Only `worker` is delivered here (see the header). */
export const ROLES = Object.freeze(['worker', 'orchestrator'])

/** The roles this plugin installs today. */
export const DELIVERED_ROLES = Object.freeze(['worker'])

/**
 * Which session preset means which role.
 *
 * The ids are the public preset ids of the `dsh-superagent` bundle (`src/app/presets.ts`). A worker whose
 * ticket names another executor preset is still recognised by the `worker-<ticket>` session id, which is
 * the executor's own convention (`src/executor/dsh.ts`); the orchestrator is always the router preset.
 */
const ROLE_BY_PRESET = new Map([
  ['dsh-superagent-worker', 'worker'],
  ['dsh-superagent-router', 'orchestrator'],
])

/** The role of one agent, or undefined when it is neither the orchestrator nor a worker. */
export function roleOf(agent) {
  const preset = agent?.session?.header?.agentPreset
  if (ROLE_BY_PRESET.has(preset)) return ROLE_BY_PRESET.get(preset)
  const id = typeof agent?.id === 'string' ? agent.id : ''
  return id.startsWith('worker-') ? 'worker' : undefined
}

/** The project kind of a configured value, or a loud error naming the two accepted kinds. */
export function normaliseProjectKind(value) {
  const kind = typeof value === 'string' ? value.trim() : ''
  if (Object.hasOwn(PROJECT_KINDS, kind)) return kind
  throw new Error(
    `wheelchair-agent:agent-sys-prompt: projectKind ${JSON.stringify(value ?? '')} is not one of ` +
      `${Object.keys(PROJECT_KINDS).join(', ')}; fix: start the deployment through ` +
      `"wheelchair-agent service start", or set WHEELCHAIR_AGENT_PROJECT_KIND to proj-dev (tools/<name>) ` +
      'or research-task (research/<name>)',
  )
}

/** The installed prompt file for one role and project kind. */
export function promptFileFor(projectKind, role, { presetRoot = PRESET_ROOT } = {}) {
  if (!ROLES.includes(role)) throw new Error(`wheelchair-agent:agent-sys-prompt: unknown role ${JSON.stringify(role)}`)
  return join(presetRoot, 'sys-prompts', `${normaliseProjectKind(projectKind)}-${role}-sys-prompts.md`)
}

/**
 * Register the role's section in one agent scope. The returned fiber is the caller's handle for disposal;
 * a rejected duplicate section throws here, which is the intended loud failure.
 */
function install(agent, { projectKind, presetRoot, prompts, setupError }) {
  const role = roleOf(agent)
  // The orchestrator is not wired yet: dsh-superagent's complete section would drop this one, and the
  // upstream `prompt.append` contract is a separate change. Do not install a section that cannot render.
  if (!DELIVERED_ROLES.includes(role)) return undefined
  if (setupError !== null) throw setupError
  const text = prompts[role] ?? loadPromptFile(promptFileFor(projectKind, role, { presetRoot }))
  return agent.ctx.inject(['systemPrompt'], scope => {
    const orderOf = scope?.systemPrompt?.getSectionOrder
    const order = typeof orderOf === 'function' ? orderOf.call(scope.systemPrompt, SECTION_ORDER) : undefined
    scope.systemPrompt.section({
      name: NAME,
      ...(Number.isFinite(order) ? { order } : {}),
      text,
      interpolate: false,
    })
  })
}

/**
 * Mount the plugin: validate the configuration and the worker prompt file once, then install the section
 * into every worker agent that exists now and every worker agent created later.
 */
export function apply(context, config = {}) {
  const presetRoot = config?.presetRoot ?? PRESET_ROOT
  // A missing project kind is not an error while no worker exists: the panel and the `spv` page load the
  // same profile but create neither agent. It becomes an error the moment a worker appears.
  let projectKind = null
  let setupError = null
  try {
    projectKind = normaliseProjectKind(config?.projectKind)
  } catch (error) {
    setupError = error
  }
  const prompts = {}
  if (setupError === null) {
    for (const role of DELIVERED_ROLES) {
      prompts[role] = loadPromptFile(promptFileFor(projectKind, role, { presetRoot }))
    }
  }
  const settings = { projectKind, presetRoot, prompts, setupError }
  const fibers = new Map()

  const installAgent = agent => {
    const existing = fibers.get(agent)
    if (existing !== undefined) return existing
    const fiber = install(agent, settings)
    if (fiber !== undefined) fibers.set(agent, fiber)
    return fiber
  }

  for (const agent of context.agents.list()) installAgent(agent)
  context.on('agent/created', ({ agent }) => {
    installAgent(agent)
  })
  context.on('agent/disposed', ({ agent }) => {
    const fiber = fibers.get(agent)
    if (fiber === undefined) return
    fibers.delete(agent)
    Promise.resolve(fiber.dispose()).catch(error => {
      context.logger?.warn?.(`${NAME}: prompt cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  })
  context.effect(() => async () => {
    const live = [...fibers.values()]
    fibers.clear()
    await Promise.all(live.map(fiber => Promise.resolve(fiber.dispose())))
  }, `${NAME}: per-agent sections`)
}

export { SECTION_ORDER }
