
// 本文件由纯机械拆分得到：函数体与文案逐字来自拆分前的 src/spv/inbox.js。

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { resolveRoot } from '../paths.js'
import { resolveData } from '../../shared/home.js'
import { INSTALL_STAMP_FILE, compareFingerprints, readStamp } from '../../shared/install-stamp.js'
import { dirsOf, writeMessage } from '../../shared/queue.js'
import { KEY_SPECS } from '../../shared/settings.js'
import { gateInstallNoticeNeeded, gatePullReusable } from './gates.js'
import { messageOf, repoName } from './items.js'
import { readPanelSettings } from './notices.js'

const execFileAsync = promisify(execFile)

/** 本仓库自己的目录名：它的合并需要一次冷安装，而不是普通 pull（来源同上）。 */
const INSTALL_REPO_DEFAULT = KEY_SPECS['merge.installRepo'].default

/** Shell-quote one path for the notice text; install paths may contain spaces. */
function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

/** `execFile` failure detail: git's stderr is what names a dirty tree or a divergence. */
function commandFailure(error) {
  return String(error?.stderr ?? '').trim() || messageOf(error)
}

/**
 * Is this local clone the checkout whose files `install.sh` installs?
 *
 * The panel settings file (`merge.installRepo`) wins over `SPV_INSTALL_REPO`; both accept either the
 * directory name (`wheelchair-agent`) or `owner/name` — the latter is what a person naturally copies from
 * the notice, so accepting only the basename would silently disable the cold-install notice.
 */
function isInstallTargetRepo(name, repo, settings) {
  const snapshot = settings ?? readPanelSettings()
  const configured =
    String(snapshot?.effective?.['merge.installRepo'] ?? '').trim() ||
    String(process.env.SPV_INSTALL_REPO ?? '').trim()
  const expected = configured || INSTALL_REPO_DEFAULT
  const expectedName = repoName(expected)
  return name === expected || name === expectedName || repo === expected || repoName(repo) === expectedName
}

/** One human-readable clause per changed component, file names capped at three. */
function describeInstallChanges(pending) {
  const parts = []
  if (pending?.versionMismatch) {
    parts.push('the installed fingerprint format (reinstall once to refresh it)')
  }
  for (const change of pending?.changes ?? []) {
    const names = [...change.changed, ...change.added, ...change.removed]
    const sample = names.slice(0, 3).join(', ')
    const more = names.length > 3 ? `, +${names.length - 3} more` : ''
    const noun = change.count === 1 ? 'file' : 'files'
    const label = change.component === 'panel' ? 'the panel binary' : change.component === 'core' ? 'the core binary' : change.component
    parts.push(`${label} (${change.count} ${noun}: ${sample}${more})`)
  }
  return parts.join('; ')
}

/**
 * Is the running install stale relative to this checkout?
 *
 * The stamp records the component digests the last successful install placed. `install.sh --fingerprint`
 * renders what this checkout would place now (in a temporary directory, read-only) and the shared
 * fingerprint normalizes YAML comments, so a comment-only merge compares `same`.
 *
 * Never throws: a missing stamp, a spawn failure, a non-zero exit or unparsable output all degrade to
 * the old unconditional notice (`no-stamp` / `unknown`) rather than breaking the merge flow.
 */
