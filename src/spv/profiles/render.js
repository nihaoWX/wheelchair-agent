/**
 * Profile spec and renderer: ids, file names, template lookup, path resolution and the text/JSON
 * helpers they all share. Pure read-side except `writeIfChanged`, which every writer below uses.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The browser-surface profile that every deployment and the panel share. */
const WCA_PROFILE_ID = 'wca'
/** The terminal-surface profile used by the `spv` session. */
const WCA_SPV_TUI_PROFILE_ID = 'wca-spv-tui'
/** The browser-shaped SPV host, installed always and started while `spv.surface` is `web`. */
const WCA_SPV_WEB_PROFILE_ID = 'wca-spv-web'
const WCA_SUBSPV_PROFILE_ID = 'wca-subspv'
/** The self-built profiles, in migration/sync order. */
const PROFILE_IDS = [WCA_PROFILE_ID, WCA_SPV_TUI_PROFILE_ID, WCA_SPV_WEB_PROFILE_ID, WCA_SUBSPV_PROFILE_ID]
// The subspv host profile is independent of `spv.surface`: a subspv project is served by its own host
// process whether the operator drives the SPV from the terminal or the browser.
const SUBSPV_PROFILE_IDS = [WCA_SUBSPV_PROFILE_ID]
/** Settings key that picks the SPV surface: `tui` (default) or `web`. */
const SPV_SURFACE_SETTING = 'spv.surface'
/** Environment seam for `spv.surface`, used by install.sh and tests to avoid reading settings. */
const SPV_SURFACE_ENV = 'WHEELCHAIR_AGENT_SPV_SURFACE'
/** Settings key that owns the SPV browser port; it is the one source for the web patch's service port. */
const SPV_WEB_PORT_SETTING = 'spv.webPort'
/** Environment seam for `spv.webPort`, used by tests and by a one-off install to avoid reading settings. */
const SPV_WEB_PORT_ENV = 'WHEELCHAIR_SPV_WEB_PORT'
/** The schema default for `spv.webPort`. */
const DEFAULT_SPV_WEB_PORT = 3081
/** The single-deployment profile that `wca` replaces. */
const LEGACY_SUPERAGENT_PROFILE_ID = 'superagent'
/** The terminal profile's former name, moved to `wca-spv-tui` in one piece. */
const LEGACY_WCA_TUI_PROFILE_ID = 'wca-tui'
/** Profiles that only ever held a mirror/panel and are now unused. */
const LEGACY_PANEL_PROFILE_IDS = ['wheelchair-agent', 'panel']
/** Per-profile patch file. */
const PROFILE_PATCH_FILE = 'cordis.patch.yml'
/** Records which symlinks this module created, so a later sync can recycle them. */
const PROFILE_LINKS_FILE = 'profile-links.json'
/** The panel overlay installed under `<data root>/deployments/`. */
const PANEL_OVERLAY_FILE = 'panel.yml'
/** The SPV browser-host overlay installed under `<data root>/deployments/`. */
const SPV_WEB_OVERLAY_FILE = 'spv.yml'
/** Rows the panel overlay must switch off. */
const PANEL_DISABLED_IDS = [
  'dsh-superagent',
  'dsh-superagent-worker-preset',
  'dsh-superagent-router-preset',
  'wheelchair-spv',
]

