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
 * The registered deployment whose canonical checkout is `cwd` or one of its ancestors, or null.
 *
 * `wheelchair-agent spv` exports `WHEELCHAIR_SPV_DEPLOYMENT=<project>` from the checkout it was started
 * in, because the session deletes `SPV_QUEUE_DIR` and would otherwise have no identity. The same path
 * inference is the last fallback of `ownDeployment()`: a process run from a project checkout knows which
 * deployment it is even when the launcher did not set a queue. The longest checkout wins, so a registered
 * project nested under another one does not shadow the deeper identity; a path claimed by two entries is
 * ambiguous and returns null.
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
  if (matches.length === 0) return null
  matches.sort((a, b) => b.length - a.length)
  // Two entries aliasing the same checkout cannot be told apart; do not pick one by accident.
  if (matches.length > 1 && matches[0].length === matches[1].length) return null
  return matches[0].entry
}

/**
 * The registry entry of the running instance, or a reason why it cannot be identified.
 *
 * Lookup order: an explicit `queue`, then `$WHEELCHAIR_SPV_DEPLOYMENT` (the project identity
 * `wheelchair-agent spv` exports), then `$SPV_QUEUE_DIR` (the queue `service start` sets from the project
 * checkout), then the cwd (inside a registered checkout). A set-but-unregistered queue keeps the old
 * `no registered deployment reads <dir>` message. `{entry: null, reason}` is not a fallback: the watcher
 * polls nothing and logs the reason, `queue_wca_status` reports it as a problem, and
 * `/restart-wheelchair-agent` refuses to guess.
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
      reason: entry === null ? `no registered deployment reads ${explicit}` : undefined,
    }
  }
  const project = String(env.WHEELCHAIR_SPV_DEPLOYMENT ?? '').trim()
  if (project !== '') {
    const entry = registry.deployments.find(item => item.project === project) ?? null
    if (entry !== null) return { entry, registry, queue: entry.queueDir }
  }
  const fromEnv = String(env.SPV_QUEUE_DIR ?? '').trim()
  if (fromEnv !== '') {
    const entry = registry.deployments.find(item => item.queueDir === fromEnv) ?? null
    return {
      entry,
      registry,
      queue: fromEnv,
      reason: entry === null ? `no registered deployment reads ${fromEnv}` : undefined,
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
