/**
 * Where the dsh-superagent package comes from: the vendored checkout by default, with the two seams that
 * keep existing machines working (`DSH_SUPERAGENT_PLUGIN_DIR` and an existing profile's `link:`).
 *
 * Kept out of `render.js` so the dependency-source rules can grow without pushing the renderer past its
 * line budget; `render.js`, `migrate.js` and `links.js` all share this one answer.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The template placeholder the renderer replaces with the resolved link. */
export const DSH_SUPERAGENT_PLACEHOLDER = 'link:@DSH_SUPERAGENT@'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function homeOf(env) {
  return env.HOME || homedir()
}

function expandHome(value, env) {
  const home = homeOf(env)
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The pre-vendoring default: `~/opt/dsh-plugins/dsh-superagent`, now only recognized to migrate away from it. */
export function legacySuperagentHome(env) {
  return join(homeOf(env), 'opt', 'dsh-plugins', 'dsh-superagent')
}

/** True when `target` is the pre-vendoring `~/opt` checkout; install repoints profiles that still link there. */
export function isLegacySuperagentTarget(target, { env = process.env } = {}) {
  return resolve(expandHome(String(target), env)) === legacySuperagentHome(env)
}

/**
 * Where the dsh-superagent package lives, in order: an existing profile link, `DSH_SUPERAGENT_PLUGIN_DIR`,
 * then the vendored checkout (`<package root>/dsh-superagent`).
 *
 * A link only counts when its target exists: a dangling link (the old `~/opt` clone was deleted) must not
 * win over the vendored copy. The pre-vendoring `~/opt` target is deliberately not respected either — it is
 * exactly the leftover this change migrates away from; doctor fails when a profile still points there.
 */
export function superagentSource({ env = process.env, profileDir } = {}) {
  if (profileDir) {
    const manifest = readJsonOrNull(join(profileDir, 'package.json'))
    const spec = manifest?.dependencies?.['dsh-superagent']
    if (typeof spec === 'string' && spec.startsWith('link:')) {
      const link = spec.slice('link:'.length)
      if (link !== DSH_SUPERAGENT_PLACEHOLDER) {
        const target = resolve(expandHome(link, env))
        if (existsSync(target) && !isLegacySuperagentTarget(target, { env })) return target
      }
    }
  }
  const configured = env.DSH_SUPERAGENT_PLUGIN_DIR
  if (configured) return resolve(expandHome(String(configured), env))
  return join(PACKAGE_ROOT, 'dsh-superagent')
}
