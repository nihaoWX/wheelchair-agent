/** The write side: render/sync the profiles, migrate the legacy directories and install the overlays. */
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  LEGACY_SUPERAGENT_PROFILE_ID,
  LEGACY_WCA_TUI_PROFILE_ID,
  PANEL_OVERLAY_FILE,
  PROFILE_IDS,
  PROFILE_PATCH_FILE,
  SPV_WEB_OVERLAY_FILE,
  WCA_PROFILE_ID,
  WCA_SPV_TUI_PROFILE_ID,
  WCA_SPV_WEB_PROFILE_ID,
  WCA_SUBSPV_PROFILE_ID,
  jsonText,
  readJson,
  readPackageOrNull,
  readProfileTemplates,
  readText,
  renderPatch,
  renderProfilePackage,
  resolveDataRoot,
  resolveDshHome,
  resolvePanelOverlayTemplate,
  resolveSpvSurface,
  resolveSpvWebOverlayTemplate,
  resolveSpvWebPort,
  templateDependencies,
  writeIfChanged,
} from './render.js'
import { isLegacySuperagentTarget, superagentSource } from './superagent-source.js'
import { diffProfileBundles } from './bundles.js'
import { applyLinks, desiredLinks } from './links.js'

/**
 * Keep fields a person added to the profile's package.json (extra metadata, cordis config); the fields
 * this tool owns win, and unknown `dsh`/`dsh.profile` keys survive.
 */
function preserveUserFields(rendered, current) {
  return {
    ...current,
    name: rendered.name,
    private: rendered.private,
    dependencies: rendered.dependencies,
    dsh: {
      ...(current?.dsh ?? {}),
      ...rendered.dsh,
      profile: {
        ...(current?.dsh?.profile ?? {}),
        ...rendered.dsh.profile,
        bundles: rendered.dsh.profile.bundles,
      },
    },
  }
}

function syncOneProfile({ id, dshHome, env, template, stateDir, port, presetDir, notes, problems }) {
  const dir = join(dshHome, 'profiles', id)
  const existed = existsSync(dir)
  const current = existed ? readPackageOrNull(join(dir, 'package.json')) : null
  const preservedDependencies =
    current?.dependencies !== null &&
    typeof current?.dependencies === 'object' &&
    !Array.isArray(current?.dependencies) &&
    Object.keys(current.dependencies).length > 0
      ? { ...current.dependencies }
      : null
  // Preserved values win for ordinary dependencies. A `link:` dependency the template declares but
  // the profile never had is still restored: without its row `desiredLinks` never wants the symlink,
  // and the profile stays broken (the `wca-spv-tui` `wheelchair-agent` row added in #174). Repairing
  // an *existing* link is the `dsh-superagent` block below, which keeps a person's custom checkout.
  const templateDeps = templateDependencies(template, { env, profileDir: existed ? dir : null })
  let dependencies = preservedDependencies ?? templateDeps
  if (preservedDependencies !== null) {
    for (const [name, spec] of Object.entries(templateDeps)) {
      if (spec.startsWith('link:') && !(name in dependencies)) dependencies = { ...dependencies, [name]: spec }
    }
  }
  // dsh-superagent is vendored now: a preserved link that is a placeholder, dangling or still points at
  // the pre-vendoring ~/opt clone is re-rendered to the vendored checkout. Any other existing link is the
  // person's own choice and survives. This runs even when dependencies are preserved, which is why an
  // install migrates an old profile instead of leaving it where template rendering would never look.
  if (Object.hasOwn(template.manifest.dependencies ?? {}, 'dsh-superagent')) {
    const spec = dependencies['dsh-superagent']
    let repoint = typeof spec !== 'string' || spec === 'link:@DSH_SUPERAGENT@'
    if (!repoint && spec.startsWith('link:')) {
      const target = spec.slice('link:'.length)
      repoint = !existsSync(target) || isLegacySuperagentTarget(target, { env })
    }
    if (repoint) dependencies = { ...dependencies, 'dsh-superagent': `link:${superagentSource({ env, profileDir: existed ? dir : null })}` }
  }
  // A profile is the person's too: keep bundle rows they added by hand (a third-party dsh plugin) while
  // restoring the template rows and order. A new profile starts from the template alone.
  const currentBundles = Array.isArray(current?.dsh?.profile?.bundles)
    ? current.dsh.profile.bundles.filter(name => typeof name === 'string')
    : null
  const bundleDiff = currentBundles === null ? null : diffProfileBundles(template.bundles, currentBundles)
  const bundles = bundleDiff === null ? [...template.bundles] : bundleDiff.merged
  const desired = desiredLinks({ id, dir, dshHome, dependencies })

  if (!existed && desired.critical) {
    problems.push(...desired.problems)
    notes.push(`profile "${id}" was not created; fix the problem above and rerun the install`)
    return { id, dir, skipped: true, created: false, bundleCount: template.bundles.length, links: [] }
  }

  if (!existed) mkdirSync(join(dir, 'node_modules'), { recursive: true })

  const rendered = renderProfilePackage(template, dependencies, bundles)
  const packageChanged = writeIfChanged(
    join(dir, 'package.json'),
    jsonText(current === null ? rendered : preserveUserFields(rendered, current)),
  )
  const patchChanged = writeIfChanged(
    join(dir, PROFILE_PATCH_FILE),
    renderPatch(template.patch, { stateDir, port, presetDir }),
  )
  if (!existsSync(join(dir, 'cordis.yml'))) writeIfChanged(join(dir, 'cordis.yml'), '[]\n')

  problems.push(...desired.problems)
  const links = applyLinks({ profileId: id, dir, links: desired.links, problems, env })
  if (bundleDiff !== null && bundleDiff.extras.length > 0) {
    notes.push(
      `profile "${id}" keeps ${bundleDiff.extras.length} extra bundle(s) added by hand: ${bundleDiff.extras.join(', ')}`,
    )
  }
  return {
    id,
    dir,
    skipped: false,
    created: !existed,
    packageChanged,
    patchChanged,
    bundleCount: bundles.length,
    links,
  }
}

