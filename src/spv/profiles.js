/**
 * The self-built dsh profiles.
 *
 * `wca` is the browser surface: dsh-web-app plus the dsh-superagent orchestrator, the Command Code
 * model route, the wheelchair-agent webui and the `spv` Source. The panel and every deployment
 * instance share this one profile; a deployment only overlays its port/stateDir/queueDir, and the
 * panel overlays the same profile with the deployment-only rows disabled (`deployments/panel.yml`).
 *
 * `wca-spv-tui` is the terminal surface: the dsh-tui bundle over dsh-base, used by the `spv` session.
 * `wca-spv-web` is the browser-shaped SPV host: dsh-web-app plus the wheelchair-agent SPV plugin rows,
 * without dsh-superagent or the webui. All four profiles are always installed; the `spv.surface`
 * setting only picks which of the two SPV profiles the `spv` command starts (tui or web).
 *
 * All profiles are rendered from `preset/profiles/*.{package.json,patch.yml}`; the link targets are
 * resolved from the machine (an existing profile, `DSH_SUPERAGENT_PLUGIN_DIR`, the vendored
 * `dsh-superagent/`), never hardcoded. `profiles sync` is idempotent; `profiles check` is read-only and prints copy-paste fixes.
 *
 * The one-time migration is a whole-directory `mv`: `profiles/superagent` becomes `profiles/wca`, so
 * the dsh-superagent link, the wheelchair-agent link and the webui package move with it. The terminal
 * profile's former name `wca-tui` is likewise moved whole to `wca-spv-tui`, carrying
 * `profile-links.json`. Old profiles (`superagent`, `wca-tui`, `wheelchair-agent`, `panel`) are never
 * deleted here; `check` only reports that no deployment uses them.
 *
 * The implementation is split by direction under `profiles/`; this file stays the explicit facade and
 * the `node src/spv/profiles.js sync|check` entry point:
 *   - `profiles/render.js`：profile ids/文件名、模板定位、依赖路径解析与文本/JSON 辅助；
 *   - `profiles/links.js`：每个 profile 需要的 symlink 以及 `profile-links.json` 记录；
 *   - `profiles/migrate.js`：写侧——渲染/同步 profile、迁移旧目录、安装两个 overlay；
 *   - `profiles/check.js`：只读检查 `checkProfiles` 与两份报告格式化。
 *
 * Run `node src/spv/profiles.js sync|check --dsh-home ~/.dsh --data-root ~/.wheelchair-agent`.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatCheckReport, formatSyncReport, checkProfiles } from './profiles/check.js'
import { migrateDeploymentRegistry, syncProfiles, writePanelOverlay, writeSpvWebOverlay } from './profiles/migrate.js'
import {
  LEGACY_PANEL_PROFILE_IDS,
  LEGACY_SUPERAGENT_PROFILE_ID,
  LEGACY_WCA_TUI_PROFILE_ID,
  PANEL_DISABLED_IDS,
  PANEL_OVERLAY_FILE,
  PROFILE_IDS,
  PROFILE_LINKS_FILE,
  PROFILE_PATCH_FILE,
  PROFILE_TEMPLATES,
  SPV_SURFACE_ENV,
  SPV_SURFACE_SETTING,
  SPV_WEB_OVERLAY_FILE,
  WCA_PROFILE_ID,
  WCA_SPV_TUI_PROFILE_ID,
  WCA_SPV_WEB_PROFILE_ID,
  WCA_SUBSPV_PROFILE_ID,
  SUBSPV_PROFILE_IDS,
  readProfileTemplates,
  renderProfilePackage,
  resolveDataRoot,
  resolveDshHome,
  resolvePanelOverlayTemplate,
  resolveSpvSurface,
  resolveSpvWebOverlayTemplate,
  resolveTemplateDir,
  wheelchairAgentSource,
} from './profiles/render.js'
import { superagentSource } from './profiles/superagent-source.js'

export {
  LEGACY_PANEL_PROFILE_IDS,
  LEGACY_SUPERAGENT_PROFILE_ID,
  LEGACY_WCA_TUI_PROFILE_ID,
  PANEL_DISABLED_IDS,
  PANEL_OVERLAY_FILE,
  PROFILE_IDS,
  PROFILE_LINKS_FILE,
  PROFILE_PATCH_FILE,
  PROFILE_TEMPLATES,
  SPV_SURFACE_ENV,
  SPV_SURFACE_SETTING,
  SPV_WEB_OVERLAY_FILE,
  WCA_PROFILE_ID,
  WCA_SPV_TUI_PROFILE_ID,
  WCA_SPV_WEB_PROFILE_ID,
  WCA_SUBSPV_PROFILE_ID,
  SUBSPV_PROFILE_IDS,
  readProfileTemplates,
  renderProfilePackage,
  resolveDataRoot,
  resolveDshHome,
  resolvePanelOverlayTemplate,
  resolveSpvSurface,
  resolveSpvWebOverlayTemplate,
  resolveTemplateDir,
  superagentSource,
  wheelchairAgentSource,
}
export {
  checkProfiles,
  formatCheckReport,
  formatSyncReport,
  migrateDeploymentRegistry,
  syncProfiles,
  writePanelOverlay,
  writeSpvWebOverlay,
}

function cliValue(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`)
  return value
}

function main(argv) {
  const action = argv[0]
  if (action !== 'sync' && action !== 'check') {
    process.stderr.write('usage: node src/spv/profiles.js <sync|check> [--dsh-home <dir>] [--data-root <dir>] [--template-dir <dir>] [--panel-overlay <file>] [--spv-overlay <file>] [--state-dir <dir>] [--preset-dir <dir>] [--port <n>] [--surface tui|web]\n')
    return 2
  }
  const options = {
    dshHome: cliValue(argv, '--dsh-home'),
    dataRoot: cliValue(argv, '--data-root'),
    templateDir: cliValue(argv, '--template-dir'),
    panelOverlay: cliValue(argv, '--panel-overlay'),
    spvWebOverlay: cliValue(argv, '--spv-overlay'),
    stateDir: cliValue(argv, '--state-dir'),
    presetDir: cliValue(argv, '--preset-dir'),
    port: cliValue(argv, '--port'),
    surface: cliValue(argv, '--surface'),
  }
  try {
    if (action === 'sync') {
      const report = syncProfiles(options)
      process.stdout.write(`${formatSyncReport(report)}\n`)
      return report.problems.length === 0 ? 0 : 1
    }
    const report = checkProfiles(options)
    process.stdout.write(`${formatCheckReport(report)}\n`)
    return report.ok ? 0 : 1
  } catch (error) {
    process.stderr.write(`profiles: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}


