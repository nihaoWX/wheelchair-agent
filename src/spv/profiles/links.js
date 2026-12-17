/** The symlinks a profile needs and the `profile-links.json` record that lets a later sync recycle them. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  PROFILE_LINKS_FILE,
  WCA_PROFILE_ID,
  WCA_SPV_WEB_PROFILE_ID,
  WCA_SUBSPV_PROFILE_ID,
  jsonText,
  readJson,
  writeIfChanged,
} from './render.js'
import { isLegacySuperagentTarget } from './superagent-source.js'

function existsAsSymlink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function linkTarget(path) {
  return resolve(dirname(path), readlinkSync(path))
}

function readLinkRecord(dir) {
  const file = join(dir, PROFILE_LINKS_FILE)
  if (!existsSync(file)) return { profile: null, linked: [] }
  try {
    const value = readJson(file)
    const linked = Array.isArray(value?.linked) ? value.linked : []
    return {
      profile: typeof value?.profile === 'string' ? value.profile : null,
      linked: linked
        .filter(item => typeof item?.name === 'string' && typeof item?.target === 'string')
        .map(item => ({ name: item.name, target: resolve(String(item.target)) })),
    }
  } catch {
    return { profile: null, linked: [] }
  }
}

/**
 * The symlinks a profile needs. `wca` links each `link:` dependency (dsh-superagent and, on a
 * migrated profile, wheelchair-agent). `wca-spv-tui` links the dsh-tui scope directory from the dsh-tui
 * profile (never copied, never network-installed) and borrows the provider/billion-context packages
 * from a donor profile when dsh cannot resolve them from its own node_modules.
 */
