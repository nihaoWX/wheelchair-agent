/**
 * The identity `wheelchair-agent spv` starts with: which spv project this session is.
 *
 * The operator's rule (INSTRUCTIONS.md): an spv project is a directory whose subspv projects live
 * directly under it (e.g. `/srv/projects/bioagentforge`), and a subspv project — a registered
 * deployment's checkout such as `/srv/projects/bioagentforge/tools/wheelchair-agent` — is not one. So the session's
 * identity is decided by the directory the operator starts `wheelchair-agent spv` from, not by which
 * deployment happens to own that checkout:
 *
 *   1. the cwd is a registered spv project root    → that spv project;
 *   2. the cwd is below a registered spv project   → refused, and the message names the root to start from;
 *   3. the cwd is a registered deployment checkout → refused, and the message says it is a subspv project;
 *   4. any other directory that is a git repository   → registered as a new, empty spv project,
 *      except a system directory (the filesystem root, `/home`, `/usr`, `/tmp`, …), the operator's home
 *      (and its parent), and ancestors of a registered root.
 *
 * Case 4 is how a new project starts: the directory is registered on its first start, with no separate
 * `spv-project add` step. The git check keeps a slip in a wide system directory from claiming the whole
 * tree (`cd /usr && spv` would otherwise register `/usr` and refuse `/usr/local` forever); a project without
 * `.git` is still usable, but it must be registered deliberately with `spv-project add`.
 * From then on the session never falls back to a deployment: it either is the spv project on disk or it
 * stops with a message that says what to do.
 */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import { canonicalProjectPath, listDeployments } from '../shared/deployments.js'
import { listSpvProjects, sameSpvRoot, upsertSpvProject } from '../shared/spv-projects.js'

/** The identity the CLI exports to the session it starts; consumers resolve it back to a registry entry. */
export const SPV_PROJECT_ENV = 'WHEELCHAIR_SPV_PROJECT'

/** A refusal the CLI prints before it starts anything; `spv` exits 1 rather than running without an identity. */
export function spvIdentityError(message) {
  const error = new Error(message)
  error.code = 'SPV_IDENTITY'
  return error
}

function realOrNull(path) {
  try {
    return realpathSync(resolve(path))
  } catch {
    return null
  }
}

/** `target` is `root` or below it (both already resolved), so `/a/bc` is not inside `/a/b`. */
function insideRoot(target, root) {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

/**
 * Wide system directories that must never be claimed by a first start: registering one would refuse every
 * directory below it. The filesystem root has its own message; these are the other trees a slip lands in.
 */
const SYSTEM_ROOTS = ['/home', '/Users', '/usr', '/var', '/etc', '/opt', '/proc', '/sys', '/tmp', '/root']

function systemRootAt(here) {
  return SYSTEM_ROOTS.find(root => here === (realOrNull(root) ?? root)) ?? null
}

/**
 * Resolve — and, for a directory nothing knows yet, register — the spv project this session is.
 *
 * Returns `{root, entry, created}`; throws an `SPV_IDENTITY` error whose message is the refusal to show.
 */
export function resolveSpvIdentity({ cwd = process.cwd(), env = process.env, ...options } = {}) {
  const here = realOrNull(cwd)
  if (here === null) {
    throw spvIdentityError(`cannot resolve the current directory ${JSON.stringify(String(cwd))}; it no longer exists.`)
  }
  // Before the registry: a system directory is refused even when an older build already registered it, so a
  // stale `/usr` entry cannot keep the whole tree claimed.
  const systemRoot = systemRootAt(here)
  if (systemRoot !== null) {
    throw spvIdentityError(
      `${here} is a system directory, not an spv project root; start from the directory whose subspv projects ` +
        'you manage (or register one deliberately with "wheelchair-agent spv-project add <dir>").',
    )
  }
  const registry = listSpvProjects({ env, ...options })

  for (const entry of registry.spvProjects) {
    if (sameSpvRoot(entry.root, here)) return { root: entry.root, entry, created: false }
  }

  // A registered subspv checkout is named as such before the generic "inside a project" refusal: that is the
  // directory an operator is most likely to start from, and the message should say which project it is.
  for (const deployment of listDeployments({ env, ...options }).deployments) {
    const checkout = canonicalProjectPath(deployment.project, { env })
    if (checkout === null || !insideRoot(here, realOrNull(checkout) ?? checkout)) continue
    const owner = registry.spvProjects.find(entry => entry.workers.includes(deployment.project))
    const hint =
      owner === undefined
        ? `Register the spv project that contains it first: wheelchair-agent spv-project add <dir containing ` +
          `${deployment.project}>, then start from that root.`
        : `Start from its spv project instead: cd ${owner.root} && wheelchair-agent spv.`
    throw spvIdentityError(
      `${here} is inside subspv project ${deployment.project}, not an spv project root. ${hint}`,
    )
  }

  for (const entry of registry.spvProjects) {
    if (!insideRoot(here, entry.root)) continue
    throw spvIdentityError(
      `${here} is inside spv project ${entry.root}. Start from the spv project root instead: ` +
        `cd ${entry.root} && wheelchair-agent spv.`,
    )
  }

  // A first start registers its directory, so a slip in the wrong directory would claim it for good: the
  // registry is edited by hand, and every directory below a wide root would then be refused. Wide roots that
  // are never a project (the filesystem root and the operator's home, plus the `/home/<user>` level) and
  // ancestors of a registered root (which would swallow that project) are refused instead of registered.
  const atRoot = realOrNull(sep)
  if (here === atRoot) {
    throw spvIdentityError(
      `${here} is the filesystem root, not an spv project; start from the directory whose subspv projects you manage.`,
    )
  }
  // An empty HOME resolves to the cwd itself, which would make the home guard match every directory.
  const homeValue = String(env.HOME ?? '').trim()
  const home = homeValue === '' ? null : realOrNull(homeValue)
  if (home !== null && (here === home || here === realOrNull(dirname(home)))) {
    throw spvIdentityError(
      `${here} is your home directory (or the directory above it), not an spv project; ` +
        'start from the directory whose subspv projects you manage.',
    )
  }
  for (const entry of registry.spvProjects) {
    if (!insideRoot(entry.root, here) || sameSpvRoot(entry.root, here)) continue
    throw spvIdentityError(
      `${here} is above the registered spv project ${entry.root}; start from that project's root instead: ` +
        `cd ${entry.root} && wheelchair-agent spv.`,
    )
  }
  // A directory with no `.git` is as likely to be a system/tooling directory as a project: require a
  // deliberate `spv-project add` for it instead of registering it on a slip.
  if (!existsSync(join(here, '.git'))) {
    throw spvIdentityError(
      `${here} is not a project root: it has no .git directory and is not a registered spv project. Register it ` +
        `first with "wheelchair-agent spv-project add ${here}", then start from it.`,
    )
  }

  try {
    const { entry, created } = upsertSpvProject(here, [], { env, ...options })
    return { root: entry.root, entry, created }
  } catch (error) {
    throw spvIdentityError(`cannot use ${here} as an spv project: ${error.message}`)
  }
}