/** Template files, keyed by profile id. */
const PROFILE_TEMPLATES = {
  [WCA_PROFILE_ID]: { package: 'wca.package.json', patch: 'wca.patch.yml' },
  [WCA_SPV_TUI_PROFILE_ID]: { package: 'wca-spv-tui.package.json', patch: 'wca-spv-tui.patch.yml' },
  [WCA_SPV_WEB_PROFILE_ID]: { package: 'wca-spv-web.package.json', patch: 'wca-spv-web.patch.yml' },
  [WCA_SUBSPV_PROFILE_ID]: { package: 'wca-subspv.package.json', patch: 'wca-subspv.patch.yml' },
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(MODULE_DIR, '..', '..', '..')
const DSH_SUPERAGENT_PLACEHOLDER = 'link:@DSH_SUPERAGENT@'
const WHEELCHAIR_AGENT_PLACEHOLDER = 'link:@WHEELCHAIR_AGENT@'

function homeOf(env) {
  return env.HOME || homedir()
}

function expandHome(value, env) {
  const home = homeOf(env)
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

/** Resolve the dsh home: explicit argument, `$DSH_HOME`, then `$HOME/.dsh`. */
function resolveDshHome({ dshHome, env = process.env } = {}) {
  const value = dshHome ?? env.DSH_HOME ?? join(homeOf(env), '.dsh')
  return resolve(expandHome(String(value), env))
}

/** Resolve the operator's data root: explicit argument, `$WHEELCHAIR_AGENT_HOME`, then `$HOME/.wheelchair-agent`. */
function resolveDataRoot({ dataRoot, env = process.env } = {}) {
  const value = dataRoot ?? env.WHEELCHAIR_AGENT_HOME ?? join(homeOf(env), '.wheelchair-agent')
  return resolve(expandHome(String(value), env))
}

/**
 * Which SPV surface is configured: `tui` (default) or `web`.
 *
 * The setting lives in the Rust settings table (`spv.surface`), but this module only reads the value
 * from `<data root>/settings.json` (the same file `readOnlyPanelPort` reads), so `profiles check` stays
 * read-only and does not need the native core. An explicit option or the
 * `WHEELCHAIR_AGENT_SPV_SURFACE` seam wins over the file; `install.sh` and the tests use the seam.
 */
function resolveSpvSurface({ dataRoot, env = process.env, surface } = {}) {
  const explicit = surface ?? env[SPV_SURFACE_ENV]
  if (explicit !== undefined && explicit !== null && String(explicit) !== '') {
    const value = String(explicit).trim()
    if (value !== 'tui' && value !== 'web') {
      throw new Error(`invalid ${SPV_SURFACE_SETTING} ${JSON.stringify(value)}: expected "tui" or "web"`)
    }
    return value
  }
  const root = resolveDataRoot({ dataRoot, env })
  const file = join(root, 'settings.json')
  if (!existsSync(file)) return 'tui'
  let settings
  try {
    settings = readJson(file)
  } catch {
    return 'tui'
  }
  return settings?.values?.[SPV_SURFACE_SETTING] === 'web' ? 'web' : 'tui'
}

/** Parse one `spv.webPort` value (option, env or settings.json); `source` names where it came from. */
function parseSpvWebPort(value, source) {
  const text = typeof value === 'number' ? String(value) : String(value).trim()
  const port = Number(text)
  if (!/^[0-9]+$/.test(text) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `invalid ${SPV_WEB_PORT_SETTING} ${JSON.stringify(value)} ${source}: expected an integer between 1 and 65535`,
    )
  }
  return port
}

/**
 * The port the `wca-spv-web` patch renders: an explicit option, then `$WHEELCHAIR_SPV_WEB_PORT`, then
 * `<data root>/settings.json` values['spv.webPort'], then the schema default 3081.
 *
 * `spv.webPort` is owned by the Rust settings schema; this module reads the JSON file directly so
 * `profiles check` stays read-only and does not need the native core. A broken or missing file is the
 * default (a fresh install has no settings yet); an invalid option or env value is a loud error. The
 * file value is parsed defensively too: the schema already constrains it, and a hand-edited bad value
 * must not stop an install from rendering the other three profiles.
 */
function resolveSpvWebPort({ dataRoot, env = process.env, webPort } = {}) {
  const explicit = webPort ?? env[SPV_WEB_PORT_ENV]
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
    const source = webPort !== undefined && webPort !== null ? '(webPort)' : `(${SPV_WEB_PORT_ENV})`
    return parseSpvWebPort(explicit, source)
  }
  const root = resolveDataRoot({ dataRoot, env })
  const file = join(root, 'settings.json')
  if (!existsSync(file)) return DEFAULT_SPV_WEB_PORT
  let settings
  try {
    settings = readJson(file)
  } catch {
    return DEFAULT_SPV_WEB_PORT
  }
  const value = settings?.values?.[SPV_WEB_PORT_SETTING]
  if (value === undefined || value === null) return DEFAULT_SPV_WEB_PORT
  try {
    return parseSpvWebPort(value, `in ${file}`)
  } catch {
    return DEFAULT_SPV_WEB_PORT
  }
}

function readText(file) {
  return readFileSync(file, 'utf8')
}

function readJson(file) {
  return JSON.parse(readText(file))
}