/**
 * One-time move of the single-deployment profile: `profiles/superagent` becomes `profiles/wca` whole,
 * so every node_modules link and the webui package move with it. Both present is not an error: the
 * new profile is used and the old one is only reported.
 */
function migrateLegacySuperagent({ dshHome, report }) {
  const target = join(dshHome, 'profiles', WCA_PROFILE_ID)
  const legacy = join(dshHome, 'profiles', LEGACY_SUPERAGENT_PROFILE_ID)
  if (existsSync(target)) {
    if (existsSync(legacy)) {
      report.notes.push(
        `profiles/${LEGACY_SUPERAGENT_PROFILE_ID} still exists; the deployments now use "wca" and the old ` +
          'profile is unused (it can be deleted by hand)',
      )
    }
    return
  }
  if (!existsSync(legacy)) return
  renameSync(legacy, target)
  report.migratedFrom = LEGACY_SUPERAGENT_PROFILE_ID
}

/**
 * One-time move of the renamed terminal profile: `profiles/wca-tui` becomes
 * `profiles/wca-spv-tui` whole, so `profile-links.json` moves with it. Both present is not an
 * error: the new profile is used and the old one is only reported.
 */
function migrateLegacyWcaTui({ dshHome, report }) {
  const target = join(dshHome, 'profiles', WCA_SPV_TUI_PROFILE_ID)
  const legacy = join(dshHome, 'profiles', LEGACY_WCA_TUI_PROFILE_ID)
  if (existsSync(target)) {
    if (existsSync(legacy)) {
      report.notes.push(
        `profiles/${LEGACY_WCA_TUI_PROFILE_ID} still exists; the spv session now uses "wca-spv-tui" and the ` +
          'old profile is unused (it can be deleted by hand)',
      )
    }
    return
  }
  if (!existsSync(legacy)) return
  renameSync(legacy, target)
  report.tuiMigrated = true
  report.notes.push(
    `moved the spv terminal profile from ${LEGACY_WCA_TUI_PROFILE_ID} to ${WCA_SPV_TUI_PROFILE_ID}`,
  )
}

/**
 * Align the self-built profiles, the deployment registry and the overlays with the templates.
 * All four profiles are always written: `spv.surface` only selects which host `wheelchair-agent spv`
 * starts (the terminal `wca-spv-tui` or the browser `wca-spv-web`), never what is installed. The
 * `wca-spv-web` patch takes its port from `spv.webPort`; the other profiles keep the service port.
 * Always writes; the CLI and install.sh are the only callers.
 */
