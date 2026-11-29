/**
 * 模板（injection / prIssue / spvObjection）：内置默认文本、占位符声明、校验、渲染与磁盘形状。
 *
 * 每个模板永远有一个不可修改的内置预设 `default`，外加任意个命名预设，同一时刻只有一个 active。
 * 这里只做校验与序列化；文件读写、快照组装在 `values.js`。
 */
import { CONTROL_CHARS, has, invalid, isPlainObject } from './specs.js'

/** 三个模板 id；顺序也是面板的展示顺序。 */
const TEMPLATE_IDS = ['injection', 'prIssue', 'spvObjection']
/** 模板文本上限：沿用消息正文的 20000；评论本身在 inbox.js 仍限 5000。 */
const TEMPLATE_LIMIT = 20000
/**
 * 这些名字即使放进 `Object.create(null)` 之外的普通对象也会碰到原型：`__proto__` 会改原型，
 * `constructor` / `prototype` 会让人误以为能改内置对象。直接大声拒绝，别静默丢一个预设。
 */
const RESERVED_PRESET_NAMES = new Set(['__proto__', 'prototype', 'constructor'])
/**
 * 内置模板。`injection` 与 `spvObjection` 保持改造前的输出；`prIssue` 现在是 PR「有问题」评论发给
 * SPV 入口会话的 notice 正文（它不再派 worker，所以不能再复刻旧任务正文）：
 *   - `injection` 复刻 `formatResult()` 的头 + 正文；
 *   - `prIssue` 是 SPV 收到的 PR 质疑 notice；
 *   - `spvObjection` 复刻 `noticeText()`（对 SPV 自主决定的质疑）。
 */
const INJECTION_DEFAULT = [
  '[spv] {kind} on thread "{thread}"{ticket}:',
  '{body}',
].join('\n')

const PR_ISSUE_DEFAULT = [
  '审查收件箱转来一条对 GitHub PR 的质疑，请先处理。',
  '',
  'repo: {repo}',
  'PR: #{pr}',
  'title: {title}',
  'url: {url}',
  'kind: issue',
  '',
  '评论原文（原样保留）：',
  '{comment}',
  '',
  '操作者认为这个 PR 有问题。请你（SPV）先结合上下文和操作者讨论怎么改，再决定是否派活。',
].join('\n')

const SPV_OBJECTION_DEFAULT = [
  '审查收件箱转来一次对 SPV 自主决定的质疑，请处理。',
  '',
  '信件：{title}',
  '信件 id: {id}',
  'thread: {thread}',
  '',
  '操作者评论（原样保留）：',
  '{comment}',
  '',
  '这是对你在无人看管时自己作出的决定的质疑；请回顾当时的判断并处理。',
].join('\n')

/** 每个模板的声明：默认文本、允许的占位符、必填占位符、长度上限。 */
const TEMPLATE_SPECS = {
  injection: {
    default: INJECTION_DEFAULT,
    placeholders: ['kind', 'thread', 'ticket', 'body'],
    required: ['thread', 'body'],
    limit: TEMPLATE_LIMIT,
  },
  prIssue: {
    default: PR_ISSUE_DEFAULT,
    placeholders: ['repo', 'pr', 'title', 'url', 'comment'],
    required: ['repo', 'pr', 'comment'],
    limit: TEMPLATE_LIMIT,
  },
  spvObjection: {
    default: SPV_OBJECTION_DEFAULT,
    placeholders: ['title', 'id', 'thread', 'comment'],
    required: ['thread', 'comment'],
    limit: TEMPLATE_LIMIT,
  },
}

/** 模板文本里任何 `{...}` 都算占位符；未知的一律拒绝，不静默留下一个坏消息。 */
const PLACEHOLDER = /\{([^{}]*)\}/g
// ----------------------------------------------------------------- templates

/** 预设名：trim 后 1..64 字符、无控制字符、不能占用内置名 `default`。 */
function normalizePresetName(name) {
  const raw = String(name ?? '')
  const value = raw.trim()
  if (value === '') throw invalid('a template preset name cannot be empty.')
  if (value.length > 64) {
    throw invalid(`template preset name ${JSON.stringify(value)} is ${value.length} characters, over the 64 limit.`)
  }
  if (CONTROL_CHARS.test(value)) {
    throw invalid(`template preset name ${JSON.stringify(value)} contains a control character.`)
  }
  if (value === 'default') {
    throw invalid('"default" is the built-in preset name; it cannot be created or renamed.')
  }
  if (RESERVED_PRESET_NAMES.has(value)) {
    throw invalid(
      `template preset name ${JSON.stringify(value)} is reserved: ` +
        `${[...RESERVED_PRESET_NAMES].map(name => JSON.stringify(name)).join(', ')} cannot be used.`,
    )
  }
  return value
}

/** 引号里的模板 id；未知 id 在保存时报错，不静默忽略。 */
function templateSpec(id) {
  // own-property：`constructor` 之类的名字不能从 Object.prototype 借到一个假 spec。
  if (!has(TEMPLATE_SPECS, id)) {
    throw invalid(`unknown template id ${JSON.stringify(id)}; known ids are ${TEMPLATE_IDS.join(', ')}.`)
  }
  return TEMPLATE_SPECS[id]
}