function desiredLinks({ id, dir, dshHome, dependencies }) {
  const links = []
  const problems = []
  let critical = false
  if (id === WCA_PROFILE_ID) {
    for (const [name, spec] of Object.entries(dependencies)) {
      if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
      const target = resolve(String(spec.slice('link:'.length)))
      if (existsSync(target)) links.push({ name, target })
      else {
        problems.push({
          problem: `profile "wca": ${name} links to ${target}, which does not exist`,
          fix: 'install that plugin (or set DSH_SUPERAGENT_PLUGIN_DIR) and rerun "wheelchair-agent profiles sync"',
        })
      }
    }
    return { links, problems, critical }
  }

  if (id === WCA_SPV_WEB_PROFILE_ID || id === WCA_SUBSPV_PROFILE_ID) {
    // The browser SPV host and the subspv host have no dsh-tui scope and no orchestrator: they only need
    // the wheelchair-agent package (for the `spv` / `subspv-watch` row) and the model/compression packages.
    let criticalMissing = false
    const wheelchair = dependencies['wheelchair-agent']
    if (typeof wheelchair === 'string' && wheelchair.startsWith('link:')) {
      const target = resolve(String(wheelchair.slice('link:'.length)))
      if (existsSync(target)) links.push({ name: 'wheelchair-agent', target })
      else {
        criticalMissing = true
        problems.push({
          problem: `profile "${id}": wheelchair-agent links to ${target}, which does not exist`,
          fix: 'set DSH_WHEELCHAIR_AGENT_DIR to the wheelchair-agent checkout and rerun "wheelchair-agent profiles sync"',
        })
      }
    }
    for (const name of ['@mars-sea/dsh-commandcode-provider', 'billion-context']) {
      if (existsSync(join(dshHome, 'node_modules', name))) continue
      const path = join(dir, 'node_modules', name)
      if (existsSync(path) && !existsAsSymlink(path)) continue
      const donors = ['wca', 'dsh-tui', 'superagent'].map(profile => join(dshHome, 'profiles', profile, 'node_modules', name))
      const donor = donors.find(candidate => existsSync(candidate))
      if (donor) links.push({ name, target: donor })
      else {
        criticalMissing = true
        problems.push({
          problem: `profile "${id}" is missing ${name}`,
          fix: 'install the wca profile first, then rerun "bash wheelchair-agent profiles sync"',
        })
      }
    }
    return { links, problems, critical: criticalMissing }
  }

  const scopeTarget = join(dshHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui')
  if (existsSync(scopeTarget)) {
    links.push({ name: '@deepseek-harness-tui', target: scopeTarget })
  } else if (!existsSync(join(dir, 'node_modules', '@deepseek-harness-tui'))) {
    critical = true
    problems.push({
      problem: `profile "wca-spv-tui" cannot load dsh-tui: ${scopeTarget} does not exist`,
      fix: 'install the dsh-tui profile, then run "bash install.sh" (spv falls back to dsh-tui meanwhile)',
    })
  }
  const wheelchair = dependencies['wheelchair-agent']
  if (typeof wheelchair === 'string' && wheelchair.startsWith('link:')) {
    const target = resolve(String(wheelchair.slice('link:'.length)))
    if (existsSync(target)) links.push({ name: 'wheelchair-agent', target })
    else {
      critical = true
      problems.push({
        problem: `profile "wca-spv-tui": wheelchair-agent links to ${target}, which does not exist`,
        fix: 'set DSH_WHEELCHAIR_AGENT_DIR to the wheelchair-agent checkout and rerun "wheelchair-agent profiles sync"',
      })
    }
  }
  for (const name of ['@mars-sea/dsh-commandcode-provider', 'billion-context']) {
    if (existsSync(join(dshHome, 'node_modules', name))) continue
    // A real package in the profile is itself the answer; a symlink is ours to keep pointing at a
    // donor. Without the symlink case a second sync would see the link as "already there", stop
    // wanting it, and prune it as a stale recorded link.
    const path = join(dir, 'node_modules', name)
    if (existsSync(path) && !existsAsSymlink(path)) continue
    const donors = ['wca', 'dsh-tui', 'superagent'].map(profile => join(dshHome, 'profiles', profile, 'node_modules', name))
    const donor = donors.find(candidate => existsSync(candidate))
    if (donor) links.push({ name, target: donor })
    else {
      critical = true
      problems.push({
        problem: `profile "wca-spv-tui" is missing ${name}`,
        fix: 'install the wca profile first, then rerun "bash wheelchair-agent profiles sync"',
      })
    }
  }
  return { links, problems, critical }
}

function applyLinks({ profileId, dir, links, problems, env = process.env }) {
  const result = { linked: [], kept: [], pruned: [], linksManifestChanged: false }
  const record = readLinkRecord(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  const desiredNames = new Set(links.map(link => link.name))
  for (const { name, target } of links) {
    const path = join(dir, 'node_modules', name)
    mkdirSync(dirname(path), { recursive: true })
    const recorded = record.linked.find(item => item.name === name)
    if (existsAsSymlink(path)) {
      const current = linkTarget(path)
      if (current === resolve(target)) {
        result.kept.push({ name, target })
        continue
      }
      // The pre-vendoring profile linked at ~/opt/dsh-plugins/dsh-superagent. That leftover is exactly what
      // this install owns: replace it even when no profile-links.json record exists (a profile made by an
      // older install before the record, or a hand-migrated one). A dangling link is not a working choice
      // either (its checkout was deleted), so it is repaired too. Any other unrecorded link is the person's.
      if (recorded === undefined || recorded.target !== current) {
        if (name === 'dsh-superagent' && (isLegacySuperagentTarget(current, { env }) || !existsSync(current))) {
          unlinkSync(path)
        } else {
          problems.push({
            problem: `profile "${profileId}": ${path} points at ${current}, not ${target}`,
            fix: 'remove it and rerun "wheelchair-agent profiles sync"',
          })
          continue
        }
      } else {
        unlinkSync(path)
      }
    } else if (existsSync(path)) {
      problems.push({
        problem: `profile "${profileId}": ${path} exists and is not a symlink`,
        fix: 'remove it and rerun "wheelchair-agent profiles sync"',
      })
      continue
    }
    symlinkSync(target, path, 'dir')
    result.linked.push({ name, target })
  }
  for (const recorded of record.linked) {
    if (desiredNames.has(recorded.name)) continue
    const path = join(dir, 'node_modules', recorded.name)
    if (!existsAsSymlink(path) || linkTarget(path) !== recorded.target) continue
    unlinkSync(path)
    result.pruned.push(recorded)
  }
  const manifest = { profile: profileId, linked: links.map(link => ({ name: link.name, target: link.target })) }
  result.linksManifestChanged = writeIfChanged(join(dir, PROFILE_LINKS_FILE), jsonText(manifest))
  return result
}

export { existsAsSymlink, linkTarget, readLinkRecord, desiredLinks, applyLinks }
