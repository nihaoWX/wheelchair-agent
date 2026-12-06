/**
 * `wheelchair-agent deployment github` — 让每份部署的 `source:github` 指向它自己的项目仓库。
 *
 * `repository` 不是 dsh 的 config 键，它存在实例自己 stateDir 的 `source:github` 设置里；注册表
 * （`deployments.json`，见 `src/shared/deployments.js`）记录每个项目自己的 `repository`。两者不一致时，
 * 部署的 GitHub source 会去 watch `nihaoWX/bioagentforge` 而不是它自己的仓。这里通过部署面板的 loopback
 * HTTP API 读设置、只改 `config.repository` 再写回：
 *   GET  /orchestrator/api/settings                 → sources 里 id 为 github 的块，带 revision / enabled / config
 *   PUT  /orchestrator/api/settings/source:github    {value, revision}（409 时重读一次再试一次）
 * 其余字段（cli、pollSeconds、failuresBeforeError、observe* 等）原样带回，绝不覆盖成默认值。
 *
 * 两个边界：
 *   - `enabled: false` 的 source 不碰：只打一行 `note:` 说明跳过，不会为了"对齐"替操作员把源打开；
 *   - `--check` 只读：漂移逐条打印并以 exit 1 结束，不写任何设置。`deployment setup` 复用同一段
 *     `ensureGithubRepository()`，所以 setup 与这条命令对"什么算对齐"的判断不会分叉。
 */
import { listDeployments } from '../shared/deployments.js'
import { panelJson, panelUrl } from './panel-json.js'

/** 实例设置的总端点；`source:github` 只是其中一个块。 */
export const SETTINGS_PATH = '/orchestrator/api/settings'
/** GitHub source 的设置块路径。 */
export const GITHUB_SOURCE_PATH = `${SETTINGS_PATH}/source:github`

const SOURCE_ID = 'github'
const REQUEST_TIMEOUT_MS = 5_000
const AUDIT_TIMEOUT_MS = 1_500
const CHECK_FIX = 'run "wheelchair-agent deployment github"'

function messageOf(error) {
  return String(error?.message ?? error)
}

function sameRepository(left, right) {
  return String(left ?? '').trim().toLowerCase() === String(right ?? '').trim().toLowerCase()
}

function repositoryText(value) {
  const text = String(value ?? '').trim()
  return text === '' ? '(unset)' : text
}

/**
 * 读一个部署的 github source：不写、不重试。
 *
 * 返回 `{source, value, config, revision, enabled, current}`；实例没有 github source 时 `source` 为 null
 * （不是所有部署都接 GitHub，这不算错误）。设置视图本身不可读、缺 revision 或 config 时抛错。
 */
export async function readGithubSource(port, { fetch: fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const view = await panelJson(port, SETTINGS_PATH, { fetch: fetchImpl, timeoutMs })
  if (view === null || typeof view !== 'object' || !Array.isArray(view.sources)) {
    throw new Error(
      `the deployment at ${panelUrl(port)} returned no settings sources; its dsh-superagent may be too old for ` +
        'the settings API, so update dsh-superagent',
    )
  }
  const source = view.sources.find(item => item?.id === SOURCE_ID)
  if (source === undefined) return { source: null, value: null, config: null, revision: null, enabled: null, current: null }
  if (!Number.isInteger(source.revision) || source.revision < 0) {
    throw new Error(`the deployment at ${panelUrl(port)} returned the github source without a valid revision`)
  }
  const value = source.value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`the deployment at ${panelUrl(port)} returned the github source without a value object`)
  }
  const config = value.config
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`the deployment at ${panelUrl(port)} returned the github source without a config object`)
  }
  return { source, value, config, revision: source.revision, enabled: value.enabled !== false, current: config.repository }
}

/**
 * 只改 `repository` 的 PUT；409 时重读 revision 再试一次，第二次仍冲突才报错。
 *
 * `cli` 非空时一并带上（`deployment setup` 会先解析出可执行路径）；否则 config 里的 cli 原样保留。
 */
