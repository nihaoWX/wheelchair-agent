/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent preset it defines. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'

interface Row { id?: string; name: string; disabled?: unknown; inject?: unknown; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] }
/** The YAML dialect and patch application DSH's include plugin exposes to bundle patches. */
async function dialect() {
  const cordis = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json'))
  const include = cordis.resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (message: string) => void): Row[] }
  const yaml = await import(createRequire(include).resolve('js-yaml')) as { load(text: string, options: { schema: unknown }): unknown }
  const patches = yaml.load(readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as unknown[]
  return { applyEntryPatches, patches }
}
/** The patch as DSH reads it, applied to an empty profile. */
async function patched(): Promise<Row[]> {
  const { applyEntryPatches, patches } = await dialect()
  const warnings: string[] = []
  const rows = applyEntryPatches([], patches, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  return rows
}
/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config) : []])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) => rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] })
  .find(config => config?.id === id)!

it('defines the worker preset Executor Sessions run under, with a shell that moves long commands to the background', async () => {
  const rows = await patched()
  expect(rows.map(row => row.id)).toEqual(['dsh-superagent', 'dsh-superagent-github', 'dsh-superagent-feishu', 'dsh-superagent-ticket-command',
    'dsh-superagent-worker-preset', 'dsh-superagent-router-preset'])
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([expect.objectContaining({ fetch: false })])
  // The preset's own auto-compaction is off, while the manual compaction command stays mounted.
  expect(named('@deepseek-ai/dsh-compaction-basic')).toEqual([{ auto: false }])
  expect(named('@deepseek-ai/dsh-command-compact').length).toBe(1)
  // Spawned subagents run under standard, whose shell moves a command to the background only after 60 s; forked ones, which would run under
  // this preset, are left out.
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([expect.objectContaining({ provider: 'spawn', agentPreset: 'standard' })])
  // What a worker needs, and none of what asks a person, presents, plans, changes the profile, schedules, sets goals or runs workflows.
  for (const name of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-agent-instructions']) expect(named(name).length).toBeGreaterThan(0)
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names).not.toContain(name)
})

it('defines the router preset the main Session runs under: the worker\'s 5-second shell and job waits, and only the tools it uses', async () => {
  const rows = await patched()
  const router = presetOf(rows, ROUTER_PRESET), worker = presetOf(rows, WORKER_PRESET)
  expect(router.order).toBe(91)
  const plugins = flat(router.plugins)
  const named = (preset: Row[], name: string) => preset.filter(row => row.name === name).map(row => row.config)
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox', '@deepseek-ai/dsh-tool-jobs']) {
    expect(named(plugins, name), name).toEqual(named(flat(worker.plugins), name))
  }
  // The tools its allow list keeps: skill, bash, read, read_image and the job tools; the file tools only read.
  for (const name of ['@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner']) expect(named(plugins, name).length, name).toBeGreaterThan(0)
  expect(named(plugins, '@deepseek-ai/dsh-tool-fs')).toEqual([{ write: false, edit: false }])
  // The main Session's preset turns its own auto-compaction off too, and keeps the manual command.
  expect(named(plugins, '@deepseek-ai/dsh-compaction-basic')).toEqual([{ auto: false }])
  expect(named(plugins, '@deepseek-ai/dsh-command-compact').length).toBe(1)
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
})

it('keeps both presets free of billion-context rows and gate injects, so bili\'s layer leaves them intact', async () => {
  const { applyEntryPatches, patches } = await dialect()
  const warnings: string[] = []
  const rows = applyEntryPatches([], patches, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  // Requirement of a profile without the plugin: no bili package name for the Loader to resolve, and no bili service
  // for a preset to wait on, so the dump carries no bili wording and both presets start.
  expect(JSON.stringify(rows)).not.toMatch(/billion-context|bili-native|bili-compaction-gate|biliBasicCompactionPolicy/)
  // A profile with the plugin applies bili's bundle layer after this one: a Host insert, plus its gate service injected
  // into the four shipped Web presets by their Loader ids (the ids bili's dist hardcodes). This is the layer's shape for
  // the composed patch; its separate load-time gate hook is outside patch composition and is described in docs/007.
  const builtIns = ['preset-standard', 'preset-ptc', 'preset-minimal', 'preset-cordis'].map(id => ({
    id, name: '@deepseek-ai/dsh-agent-preset', config: { id: id.slice('preset-'.length), plugins: [] } }))
  const biliLayer = [
    { insert: [{ id: 'bili-native', name: 'billion-context' }, { id: 'bili-compaction-gate', name: 'billion-context/dsh-compaction-gate' }] },
    ...builtIns.map(row => ({ id: row.id, inject: ['biliBasicCompactionPolicy'] })),
  ]
  const composed = applyEntryPatches([...builtIns, ...rows], biliLayer, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  expect(composed.find(row => row.id === 'bili-native')).toBeDefined()
  for (const row of builtIns) expect(composed.find(candidate => candidate.id === row.id)!.inject).toEqual(['biliBasicCompactionPolicy'])
  // The two dsh-superagent presets stay exactly as this patch wrote them: bili adds no row or inject to an id it does
  // not know, so the patch never makes a preset resolve a bili package or wait on a bili service. Their Sessions get
  // bili's Host tools through Sessions.allowTools.
  for (const id of ['dsh-superagent-worker-preset', 'dsh-superagent-router-preset']) {
    const row = composed.find(candidate => candidate.id === id)!
    expect(row.inject).toBeUndefined()
    expect(JSON.stringify(row)).not.toMatch(/billion-context|bili-native|bili-compaction-gate|biliBasicCompactionPolicy/)
  }
  expect(presetOf(composed, WORKER_PRESET)).toEqual(presetOf(rows, WORKER_PRESET))
  expect(presetOf(composed, ROUTER_PRESET)).toEqual(presetOf(rows, ROUTER_PRESET))
})
