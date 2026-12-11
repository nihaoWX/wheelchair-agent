/**
 * Checks for `INSTRUCTIONS/4_agent.md`: the four roles' tool sets, the prohibitions, and where merge
 * authority lives (spv/subspv, manually; auto-merge is retired).
 *
 * The doc and the code are compared by NAME, never by count. A documented tool with a different name is a
 * finding, and the finding names both sides.
 */

import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'

function read(ctx, relative) {
  const value = ctx.read(relative)
  return typeof value === 'string' ? value : ''
}

function withoutComments(source) {
  return source
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')
}

function fail(finding) {
  return { status: 'fail', finding }
}

function pass(finding) {
  return { status: 'pass', finding }
}

function warn(finding) {
  return { status: 'warn', finding }
}

/**
 * The user edits `INSTRUCTIONS/4_agent.md` by hand and may land that edit separately from this
 * branch. Until it does, accept the names the document used before the rename as aliases of the
 * current ones; the registered side is never aliased, so code that keeps an old name still fails.
 */
const LEGACY_TOOL_NAMES = new Map([
  ['spv_dispatch', ['dispatch_worker']],
  ['spv_subspv_message', ['message_subspv']],
  ['spv_dispatch_subspv', ['dispatch_subspv']],
  ['spv_status', ['queue_wca_status']],
  ['wca_box', ['wca_box_list', 'wca_box_add', 'wca_box_resolve']],
  ['subspv_dispatch', ['dispatch_worker']],
  ['subspv_status', ['runtime_status']],
  ['subspv_spv_message', ['message_spv']],
  ['subspv_message_spv', ['message_spv']],
])

/** Markdown bullet tool names in `section`, with `wca-box` normalised to `wca_box`. */
function documentedTools(section) {
  const names = []
  for (const match of section.matchAll(/^- `([a-z][a-z0-9_-]*)`/gm)) {
    const name = match[1].replaceAll('-', '_')
    names.push(...(LEGACY_TOOL_NAMES.get(name) ?? [name]))
  }
  return names
}

/** Tool names registered in a JS module: a `name:` field immediately followed by the tool `description:`. */
function registeredTools(source) {
  const names = []
  for (const match of source.matchAll(/name: '([a-z][a-z0-9_]*)',\n\s+description:/g)) names.push(match[1])
  return names
}

/**
 * Modules in the checkout snapshot that register a tool but are absent from `listed`, under `roots`. The scan
 * lists are authoritative: a tool moved to a new module must be named there, and this turns a forgotten entry
 * into a finding instead of a false "documented but not registered" (or a silent pass).
 */
function unlistedToolModules(ctx, listed, roots) {
  const known = new Set(listed)
  const found = []
  for (const relative of Object.keys(ctx.files ?? {}).sort()) {
    if (known.has(relative) || !roots.some(root => relative.startsWith(root))) continue
    const names = registeredTools(read(ctx, relative))
    if (names.length) found.push(`${relative} (${names.join(', ')})`)
  }
  return found
}

/** The text between `start` and the first of `ends` (or the end of the document). */
function sectionOf(markdown, start, ends) {
  const from = markdown.indexOf(start)
  if (from < 0) return ''
  let to = markdown.length
  for (const end of ends) {
    const hit = markdown.indexOf(end, from + start.length)
    if (hit >= 0 && hit < to) to = hit
  }
  return markdown.slice(from + start.length, to)
}

/**
 * The heading a tool list starts at, for the role `label`: any heading whose last word is `工具：` (`工具:`), with
 * or without the Markdown decoration, the `新增的` designator or the role label in front of it. The operator edits
 * this document by hand, so the anchor is the shape of the heading, never its exact wording: a renamed heading
 * must still yield the list, and a heading that is gone entirely returns '' for the caller to report.
 *
 * `label` is a regular expression matched anywhere before `工具`, used only to prefer one heading over another
 * when a document has several tool lists. `ends` close the section, matched as regular expressions.
 */