async function writeRepository(port, { value, config, revision, target, cli, fetch: fetchImpl, timeoutMs }) {
  const build = (currentValue, currentConfig, currentRevision) => {
    const next = { ...currentValue, config: { ...currentConfig, repository: target } }
    if (typeof cli === 'string' && cli !== '') next.config.cli = cli
    return { next, body: { value: next, revision: currentRevision } }
  }
  const first = build(value, config, revision)
  try {
    await panelJson(port, GITHUB_SOURCE_PATH, { method: 'PUT', body: first.body, fetch: fetchImpl, timeoutMs })
    return first.next
  } catch (error) {
    if (Number(error?.status) !== 409) throw error
  }
  const fresh = await readGithubSource(port, { fetch: fetchImpl, timeoutMs })
  if (fresh.source === null) {
    throw new Error(`the deployment at ${panelUrl(port)} lost its github source while it was being pointed at ${target}`)
  }
  const retry = build(fresh.value, fresh.config, fresh.revision)
  try {
    await panelJson(port, GITHUB_SOURCE_PATH, { method: 'PUT', body: retry.body, fetch: fetchImpl, timeoutMs })
    return retry.next
  } catch (error) {
    if (Number(error?.status) === 409) {
      throw new Error(
        `the github source of the deployment at ${panelUrl(port)} changed twice while it was being pointed at ` +
          `${target}; rerun "wheelchair-agent deployment github --project <project>"`,
      )
    }
    throw error
  }
}

/**
 * 一个部署的 github source 对齐到 `repository`。
 *
 * 返回 `{status, target, current, changed}`，status 为：
 *   - `aligned`   已经是目标仓库（幂等，0 次 PUT）；
 *   - `configured` 刚写回（1 次 PUT，冲突时 2 次）；
 *   - `disabled`  source 是关的，没碰；
 *   - `drift`     只有 `check:true` 才返回：不一致且没写。
 * 不可达、没有 github source、设置视图损坏等直接抛错，由调用方决定是逐条 `FAIL:` 还是 doctor 的 warn。
 */
