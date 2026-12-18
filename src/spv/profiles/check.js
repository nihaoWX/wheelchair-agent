/** The read-only check and the two human-readable reports. */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LEGACY_PANEL_PROFILE_IDS,
  LEGACY_SUPERAGENT_PROFILE_ID,
  LEGACY_WCA_TUI_PROFILE_ID,
  PANEL_DISABLED_IDS,
  PANEL_OVERLAY_FILE,
  PROFILE_LINKS_FILE,
  PROFILE_PATCH_FILE,
  SPV_WEB_OVERLAY_FILE,
  WCA_PROFILE_ID,
  WCA_SPV_TUI_PROFILE_ID,
  WCA_SPV_WEB_PROFILE_ID,
  WCA_SUBSPV_PROFILE_ID,
  readJson,
  readPackageOrNull,
  readProfileTemplates,
  readText,
  renderPatch,
  resolveDataRoot,
  resolveDshHome,
  resolveSpvSurface,
  resolveSpvWebOverlayTemplate,
  resolveSpvWebPort,
  templateDependencies,
} from './render.js'
import { diffProfileBundles } from './bundles.js'
import { desiredLinks, existsAsSymlink, linkTarget, readLinkRecord } from './links.js'

const SPV_PLUGIN_FILES = ['tools.js', 'cron-plugin.js', 'restart-command.js', 'sys-prompt.js']