/**
 * 校验模板文本，返回原文本（不 trim：模板的空行与缩进是作者要的）。
 *
 * 报错一定点名出问题的占位符：`{commnet}` 这类拼写错误如果静默通过，只会产出收件箱接收方看不懂的消息。
 */
function validateTemplate(id, text) {
  const spec = templateSpec(id)
  if (typeof text !== 'string') {
    throw invalid(`template ${JSON.stringify(id)} must be a string, got ${typeof text}.`)
  }
  if (text.length > spec.limit) {
    throw invalid(`template ${JSON.stringify(id)} is ${text.length} characters, over the ${spec.limit} limit.`)
  }
  const allowed = new Set(spec.placeholders)
  const seen = new Set()
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1]
    if (!allowed.has(name)) {
      throw invalid(
        `unknown placeholder ${JSON.stringify(`{${name}}`)} in template ${JSON.stringify(id)}; ` +
          `allowed placeholders are ${spec.placeholders.map(item => `{${item}}`).join(', ')}.`,
      )
    }
    seen.add(name)
  }
  for (const name of spec.required) {
    if (!seen.has(name)) {
      throw invalid(
        `template ${JSON.stringify(id)} is missing required placeholder {${name}}: the receiving agent ` +
          'needs it to act. Add it back and save again.',
      )
    }
  }
  return text
}

/**
 * 用声明过的占位符填模板；没有值的占位符替换成空串（`{ticket}` 在没有工单号时就是这种情形）。
 * 未声明的 `{...}` 原样保留：正常路径上它已被 `validateTemplate` 挡住，留下原文比悄悄吞掉更好排查。
 */
function renderTemplate(id, text, values = {}) {
  const spec = templateSpec(id)
  const allowed = new Set(spec.placeholders)
  const source = typeof text === 'string' && text !== '' ? text : spec.default
  return source.replace(PLACEHOLDER, (match, name) => {
    if (!allowed.has(name)) return match
    const value = values?.[name]
    return value === undefined || value === null ? '' : String(value)
  })
}

/** 内置预设（每个模板永远有、且不可修改）。 */
function builtinTemplate(id) {
  return { name: 'default', text: TEMPLATE_SPECS[id].default, builtin: true }
}

/**
 * 内部模板表示：`active` 总是指向 `default` 或 `customs` 里的一个键。
 *
 * `customs` 用 null 原型：预设名是用户输入，`toString` 这类键在普通对象上会读到继承属性，
 * 让 `has()` / 读取走偏；null 原型让每个键都只能是自己的。
 */
function emptyTemplateState() {
  return { active: 'default', customs: Object.create(null) }
}

function cloneTemplateState(state) {
  const customs = Object.create(null)
  for (const [name, text] of Object.entries(state.customs)) customs[name] = text
  return { active: state.active, customs }
}
/** `templates` 的坏预设同样跳过；内置预设不受文件影响。 */
function readStoredTemplates(raw, warnings) {
  const templates = {}
  if (raw === undefined) return templates
  if (!isPlainObject(raw)) {
    warnings.push('ignoring "templates": it must be a JSON object keyed by template id.')
    return templates
  }
  for (const [id, entry] of Object.entries(raw)) {
    if (!has(TEMPLATE_SPECS, id)) {
      warnings.push(`ignoring unknown template ${JSON.stringify(id)} in the file.`)
      continue
    }
    if (!isPlainObject(entry)) {
      warnings.push(`ignoring template ${JSON.stringify(id)}: it must be a JSON object.`)
      continue
    }
    for (const field of Object.keys(entry)) {
      if (!['active', 'presets'].includes(field)) {
        warnings.push(`ignoring unknown field ${JSON.stringify(field)} in template ${JSON.stringify(id)}.`)
      }
    }
    const state = emptyTemplateState()
    const presets = entry.presets
    if (presets !== undefined) {
      if (!isPlainObject(presets)) {
        warnings.push(`ignoring presets of template ${JSON.stringify(id)}: they must be a JSON object.`)
      } else {
        for (const [name, preset] of Object.entries(presets)) {
          const clean = String(name).trim()
          if (clean === 'default') {
            // The built-in preset is authoritative; a stored copy is advisory only. Older versions wrote
            // it, and a future builtin change must not turn every such file into a warning.
            continue
          }
          try {
            const presetName = normalizePresetName(clean)
            if (!isPlainObject(preset) || typeof preset.text !== 'string') {
              throw invalid(`preset ${JSON.stringify(presetName)} must be an object with a string "text".`)
            }
            state.customs[presetName] = validateTemplate(id, preset.text)
          } catch (error) {
            warnings.push(`ignoring preset ${JSON.stringify(clean)} of template ${JSON.stringify(id)}: ${error.message}`)
          }
        }
      }
    }
    const active = typeof entry.active === 'string' ? entry.active.trim() : ''
    if (active !== '' && active !== 'default' && !has(state.customs, active)) {
      warnings.push(
        `template ${JSON.stringify(id)} points at missing preset ${JSON.stringify(active)}; using the built-in default.`,
      )
    } else if (active === 'default' || active === '') {
      state.active = 'default'
    } else {
      state.active = active
    }
    templates[id] = state
  }
  return templates
}
// ------------------------------------------------------------------- resolve

