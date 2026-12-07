/**
 * Which deployment owns which project, and which deployment this process is.
 *
 * The registry (`<data root>/deployments.json`) is the only project list. This module answers the two
 * questions the inbox needs without adding registry fields:
 *
 *   - which running instance is this? The entry named by `$WHEELCHAIR_SPV_DEPLOYMENT` (a per-deployment
 *     override, not the `spv` session's identity: that session is its spv project, see `ownSpvProject`),
 *     the entry whose `queueDir` equals `$SPV_QUEUE_DIR` (the queue `service start` sets for this
 *     instance), or — when neither is set — the entry whose canonical checkout contains the cwd. No match (no registry, deleted entry, cwd outside
 *     every checkout) means "unknown": callers poll nothing and say why; the registry is the only source.
 *   - which project owns a repo? The local checkout is `<projectsRoot>/<project>`; its `origin` URL is the
 *     authoritative back-reference. When a project has no checkout to read, the repo name equal to the
 *     project's leaf name is the fallback (reported as such; no registry field is invented for it).
 *
 * Pure Node builtins, synchronous and bounded: the watcher calls this once per poll, not per PR.
 */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { canonicalProjectPath, listDeployments } from '../shared/deployments.js'
import { listSpvProjects, sameSpvRoot } from '../shared/spv-projects.js'
import { SPV_PROJECT_ENV } from './spv-identity.js'

/** `owner/name` from a GitHub remote URL; null for anything else. */
export function githubRemote(url) {
  const match = /^(?:https?:\/\/|git@)github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(url ?? '').trim())
  return match === null ? null : `${match[1]}/${match[2]}`
}

/**
 * The deployment whose `stateDir` is `target` or an ancestor of it; the longest one when nested.
 *
 * A Ticket directory lives at `<stateDir>/work/<name>`, so this is how prepare turns "which Ticket
 * directory" into "which project to clone" without the removed execution environment variable. The path
 * need not exist (prepare runs before the Ticket directory is created).
 */
export function deploymentForPath(target, deployments) {
  const wanted = resolve(String(target ?? '').trim() || '.')
  let found
  for (const entry of deployments) {
    const own = entry.stateDir
    if (wanted !== own && !wanted.startsWith(`${own}/`)) continue
    if (found === undefined || own.length > found.stateDir.length) found = entry
  }
  return found
}

