/**
 * Which deployment owns which project, and which deployment this process is.
 *
 * The registry (`<data root>/deployments.json`) is the only project list. This module answers the two
 * questions the inbox needs without adding registry fields:
 *
 *   - which running instance is this? The entry named by `$WHEELCHAIR_SPV_DEPLOYMENT` (the identity
 *     `wheelchair-agent spv` exports from its checkout), the entry whose `queueDir` equals
 *     `$SPV_QUEUE_DIR` (the queue `service start` sets for this instance), or — when neither is set — the
 *     entry whose canonical checkout contains the cwd. No match (no registry, deleted entry, cwd outside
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

/** `owner/name` from a GitHub remote URL; null for anything else. */
export function githubRemote(url) {
  const match = /^(?:https?:\/\/|git@)github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(url ?? '').trim())
  return match === null ? null : `${match[1]}/${match[2]}`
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
 * The registered deployment whose checkout is `cwd` or one of its ancestors, or null.
 *
 * `wheelchair-agent spv` exports `WHEELCHAIR_SPV_DEPLOYMENT=<project>` from the checkout it was started
 * in, because the session deletes `SPV_QUEUE_DIR` and would otherwise have no identity. The same inference
 * is the last fallback of `ownDeployment()`: a process run from a project checkout knows which deployment
 * it is even when the launcher did not set a queue.
 *
 * Path matching uses the canonical checkout (`<projectsRoot>/<project>`), longest first, so a registered
 * project nested under another one keeps the deeper identity. A path claimed by two entries is ambiguous
 * and returns null. When no path matches, the checkout's `origin` is compared with each registered
 * checkout's origin, exactly like `install.sh --project`; only a unique match identifies the deployment.
 * A non-GitHub or missing origin, a non-git cwd and an ambiguous origin all return null, never an error.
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
  const matches = []
  for (const entry of deployments) {
    const checkout = canonicalProjectPath(entry.project, { env })
    if (here !== checkout && !here.startsWith(checkout.endsWith(sep) ? checkout : `${checkout}${sep}`)) continue
    matches.push({ entry, length: checkout.length })
  }
  if (matches.length > 0) {
    matches.sort((a, b) => b.length - a.length)
    // Two entries aliasing the same checkout cannot be told apart; do not pick one by accident.
    if (matches.length > 1 && matches[0].length === matches[1].length) return null
    return matches[0].entry
  }
  // No path matched: this may be another clone of a registered project. The origin is the second identity,
  // because the checkout need not live under `<projectsRoot>/<project>` (install.sh accepts the same).
  let origin
  try {
    origin = execFileSync('git', ['-C', here, 'config', '--get', 'remote.origin.url'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  const wanted = githubRemote(origin)
  if (wanted === null) return null
  const byOrigin = []
  for (const entry of deployments) {
    let remote
    try {
      remote = execFileSync('git', ['-C', canonicalProjectPath(entry.project, { env }), 'config', '--get', 'remote.origin.url'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      continue
    }
    if (githubRemote(remote)?.toLowerCase() === wanted.toLowerCase()) byOrigin.push(entry)
  }
  return byOrigin.length === 1 ? byOrigin[0] : null
}

/**
 * The registry entry of the running instance, or a reason why it cannot be identified.
 *
 * Lookup order: an explicit `queue`, then `$WHEELCHAIR_SPV_DEPLOYMENT` (the project identity
 * `wheelchair-agent spv` exports), then `$SPV_QUEUE_DIR` (the queue `service start` sets from the project
 * checkout), then the cwd (inside a registered checkout, or a clone of one). An explicit queue or project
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
          ? `no registered deployment serves ${project}; run "wheelchair-agent deployment add ${project}" to register it`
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
      'run "wheelchair-agent spv" from the project checkout, or set WHEELCHAIR_SPV_DEPLOYMENT=<project>',
  }
}
