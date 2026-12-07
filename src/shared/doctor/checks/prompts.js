/**
 * `prompts.append.orchestrator` / `prompts.append.worker` — every registered deployment must carry its own
 * role prompt files in dsh-superagent's `append` field, as the operator's sentence in `INSTRUCTIONS/4_agent.md`
 * requires: the orchestrator loads `proj-dev-orchestrator-sys-prompts.md` /
 * `research-task-orchestrator-sys-prompts.md` after the native prompt, and the worker the matching
 * `*-worker-sys-prompts.md`. The quote below is provenance only; it is never looked up in the document.
 *
 * The checks read the live settings through each deployment's own loopback panel API, because that is the
 * only path that sees hand edits made in the panel. A deployment that is not running is a warning, not a
 * failure: the file/record comparison cannot be made, and the operator's next `service start` is the
 * moment to fix it.
 */

import { auditDeploymentPrompts } from '../../../spv/deployment-prompts.js'

function fail(finding) {
  return { status: 'fail', finding }
}

function pass(finding) {
  return { status: 'pass', finding }
}

function warn(finding) {
  return { status: 'warn', finding }
}

/** One role's verdict over the whole registry; unreadable deployments are warnings, drift is a failure. */
function verdict({ installed, rows }, role) {
  if (!installed) return pass('the preset is not installed, so only sources were checked (run install.sh first)')
  if (rows.length === 0) return pass('no deployment is registered yet, so there is no append to compare (run "deployment add" first)')
  const mine = rows.filter(row => row.role === role || row.role === '*')
  const missing = mine.filter(row => row.state === 'missing')
  if (missing.length > 0) {
    return fail(
      `the installed preset is missing a role prompt file (${missing[0].detail?.error ?? missing[0].project}); ` +
        'rerun install.sh --project <project>, then "wheelchair-agent deployment prompts"',
    )
  }
  const drift = mine.filter(row => row.state !== 'current' && row.state !== 'unreadable')
  if (drift.length > 0) {
    const handEdited = drift.some(row => row.state === 'hand-edited')
    const fix = handEdited
      ? 'run "wheelchair-agent deployment prompts" (add --force to overwrite a hand-edited append)'
      : 'run "wheelchair-agent deployment prompts"'
    return fail(`${drift.map(row => `${row.project}: ${role} append is ${row.state}`).join('; ')}; ${fix}`)
  }
  const unreadable = mine.filter(row => row.state === 'unreadable')
  if (unreadable.length > 0) {
    return warn(
      `${unreadable.length} deployment(s) could not answer: ${unreadable[0].project}: ` +
        `${unreadable[0].detail?.error ?? 'unreadable'}; start it and rerun the check`,
    )
  }
  const projects = [...new Set(mine.map(row => row.project))]
  return pass(`${projects.length} deployment(s) append the ${role} role prompt and match the installed file`)
}

/** The data root the doctor already resolved, so a sandbox never reads the machine's real registry. */
function environmentOf(ctx) {
  return ctx.env ?? (ctx.dataRoot ? { ...process.env, WHEELCHAIR_AGENT_HOME: ctx.dataRoot } : process.env)
}

function check(role, quote) {
  return {
    id: `prompts.append.${role}`,
    source: { file: 'INSTRUCTIONS/4_agent.md', quote },
    describe: `each registered deployment appends the installed ${role} role prompt through dsh-superagent append`,
    async run(ctx) {
      const audit = await auditDeploymentPrompts({ env: environmentOf(ctx), presetRoot: ctx.presetRoot })
      return verdict(audit, role)
    },
  }
}

export const CHECKS = [
  check(
    'orchestrator',
    'orchestrator根据不同任务类型由前到后加载：superagent原生定义的系统提示词 + `proj-dev-orchestrator-sys-prompts.md`或`research-task-orchestrator-sys-prompts.md`。',
  ),
  check(
    'worker',
    'worker根据不同任务类型由前到后加载：superagent原生定义的worker系统提示词 + `proj-dev-worker-sys-prompts.md`或`research-task-worker-sys-prompts.md`',
  ),
]
