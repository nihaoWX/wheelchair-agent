/**
 * 设置文件的读写：读盘容错、默认值铺底、快照组装、乐观并发保存。
 *
 * 文件是 `<root>/settings.json`（位置由 `../home.js` 决定），内容是自包含的：新建时写全 `KEY_SPECS` 默认值，
 * 读到缺键的旧文件时只补缺的键（revision 不动、已有值不改），补进去的键记在 `filled` 里。
 *
 * 失败模式刻意分开：提交非法值 → `SETTINGS_INVALID`，不写；过期 revision → `SETTINGS_CONFLICT`，不写；
 * 磁盘文件坏了 → 从不抛给调用方，坏字段按 warning 跳过并退回默认。
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { dataPaths, resolveData } from '../home.js'
import { describeValue, invalid, isPlainObject, settingsOp, specOf } from './specs.js'
import { TEMPLATE_IDS, applyTemplates, cloneTemplateState, describeTemplate, emptyTemplateState, readStoredTemplates, serializeTemplates, templateSpec } from './templates.js'
import { applyHooks, cloneHooks, defaultHooks, readStoredHooks, serializeHooks } from './hooks-schema.js'

/** 文件格式版本；不认识的版本按 corrupt 处理，退回默认（未来升级时这里才能加迁移）。 */
const SETTINGS_VERSION = 1
/**
 * 设置文件的绝对路径，迁移之后**实际要读写**的那一条。
 *
 * `home` 是显式的数据根（测试与 `--root` 类调用），`stateDir` 只是旧 superagent state 目录：旧文件还在
 * 那里时，这次调用会先尝试把它搬到新位置；搬不动就继续用旧路径（见 `src/shared/home.js`）。
 */
function settingsFile({ env = process.env, home, stateDir, migrate = true } = {}) {
  return resolveData({ env, home, stateDir, migrate }).settings
}
function corrupt(file, warning, { resolve = false, env, home, stateDir, config } = {}) {
  if (resolve) {
    return finishStored({
      file,
      fileState: 'corrupt',
      parsed: undefined,
      fillDefaults: false,
      env,
      home,
      stateDir,
      config,
      resolve: true,
      warning,
    })
  }
  return {
    file,
    fileState: 'corrupt',
    revision: 0,
    values: {},
    templates: {},
    hooks: defaultHooks(),
    hooksRaw: undefined,
    filled: new Set(),
    warning,
  }
}

/** 读磁盘；任何坏文件都变成一个 `fileState`/`warning`，绝不抛给调用方。 */
function readStored({
  env,
  home,
  stateDir,
  migrate = true,
  fillDefaults = false,
  resolve = false,
  config = {},
} = {}) {
  const file = settingsFile({ env, home, stateDir, migrate })
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return finishStored({
        file,
        fileState: 'missing',
        parsed: undefined,
        fillDefaults: false,
        env,
        home,
        stateDir,
        config,
        resolve,
      })
    }
    return corrupt(file, `${file} cannot be read (${error?.code ?? error?.message ?? error}); using defaults.`, { resolve, env, home, stateDir, config })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return corrupt(file, `${file} is not valid JSON (${error.message}); using defaults.`, { resolve, env, home, stateDir, config })
  }
  if (!isPlainObject(parsed)) {
    return corrupt(file, `${file} must hold one JSON object; using defaults.`, { resolve, env, home, stateDir, config })
  }
  if (parsed.version !== SETTINGS_VERSION) {
    return corrupt(
      file,
      `${file} has version ${describeValue(parsed.version)}, but only version ${SETTINGS_VERSION} is ` +
        'supported; using defaults.',
      { resolve, env, home, stateDir, config },
    )
  }
  if (!Number.isInteger(parsed.revision) || parsed.revision < 0) {
    return corrupt(
      file,
      `${file} has revision ${describeValue(parsed.revision)}; it must be a non-negative integer. Using defaults.`,
      { resolve, env, home, stateDir, config },
    )
  }
  return finishStored({ file, fileState: 'ok', parsed, fillDefaults, env, home, stateDir, config, resolve })
}

