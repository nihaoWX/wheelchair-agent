/**
 * Checks for `INSTRUCTIONS/webui.md`: the independent panel port, the settings file with written defaults, the
 * appearance choices and the hook configuration.
 *
 * The panel settings are defined by the Rust core (`crates/wca-core/src/settings.rs`); the JS layer positions
 * the file under the data root and writes the defaults. Both sides are checked where the claim lives.
 */

function read(ctx, relative) {
  const value = ctx.read(relative)
  return typeof value === 'string' ? value : ''
}

function fail(finding) {
  return { status: 'fail', finding }
}

function pass(finding) {
  return { status: 'pass', finding }
}

export const CHECKS = [
  {
    id: 'webui.independent-panel-port',
    basis: { file: 'INSTRUCTIONS/webui.md', line: 3, anchor: 'service open的含义应该就仅仅开一个面板' },
    describe: 'the panel has its own port setting, separate from any superagent instance',
    run(ctx) {
      const core = read(ctx, 'crates/wca-core/src/settings.rs')
      if (!/key: "panel\.port"/.test(core)) return fail('the standalone panel.port setting is gone')
      if (!/Standalone panel port|独立面板端口/.test(core)) return fail('panel.port is no longer documented as the standalone panel port')
      if (!/env: Some\("SPV_PANEL_PORT"\)/.test(core)) return fail('panel.port lost its own env override, so it cannot stay independent')
      return pass('panel.port is a standalone setting with its own env override')
    },
  },
  {
    id: 'webui.settings-file',
    basis: { file: 'INSTRUCTIONS/webui.md', line: 33, anchor: '配置文件在`.wheelchair-agent/settings.json`' },
    describe: 'the settings file is <dataRoot>/settings.json',
    run(ctx) {
      const home = read(ctx, 'src/shared/home.js')
      const values = read(ctx, 'src/shared/settings/values.js')
      if (!home.includes("SETTINGS_FILE = 'settings.json'")) return fail("home.js no longer names settings.json")
      if (!values.includes('.settings')) return fail('values.js no longer resolves the settings path from the data root')
      return pass('settings resolve to <dataRoot>/settings.json through shared/home.js')
    },
  },
  {
    id: 'webui.settings-defaults',
    basis: { file: 'INSTRUCTIONS/webui.md', line: 33, anchor: '默认的配置也要写在里面' },
    describe: 'creating the settings file writes every default, not an empty object',
    run(ctx) {
      const values = read(ctx, 'src/shared/settings/values.js')
      if (!/function ensureSettingsFile/.test(values)) return fail('ensureSettingsFile is gone, so defaults are never written')
      if (!values.includes("op: 'defaults'")) return fail('ensureSettingsFile no longer asks the core for the defaults')
      if (!/values: defaults\.values/.test(values)) return fail('the created file no longer stores the default values')
      return pass('ensureSettingsFile creates the file with the core defaults filled in')
    },
  },
  {
    id: 'webui.appearance-options',
    basis: { file: 'INSTRUCTIONS/webui.md', line: 36, anchor: '外观：目前有流体和简洁' },
    describe: 'the appearance setting still offers the fluid and minimal (简洁) styles',
    run(ctx) {
      const core = read(ctx, 'crates/wca-core/src/settings.rs')
      const at = core.indexOf('key: "webui.style"')
      if (at < 0) return fail('the webui.style setting is gone')
      const block = core.slice(at, at + 500)
      const options = block.match(/options: Some\(&\[([^\]]*)\]\)/)
      const values = options === null ? [] : [...options[1].matchAll(/"([^"]+)"/g)].map(match => match[1])
      for (const style of ['fluid', 'minimal']) {
        if (!values.includes(style)) return fail(`the appearance setting no longer offers ${style} (options: ${values.join(', ')})`)
      }
      return pass('webui.style offers fluid and minimal (简洁), defaulting to fluid')
    },
  },
  {
    id: 'webui.hooks-configurable',
    basis: { file: 'INSTRUCTIONS/webui.md', line: 37, anchor: '插口：允许调整插口的配置' },
    describe: 'the hook settings block has named items and labels the panel can show',
    run(ctx) {
      const schema = read(ctx, 'src/shared/settings/hooks-schema.js')
      if (schema === '') return fail('src/shared/settings/hooks-schema.js is missing, so hooks are not settings')
      for (const field of ['items', 'labels']) {
        if (!new RegExp(`['"]${field}['"]`).test(schema)) return fail(`the hooks settings block lost its ${field} field`)
      }
      if (!schema.includes('BUILTIN_ROWS')) return fail('the hooks schema no longer knows the non-editable builtin rows')
      return pass('hooks are a named settings block with labels, including the non-editable builtin rows')
    },
  },
]