/** 把某个模板的内部状态变成 `resolveSettings().templates[id]` 的形状。 */
function describeTemplate(id, state) {
  const spec = TEMPLATE_SPECS[id]
  const active = state !== undefined && has(state.customs, state.active) ? state.active : 'default'
  const text = active === 'default' ? spec.default : state.customs[active]
  const presets = [builtinTemplate(id)]
  if (state !== undefined) {
    for (const [name, presetText] of Object.entries(state.customs)) {
      presets.push({ name, text: presetText, builtin: false })
    }
  }
  return {
    active,
    text,
    defaultText: spec.default,
    presets,
    placeholders: [...spec.placeholders],
    required: [...spec.required],
    limit: spec.limit,
  }
}
/**
 * 合并 PUT 的 `templates`。每个 id 是一次**完整替换**：提供的 `presets` 就是该模板新的自定义预设全集，
 * 内置 `default` 永远在且改不了；`presets` 省略时保留现有自定义预设（只切 active 时不需要重发文本）。
 */
function applyTemplates(raw, templates) {
  if (!isPlainObject(raw)) {
    throw invalid('templates must be a JSON object keyed by template id.')
  }
  for (const [id, entry] of Object.entries(raw)) {
    templateSpec(id)
    if (!isPlainObject(entry)) {
      throw invalid(`templates[${JSON.stringify(id)}] must be a JSON object with "active" and/or "presets".`)
    }
    for (const field of Object.keys(entry)) {
      if (!['active', 'presets'].includes(field)) {
        throw invalid(
          `unknown field ${JSON.stringify(field)} in templates[${JSON.stringify(id)}]; ` +
            'use "active" and/or "presets".',
        )
      }
    }
    const current = templates[id] ?? emptyTemplateState()
    const next = cloneTemplateState(current)
    if (entry.presets !== undefined) {
      if (!isPlainObject(entry.presets)) {
        throw invalid(`templates[${JSON.stringify(id)}].presets must be a JSON object of preset name -> {text}.`)
      }
      const customs = Object.create(null)
      for (const [name, preset] of Object.entries(entry.presets)) {
        const clean = String(name).trim()
        if (clean === 'default') {
          if (!isPlainObject(preset) || typeof preset.text !== 'string') {
            throw invalid('the built-in preset "default" needs a string "text".')
          }
          if (preset.text !== TEMPLATE_SPECS[id].default) {
            throw invalid(
              `the built-in preset of template ${JSON.stringify(id)} cannot be changed; ` +
                'create a named preset instead.',
            )
          }
          continue
        }
        const presetName = normalizePresetName(clean)
        if (!isPlainObject(preset)) {
          throw invalid(`preset ${JSON.stringify(presetName)} must be an object with a string "text".`)
        }
        for (const field of Object.keys(preset)) {
          if (field !== 'text') {
            throw invalid(`unknown field ${JSON.stringify(field)} in preset ${JSON.stringify(presetName)}.`)
          }
        }
        if (typeof preset.text !== 'string') {
          throw invalid(`preset ${JSON.stringify(presetName)} needs a string "text".`)
        }
        customs[presetName] = validateTemplate(id, preset.text)
      }
      next.customs = customs
    }
    if (entry.active !== undefined) {
      if (typeof entry.active !== 'string') {
        throw invalid(`templates[${JSON.stringify(id)}].active must be a preset name.`)
      }
      const active = entry.active.trim() === '' ? 'default' : entry.active.trim()
      if (active !== 'default' && !has(next.customs, active)) {
        throw invalid(
          `templates[${JSON.stringify(id)}].active names ${JSON.stringify(entry.active)}, which is not a ` +
            'preset of that template.',
        )
      }
      next.active = active
    }
    // 删掉 active 指向的预设：回落到内置默认，而不是留下一个悬空引用。
    if (next.active !== 'default' && !has(next.customs, next.active)) next.active = 'default'
    templates[id] = next
  }
}

/** 只把非默认状态的模板写进文件：默认模板不落盘，文件才小、默认值升级也不受旧文件影响。 */
function serializeTemplates(templates) {
  const stored = {}
  for (const id of TEMPLATE_IDS) {
    const state = templates[id] ?? emptyTemplateState()
    if (state.active === 'default' && Object.keys(state.customs).length === 0) continue
    // Only custom presets are persisted: the built-in text comes from TEMPLATE_SPECS, so a future builtin
    // change applies to old files instead of being shadowed (and warned about) forever.
    const presets = Object.create(null)
    for (const [name, text] of Object.entries(state.customs)) {
      presets[name] = { text, builtin: false }
    }
    stored[id] = { active: state.active, presets }
  }
  return stored
}

export { TEMPLATE_IDS, TEMPLATE_SPECS, templateSpec, validateTemplate, renderTemplate, emptyTemplateState, cloneTemplateState, readStoredTemplates, describeTemplate, applyTemplates, serializeTemplates }