function toolSection(markdown, label, ends) {
  const lines = markdown.split('\n')
  let anchor = -1
  let offset = 0
  const loose = new RegExp('工具\\s*[:：]\\s*$')
  const preferred = new RegExp(`(?:${label}).*工具\\s*[:：]\\s*$`)
  for (const line of lines) {
    const text = line.replace(/^\s*#{1,6}\s*/, '').trim()
    if (loose.test(text) && !/^去掉的/.test(text)) {
      if (preferred.test(text)) {
        anchor = offset + line.length
        break
      }
      if (anchor < 0) anchor = offset + line.length
    }
    offset += line.length + 1
  }
  if (anchor < 0) return ''
  const from = anchor
  let to = markdown.length
  for (const end of ends) {
    const hit = new RegExp(end, 'm').exec(markdown.slice(from))
    if (hit !== null && from + hit.index < to) to = from + hit.index
  }
  return markdown.slice(from, to)
}

/**
 * The modules that declare the spv and subspv tools, in reading order: the tool tables, the dispatch/ticket
 * helpers both roles share, the spv-only status report, and the shared mailbox tools. These lists are the one
 * place that names where tools live: the checks scan them, and a tool moved to an unlisted module is reported
 * as a scan-list gap (naming the module and the tools it registers), never as a false "documented but not
 * registered".
 */
export const SPV_TOOL_FILES = [
  'src/spv/tools.js',
  'src/spv/dispatch.js',
  'src/spv/queue-status.js',
  'src/spv/ticket-command.js',
  'src/shared/box-tools.js',
]
export const SUBSPV_TOOL_FILES = [
  'src/subspv/tools.js',
  'src/spv/subspv-tools.js',
  'src/spv/dispatch.js',
  'src/spv/ticket-command.js',
  'src/shared/box-tools.js',
]

/**
 * The upstream standard preset the subspv profile copies (`<dsh>/node_modules/@deepseek-ai/dsh-web-app/
 * presets/standard.patch.yml`), as `{ source, path, problems }`. `source: ''` means it could not be found, and
 * `problems` says which places were tried — the check reports that instead of silently passing.
 *
 * `DSH_PRESET_ROOT` (a directory that holds `presets/standard.patch.yml`) overrides the search, which is how a
 * test pins a fixture; otherwise the file is resolved from `@deepseek-ai/dsh`'s own `node_modules` under the
 * npm global prefixes (`npm root -g`, `npm prefix -g`, then the profile's own `node_modules`). A dsh install
 * whose dsh-web-app is missing is a real finding, not a skipped check.
 */
export function findInstalledPreset({ env = process.env } = {}) {
  const problems = []
  for (const dir of presetRoots(env)) {
    const preset = join(dir, 'presets', 'standard.patch.yml')
    try {
      const source = readFileSync(preset, 'utf8')
      if (source.trim() !== '') return { source, path: preset, problems }
      problems.push(`${preset} is empty`)
    } catch (error) {
      problems.push(`${preset} is unreadable (${error?.code ?? error?.name ?? 'error'})`)
    }
  }
  return { source: '', path: '', problems }
}

/** Candidate directories that hold `presets/standard.patch.yml`, the override first. */
function presetRoots(env) {
  const override = env.DSH_PRESET_ROOT
  if (typeof override === 'string' && override !== '') return [override]
  const roots = []
  for (const prefix of npmGlobalPrefixes(env)) {
    roots.push(join(prefix, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-web-app'))
    roots.push(join(prefix, 'node_modules', '@deepseek-ai', 'dsh-web-app'))
  }
  for (const profile of ['wca', 'wca-spv-web', 'wca-subspv']) {
    roots.push(join(env.HOME ?? '', '.dsh', 'profiles', profile, 'node_modules', '@deepseek-ai', 'dsh-web-app'))
  }
  return roots
}

/** npm's global prefix, asked of npm itself when npm is available, so no machine's path is written down here. */
function npmGlobalPrefixes(env) {
  const prefixes = []
  for (const args of [['root', '-g'], ['prefix', '-g']]) {
    try {
      const result = spawnSync('npm', args, { encoding: 'utf8', timeout: 5000, env })
      const value = (result.stdout ?? '').trim()
      // `npm root -g` already ends at `node_modules`; `npm prefix -g` is one level above it.
      if (value !== '') prefixes.push(args[0] === 'root' ? dirname(value) : value)
    } catch {
      // npm is not on PATH here; the profile-relative candidates above still apply.
    }
  }
  return prefixes
}

/**
 * One `- id: <id>` row of a YAML entry list: the row line plus everything indented under it, stopping at the
 * next sibling row. The doctor reads the profile template as text, so this is the smallest unit it can pin.
 */
function entryRow(text, id) {
  const lines = text.split('\n')
  const index = lines.findIndex(line => new RegExp(`^(\\s*)- id: ${id}$`).test(line))
  if (index < 0) return null
  const indent = lines[index].length - lines[index].trimStart().length
  const row = [lines[index]]
  for (let i = index + 1; i < lines.length; i += 1) {
    const sibling = lines[i].match(/^(\s*)- /)
    if (sibling && sibling[1].length <= indent) break
    row.push(lines[i])
  }
  return { indent, text: row.join('\n') }
}

/** Whether a row carries its own `disabled: true` (the key sits exactly one level under the row's `- id:`). */
function rowDisabled(row) {
  return row !== null && new RegExp(`^ {${row.indent + 2}}disabled:\\s*true\\s*$`, 'm').test(row.text)
}

/**
 * Every `- id: <id>` row of a YAML entry list, in document order, with its resolved nesting depth and its
 * `name:`. Depth is resolved from the row indents alone, so the same table compares equal whether it sits under
 * an upstream `- insert:` wrapper or is restated at the top level of a profile patch.
 */
function rowFrames(text) {
  const lines = text.split('\n')
  const frames = []
  const open = []
  lines.forEach((line, index) => {
    const row = line.match(/^(\s*)- id:\s*(\S+)\s*$/)
    if (!row) return
    const indent = row[1].length
    while (open.length > 0 && open[open.length - 1] >= indent) open.pop()
    open.push(indent)
    frames.push({ depth: open.length, indent, id: row[2], name: rowName(lines, index, indent) })
  })
  return frames
}

/** The `name:` of the row whose `- id:` line is `index`, or null when the row's first level declares none. */
function rowName(lines, index, indent) {
  for (let line = index + 1; line < lines.length; line += 1) {
    const sibling = lines[line].match(/^(\s*)- id:/)
    if (sibling && sibling[1].length <= indent) return null
    const name = lines[line].match(new RegExp(`^ {${indent + 2}}name:\\s*(.+?)\\s*$`))
    if (name) return name[1].replaceAll(/["']/g, '').trim()
  }
  return null
}

function uniqueSorted(names) {
  return [...new Set(names)].sort()
}

function difference(left, right) {
  const rightSet = new Set(right)
  return left.filter(name => !rightSet.has(name))
}

/**
 * The operator's tool surface for each role, as written in `INSTRUCTIONS/4_agent.md`. Keeping the set here
 * makes the check independent of the document: the operator's sentence is cited in `source`, never matched.
 */
const SPV_TOOLS = [
  'dispatch_subspv',
  'dispatch_worker',
  'message_subspv',
  'message_worker',
  'queue_wca_status',
  'stop_ticket',
  'wca_box_add',
  'wca_box_list',
  'wca_box_resolve',
]
const SUBSPV_TOOLS = [
  'dispatch_worker',
  'message_spv',
  'message_worker',
  'runtime_status',
  'stop_ticket',
  'wca_box_add',
  'wca_box_list',
  'wca_box_resolve',
]
/**
 * The four dsh-native tool groups subspv removes (INSTRUCTIONS/4_agent.md 「去掉的工具」). `planning` is a
 * Cordis group, so the row that registers `exit_plan_mode` is its nested `plan-mode` child rather than the
 * group itself.
 */
const SUBSPV_REMOVED_TOOL_GROUPS = [
  { id: 'tool-schedule' },
  { id: 'tool-goal' },
  { id: 'tool-ask-user' },
  { id: 'planning', child: 'plan-mode' },
]

export const CHECKS = [
  {
    id: 'spv.tool-set',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: '`dispatch_worker`: spv直接派遣worker，派遣信息发送给orchestrator，orchestrator真正派遣worker。可以选择preset，preset指的是dsh的preset，内置有普通模式，创造模式等。',
    },
    describe: 'the tools INSTRUCTIONS lists for spv match the tools the spv tool modules register',
    run(ctx) {
      const doc = read(ctx, 'INSTRUCTIONS/4_agent.md')
      if (doc === '') return fail('INSTRUCTIONS/4_agent.md is unreadable')
      const unreadable = SPV_TOOL_FILES.filter(relative => read(ctx, relative) === '')
      if (unreadable.length) {
        return fail(
          `the spv tool modules are unreadable: ${unreadable.join(', ')}; the tool set cannot be audited, ` +
            'so this is a finding rather than a silent pass',
        )
      }
      const unlisted = unlistedToolModules(ctx, SPV_TOOL_FILES, ['src/spv/', 'src/shared/'])
      if (unlisted.length) {
        return fail(
          `modules that register spv tools are missing from SPV_TOOL_FILES: ${unlisted.join('; ')}; ` +
            'add them so the tool set is audited',
        )
      }
      const tools = SPV_TOOL_FILES.map(relative => read(ctx, relative)).join('\n')
      const documented = uniqueSorted(documentedTools(sectionOf(doc, '### spv工具', ['### `dispatch_worker`', '### `spv_dispatch`'])))
      const registered = uniqueSorted(registeredTools(tools))
      if (documented.length === 0) return fail('the spv工具 section no longer lists any tool')
      const docDrift = difference(documented, SPV_TOOLS).concat(difference(SPV_TOOLS, documented))
      if (docDrift.length) {
        return fail(
          `the spv工具 section no longer lists the operator's ${SPV_TOOLS.length} tools; drifted: ${uniqueSorted(docDrift).join(', ')}`,
        )
      }
      const missing = difference(SPV_TOOLS, registered)
      const extra = difference(registered, SPV_TOOLS)
      if (missing.length || extra.length) {
        const parts = [`INSTRUCTIONS lists ${SPV_TOOLS.length} spv tools (${SPV_TOOLS.join(', ')})`]
        parts.push(`code registers ${registered.length} (${registered.join(', ')})`)
        if (extra.length) parts.push(`not in INSTRUCTIONS: ${extra.join(', ')}`)
        if (missing.length) parts.push(`documented but not registered: ${missing.join(', ')}`)
        return fail(parts.join('; '))
      }
      return pass(`the ${SPV_TOOLS.length} documented spv tools are exactly the registered ones`)
    },
  },
  {
    id: 'spv.sys-prompt',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: 'spv由前到后加载：dsh原生系统提示词 + `spv-sys-prompts.md`',
    },
    describe: 'spv and subspv append exactly one installed prompt file, chosen by role, through the systemPrompt API',
    run(ctx) {
      const preset = withoutComments(read(ctx, 'preset/agent.cordis.yml'))
      const spvRows = preset.match(/^\s*- id: spv-sys-prompt\s*$/gm) || []
      if (spvRows.length !== 1) {
        return fail(`the spv preset mounts the appended prompt ${spvRows.length} times, expected exactly one`)
      }
      const spvRow = preset.slice(preset.indexOf('spv-sys-prompt'))
      if (!spvRow.includes("name: '@SPV_SYS_PROMPT_PLUGIN@'")) {
        return fail('the spv prompt row does not load the installed sys-prompt plugin')
      }
      if (!spvRow.includes('promptFile: !!js process.env.WHEELCHAIR_SPV_SYS_PROMPT')) {
        return fail('the spv prompt row does not read WHEELCHAIR_SPV_SYS_PROMPT')
      }
      const plugin = read(ctx, 'src/spv/sys-prompt.js')
      if (plugin === '') return fail('src/spv/sys-prompt.js is missing')
      if ((plugin.match(/\.section\s*\(/g) || []).length !== 1) {
        return fail('the sys-prompt plugin must register exactly one systemPrompt section')
      }
      if (!plugin.includes('interpolate: false')) {
        return fail('the sys-prompt plugin does not keep the file text literal (interpolate: false)')
      }
      for (const file of ['spv-sys-prompts.md', 'proj-dev-subspv-sys-prompts.md', 'research-task-subspv-sys-prompts.md']) {
        if (!ctx.exists(join(ctx.root, 'docs', 'sys_prompts', file))) {
          return fail(`docs/sys_prompts/${file} is missing`)
        }
      }
      const web = withoutComments(read(ctx, 'preset/profiles/wca-spv-web.patch.yml'))
      if ((web.match(/^\s*- id: spv-sys-prompt\s*$/gm) || []).length !== 1) {
        return fail('the browser SPV profile does not mount the appended prompt exactly once')
      }
      // A subspv prompt is per project, but the plugin row is shared: a non-insert overlay row can only
      // override an existing id, so the row must be in the profile template while the overlay/CLI supplies
      // the project-specific file through WHEELCHAIR_SUBSPV_SYS_PROMPT.
      const subspvProfile = withoutComments(read(ctx, 'preset/profiles/wca-subspv.patch.yml'))
      if ((subspvProfile.match(/- id: subspv-sys-prompt/g) || []).length !== 1) {
        return fail('the subspv profile does not mount the appended prompt exactly once')
      }
      if (!subspvProfile.includes('name: "wheelchair-agent/sys-prompt"')) {
        return fail('the subspv prompt row does not load wheelchair-agent/sys-prompt')
      }
      if (!subspvProfile.includes('process.env.WHEELCHAIR_SUBSPV_SYS_PROMPT')) {
        return fail('the subspv prompt row does not read WHEELCHAIR_SUBSPV_SYS_PROMPT')
      }
      const subspvHost = read(ctx, 'src/spv/subspv-host.js')
      if (!/prompt:\s*'WHEELCHAIR_SUBSPV_SYS_PROMPT'/.test(subspvHost)) {
        return fail('SUBSPV_ENV does not export WHEELCHAIR_SUBSPV_SYS_PROMPT')
      }
      // The tmux-based service manager only forwards names it re-exports, and `service start --all`
      // builds its own environment. Grep those call sites: a row can be perfect while the path never
      // reaches the dsh process, which is exactly the silent native-prompt-only failure we must catch.
      const manager = read(ctx, 'commands/superagent-service.py')
      for (const name of ['WHEELCHAIR_SPV_SYS_PROMPT', 'WHEELCHAIR_SUBSPV_SYS_PROMPT']) {
        if (!manager.includes(`'${name}'`)) {
          return fail(`the service manager does not forward ${name} into tmux`)
        }
      }
      if (!read(ctx, 'src/cli/spv.js').includes('WHEELCHAIR_SPV_SYS_PROMPT')) {
        return fail('the spv CLI does not export WHEELCHAIR_SPV_SYS_PROMPT to its web/TUI sessions')
      }
      if (!read(ctx, 'src/cli/service.js').includes('WHEELCHAIR_SPV_SYS_PROMPT')) {
        return fail('service start --all does not export WHEELCHAIR_SPV_SYS_PROMPT')
      }
      if (!read(ctx, 'src/cli/subspv.js').includes('[subspvHost.SUBSPV_ENV.prompt]: promptFile')) {
        return fail('the subspv CLI does not pass the chosen prompt file to the host')
      }
      // dsh only warns when a non-required plugin row fails, and its output goes to the artifact log. Every
      // launch path must therefore validate the file itself; otherwise "started" can mean native-only.
      if (!read(ctx, 'src/cli/spv.js').includes('loadPromptFile(spvEnv.WHEELCHAIR_SPV_SYS_PROMPT)')) {
        return fail('the spv CLI does not validate the prompt file before launching')
      }
      if (!read(ctx, 'src/cli/service.js').includes('loadPromptFile(env.WHEELCHAIR_SPV_SYS_PROMPT)')) {
        return fail('service start --all does not validate the spv prompt file')
      }
      if (!read(ctx, 'src/cli/subspv.js').includes('loadPromptFile(promptFile)')) {
        return fail('the subspv CLI does not validate the prompt file before launching')
      }
      const launcher = read(ctx, 'preset/spv-launcher.sh')
      if (
        !launcher.includes('[ ! -f "$WHEELCHAIR_SPV_SYS_PROMPT" ]') ||
        !launcher.includes("grep -Eq '^#[[:space:]]+[^[:space:]]'")
      ) {
        return fail('the supervised spv launcher does not validate the prompt file')
      }
      const installCheck = read(ctx, 'src/spv/check.js')
      for (const file of ['src/spv/sys-prompt.js', 'sys-prompts/spv-sys-prompts.md']) {
        if (!installCheck.includes(`'${file}'`)) {
          return fail(`wheelchair-agent check does not require ${file}`)
        }
      }
      // The installed preset is what a session actually boots. When it is absent (unit tests, a checkout only)
      // there is nothing to compare; when it exists, a stale install must be visible instead of silently
      // starting without the appended prompt.
      const installed = join(ctx.dshHome, '.agent-presets', 'spv')
      if (ctx.exists(installed)) {
        let rendered = ''
        try {
          rendered = readFileSync(join(installed, 'agent.cordis.yml'), 'utf8')
        } catch {
          return fail(`the installed preset at ${installed} has no readable agent.cordis.yml`)
        }
        const rows = withoutComments(rendered).match(/^\s*- id: spv-sys-prompt\s*$/gm) || []
        if (rows.length !== 1) {
          const state = rows.length === 0
            ? 'predates this change (0 sys-prompt rows)'
            : `mounts the appended prompt ${rows.length} times, expected exactly one`
          return fail(
            `the installed preset at ${installed} ${state}; ` +
              'this is the installed copy, not the checkout; fix: rerun install.sh --project <project>',
          )
        }
        for (const file of ['spv-sys-prompts.md', 'proj-dev-subspv-sys-prompts.md', 'research-task-subspv-sys-prompts.md']) {
          if (!ctx.exists(join(installed, 'sys-prompts', file))) {
            return fail(
              `the installed preset at ${installed} predates this change (no sys-prompts/${file}); ` +
                'this is the installed copy, not the checkout; fix: rerun install.sh --project <project>',
            )
          }
        }
        return pass('spv and subspv append one installed prompt file each through the systemPrompt API')
      }
      return pass('spv and subspv prompt rows are wired; the preset is not installed, so only sources were checked')
    },
  },
  {
    id: 'spv.slash-commands',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: '以下斜杠命令仅在spv会话内（通过`wheelchair-agent spv`启动）出现，非spv会话不出现',
    },
    describe: '/spv-cron and /restart-wheelchair-agent exist and are mounted by the spv host only',
    run(ctx) {
      const cron = read(ctx, 'src/spv/cron-plugin.js')
      const restart = read(ctx, 'src/spv/restart-command.js')
      if (cron === '' || restart === '') return fail('a spv slash-command plugin module is missing')
      if (!cron.includes('spv-cron')) return fail('/spv-cron is no longer registered by cron-plugin.js')
      if (!restart.includes('restart-wheelchair-agent')) return fail('/restart-wheelchair-agent is no longer registered')
      const wca = withoutComments(read(ctx, 'preset/profiles/wca.patch.yml'))
      if (/spv-cron|restart-command/.test(wca)) {
        return fail('the non-spv wca profile now mounts a spv-only slash command')
      }
      return pass('both slash commands live in the spv host and the non-spv wca profile does not mount them')
    },
  },
  {
    id: 'subspv.tool-set',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: '`dispatch_worker`：subspv派遣worker，机制和spv的`dispatch_worker`一样.',
    },
    describe: 'the tools INSTRUCTIONS lists for subspv match the subspv host registration',
    run(ctx) {
      const doc = read(ctx, 'INSTRUCTIONS/4_agent.md')
      if (doc === '') return fail('INSTRUCTIONS/4_agent.md is unreadable')
      const unreadable = SUBSPV_TOOL_FILES.filter(relative => read(ctx, relative) === '')
      if (unreadable.length) {
        return fail(
          `the subspv tool modules are unreadable: ${unreadable.join(', ')}; the tool set cannot be audited, ` +
            'so this is a finding rather than a silent pass',
        )
      }
      const unlisted = unlistedToolModules(ctx, SUBSPV_TOOL_FILES, ['src/subspv/', 'src/shared/'])
      if (unlisted.length) {
        return fail(
          `modules that register subspv tools are missing from SUBSPV_TOOL_FILES: ${unlisted.join('; ')}; ` +
            'add them so the tool set is audited',
        )
      }
      const tools = SUBSPV_TOOL_FILES.map(relative => read(ctx, relative)).join('\n')
      const documented = uniqueSorted(
        documentedTools(toolSection(doc, 'wheelchair[-_]agent', ['去掉的工具（', '触发方式：', '^#+\\s'])),
      )
      const registered = uniqueSorted(registeredTools(tools))
      if (documented.length === 0) return fail('the subspv 工具 section no longer lists any tool')
      const docDrift = difference(documented, SUBSPV_TOOLS).concat(difference(SUBSPV_TOOLS, documented))
      if (docDrift.length) {
        return fail(
          `the subspv 工具 section no longer lists the operator's ${SUBSPV_TOOLS.length} tools; drifted: ${uniqueSorted(docDrift).join(', ')}`,
        )
      }
      const missing = difference(SUBSPV_TOOLS, registered)
      const extra = difference(registered, SUBSPV_TOOLS)
      if (missing.length || extra.length) {
        return fail(
          `INSTRUCTIONS lists ${SUBSPV_TOOLS.length} subspv tools (${SUBSPV_TOOLS.join(', ')}); ` +
          `the subspv host registers ${registered.length} (${registered.join(', ')})` +
          `${extra.length ? `; not in INSTRUCTIONS: ${extra.join(', ')}` : ''}` +
          `${missing.length ? `; documented but not registered: ${missing.join(', ')}` : ''}`,
        )
      }
      return pass(`the ${SUBSPV_TOOLS.length} documented subspv tools are exactly the registered ones`)
    },
  },
  {
    id: 'subspv.wake-only-by-spv',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: 'subspv只能由spv通过`dispatch_subspv`唤醒，工作完后无法自行唤醒。',
    },
    describe: 'the subspv profile wakes from the shared queue and exposes no self-dispatch tool',
    run(ctx) {
      const patch = withoutComments(read(ctx, 'preset/profiles/wca-subspv.patch.yml'))
      if (patch === '') return fail('the wca-subspv profile template is missing')
      if (!patch.includes('subspv-consumer')) return fail('the subspv host no longer runs its queue consumer')
      if (/dsh-superagent|wheelchair-spv/.test(patch)) {
        return fail('the subspv host now mounts a user-facing/superagent Source, so it can be woken from outside')
      }
      const tools = read(ctx, 'src/subspv/tools.js') + read(ctx, 'src/shared/box-tools.js')
      if (/name: 'dispatch_subspv'|name: 'spv_dispatch_subspv'/.test(tools)) {
        return fail('src/subspv/tools.js registers a dispatch tool, so a subspv can wake itself')
      }
      return pass('a subspv host only wakes from the queue fed by dispatch_subspv and cannot wake another subspv')
    },
  },
  {
    id: 'subspv.native-tools-off',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: '去掉的工具（dsh原生给的工具需要去掉一些）：',
    },
    describe: 'the subspv profile disables the four dsh-native tool groups INSTRUCTIONS removes',
    run(ctx) {
      const patch = withoutComments(read(ctx, 'preset/profiles/wca-subspv.patch.yml'))
      if (patch === '') return fail('the wca-subspv profile template is missing')
      const preset = entryRow(patch, 'preset-standard')
      if (preset === null) {
        return fail('the wca-subspv profile no longer overrides the standard agent preset (row `preset-standard`)')
      }
      const problems = []
      if (!/name: ["']@deepseek-ai\/dsh-agent-preset["']/.test(preset.text)) {
        problems.push('the row does not declare @deepseek-ai/dsh-agent-preset')
      }
      for (const group of SUBSPV_REMOVED_TOOL_GROUPS) {
        const row = entryRow(preset.text, group.id)
        if (row === null) {
          problems.push(`${group.id} is missing from the preset`)
        } else if (!rowDisabled(row)) {
          problems.push(`${group.id} is still enabled`)
        }
        if (group.child) {
          const child = row === null ? null : entryRow(row.text, group.child)
          if (child === null) problems.push(`${group.child} is missing from ${group.id}`)
          else if (!rowDisabled(child)) problems.push(`${group.child} is still enabled`)
        }
      }
      if (problems.length) {
        return fail(`the subspv profile does not remove all four native tool groups: ${problems.join('; ')}`)
      }
      return pass(
        'the subspv profile overrides the standard preset and disables tool-schedule, tool-goal, tool-ask-user and plan-mode',
      )
    },
  },
  {
    id: 'subspv.preset-verbatim',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: '去掉的工具（dsh原生给的工具需要去掉一些）：',
    },
    describe: 'the standard-preset copy in the subspv profile still carries every upstream row, in order',
    run(ctx) {
      const patch = withoutComments(read(ctx, 'preset/profiles/wca-subspv.patch.yml'))
      if (patch === '') return fail('the wca-subspv profile template is missing')
      const replica = entryRow(patch, 'preset-standard')
      if (replica === null) {
        return fail('the wca-subspv profile no longer overrides the standard agent preset (row `preset-standard`)')
      }
      const installed = findInstalledPreset()
      if (installed.source === '') {
        return fail(
          'the installed @deepseek-ai/dsh-web-app presets/standard.patch.yml could not be located, so the replica ' +
            `cannot be compared with upstream${installed.problems.length ? ` (${installed.problems.join('; ')})` : ''}; ` +
            'install dsh or set DSH_PRESET_ROOT to a directory holding presets/standard.patch.yml',
        )
      }
      const upstreamFrames = rowFrames(installed.source)
      if (upstreamFrames.length === 0) {
        return fail(`the upstream preset at ${installed.path} declares no plugin rows, so it cannot be the comparison`)
      }
      const replicaFrames = rowFrames(replica.text)
      // Upstream puts the whole preset under an `- insert:` row; the replica states it at the top level, so the
      // wrapper's own frame is the one row the copy is not supposed to carry.
      const wrapper = upstreamFrames[0]
      const upstream =
        wrapper.id === 'insert'
          ? upstreamFrames.filter(frame => frame.depth > wrapper.depth).map(frame => ({ ...frame, depth: frame.depth - 1 }))
          : upstreamFrames
      const problems = []
      const missing = difference(upstream.map(frame => frame.id), replicaFrames.map(frame => frame.id))
      const extra = difference(replicaFrames.map(frame => frame.id), upstream.map(frame => frame.id))
      if (missing.length) problems.push(`missing from the replica: ${missing.join(', ')}`)
      if (extra.length) problems.push(`not in the upstream standard preset: ${extra.join(', ')}`)
      const missingSet = new Set(missing)
      const extraSet = new Set(extra)
      const renamed = []
      const moved = []
      for (const frame of upstream) {
        const copy = replicaFrames.find(candidate => candidate.id === frame.id)
        if (copy === undefined || extraSet.has(copy.id)) continue
        if (copy.name !== frame.name) renamed.push(`${frame.id} is ${copy.name ?? '(no name)'}, upstream ${frame.name}`)
        if (copy.depth !== frame.depth) moved.push(`${frame.id} sits at depth ${copy.depth}, upstream ${frame.depth}`)
      }
      if (renamed.length) problems.push(`rows that no longer load the upstream plugin: ${renamed.join('; ')}`)
      if (moved.length) problems.push(`rows that moved out of their group: ${moved.join('; ')}`)
      const order = upstream.map(frame => frame.id).filter(id => !missingSet.has(id))
      const written = replicaFrames.map(frame => frame.id).filter(id => !extraSet.has(id))
      if (order.join() !== written.join()) {
        problems.push(`the rows are out of order (upstream: ${order.join(', ')}; replica: ${written.join(', ')})`)
      }
      if (problems.length) {
        return fail(
          `the subspv profile's standard-preset copy has drifted from ${installed.path}: ${problems.join('; ')}; ` +
            'refresh the copy from the installed dsh-web-app preset and re-apply the four `disabled: true` rows',
        )
      }
      return pass(`the standard-preset copy restates all ${upstream.length} upstream rows, in order, from ${installed.path}`)
    },
  },
  {
    id: 'worker.no-merge',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: 'worker只能提交PR不能通过PR，spv和subspv可以审核/通过PR。',
    },
    describe: 'no source path merges a PR; only spv/subspv merge manually after review',
    run(ctx) {
      const offenders = []
      for (const [name, source] of Object.entries(ctx.files || {})) {
        if (!/^src\//.test(name) || !/\.js$/.test(name)) continue
        // The doctor's own merge detector quotes the command it looks for; it is not a merge path.
        if (name.startsWith('src/shared/doctor/')) continue
        if (/gh pr merge|--auto --merge/.test(source)) offenders.push(name)
      }
      if (offenders.length) return fail(`PR merge command found in source: ${offenders.join(', ')}`)
      return pass('no source path merges a PR; spv/subspv merge manually after review')
    },
  },
  {
    id: 'merge.no-auto-merge',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: 'worker只能提交PR不能通过PR，spv和subspv可以审核/通过PR。',
    },
    describe: 'auto-merge is retired: no effect file, builtin row, setting key or installer copy',
    run(ctx) {
      if (Object.hasOwn(ctx.files || {}, 'src/spv/auto-merge-effect.js')) {
        return fail('src/spv/auto-merge-effect.js is back; auto-merge was retired')
      }
      const events = read(ctx, 'src/shared/hook-events.js')
      if (/builtin:autoMerge|createAutoMergeEffect|AUTO_MERGE_TIMEOUT_MS/.test(events)) {
        return fail('src/shared/hook-events.js still carries the auto-merge builtin row or effect')
      }
      const offenders = []
      for (const [name, source] of Object.entries(ctx.files || {})) {
        if (!/^src\//.test(name) || !/\.js$/.test(name)) continue
        if (name.startsWith('src/shared/doctor/')) continue
        if (/builtin:autoMerge|createAutoMergeEffect|AUTO_MERGE_TIMEOUT_MS/.test(source)) offenders.push(name)
      }
      if (offenders.length) return fail(`auto-merge effect code still exists in: ${offenders.join(', ')}`)
      if (/auto-merge-effect/.test(read(ctx, 'install.sh'))) {
        return fail('install.sh still copies auto-merge-effect.js into the preset')
      }
      if (/key: "merge\.autoMerge"/.test(read(ctx, 'crates/wca-core/src/settings.rs'))) {
        return fail('merge.autoMerge is back in the wca-core settings SPECS')
      }
      return pass('auto-merge is retired; merging stays a manual spv/subspv action')
    },
  },
]