async function detectInstallPending({ localPath, dataRoot } = {}) {
  try {
    const stampFile = join(dataRoot ?? resolveData().root, INSTALL_STAMP_FILE)
    const stamp = await readStamp(stampFile)
    if (!stamp) return { kind: 'no-stamp' }
    const args = [join(localPath, 'install.sh'), '--fingerprint']
    const presetDir = stamp.targets?.presetDir
    if (typeof presetDir === 'string' && presetDir !== '') args.push('--preset-dir', presetDir)
    const { stdout } = await execFileAsync('bash', args, {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    const current = JSON.parse(stdout)
    if (
      current === null ||
      typeof current !== 'object' ||
      typeof current.version !== 'number' ||
      current.components === null ||
      typeof current.components !== 'object'
    ) {
      throw new Error('install.sh --fingerprint printed an invalid fingerprint')
    }
    const comparison = compareFingerprints(stamp, current)
    if (comparison.same) return { kind: 'same' }
    return { kind: 'stale', changes: comparison.changes, versionMismatch: comparison.versionMismatch }
  } catch (error) {
    return { kind: 'unknown', reason: commandFailure(error) }
  }
}

/**
 * The one notice an install-repo merge queues: facts, the pending cold install, and the exact commands.
 *
 * `same` means the installed copy already matches this checkout (comment-only merge): the caller must not
 * write anything, so this returns null. A stale install adds one line naming the components that differ;
 * `no-stamp` / `unknown` keep the historical unconditional text, so a machine that has never installed
 * with a stamp still warns.
 */
function mergeNoticeText({ item, repo, project, localPath, pulledSha, pending }) {
  if (pending?.kind === 'same') return null
  const lines = [
    `PR #${item.pr} merged in ${repo}.`,
    `The local clone at ${localPath} moved to ${pulledSha}.`,
    'A cold install is now pending: the running service cannot install itself.',
  ]
  if (pending?.kind === 'stale') {
    lines.push(`The installed copy differs from this checkout in: ${describeInstallChanges(pending)}.`)
  }
  // `project` is that repository's registered project name; the install and the service commands name it,
  // because this repo no longer has a base deployment that a bare `service`/`install.sh` would implicitly mean.
  // `service` targets the checkout it runs in, so the stop/start lines cd into that checkout.
  const targeted = shellQuote(String(project ?? '<project>'))
  lines.push(
    '',
    `Stop only ${project ?? 'that deployment'}'s holders, install from that checkout, then start again:`,
    `  cd ${shellQuote(localPath)} && wheelchair-agent service stop`,
    '  # exit the SPV session (Ctrl-D); it cannot be stopped from here',
    `  bash ${shellQuote(localPath)}/install.sh --project ${targeted}`,
    `  cd ${shellQuote(localPath)} && wheelchair-agent service start`,
    '  wheelchair-agent spv',
  )
  return lines.join('\n')
}

/**
 * Handle a PR that just became MERGED: one `git pull --ff-only`, then (only for this repository) one
 * cold-install notice.
 *
 * Never force, never reset, never stash: a dirty or diverged tree makes git fail, and that failure is
 * recorded on the item instead of thrown. The caller persists the returned fields, so the next poll sees
 * `mergeHandledAt` and does neither the pull nor the notice again. The notice id is derived from the item
 * id, so even a retry after a partial write overwrites one outbox file rather than stacking notices.
 */
async function handleMergedPull({ item, repo, name, project, localPath, existing, observedAt, settings, log = () => {} }) {
  const at = new Date().toISOString()
  const mergeObservedAt = existing?.mergeObservedAt || observedAt
  let pulledSha = existing?.pulledSha
  let pullAt = existing?.pullAt
  let pullError
  // A previous pull that succeeded is reused while retrying only the notice: do not move the clone again.
  if (!gatePullReusable({ existing }).ok) {
    try {
      await execFileAsync('git', ['-C', localPath, 'pull', '--ff-only'], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
      const { stdout } = await execFileAsync('git', ['-C', localPath, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      })
      const sha = String(stdout ?? '').trim()
      if (!/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error(`git rev-parse HEAD returned ${JSON.stringify(sha)}`)
      pulledSha = sha
      pullAt = at
    } catch (error) {
      pullError = commandFailure(error)
      pulledSha = undefined
      pullAt = at
    }
  }
  if (pullError !== undefined) {
    log(`warning: ${item.id}: --ff-only pull failed: ${pullError}`)
    return { mergeObservedAt, pullAt, pullError, pulledSha: undefined }
  }

  let noticeAt = existing?.noticeAt
  let noticeError
  if (gateInstallNoticeNeeded({ existing, installTarget: isInstallTargetRepo(name, repo, settings) }).ok) {
    try {
      // Detection is best-effort: any failure becomes `unknown`, whose notice is the historical
      // unconditional one, so a broken fingerprint can never suppress a real cold-install warning.
      let pending
      try {
        pending = await detectInstallPending({ localPath })
      } catch (error) {
        pending = { kind: 'unknown', reason: commandFailure(error) }
      }
      if (pending.kind === 'same') {
        // Comment-only merges land here: the installed copy is semantically identical, so nothing is
        // written and noticeAt stays unset (the merge itself is still handled).
        log(`installed copy is up to date for ${item.id}; no cold-install notice queued`)
      } else {
        await writeMessage(dirsOf(resolveRoot()), {
          id: `inbox-merge-${item.id}`,
          source: 'spv',
          thread: 'main',
          kind: 'notice',
          text: mergeNoticeText({ item, repo, project, localPath, pulledSha, pending }),
          at: new Date().toISOString(),
          address: { thread: 'main' },
        })
        noticeAt = new Date().toISOString()
        log(`queued cold-install notice for ${item.id}`)
      }
    } catch (error) {
      noticeError = commandFailure(error)
      log(`warning: ${item.id}: could not queue the cold-install notice: ${noticeError}`)
    }
  }
  if (noticeError !== undefined) {
    // The pull succeeded but the notice did not: keep the merge unhandled so the next poll retries just
    // the notice (the pulled sha and pullAt are reused), rather than losing the mandated cold-install note.
    return { mergeObservedAt, pullAt, pulledSha, noticeError }
  }
  const mergeHandledAt = new Date().toISOString()
  return {
    mergeObservedAt,
    mergeHandledAt,
    pullAt,
    pulledSha,
    pullError: undefined,
    noticeError: undefined,
    ...(noticeAt === undefined ? {} : { noticeAt }),
  }
}

export { detectInstallPending, handleMergedPull, mergeNoticeText }