/** Parse the values/filled blocks through the Rust core, fill once if asked, and keep warning order. */
function finishStored({ file, fileState, parsed, fillDefaults, env, home, stateDir, config, resolve, warning }) {
  const warnings = warning === undefined ? [] : [warning]
  if (parsed !== undefined) {
    for (const field of Object.keys(parsed)) {
      if (!['version', 'revision', 'values', 'templates', 'hooks', 'filled'].includes(field)) {
        warnings.push(`ignoring unknown settings field ${JSON.stringify(field)} in ${file}.`)
      }
    }
  }
  const request = {
    op: resolve ? 'resolve' : 'read',
    fillMissing: fillDefaults,
    ...(parsed === undefined ? {} : { values: parsed.values, filled: parsed.filled }),
    ...(resolve ? { env, config } : {}),
  }
  const data = settingsOp(request)
  warnings.push(...(data.filledWarnings ?? []))
  let filled = new Set(data.filled ?? [])
  if (data.fill !== undefined) {
    try {
      writeStored({ env, home, stateDir }, { ...parsed, values: data.fill.values, filled: data.fill.filled })
      filled = new Set(data.fill.filled)
    } catch (error) {
      warnings.push(
        `could not fill missing default settings in ${file} (${error?.code ?? error?.message ?? error}); using defaults.`,
      )
    }
  }
  warnings.push(...(data.valuesWarnings ?? []))
  const templates = parsed === undefined ? {} : readStoredTemplates(parsed.templates, warnings)
  const hooks = parsed === undefined ? defaultHooks() : readStoredHooks(parsed.hooks, warnings)
  return {
    file,
    fileState,
    revision: parsed === undefined ? 0 : parsed.revision,
    values: data.values ?? {},
    templates,
    hooks,
    hooksRaw: parsed !== undefined && isPlainObject(parsed.hooks) ? parsed.hooks : undefined,
    filled,
    warning: warnings.length > 0 ? warnings.join('; ') : undefined,
    effective: data.effective,
    rows: data.rows,
    composeWarnings: data.composeWarnings ?? [],
  }
}
/** 原子写：同目录临时文件 + rename；目标目录不存在时先建出来。 */
function writeStored({ env, home, stateDir } = {}, payload) {
  const file = settingsFile({ env, home, stateDir })
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${randomUUID()}`
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  chmodSync(temporary, 0o644)
  renameSync(temporary, file)
}

/**
 * Make sure the settings file exists, with the self-contained shape a fresh machine should have:
 * `{version, revision: 0, values: <every KEY_SPECS default>, templates: {}}`.
 *
 * Writing the defaults here is deliberate: the file is the machine's single source of truth, so a fresh
 * install can be inspected (and hand-edited) without knowing the source. Values equal to a built-in default
 * are still reported with source `default` (see the filled-default skip in `readStored`/the core `read` op),
 * so the panel is unchanged. An existing
 * file is never touched (`wx`); missing keys there are filled once by the first `resolveSettings` read, and a
 * legacy `panel-settings.json` is migrated by `settingsFile()` before that test, so the new file cannot
 * shadow real old values.
 */
function ensureSettingsFile({ env = process.env, home, stateDir } = {}) {
  const file = settingsFile({ env, home, stateDir })
  try {
    readFileSync(file)
    return { file, created: false }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  mkdirSync(dirname(file), { recursive: true })
  const defaults = settingsOp({ op: 'defaults' })
  const payload = {
    version: SETTINGS_VERSION,
    revision: 0,
    values: defaults.values,
    templates: {},
    // 默认值是补出来的、不是用户选的：记下来，面板的 source 仍是 default，env/config 也仍能压过它们。
    filled: defaults.filled,
  }
  try {
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
    chmodSync(file, 0o644)
    return { file, created: true }
  } catch (error) {
    // Another writer won the race: its file is valid, so this is a success rather than an error.
    if (error?.code === 'EEXIST') return { file, created: false }
    throw error
  }
}
/**
 * 组装 `resolveSettings()` 的返回：文件有效值 > config > env > 内置默认，并保留每一层的痕迹。
 * `stored` 是 `readStored()` 的形状；`config` 只认 dotted key（外加 `intervalSeconds` 这个旧别名）。
 */
function composeSnapshot(stored) {
  const warnings = []
  if (stored.warning !== undefined) warnings.push(stored.warning)
  warnings.push(...(stored.composeWarnings ?? []))

  const templates = {}
  for (const id of TEMPLATE_IDS) {
    templates[id] = describeTemplate(id, stored.templates[id])
  }

  return {
    revision: stored.revision,
    version: SETTINGS_VERSION,
    file: stored.file,
    fileState: stored.fileState,
    ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
    values: { ...stored.values },
    effective: stored.effective ?? {},
    rows: stored.rows ?? [],
    templates,
    hooks: {
      enabled: stored.hooks.enabled,
      scriptTimeoutMs: stored.hooks.scriptTimeoutMs,
      intervalSeconds: stored.hooks.intervalSeconds,
      items: stored.hooks.items.map(item => ({ ...item })),
      labels: { ...stored.hooks.labels },
    },
  }
}
/**
 * 解析当前有效设置。每次调用都重读磁盘（文件很小），所以改了文件不需要重启。
 *
 * 读到版本正确但缺键的旧文件时，会**只补缺失的默认键**（revision 不变、已有值不动，只写一次）；文件
 * 不存在时仍然不创建——新装由 `ensureSettingsFile()`（install.sh / webui 挂载）负责。坏文件只回退默认，
 * 不猜、不写。
 *
 * 不会因为坏文件抛错；只有「配置层本身写错」会被记进 `warning` 并跳过。
 */
function resolveSettings({ home, stateDir, env = process.env, config = {}, migrate = true } = {}) {
  return composeSnapshot(
    readStored({ home, stateDir, env, migrate, fillDefaults: true, resolve: true, config }),
  )
}

/**
 * 内置默认的完整快照：不读盘、不读 env。
 *
 * 注入器在没拿到 settings（老测试、或 settings 层自己失败）时用它，输出才与今天逐字节一致。
 * `file` 只是展示用的配置路径；这里刻意不触发迁移（`defaultSettings` 的契约是不碰磁盘）。
 */
function defaultSettings({ home, stateDir, env = process.env } = {}) {
  const data = settingsOp({ op: 'resolve', fillMissing: false, env: {}, config: {} })
  return composeSnapshot({
    file: dataPaths({ home, stateDir, env }).settings.current,
    fileState: 'missing',
    revision: 0,
    values: {},
    templates: {},
    hooks: defaultHooks(),
    warning: undefined,
    effective: data.effective,
    rows: data.rows,
    composeWarnings: data.composeWarnings ?? [],
  })
}
// -------------------------------------------------------------------- saving

/** 合并 PUT 的 `reset`：先把显式覆盖删掉/把模板还原，再应用同一请求里的新值。 */
function applyReset(reset, values, templates) {
  if (!isPlainObject(reset)) {
    throw invalid('reset must be a JSON object with "values" and/or "templates".')
  }
  for (const field of Object.keys(reset)) {
    if (!['values', 'templates'].includes(field)) {
      throw invalid(`unknown reset field ${JSON.stringify(field)}; use "values" or "templates".`)
    }
  }
  if (reset.values !== undefined) {
    if (reset.values === true) {
      for (const key of Object.keys(values)) delete values[key]
    } else if (Array.isArray(reset.values)) {
      for (const key of reset.values) {
        specOf(key)
        delete values[key]
      }
    } else {
      throw invalid('reset.values must be true or an array of setting keys.')
    }
  }
  if (reset.templates !== undefined) {
    if (reset.templates === true) {
      for (const id of TEMPLATE_IDS) templates[id] = emptyTemplateState()
    } else if (Array.isArray(reset.templates)) {
      for (const id of reset.templates) {
        templateSpec(id)
        templates[id] = emptyTemplateState()
      }
    } else {
      throw invalid('reset.templates must be true or an array of template ids.')
    }
  }
}
/**
 * 保存一次改动，返回保存后的完整快照。
 *
 * `revision` 必须等于当前文件的 revision（乐观并发）：不等就抛 `SETTINGS_CONFLICT`，**磁盘一个字节都不动**。
 * `values` 是 dotted key -> 值（合并进已有显式覆盖）；`templates` 按模板 id 完整替换自定义预设；
 * `hooks` 是插口子块的部分更新（提供的字段整体替换，省略的保留）；`reset` 先执行（删覆盖 / 清空预设并回默认）。
 */
function saveSettings({
  home,
  stateDir,
  revision,
  values,
  templates,
  hooks,
  reset,
  env = process.env,
  config = {},
} = {}) {
  const stored = readStored({ home, stateDir, env })
  try {
    settingsOp({
      op: 'check-revision',
      current: stored.revision,
      givenPresent: revision !== undefined,
      given: revision ?? null,
    })
  } catch (error) {
    if (error?.code === 'SETTINGS_CONFLICT') error.revision = stored.revision
    throw error
  }
  const nextValues = { ...stored.values }
  const nextTemplates = {}
  for (const id of TEMPLATE_IDS) {
    nextTemplates[id] = cloneTemplateState(stored.templates[id] ?? emptyTemplateState())
  }
  const nextHooks = cloneHooks(stored.hooks)
  if (reset !== undefined) applyReset(reset, nextValues, nextTemplates)
  // 值校验与「默认值铺底 + 显式覆盖」的 payload 都在 core 里做；patch 省略表示只保留已有显式值。
  const saved = settingsOp({
    op: 'save',
    current: stored.revision,
    values: nextValues,
    ...(values === undefined ? {} : { patch: values }),
  })
  if (templates !== undefined) applyTemplates(templates, nextTemplates)
  if (hooks !== undefined) applyHooks(hooks, nextHooks)

  const payload = {
    version: SETTINGS_VERSION,
    revision: saved.revision,
    // 保存也写全量：默认值铺底 + 显式覆盖。这样写入永远产出完整文件，下一次读取不需要再补键。
    values: saved.values,
    templates: serializeTemplates(nextTemplates),
  }
  if (Array.isArray(saved.filled) && saved.filled.length > 0) payload.filled = saved.filled
  if (hooks !== undefined) {
    // 默认的 hooks 子块不落盘：与 templates 同样的理由（默认值升级要能到达旧文件），也让只改 values 的
    // 保存不凭空多出一个空的 hooks 块。
    const storedHooks = serializeHooks(nextHooks)
    if (Object.keys(storedHooks).length > 0) payload.hooks = storedHooks
  } else if (stored.hooksRaw !== undefined) {
    // 这次没动 hooks：把磁盘上的块原样放回去（见 readStored 的 hooksRaw 说明）。
    payload.hooks = stored.hooksRaw
  }

  writeStored({ home, stateDir, env }, payload)
  // 必须带上调用方的 env/config：否则 PUT 响应会丢掉 precedence 层，页面会把一个未被改动的行
  // 误报成 default/内置值（GET 与 PUT 于是给出两个不同的 effective/source）。
  return resolveSettings({ home, stateDir, env, config })
}

export { SETTINGS_VERSION, settingsFile, ensureSettingsFile, resolveSettings, defaultSettings, saveSettings }