function syncProfiles(options = {}) {
  const env = options.env ?? process.env
  const dshHome = resolveDshHome({ dshHome: options.dshHome, env })
  const dataRoot = resolveDataRoot({ dataRoot: options.dataRoot, env })
  const stateDir = resolve(
    String(options.stateDir ?? env.DSH_SUPERAGENT_STATE_DIR ?? join(dshHome, 'state', 'superagent')),
  )
  const port = Number(options.port ?? env.DSH_SUPERAGENT_PORT ?? 3082)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid service port ${JSON.stringify(port)}`)
  const surface = resolveSpvSurface({ dataRoot, env, surface: options.surface })
  const webPort = resolveSpvWebPort({ dataRoot, env, webPort: options.webPort })
  const templates = readProfileTemplates({ templateDir: options.templateDir })
  const ids = PROFILE_IDS
  const report = {
    dshHome,
    dataRoot,
    stateDir,
    port,
    webPort,
    surface,
    migratedFrom: null,
    tuiMigrated: false,
    profiles: {},
    registry: null,
    panelOverlay: null,
    spvWebOverlay: null,
    problems: [],
    notes: [],
    changed: false,
  }
  migrateLegacySuperagent({ dshHome, report })
  migrateLegacyWcaTui({ dshHome, report })
  for (const id of ids) {
    report.profiles[id] = syncOneProfile({
      id,
      dshHome,
      env,
      template: templates.profiles[id],
      stateDir,
      presetDir: options.presetDir,
      port: id === WCA_SPV_WEB_PROFILE_ID ? webPort : port,
      notes: report.notes,
      problems: report.problems,
    })
  }
  report.registry = migrateDeploymentRegistry({ dataRoot })
  report.problems.push(...report.registry.problems)
  const panelSource = resolvePanelOverlayTemplate({ panelOverlay: options.panelOverlay, templateDir: templates.dir })
  report.panelOverlay = writePanelOverlay({ dataRoot, source: panelSource })
  const spvSource = resolveSpvWebOverlayTemplate({ spvWebOverlay: options.spvWebOverlay, templateDir: templates.dir })
  report.spvWebOverlay = writeSpvWebOverlay({ dataRoot, source: spvSource })
  const touched = Object.values(report.profiles)
  report.changed =
    report.migratedFrom !== null ||
    report.tuiMigrated ||
    report.registry.changed ||
    report.panelOverlay.changed ||
    report.spvWebOverlay.changed ||
    touched.some(
      profile =>
        profile.created ||
        profile.packageChanged ||
        profile.patchChanged ||
        (profile.links?.linked?.length ?? 0) > 0 ||
        (profile.links?.pruned?.length ?? 0) > 0,
    )
  return report
}

/**
 * Point every deployment at `wca`. The entries are the operator's file, so this only rewrites the
 * `profile` field (all other values, including their order, stay byte-identical) and refuses to touch
 * a file it cannot parse.
 */
function migrateDeploymentRegistry({ dataRoot }) {
  const file = join(dataRoot, 'deployments.json')
  if (!existsSync(file)) return { file, exists: false, changed: false, entries: 0, problems: [] }
  let value
  try {
    value = readJson(file)
  } catch (error) {
    return {
      file,
      exists: true,
      changed: false,
      entries: 0,
      problems: [
        {
          problem: `the deployment registry at ${file} is not valid JSON (${error?.message ?? error})`,
          fix: 'fix it by hand; profiles sync never rewrites a broken registry',
        },
      ],
    }
  }
  if (value === null || typeof value !== 'object' || !Array.isArray(value.deployments)) {
    return {
      file,
      exists: true,
      changed: false,
      entries: 0,
      problems: [
        {
          problem: `the deployment registry at ${file} must hold a "deployments" list`,
          fix: 'fix it by hand; profiles sync never rewrites a broken registry',
        },
      ],
    }
  }
  let changed = false
  for (const entry of value.deployments) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (typeof entry.profile === 'string' && entry.profile !== WCA_PROFILE_ID) {
      entry.profile = WCA_PROFILE_ID
      changed = true
    }
  }
  if (changed) writeIfChanged(file, jsonText(value))
  return { file, exists: true, changed, entries: value.deployments.length, problems: [] }
}

/** Install `<data root>/deployments/panel.yml` (the panel overlay) from its template, write-if-changed. */
function writePanelOverlay({ dataRoot, source }) {
  const file = join(dataRoot, 'deployments', PANEL_OVERLAY_FILE)
  const changed = writeIfChanged(file, readText(source))
  return { file, changed }
}

/** Install `<data root>/deployments/spv.yml` (the SPV browser-host overlay), write-if-changed. */
function writeSpvWebOverlay({ dataRoot, source }) {
  const file = join(dataRoot, 'deployments', SPV_WEB_OVERLAY_FILE)
  const changed = writeIfChanged(file, readText(source))
  return { file, changed }
}

export { syncProfiles, migrateDeploymentRegistry, writePanelOverlay, writeSpvWebOverlay }