/** The distinct plugin-file roots a rendered patch names in its `file://…/src/spv/*.js` rows. */
function referencedPluginRoots(patchText) {
  const roots = new Set()
  for (const match of patchText.matchAll(/file:\/\/([^'"\s]+?)\/src\/spv\/[a-z-]+\.js/g)) {
    roots.add(fileURLToPath(`file://${match[1]}`))
  }
  return [...roots]
}

/** The plugin-file root a profile was rendered from, when every SPV plugin file it names still exists. */
function installedPluginBase(patchText) {
  const roots = referencedPluginRoots(patchText)
  if (roots.length !== 1) return undefined
  return SPV_PLUGIN_FILES.every(name => existsSync(join(roots[0], 'src', 'spv', name))) ? roots[0] : undefined
}

/** A problem when the patch names plugin files whose root no longer holds them; undefined when intact. */
function danglingPluginProblem({ id, patchFile, patchText, fix }) {
  const roots = referencedPluginRoots(patchText)
  if (roots.length === 0 || installedPluginBase(patchText) !== undefined) return undefined
  const details = roots
    .map(root => {
      const missing = SPV_PLUGIN_FILES.filter(name => !existsSync(join(root, 'src', 'spv', name)))
      return `${root}${missing.length > 0 ? ` (missing ${missing.join(', ')})` : ' (not a single SPV plugin root)'}`
    })
    .join('; ')
  return {
    problem: `profile "${id}": the plugin files referenced by ${patchFile} are missing under ${details}`,
    fix,
  }
}

function compareProfile({ id, dir, dshHome, env, template, stateDir, port, presetDir, notes = [] }) {
  const problems = []
  const fix = 'run "wheelchair-agent profiles sync"'
  if (!existsSync(dir)) {
    problems.push({ problem: `profile "${id}" is missing at ${dir}`, fix: 'run "bash install.sh" from the wheelchair-agent checkout' })
    return problems
  }
  const packageFile = join(dir, 'package.json')
  const current = readPackageOrNull(packageFile)
  if (current === null) {
    problems.push({ problem: `profile "${id}" has no readable package.json at ${packageFile}`, fix })
  } else {
    if (current.name !== template.manifest.name) {
      problems.push({ problem: `profile "${id}" is named ${JSON.stringify(current.name)}, expected ${JSON.stringify(template.manifest.name)}`, fix })
    }
    const bundles = current?.dsh?.profile?.bundles
    if (!Array.isArray(bundles) || bundles.some(name => typeof name !== 'string')) {
      problems.push({ problem: `profile "${id}" bundles are not a list of names`, fix })
    } else {
      // Extra rows are what a person installed by hand (a third-party dsh plugin), not drift: only a
      // lost template row or a reordering of the template rows is a problem.
      const diff = diffProfileBundles(template.bundles, bundles)
      if (diff.missing.length > 0) {
        problems.push({ problem: `profile "${id}" is missing template bundle(s): ${diff.missing.join(', ')}`, fix })
      }
      if (diff.outOfOrder) {
        problems.push({ problem: `profile "${id}" lists the template bundles in a different order`, fix })
      }
      if (diff.extras.length > 0) {
        notes.push(`profile "${id}" keeps ${diff.extras.length} extra bundle(s) added by hand: ${diff.extras.join(', ')}`)
      }
    }
  }
  const patchFile = join(dir, PROFILE_PATCH_FILE)
  if (!existsSync(patchFile)) {
    problems.push({ problem: `profile "${id}" has no ${PROFILE_PATCH_FILE}`, fix })
  } else {
    const currentPatch = readText(patchFile)
    const dangling = danglingPluginProblem({
      id,
      patchFile,
      patchText: currentPatch,
      fix: 'run "bash install.sh" from the wheelchair-agent checkout',
    })
    if (dangling !== undefined) {
      problems.push(dangling)
    } else if (
      currentPatch.trimEnd() !==
      // A profile rendered by install.sh from the checkout or from the installed preset differs only in
      // the plugin-file root. Follow the root the profile itself names while its files are intact, so
      // `install.sh --check` and `doctor` agree with either rendering.
      renderPatch(template.patch, { stateDir, port, presetDir: installedPluginBase(currentPatch) ?? presetDir })
        .trimEnd()
    ) {
      problems.push({ problem: `profile "${id}" patch does not match the template`, fix })
    }
  }
  if (!existsSync(join(dir, 'cordis.yml'))) problems.push({ problem: `profile "${id}" has no cordis.yml`, fix })

  // Judge links against what sync would restore, not against the profile's own surviving rows:
  // deriving the expectation from `current.dependencies` alone made a missing template `link:`
  // row invisible to both sync and check (the `wca-spv-tui` `wheelchair-agent` row, #174).
  const currentDependencies = current?.dependencies ?? {}
  const expectedDependencies = { ...currentDependencies }
  for (const [name, spec] of Object.entries(templateDependencies(template, { env, profileDir: dir }))) {
    if (spec.startsWith('link:') && !(name in expectedDependencies)) expectedDependencies[name] = spec
  }
  const desired = desiredLinks({ id, dir, dshHome, dependencies: expectedDependencies })
  problems.push(...desired.problems)
  const record = readLinkRecord(dir)
  for (const link of desired.links) {
    const path = join(dir, 'node_modules', link.name)
    if (!existsAsSymlink(path)) {
      problems.push({ problem: `profile "${id}": ${path} is missing`, fix })
      continue
    }
    if (linkTarget(path) !== resolve(link.target)) {
      problems.push({ problem: `profile "${id}": ${path} points elsewhere`, fix })
    }
    if (!record.linked.some(item => item.name === link.name && item.target === resolve(link.target))) {
      problems.push({
        problem: `profile "${id}": ${PROFILE_LINKS_FILE} does not record ${link.name}`,
        fix,
      })
    }
  }
  return problems
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function overlayDisables(text, id) {
  const lines = text.split('\n')
  const header = new RegExp(`^-\\s*id:\\s*${escapeRegExp(id)}\\s*$`)
  for (let index = 0; index < lines.length; index += 1) {
    if (!header.test(lines[index])) continue
    for (let next = index + 1; next < lines.length; next += 1) {
      if (/^- /.test(lines[next])) break
      if (/^\s+disabled:\s*true\s*(?:#.*)?$/.test(lines[next])) return true
    }
  }
  return false
}

function checkPanelOverlay({ dataRoot }) {
  const file = join(dataRoot, 'deployments', PANEL_OVERLAY_FILE)
  const fix = 'run "bash install.sh" from the wheelchair-agent checkout'
  if (!existsSync(file)) {
    return [{ problem: `the panel overlay is missing at ${file}`, fix }]
  }
  const text = readText(file)
  const problems = []
  for (const id of PANEL_DISABLED_IDS) {
    if (!overlayDisables(text, id)) {
      problems.push({ problem: `the panel overlay at ${file} does not disable ${JSON.stringify(id)}`, fix })
    }
  }
  return problems
}

function checkDeploymentRegistry({ dataRoot }) {
  const problems = []
  const notes = []
  const file = join(dataRoot, 'deployments.json')
  if (!existsSync(file)) {
    notes.push(`${file} does not exist yet; the first install registers the deployments`)
    return { problems, notes }
  }
  let value
  try {
    value = readJson(file)
  } catch (error) {
    problems.push({
      problem: `the deployment registry at ${file} is not valid JSON (${error?.message ?? error})`,
      fix: 'fix it by hand; profiles sync never rewrites a broken registry',
    })
    return { problems, notes }
  }
  const deployments = Array.isArray(value?.deployments) ? value.deployments : null
  if (deployments === null) {
    problems.push({ problem: `the deployment registry at ${file} must hold a "deployments" list`, fix: 'fix it by hand' })
    return { problems, notes }
  }
  const stale = deployments
    .filter(entry => entry !== null && typeof entry === 'object' && entry.profile !== WCA_PROFILE_ID)
    .map(entry => `${entry.project ?? '<unknown>'} (${JSON.stringify(entry.profile)})`)
  if (stale.length > 0) {
    problems.push({
      problem: `deployments.json still points at a legacy profile: ${stale.join(', ')}`,
      fix: 'run "wheelchair-agent profiles sync"',
    })
  }
  return { problems, notes }
}

/** `spv.webPort` as the Rust schema accepts it: an integer 1–65535, numeric strings included. */
function usableWebPort(value) {
  const text = typeof value === 'number' ? String(value) : String(value ?? '').trim()
  const port = Number(text)
  return /^[0-9]+$/.test(text) && Number.isInteger(port) && port >= 1 && port <= 65535
}

/** The configured `spv.webPort` when settings.json holds one that is not a usable port. */
function invalidSettingsWebPort(dataRoot) {
  let values
  try {
    values = readJson(join(dataRoot, 'settings.json'))?.values
  } catch {
    return undefined
  }
  const port = values?.['spv.webPort']
  if (port === undefined) return undefined
  return usableWebPort(port) ? undefined : port
}

function checkSpvWebOverlay({ dataRoot, template }) {
  const file = join(dataRoot, 'deployments', SPV_WEB_OVERLAY_FILE)
  const fix = 'run "bash install.sh" from the wheelchair-agent checkout'
  if (!existsSync(file)) {
    return [{ problem: `the SPV browser overlay is missing at ${file}`, fix }]
  }
  if (readText(file).trimEnd() !== readText(template).trimEnd()) {
    return [{ problem: `the SPV browser overlay at ${file} does not match the template`, fix: 'run "wheelchair-agent profiles sync"' }]
  }
  return []
}

/**
 * Read-only check: all four self-built profiles match their templates, the registry uses `wca`, the
 * panel overlay disables the four deployment rows and the SPV browser overlay exists. `spv.surface`
 * is read only to report which host `wheelchair-agent spv` starts; it never gates the check.
 */
function checkProfiles(options = {}) {
  const env = options.env ?? process.env
  const dshHome = resolveDshHome({ dshHome: options.dshHome, env })
  const dataRoot = resolveDataRoot({ dataRoot: options.dataRoot, env })
  const stateDir = resolve(
    String(options.stateDir ?? env.DSH_SUPERAGENT_STATE_DIR ?? join(dshHome, 'state', 'superagent')),
  )
  const port = Number(options.port ?? env.DSH_SUPERAGENT_PORT ?? 3082)
  const surface = resolveSpvSurface({ dataRoot, env, surface: options.surface })
  const webPort = resolveSpvWebPort({ dataRoot, env, webPort: options.webPort })
  const templates = readProfileTemplates({ templateDir: options.templateDir })
  const problems = []
  const notes = []
  const invalidWebPort = invalidSettingsWebPort(dataRoot)
  if (invalidWebPort !== undefined && options.webPort === undefined && env.WHEELCHAIR_SPV_WEB_PORT === undefined) {
    notes.push(
      `settings.json spv.webPort ${JSON.stringify(invalidWebPort)} is invalid; wca-spv-web uses the ` +
        'default 3081 until the setting is fixed',
    )
  }
  const wcaDir = join(dshHome, 'profiles', WCA_PROFILE_ID)
  const tuiDir = join(dshHome, 'profiles', WCA_SPV_TUI_PROFILE_ID)
  const webDir = join(dshHome, 'profiles', WCA_SPV_WEB_PROFILE_ID)
  const subspvDir = join(dshHome, 'profiles', WCA_SUBSPV_PROFILE_ID)
  const legacy = join(dshHome, 'profiles', LEGACY_SUPERAGENT_PROFILE_ID)
  const legacyTui = join(dshHome, 'profiles', LEGACY_WCA_TUI_PROFILE_ID)

  if (!existsSync(wcaDir) && existsSync(legacy)) {
    problems.push({
      problem: 'profile "wca" is missing; the old "superagent" profile is still installed',
      fix: 'run "bash install.sh" from the wheelchair-agent checkout to move it',
    })
  } else if (!existsSync(wcaDir)) {
    problems.push({
      problem: 'profile "wca" is missing',
      fix: 'run "bash install.sh" from the wheelchair-agent checkout',
    })
  } else {
    problems.push(
      ...compareProfile({
        id: WCA_PROFILE_ID,
        dir: wcaDir,
        dshHome,
        env,
        template: templates.profiles[WCA_PROFILE_ID],
        stateDir,
        presetDir: options.presetDir,
        port,
        notes,
      }),
    )
  }
  if (!existsSync(tuiDir) && existsSync(legacyTui)) {
    problems.push({
      problem: `profile "${WCA_SPV_TUI_PROFILE_ID}" is missing; the old "${LEGACY_WCA_TUI_PROFILE_ID}" profile is still installed`,
      fix: 'run "bash install.sh" from the wheelchair-agent checkout to move it',
    })
  } else if (!existsSync(tuiDir)) {
    problems.push({
      problem: `profile "${WCA_SPV_TUI_PROFILE_ID}" is missing`,
      fix: 'run "bash install.sh" from the wheelchair-agent checkout',
    })
  } else {
    problems.push(
      ...compareProfile({
        id: WCA_SPV_TUI_PROFILE_ID,
        dir: tuiDir,
        dshHome,
        env,
        template: templates.profiles[WCA_SPV_TUI_PROFILE_ID],
        stateDir,
        presetDir: options.presetDir,
        port,
        notes,
      }),
    )
  }

  if (!existsSync(webDir)) {
    problems.push({
      problem: `profile "${WCA_SPV_WEB_PROFILE_ID}" is missing`,
      fix: 'run "bash install.sh" or "wheelchair-agent profiles sync" to render it',
    })
  } else {
    problems.push(
      ...compareProfile({
        id: WCA_SPV_WEB_PROFILE_ID,
        dir: webDir,
        dshHome,
        env,
        template: templates.profiles[WCA_SPV_WEB_PROFILE_ID],
        stateDir,
        presetDir: options.presetDir,
        port: webPort,
        notes,
      }),
    )
  }
  problems.push(
    ...checkSpvWebOverlay({
      dataRoot,
      template: resolveSpvWebOverlayTemplate({ spvWebOverlay: options.spvWebOverlay, templateDir: templates.dir }),
    }),
  )

  if (!existsSync(subspvDir)) {
    problems.push({
      problem: `profile "${WCA_SUBSPV_PROFILE_ID}" is missing`,
      fix: 'run "bash install.sh" or "wheelchair-agent profiles sync" to render it',
    })
  } else {
    problems.push(
      ...compareProfile({
        id: WCA_SUBSPV_PROFILE_ID,
        dir: subspvDir,
        dshHome,
        env,
        template: templates.profiles[WCA_SUBSPV_PROFILE_ID],
        stateDir,
        presetDir: options.presetDir,
        port,
        notes,
      }),
    )
  }

  if (existsSync(legacy) && existsSync(wcaDir)) {
    notes.push(`profiles/${LEGACY_SUPERAGENT_PROFILE_ID} is unused by any deployment and can be deleted by hand`)
  }
  if (existsSync(legacyTui) && existsSync(tuiDir)) {
    notes.push(
      `profiles/${LEGACY_WCA_TUI_PROFILE_ID} is unused; it was replaced by ${WCA_SPV_TUI_PROFILE_ID} and can be deleted by hand`,
    )
  }
  for (const id of LEGACY_PANEL_PROFILE_IDS) {
    if (existsSync(join(dshHome, 'profiles', id))) {
      notes.push(`profiles/${id} is unused by any deployment and can be deleted by hand`)
    }
  }
  if (existsSync(join(dshHome, 'profiles', 'dsh-tui'))) {
    notes.push(
      'profiles/dsh-tui is not used by any deployment, but wca-spv-tui links its dsh-tui package; keep it ' +
        'while wca-spv-tui exists',
    )
    const leftover = join(dshHome, 'profiles', 'dsh-tui', 'node_modules', 'wheelchair-agent')
    if (existsSync(leftover)) {
      notes.push(
        'profiles/dsh-tui/node_modules/wheelchair-agent is an early leftover (version 0.1.0, not a ' +
          'declared dependency); it is unused and deletable',
      )
    }
  }

  const registry = checkDeploymentRegistry({ dataRoot })
  problems.push(...registry.problems)
  notes.push(...registry.notes)
  problems.push(...checkPanelOverlay({ dataRoot }))

  return { ok: problems.length === 0, dshHome, dataRoot, surface, problems, notes }
}

/** Human-readable sync report; `changed` lines only when something was written. */
function formatSyncReport(report) {
  const lines = []
  if (report.migratedFrom !== null) lines.push(`migrated: ${report.migratedFrom} -> ${WCA_PROFILE_ID}`)
  for (const id of Object.keys(report.profiles)) {
    const profile = report.profiles[id]
    if (profile.skipped) continue
    const links = profile.links.linked.length + profile.links.kept.length
    lines.push(
      `synced: ${id} (${profile.bundleCount} bundles, ${links} link${links === 1 ? '' : 's'}` +
        `${profile.links.pruned.length > 0 ? `, ${profile.links.pruned.length} pruned` : ''})`,
    )
  }
  if (report.registry.exists) {
    lines.push(`${report.registry.changed ? 'updated' : 'ok'}: deployments.json (${report.registry.entries} entries)`)
  }
  lines.push(`${report.panelOverlay.changed ? 'updated' : 'ok'}: deployments/${PANEL_OVERLAY_FILE}`)
  if (report.spvWebOverlay) {
    lines.push(`${report.spvWebOverlay.changed ? 'updated' : 'ok'}: deployments/${SPV_WEB_OVERLAY_FILE}`)
  }
  for (const note of report.notes) lines.push(`note: ${note}`)
  for (const problem of report.problems) lines.push(`problem: ${problem.problem}\n  fix: ${problem.fix}`)
  return lines.join('\n')
}

function formatCheckReport(report) {
  const lines = []
  for (const problem of report.problems) lines.push(`problem: ${problem.problem}\n  fix: ${problem.fix}`)
  for (const note of report.notes) lines.push(`note: ${note}`)
  if (report.ok) {
    lines.unshift(
      'ok: the wca, wca-spv-tui, wca-spv-web and wca-subspv profiles, deployments and overlays match ' +
        `(spv.surface=${report.surface})`,
    )
  }
  return lines.join('\n')
}

export { checkProfiles, formatSyncReport, formatCheckReport }
