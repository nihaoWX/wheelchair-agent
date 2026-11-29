/**
 * 面板设置：`<root>/settings.json` 的显式门面（实现按职责拆在 `settings/`）。
 *
 * - `settings/specs.js`       值 schema（Rust core 的 `settings specs`，延迟代理）与校验原语；
 * - `settings/templates.js`   三个模板的内置文本、占位符声明、校验、渲染与磁盘形状；
 * - `settings/hooks-schema.js` 插口子块的默认值、字段校验、读盘容错与序列化（不执行脚本）；
 * - `settings/values.js`      读盘容错、默认值铺底、快照组装、乐观并发保存；
 * - `settings/http.js`        `/wheelchair-settings` 路由。
 *
 * 三层优先级（低 → 高）：内置默认 < 环境变量 < 插件 config < 设置文件；文件位置由 `home.js` 决定。
 * 纯 Node builtins；`install.sh` 把本文件、`home.js`、`hook-events.js` 与 `settings/` 子目录一起复制进
 * webui 包的 `lib/shared/`，它必须能单独存在。
 */
export { SETTINGS_FILE } from './home.js'
export {
  SETTINGS_VERSION,
  settingsFile,
  ensureSettingsFile,
  resolveSettings,
  defaultSettings,
  saveSettings,
} from './settings/values.js'
export { KEY_SPECS } from './settings/specs.js'
export { TEMPLATE_IDS, TEMPLATE_SPECS, validateTemplate, renderTemplate } from './settings/templates.js'
export {
  HOOK_TIMEOUT_DEFAULT,
  HOOK_TIMEOUT_CAP,
  HOOK_INTERVAL_DEFAULT,
  HOOK_INTERVAL_MAX,
  defaultHooks,
} from './settings/hooks-schema.js'
export { SETTINGS_PATH, createSettingsHandler } from './settings/http.js'
