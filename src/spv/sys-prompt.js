/**
 * Append the operator's system prompt file to the session's system prompt.
 *
 * `INSTRUCTIONS/4_agent.md` defines the final prompt as dsh's native prompt followed by one of the
 * files under `docs/sys_prompts/`. This plugin owns the second half: it reads the file named by
 * `config.promptFile` and registers its text as one ordered `systemPrompt` section. dsh joins
 * sections with a blank line, so the native prompt stays intact and ours follows it — it is never
 * sent as a user message and never replaces a native section (`complete` is not used).
 *
 * Registration happens once, while the plugin is applied. dsh's section registry rejects a second
 * section with the same name in the same scope, so a reconnect or a restart cannot duplicate the
 * text; mounting this file twice is a loud load error instead of a silently doubled prompt.
 *
 * Every failure names the path and the repair, because this plugin runs at session boot: a missing
 * or empty file must not degrade into "the agent simply has no role prompt".
 */
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/** The section name; unique in the preset and the two whole-process profiles. */
export const NAME = 'wheelchair-agent:sys-prompt'

/** The service this plugin registers into. */
export const inject = ['systemPrompt']

/** Where the appended block sits: after every native section, including the deployment suffix. */
export const SECTION_ORDER = 'DEPLOYMENT_PERSONA_SUFFIX'

/** Read and validate one appended prompt file, or throw an error that names the file and the fix. */
export function loadPromptFile(file) {
  const wanted = typeof file === 'string' ? file.trim() : ''
  if (wanted === '') {
    throw new Error(
      'wheelchair-agent:sys-prompt: promptFile is empty; fix: reinstall so the plugin row points at ' +
        '<preset>/sys-prompts/<role>-sys-prompts.md',
    )
  }
  if (!isAbsolute(wanted)) {
    throw new Error(
      `wheelchair-agent:sys-prompt: promptFile ${JSON.stringify(wanted)} is not an absolute path; ` +
        'fix: reinstall so the plugin row points at <preset>/sys-prompts/<role>-sys-prompts.md',
    )
  }
  let info
  try {
    info = statSync(wanted)
  } catch (error) {
    const reason = error?.code === 'ENOENT' ? 'does not exist' : `cannot be read (${error?.message ?? error})`
    throw new Error(`wheelchair-agent:sys-prompt: promptFile ${wanted} ${reason}; fix: rerun install.sh`)
  }
  if (!info.isFile()) {
    throw new Error(`wheelchair-agent:sys-prompt: promptFile ${wanted} is not a regular file; fix: rerun install.sh`)
  }
  const text = readFileSync(wanted, 'utf8')
  if (text.trim() === '') {
    throw new Error(`wheelchair-agent:sys-prompt: promptFile ${wanted} is empty; fix: restore it and rerun install.sh`)
  }
  const heading = text.split('\n').find(line => line.trim() !== '')
  if (heading === undefined || !/^#\s+\S/.test(heading)) {
    throw new Error(
      `wheelchair-agent:sys-prompt: promptFile ${wanted} does not start with a markdown "# " heading; ` +
        'fix: restore the file from docs/sys_prompts/ and rerun install.sh',
    )
  }
  return text
}

/**
 * Register the file's text once. The order keeps the block last, and `interpolate: false` keeps
 * literal `{{...}}` in the operator's prose from being treated as a prompt variable.
 */
export function apply(ctx, config = {}) {
  const text = loadPromptFile(config?.promptFile)
  const orderOf = ctx?.systemPrompt?.getSectionOrder
  const order = typeof orderOf === 'function' ? orderOf.call(ctx.systemPrompt, SECTION_ORDER) : undefined
  ctx.systemPrompt.section({
    name: NAME,
    ...(Number.isFinite(order) ? { order } : {}),
    text,
    interpolate: false,
  })
}