export async function ensureGithubRepository({
  entry,
  project = entry.project,
  repository,
  cli,
  cliFor,
  check = false,
  fetch: fetchImpl,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const target = String(repository ?? '').trim()
  if (!Number.isInteger(entry?.port) || entry.port < 1) {
    throw new Error(
      `deployment ${JSON.stringify(project)} has no port, so its panel API cannot be reached; give it one with ` +
        `"wheelchair-agent deployment add ${project} --port <n>", then start it`,
    )
  }
  const read = await readGithubSource(entry.port, { fetch: fetchImpl, timeoutMs })
  if (read.source === null) {
    throw new Error(
      `the deployment at ${panelUrl(entry.port)} has no "github" source in its settings; it cannot be pointed at ${target}`,
    )
  }
  if (!read.enabled) {
    return { status: 'disabled', target: target === '' ? null : target, current: read.current, changed: false }
  }
  if (target === '') {
    throw new Error(
      `deployment ${JSON.stringify(project)} has no repository recorded, so its github source cannot be pointed at ` +
        'its own project; record it with "wheelchair-agent deployment add <project> --repo owner/name"',
    )
  }
  if (sameRepository(read.current, target)) {
    return { status: 'aligned', target, current: read.current, changed: false }
  }
  if (check) return { status: 'drift', target, current: read.current, changed: false }
  const resolvedCli = typeof cliFor === 'function'
    ? await cliFor({ value: read.value, config: read.config, revision: read.revision })
    : cli
  await writeRepository(entry.port, {
    value: read.value,
    config: read.config,
    revision: read.revision,
    target,
    cli: resolvedCli,
    fetch: fetchImpl,
    timeoutMs,
  })
  return { status: 'configured', target, current: read.current, changed: true }
}

/** 注册表里的目标部署：给了 `--project` 就只取它，否则全部；未知项目直接报错。 */
function selectDeployments(registry, project) {
  if (project === undefined) return registry.deployments
  const entry = registry.deployments.find(item => item.project === project)
  if (entry === undefined) {
    throw new Error(`no deployment is registered for project ${JSON.stringify(project)}; run "wheelchair-agent deployment list"`)
  }
  return [entry]
}

/**
 * `deployment github [--project <p>] [--check]` 的实现；返回退出码，失败逐条 `FAIL:` 打印。
 *
 * 没有注册表时：`--check` 打一行 `note:` 并返回 0；写模式报错让操作者先 `deployment add`。
 */
export async function runDeploymentGithub({
  project,
  check = false,
  env = process.env,
  out = process.stdout,
  fetch: fetchImpl,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const registry = listDeployments({ env })
  if (!registry.exists) {
    if (check) {
      out.write(`note: no deployment registry at ${registry.file} yet; nothing to check\n`)
      return 0
    }
    throw new Error(
      `no deployment registry at ${registry.file} yet; run "wheelchair-agent deployment add <project>" first`,
    )
  }
  if (registry.deployments.length === 0) {
    if (check) {
      out.write(`note: ${registry.file} has no deployments; nothing to check\n`)
      return 0
    }
    throw new Error(`${registry.file} has no deployments; run "wheelchair-agent deployment add <project>" first`)
  }
  const entries = selectDeployments(registry, project)
  let failures = 0
  for (const entry of entries) {
    try {
      const outcome = await ensureGithubRepository({
        entry,
        project: entry.project,
        repository: entry.repository,
        check,
        fetch: fetchImpl,
        timeoutMs,
      })
      if (outcome.status === 'aligned') {
        out.write(`note: ${entry.project}: github source already points at ${outcome.target}\n`)
      } else if (outcome.status === 'configured') {
        out.write(`${entry.project}: github source now points at ${outcome.target}\n`)
      } else if (outcome.status === 'disabled') {
        out.write(outcome.target === null
          ? `note: ${entry.project}: github source is disabled; left it off\n`
          : `note: ${entry.project}: github source is disabled; left it off and did not point it at ${outcome.target}\n`)
      } else {
        failures += 1
        out.write(
          `FAIL: ${entry.project}: github repository is ${repositoryText(outcome.current)}, this deployment is ` +
            `${outcome.target}; ${CHECK_FIX}\n`,
        )
      }
    } catch (error) {
      failures += 1
      out.write(`FAIL: ${entry.project}: ${messageOf(error)}\n`)
    }
  }
  return failures === 0 ? 0 : 1
}

/**
 * doctor 用的只读审计：`{file, exists, rows}`，每行 `{project, target, current, status, message?}`。
 *
 * status 与 `ensureGithubRepository` 相同，另有 `no-source`（该部署没有 github source，跳过）、
 * `no-repository`（注册表没记仓库，无法判定）、`unreadable`（面板不可达/设置视图损坏）。
 * 这里不写、不重试，单行失败不影响其他部署。
 */
export async function auditDeploymentGithub({
  env = process.env,
  fetch: fetchImpl,
  timeoutMs = AUDIT_TIMEOUT_MS,
} = {}) {
  const registry = listDeployments({ env })
  const rows = []
  if (!registry.exists) return { file: registry.file, exists: false, rows }
  for (const entry of registry.deployments) {
    const base = { project: entry.project, target: entry.repository ?? null }
    if (!Number.isInteger(entry.port) || entry.port < 1) {
      rows.push({ ...base, status: 'unreadable', message: 'has no port recorded, so its panel API cannot be reached' })
      continue
    }
    try {
      const read = await readGithubSource(entry.port, { fetch: fetchImpl, timeoutMs })
      if (read.source === null) {
        rows.push({ ...base, status: 'no-source' })
        continue
      }
      // A disabled source is skipped even when the registry has no repository yet: it is not watching anything.
      if (!read.enabled) {
        rows.push({ ...base, status: 'disabled', current: read.current })
        continue
      }
      if (base.target === null || String(base.target).trim() === '') {
        rows.push({ ...base, status: 'no-repository', current: read.current })
        continue
      }
      rows.push({
        ...base,
        status: sameRepository(read.current, base.target) ? 'aligned' : 'drift',
        current: read.current,
      })
    } catch (error) {
      rows.push({ ...base, status: 'unreadable', message: messageOf(error) })
    }
  }
  return { file: registry.file, exists: true, rows }
}
