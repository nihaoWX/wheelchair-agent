/**
 * Checks for `INSTRUCTIONS/4_agent.md`: the four roles' tool sets, the prohibitions, and where merge
 * authority lives (spv/subspv, manually; auto-merge is retired).
 *
 * The doc and the code are compared by NAME, never by count. A documented tool with a different name is a
 * finding, and the finding names both sides.
 */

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

function uniqueSorted(names) {
  return [...new Set(names)].sort()
}

function difference(left, right) {
  const rightSet = new Set(right)
  return left.filter(name => !rightSet.has(name))
}

/**
 * The operator's tool surface for each role, as written in `INSTRUCTIONS/4_agent.md`. Keeping the set here
 * makes a document edit visible: the bullets can only drift by changing the anchored paragraph or these names.
 */
const SPV_TOOLS = [
  'dispatch_subspv',
  'dispatch_worker',
  'message_subspv',
  'queue_wca_status',
  'wca_box_add',
  'wca_box_list',
  'wca_box_resolve',
]
const SUBSPV_TOOLS = [
  'dispatch_worker',
  'message_spv',
  'runtime_status',
  'wca_box_add',
  'wca_box_list',
  'wca_box_resolve',
]

export const CHECKS = [
  {
    id: 'spv.tool-set',
    basis: {
      file: 'INSTRUCTIONS/4_agent.md',
      line: 32,
      anchor: '`dispatch_worker`: spv直接派遣worker，派遣信息发送给orchestrator，orchestrator真正派遣worker。',
    },
    describe: 'the tools INSTRUCTIONS lists for spv match the tools src/spv/tools.js registers',
    run(ctx) {
      const doc = read(ctx, 'INSTRUCTIONS/4_agent.md')
      const tools = read(ctx, 'src/spv/tools.js') + read(ctx, 'src/shared/box-tools.js')
      if (doc === '' || tools === '') return fail('INSTRUCTIONS/4_agent.md or src/spv/tools.js is unreadable')
      const documented = uniqueSorted(documentedTools(sectionOf(doc, '### spv工具', ['### `dispatch_worker`', '### `spv_dispatch`'])))
      const registered = uniqueSorted(registeredTools(tools))
      if (documented.length === 0) return fail('the spv工具 section no longer lists any tool')
      const docDrift = difference(documented, SPV_TOOLS).concat(difference(SPV_TOOLS, documented))
      if (docDrift.length) {
        return fail(
          `the spv工具 section no longer lists the operator's seven tools; drifted: ${uniqueSorted(docDrift).join(', ')}`,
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
    id: 'spv.no-extra-prompt',
    basis: { file: 'INSTRUCTIONS/4_agent.md', line: 28, anchor: '系统提示词与普通dsh一致' },
    describe: 'no wheelchair-agent/spv system prompt is injected around the plain dsh prompt',
    run(ctx) {
      const offenders = []
      for (const [name, source] of Object.entries(ctx.files || {})) {
        if (!/^(src\/spv\/|preset\/)/.test(name) || !/\.(js|yml)$/.test(name)) continue
        if (/systemPrompt|system_prompt/.test(source)) offenders.push(name)
      }
      if (offenders.length) return fail(`system prompt injection found in ${offenders.join(', ')}`)
      return pass('the spv host adds tools but no extra system prompt')
    },
  },
  {
    id: 'spv.slash-commands',
    basis: { file: 'INSTRUCTIONS/4_agent.md', line: 44, anchor: '以下斜杠命令仅在spv会话内' },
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
    basis: {
      file: 'INSTRUCTIONS/4_agent.md',
      line: 67,
      anchor: '`dispatch_worker`：subspv派遣worker，机制和spv的`dispatch_worker`一样.',
    },
    describe: 'the tools INSTRUCTIONS lists for subspv match the subspv host registration',
    run(ctx) {
      const doc = read(ctx, 'INSTRUCTIONS/4_agent.md')
      const tools = read(ctx, 'src/subspv/tools.js') + read(ctx, 'src/shared/box-tools.js')
      if (doc === '' || tools === '') return fail('INSTRUCTIONS/4_agent.md, src/subspv/tools.js or src/shared/box-tools.js is unreadable')
      const documented = uniqueSorted(documentedTools(sectionOf(doc, '工具：', ['触发方式：'])))
      const registered = uniqueSorted(registeredTools(tools))
      if (documented.length === 0) return fail('the subspv 工具 section no longer lists any tool')
      const docDrift = difference(documented, SUBSPV_TOOLS).concat(difference(SUBSPV_TOOLS, documented))
      if (docDrift.length) {
        return fail(
          `the subspv 工具 section no longer lists the operator's six tools; drifted: ${uniqueSorted(docDrift).join(', ')}`,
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
    basis: { file: 'INSTRUCTIONS/4_agent.md', line: 70, anchor: 'subspv只能由spv通过' },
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
    id: 'worker.no-merge',
    basis: { file: 'INSTRUCTIONS/4_agent.md', line: 87, anchor: 'worker只能提交PR不能通过PR' },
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
    basis: { file: 'INSTRUCTIONS/4_agent.md', line: 87, anchor: 'spv和subspv可以审核/通过PR' },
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