/** The project a repo belongs to, using the local checkout first and the repo-name leaf as fallback. */
export function projectForRepo(repo, { projectsRoot, deployments } = {}) {
  const wanted = String(repo ?? '').trim().toLowerCase()
  if (wanted === '') return null
  const entries = Array.isArray(deployments) ? deployments : []
  for (const entry of entries) {
    const local = join(projectsRoot, entry.project)
    let remote
    try {
      remote = execFileSync('git', ['-C', local, 'config', '--get', 'remote.origin.url'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      continue
    }
    if (githubRemote(remote)?.toLowerCase() === wanted) return entry.project
  }
  const leaf = wanted.split('/').pop()
  return entries.find(entry => entry.project.split('/').pop().toLowerCase() === leaf)?.project ?? null
}

/**
 * The unique registered deployment whose canonical checkout contains `cwd`, or whose origin matches, or null.
 *
 * A subspv host (or a deployment launcher) exports `WHEELCHAIR_SPV_DEPLOYMENT=<project>` from the checkout
 * it was started in, because such a process has no queue of its own. `wheelchair-agent spv` deliberately
 * does not: its identity is the spv project, and it clears any inherited deployment variable so the session
 * cannot pass for one deployment. The same inference is the last fallback of `ownDeployment()`: a process
 * run from a project checkout knows which deployment it is even when the launcher did not set a queue.
 *
 * Path and origin are one identity, exactly like `install.sh --project`: every entry matching by canonical
 * checkout ancestor OR by the same GitHub origin is collected, deduped by project, and returned only when
 * exactly one entry matches. A path match plus a sibling sharing the origin is ambiguous, as are nested
 * registered checkouts; 0 or more than 1 match returns null. A non-GitHub or missing origin and a non-git
 * cwd simply contribute no origin matches. The helper never throws.
 *
 * A missing or unreadable registry is not an error here (the caller reports it): identity is optional.
 */
export function deploymentAtCheckout({ cwd = process.cwd(), env = process.env, registry } = {}) {
  let value = registry
  if (value === undefined) {
    try {
      value = listDeployments({ env })
    } catch {
      return null
    }
  }
  const deployments = Array.isArray(value) ? value : value?.deployments
  if (!Array.isArray(deployments) || deployments.length === 0) return null
  let here
  try {
    here = realpathSync(cwd)
  } catch {
    here = resolve(cwd)
  }
  // The cwd's origin is read once; a non-git directory simply contributes no origin matches.
  let wanted = null
  try {
    const remote = execFileSync('git', ['-C', here, 'config', '--get', 'remote.origin.url'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    wanted = githubRemote(remote)?.toLowerCase() ?? null
  } catch {
    // not a git checkout, or no origin configured
  }
  const matches = new Map()
  for (const entry of deployments) {
    let checkout
    try {
      checkout = canonicalProjectPath(entry.project, { env })
    } catch {
      continue
    }
    let matched = here === checkout || here.startsWith(checkout.endsWith(sep) ? checkout : `${checkout}${sep}`)
    if (!matched && wanted !== null) {
      try {
        const remote = execFileSync('git', ['-C', checkout, 'config', '--get', 'remote.origin.url'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        matched = githubRemote(remote)?.toLowerCase() === wanted
      } catch {
        // a registered checkout without git (or without origin) only matches by path
      }
    }
    if (matched) matches.set(entry.project, entry)
  }
  return matches.size === 1 ? [...matches.values()][0] : null
}

/**
 * The registry entry of the running instance, or a reason why it cannot be identified.
 *
 * Lookup order: an explicit `queue`, then `$WHEELCHAIR_SPV_DEPLOYMENT` (an explicit per-deployment
 * override; an `spv` session does not set it), then `$SPV_QUEUE_DIR` (the queue `service start` sets from
 * the project checkout), then the cwd (inside a registered checkout, or a clone of one). An explicit queue or project
 * is terminal: a set-but-unregistered value keeps the old `no registered deployment reads <dir>` message
 * (plus the `deployment list` remedy) or names `deployment add`, instead of silently falling through to a
 * different deployment. `{entry: null, reason}` is not a fallback: the watcher polls nothing and logs the
 * reason, `queue_wca_status` reports it as a problem, and `/restart-wheelchair-agent` refuses to guess.
 */
export function ownDeployment({ env = process.env, queue } = {}) {
  let registry
  try {
    registry = listDeployments({ env })
  } catch (error) {
    return { entry: null, registry: null, queue: null, reason: `cannot read the deployment registry: ${error.message}` }
  }
  if (!registry.exists) return { entry: null, registry, queue: null, reason: 'no deployment registry exists' }
  const explicit = String(queue ?? '').trim()
  if (explicit !== '') {
    const entry = registry.deployments.find(item => item.queueDir === explicit) ?? null
    return {
      entry,
      registry,
      queue: explicit,
      reason:
        entry === null
          ? `no registered deployment reads ${explicit}; run "wheelchair-agent deployment list" to see the registered queues`
          : undefined,
    }
  }
  const project = String(env.WHEELCHAIR_SPV_DEPLOYMENT ?? '').trim()
  if (project !== '') {
    const entry = registry.deployments.find(item => item.project === project) ?? null
    return {
      entry,
      registry,
      queue: entry === null ? null : entry.queueDir,
      reason:
        entry === null
          ? `no registered deployment serves ${project}; run "wheelchair-agent deployment list" to see the registered projects, ` +
            `or "wheelchair-agent deployment add ${project} --repo <git-url>" to register it`
          : undefined,
    }
  }
  const fromEnv = String(env.SPV_QUEUE_DIR ?? '').trim()
  if (fromEnv !== '') {
    const entry = registry.deployments.find(item => item.queueDir === fromEnv) ?? null
    return {
      entry,
      registry,
      queue: fromEnv,
      reason:
        entry === null
          ? `no registered deployment reads ${fromEnv}; run "wheelchair-agent deployment list" to see the registered queues`
          : undefined,
    }
  }
  const atCheckout = deploymentAtCheckout({ env, registry })
  if (atCheckout !== null) return { entry: atCheckout, registry, queue: atCheckout.queueDir }
  return {
    entry: null,
    registry,
    queue: null,
    reason:
      'this instance has no SPV_QUEUE_DIR, so it cannot tell which deployment it is; ' +
      'start it with "wheelchair-agent service start" from the SPV session, ' +
      'or set WHEELCHAIR_SPV_DEPLOYMENT=<project>',
  }
}

/**
 * The spv project this instance is: `$WHEELCHAIR_SPV_PROJECT` when set, else the cwd when it is the root
 * of a registered spv project.
 *
 * This is the identity of a `wheelchair-agent spv` session, and unlike `ownDeployment` it never falls
 * back to a deployment: a session either names a registered spv project or is unknown with a reason to
 * show. Its subspv projects are the registered deployments bound to it; a bound worker without a
 * deployment is reported in `missingWorkers` instead of being dropped silently.
 *
 * A deployment instance is never an spv project, even when it inherited `$WHEELCHAIR_SPV_PROJECT` from the
 * environment it was spawned in: the deployment queue (`$SPV_QUEUE_DIR`) marks it, and an `spv` session
 * deletes that variable before it starts. Without the guard, such an instance would poll only its subspv
 * projects' PRs and skip its own failures, ends, silent-waiting notices and liveness round.
 *
 * Returns `{root, entry, registry, deployments, workers, missingWorkers}` or `{root: null, registry, reason}`.
 *
 * The panel instance is marked by its launcher (`$WHEELCHAIR_PANEL_INSTANCE`) and is never an spv project:
 * it inherits the launching shell's environment and would otherwise claim an spv identity it does not own.
 */
export function ownSpvProject({ env = process.env, cwd = process.cwd() } = {}) {
  if (String(env.WHEELCHAIR_PANEL_INSTANCE ?? '').trim() !== '') {
    return {
      root: null,
      reason: 'this is the panel instance, not an spv project session: the panel owns no subspv projects',
    }
  }
  let registry
  let deployments
  try {
    registry = listSpvProjects({ env })
    deployments = listDeployments({ env }).deployments
  } catch (error) {
    // A broken operator file must not make every tool call throw: the session is unknown, and the reason
    // (which names the file to fix) is reported by whoever asks.
    return { root: null, reason: `cannot read the spv project registry: ${error.message}` }
  }
  const deploymentQueue = String(env.SPV_QUEUE_DIR ?? '').trim()
  if (deploymentQueue !== '') {
    return {
      root: null,
      registry,
      reason:
        `this instance reads the deployment queue ${deploymentQueue}, so it is a deployment instance, ` +
        'not an spv project session',
    }
  }
  const view = entry => {
    const byProject = new Map(deployments.map(item => [item.project, item]))
    return {
      root: entry.root,
      entry,
      registry,
      deploymentRegistry: { deployments },
      deployments: entry.workers.map(worker => byProject.get(worker)).filter(item => item !== undefined),
      workers: [...entry.workers],
      missingWorkers: entry.workers.filter(worker => !byProject.has(worker)),
    }
  }
  const explicit = String(env[SPV_PROJECT_ENV] ?? '').trim()
  if (explicit !== '') {
    const match = registry.spvProjects.find(entry => sameSpvRoot(entry.root, explicit))
    if (match === undefined) {
      return {
        root: null,
        registry,
        reason:
          `no registered spv project is ${explicit}; run "wheelchair-agent spv-project list" to see the registered roots`,
      }
    }
    return view(match)
  }
  let here
  try {
    here = realpathSync(resolve(cwd))
  } catch {
    return { root: null, registry, reason: `the current directory ${JSON.stringify(String(cwd))} cannot be resolved` }
  }
  const match = registry.spvProjects.find(entry => sameSpvRoot(entry.root, here))
  if (match === undefined) {
    return {
      root: null,
      registry,
      reason: `this instance has no ${SPV_PROJECT_ENV} and ${here} is not the root of a registered spv project`,
    }
  }
  return view(match)
}