function writeIfChanged(file, text) {
  if (existsSync(file) && readText(file) === text) return false
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp.${process.pid}`
  try {
    writeFileSync(temporary, text, { mode: 0o644 })
    chmodSync(temporary, 0o644)
    renameSync(temporary, file)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The write may have failed before the temporary file existed.
    }
    throw error
  }
  return true
}

/** Stable JSON text: two-space indent and one trailing newline, like the rest of the data files. */
function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** Find `<root>/preset/profiles` (checkout) or `<root>/profiles` (installed preset). */
function resolveTemplateDir({ templateDir } = {}) {
  const candidates = templateDir
    ? [resolve(String(templateDir))]
    : [join(PACKAGE_ROOT, 'preset', 'profiles'), join(PACKAGE_ROOT, 'profiles')]
  for (const dir of candidates) {
    if (existsSync(join(dir, PROFILE_TEMPLATES[WCA_PROFILE_ID].package))) return dir
  }
  throw new Error(
    `the profile templates are missing: looked for ${candidates.join(', ')}. ` +
      'fix: run "bash install.sh" from the wheelchair-agent checkout',
  )
}

/** Find the panel overlay template next to the profile templates (installed) or in `preset/`. */
function resolvePanelOverlayTemplate({ panelOverlay, templateDir } = {}) {
  const candidates = []
  if (panelOverlay) candidates.push(resolve(String(panelOverlay)))
  if (templateDir) candidates.push(join(dirname(resolve(String(templateDir))), 'panel.patch.yml'))
  candidates.push(join(PACKAGE_ROOT, 'preset', 'panel.patch.yml'), join(PACKAGE_ROOT, 'panel.patch.yml'))
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  throw new Error(
    `the panel overlay template is missing: looked for ${candidates.join(', ')}. ` +
      'fix: run "bash install.sh" from the wheelchair-agent checkout',
  )
}

/**
 * Find the SPV browser overlay template next to the profile templates (installed) or in `preset/`.
 */
function resolveSpvWebOverlayTemplate({ spvWebOverlay, templateDir } = {}) {
  const candidates = []
  if (spvWebOverlay) candidates.push(resolve(String(spvWebOverlay)))
  if (templateDir) candidates.push(join(dirname(resolve(String(templateDir))), 'spv-web.patch.yml'))
  candidates.push(join(PACKAGE_ROOT, 'preset', 'spv-web.patch.yml'), join(PACKAGE_ROOT, 'spv-web.patch.yml'))
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  throw new Error(
    `the SPV browser overlay template is missing: looked for ${candidates.join(', ')}. ` +
      'fix: run "bash install.sh" from the wheelchair-agent checkout',
  )
}

/**
 * Read and validate the profile templates. The patch text is returned verbatim; placeholders are
 * rendered per profile by {@link renderPatch}.
 */
function readProfileTemplates({ templateDir } = {}) {
  const dir = resolveTemplateDir({ templateDir })
  const profiles = {}
  for (const id of PROFILE_IDS) {
    const files = PROFILE_TEMPLATES[id]
    const packageFile = join(dir, files.package)
    const patchFile = join(dir, files.patch)
    if (!existsSync(packageFile)) throw new Error(`the ${id} profile template is missing at ${packageFile}`)
    if (!existsSync(patchFile)) throw new Error(`the ${id} profile patch template is missing at ${patchFile}`)
    let manifest
    try {
      manifest = readJson(packageFile)
    } catch (error) {
      throw new Error(`the ${id} profile template at ${packageFile} is not valid JSON (${error?.message ?? error})`)
    }
    const bundles = manifest?.dsh?.profile?.bundles
    if (typeof manifest?.name !== 'string' || !Array.isArray(bundles) || bundles.length === 0) {
      throw new Error(
        `the ${id} profile template at ${packageFile} must declare "name" and a non-empty ` +
          '"dsh.profile.bundles" list',
      )
    }
    profiles[id] = { id, manifest, bundles: [...bundles], patch: readText(patchFile), packageFile, patchFile }
  }
  return { dir, profiles }
}

function pluginUrl(root, ...parts) {
  return pathToFileURL(join(root, ...parts)).href
}

/**
 * Render the `@...@` placeholders of one patch. `presetDir` is the installed preset that will own the
 * plugin files (install.sh passes it); without it the plugin URLs point at this package root, which is
 * what a checkout-only `profiles sync|check` needs.
 */
function renderPatch(text, { stateDir, port, presetDir }) {
  const root = presetDir ? resolve(String(presetDir)) : PACKAGE_ROOT
  return text
    .replaceAll('@STATE_DIR@', () => stateDir)
    .replaceAll('@SERVICE_PORT@', () => String(port))
    .replaceAll('@SPV_PLUGIN@', () => pluginUrl(root, 'src', 'spv', 'tools.js'))
    .replaceAll('@SPV_CRON_PLUGIN@', () => pluginUrl(root, 'src', 'spv', 'cron-plugin.js'))
    .replaceAll('@SPV_RESTART_COMMAND@', () => pluginUrl(root, 'src', 'spv', 'restart-command.js'))
    // The appended system prompt plugin (spv preset and the wca-spv-web whole-process profile).
    .replaceAll('@SPV_SYS_PROMPT_PLUGIN@', () => pluginUrl(root, 'src', 'spv', 'sys-prompt.js'))
}

/**
 * Render one profile's `package.json`: the template name/private/dsh block, the machine's dependency
 * values (preserved from the profile being migrated) and the merged bundle rows.
 */
function renderProfilePackage(template, dependencies, bundles = template.bundles) {
  const manifest = template.manifest
  return {
    name: manifest.name,
    private: manifest.private !== false,
    dependencies: { ...dependencies },
    dsh: {
      ...(manifest.dsh ?? {}),
      profile: {
        ...(manifest.dsh?.profile ?? {}),
        bundles: [...bundles],
      },
    },
  }
}

/** Where the dsh-superagent package lives: the existing link, the env seam, then the usual checkout. */
function superagentSource({ env = process.env, profileDir } = {}) {
  if (profileDir) {
    const file = join(profileDir, 'package.json')
    if (existsSync(file)) {
      try {
        const spec = readJson(file)?.dependencies?.['dsh-superagent']
        if (typeof spec === 'string' && spec.startsWith('link:')) {
          const target = spec.slice('link:'.length)
          if (target !== DSH_SUPERAGENT_PLACEHOLDER && target !== '') return resolve(expandHome(target, env))
        }
      } catch {
        // A broken package.json is reported by the caller; fall through to the machine default.
      }
    }
  }
  const configured = env.DSH_SUPERAGENT_PLUGIN_DIR
  if (configured) return resolve(expandHome(String(configured), env))
  return join(homeOf(env), 'opt', 'dsh-plugins', 'dsh-superagent')
}

/**
 * Where the wheelchair-agent package lives: an existing profile's link, the env seam, the usual
 * checkout, then this module's own package root (the checkout when run from `src/spv/profiles.js`).
 */
function wheelchairAgentSource({ env = process.env, profileDir } = {}) {
  if (profileDir) {
    const file = join(profileDir, 'package.json')
    if (existsSync(file)) {
      try {
        const spec = readJson(file)?.dependencies?.['wheelchair-agent']
        if (typeof spec === 'string' && spec.startsWith('link:')) {
          const target = spec.slice('link:'.length)
          if (target !== WHEELCHAIR_AGENT_PLACEHOLDER && target !== '') return resolve(expandHome(target, env))
        }
      } catch {
        // A broken package.json is reported by the caller; fall through to the machine default.
      }
    }
  }
  const configured = env.DSH_WHEELCHAIR_AGENT_DIR
  if (configured) return resolve(expandHome(String(configured), env))
  const checkout = join(homeOf(env), 'bioagentforge', 'tools', 'wheelchair-agent')
  if (existsSync(checkout)) return checkout
  return PACKAGE_ROOT
}

function templateDependencies(template, { env, profileDir }) {
  const source = template.manifest.dependencies ?? {}
  const rendered = {}
  for (const [name, spec] of Object.entries(source)) {
    if (spec === DSH_SUPERAGENT_PLACEHOLDER) {
      rendered[name] = `link:${superagentSource({ env, profileDir })}`
    } else if (spec === WHEELCHAIR_AGENT_PLACEHOLDER) {
      rendered[name] = `link:${wheelchairAgentSource({ env, profileDir })}`
    } else {
      rendered[name] = spec
    }
  }
  return rendered
}

function readPackageOrNull(file) {
  if (!existsSync(file)) return null
  try {
    return readJson(file)
  } catch {
    return null
  }
}

export {
  WCA_PROFILE_ID,
  WCA_SPV_TUI_PROFILE_ID,
  WCA_SPV_WEB_PROFILE_ID,
  WCA_SUBSPV_PROFILE_ID,
  PROFILE_IDS,
  SUBSPV_PROFILE_IDS,
  SPV_SURFACE_SETTING,
  SPV_SURFACE_ENV,
  LEGACY_SUPERAGENT_PROFILE_ID,
  LEGACY_WCA_TUI_PROFILE_ID,
  LEGACY_PANEL_PROFILE_IDS,
  PROFILE_PATCH_FILE,
  PROFILE_LINKS_FILE,
  PANEL_OVERLAY_FILE,
  SPV_WEB_OVERLAY_FILE,
  PANEL_DISABLED_IDS,
  PROFILE_TEMPLATES,
  resolveDshHome,
  resolveDataRoot,
  resolveSpvSurface,
  resolveSpvWebPort,
  resolveTemplateDir,
  resolvePanelOverlayTemplate,
  resolveSpvWebOverlayTemplate,
  readProfileTemplates,
  renderPatch,
  readPackageOrNull,
  renderProfilePackage,
  superagentSource,
  wheelchairAgentSource,
  readText,
  readJson,
  writeIfChanged,
  jsonText,
  templateDependencies,
}
