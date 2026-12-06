/**
 * `wheelchair-agent deployment prompts` — 让每份部署的 dsh-superagent `append` 指向它自己那份角色提示词。
 *
 * `INSTRUCTIONS/4_agent.md` 的加载表规定：orchestrator = superagent 原生提示词 + 对应那份
 * `proj-dev-*` / `research-task-*` 文件；worker = superagent 原生 worker 提示词 + 对应那份文件。
 * 这里把文件全文写进 dsh-superagent 的 `append.orchestrator` / `append.worker`（PR #4 起的可选字段），
 * 前者在该角色提示词的末尾追加一个独立的 `runtime/append/<role>` 段，不改写任何内置段。
 *
 * 两个边界：
 *   - 只走部署面板的 loopback HTTP API（`GET/PUT /orchestrator/api/prompts`，带 `revision` 的乐观并发，
 *     409 时重读一次再试一次），**不**直接改部署目录里的文件。面板的 loopback 路由只接受同源请求，
 *     所以每个请求都带 `x-orchestrator-request: 1` 与匹配监听端口的 `Host`。
 *   - 不覆盖操作者在面板里的手改：`<dataRoot>/records/prompts-append.json` 记着每个项目、每个角色
 *     上次由本命令写进去的 sha256；append 与它不同、也与当前文件不同，就判定为手改并拒绝写。
 *
 * 判定（`planAppend`）与动作：
 *   - 空/缺失                     → `absent`，写；
 *   - 等于当前文件全文             → `current`，幂等跳过并打 `note:`；
 *   - 等于我们上次写的 sha         → `stale`（文件在重装后变了，但 append 仍是我们的旧文本），写；
 *   - 与记录和文件都不同           → `hand-edited`，不写；`--force` 才覆盖并更新记录。
 *
 * `--check` 只读：`absent` / `stale` / `hand-edited` 逐条打印并以 exit 1 结束；`--check` 不写记录，
 * 也不改任何设置。doctor 用 `auditDeploymentPrompts()` 做同一判定。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { listDeployments } from '../shared/deployments.js'
import { dataPaths } from '../shared/home.js'

/** dsh-superagent 的两个角色；顺序稳定，输出按此顺序。 */
export const PROMPT_ROLES = Object.freeze(['orchestrator', 'worker'])
/** 项目类型 → 项目名前缀；与 subspv 的选文件规则一致。 */
export const PROMPT_KINDS = Object.freeze({ 'proj-dev': 'tools/', 'research-task': 'research/' })
/** 记录我们写进去的 sha256 的文件名，位于 `<dataRoot>/records/`。 */
export const APPEND_RECORD_FILE = 'prompts-append.json'
/** dsh-superagent 的提示词设置端点（loopback 管理 API）。 */
export const PROMPTS_PATH = '/orchestrator/api/prompts'

const REQUEST_TIMEOUT_MS = 5_000
const AUDIT_TIMEOUT_MS = 1_500

function messageOf(error) {
  return String(error?.message ?? error)
}

/** 项目类型：`tools/*` → proj-dev，`research/*` → research-task；其它一律报错，绝不猜。 */
export function projectKindOf(project) {
  const value = String(project ?? '').trim().replace(/\/+$/, '')
  if (value.startsWith(PROMPT_KINDS['proj-dev'])) return 'proj-dev'
  if (value.startsWith(PROMPT_KINDS['research-task'])) return 'research-task'
  throw new Error(
    `cannot choose an appended system prompt for project ${JSON.stringify(value)}: expected a project under ` +
      'tools/ (project development) or research/ (research task)',
  )
}

/** 某项目类型、某角色对应的提示词文件名。 */
export function promptFileName(kind, role) {
  return `${kind}-${role}-sys-prompts.md`
}

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/** 安装好的 preset 的 `sys-prompts/` 目录；显式 presetRoot 优先，否则用 DSH_HOME 下的安装位置。 */
export function installedPromptDir({ env = process.env, presetRoot } = {}) {
  if (typeof presetRoot === 'string' && presetRoot !== '' && existsSync(join(presetRoot, 'sys-prompts'))) {
    return join(presetRoot, 'sys-prompts')
  }
  const dshHome = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(dshHome, '.agent-presets', 'spv', 'sys-prompts')
}

/** 读记录文件：`{ <project>: { <role>: sha256 } }`；缺文件返回空对象，坏文件报错、绝不当作空。 */
export function readAppendRecord({ env = process.env } = {}) {
  const file = join(dataPaths({ env }).records, APPEND_RECORD_FILE)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, exists: false, entries: {} }
    throw new Error(`cannot read the prompt-append record at ${file} (${messageOf(error)})`)
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error(`the prompt-append record at ${file} is not valid JSON (${messageOf(error)}); fix or remove it`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`the prompt-append record at ${file} must be a JSON object keyed by project`)
  }
  return { file, exists: true, entries: value }
}

/** 原子写记录；只保留我们写过的项目/角色，值一律是 64 位十六进制 sha256。 */
export function writeAppendRecord(entries, { env = process.env } = {}) {
  const file = join(dataPaths({ env }).records, APPEND_RECORD_FILE)
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
  return file
}

/**
 * 一个角色的判定：`action: 'write' | 'skip'`，`state` 是 `absent` / `current` / `stale` / `hand-edited`。
 * `recorded` 是记录里那一条 sha256（可能不存在）；`force` 只影响手改。
 */
export function planAppend({ append, fileText, recorded, force = false } = {}) {
  const current = typeof append === 'string' ? append : ''
  const trimmed = current.trim()
  if (trimmed === '') return { action: 'write', state: 'absent' }
  if (trimmed === String(fileText ?? '').trim()) return { action: 'skip', state: 'current' }
  if (typeof recorded === 'string' && recorded !== '' && recorded === sha256(current)) {
    // 是我们上次写的，但安装文件已经更新：重写，而不是把手改保护用错地方。
    return { action: 'write', state: 'stale' }
  }
  return { action: force ? 'write' : 'skip', state: 'hand-edited' }
}

function panelUrl(port) {
  return `http://127.0.0.1:${port}`
}

/** 一次面板 JSON 请求；非 2xx 抛错并带 `status`，供 409 重试。 */
async function panelJson(port, path, { method = 'GET', body, fetch: fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('cannot talk to the deployment: no fetch implementation')
  const url = `${panelUrl(port)}${path}`
  const headers = { accept: 'application/json', 'x-orchestrator-request': '1', Host: `127.0.0.1:${port}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      cache: 'no-store',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`cannot reach the deployment at ${url} (${messageOf(error)})`)
  }
  let text
  try {
    text = await response.text()
  } catch (error) {
    throw new Error(`cannot read the reply from the deployment at ${url} (${messageOf(error)})`)
  }
  const status = Number(response.status)
  let value
  try {
    value = text.trim() === '' ? null : JSON.parse(text)
  } catch {
    throw new Error(`the deployment at ${url} returned non-JSON for ${method} ${path} (HTTP ${status}): ${text.slice(0, 200)}`)
  }
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    const detail = typeof value?.error === 'string' ? value.error : text.slice(0, 200)
    const error = new Error(`the deployment at ${url} answered ${method} ${path} with HTTP ${status}${detail === '' ? '' : `: ${detail}`}`)
    error.status = status
    throw error
  }
  return value
}

/** 读一个部署的提示词设置：`{revision, config}`；没有 prompts 路由时给出升级提示。 */
async function readPrompts({ port, fetch: fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const view = await panelJson(port, PROMPTS_PATH, { fetch: fetchImpl, timeoutMs })
  const current = view?.current
  if (current === null || typeof current !== 'object' || current.config === null || typeof current.config !== 'object') {
    throw new Error(
      `the deployment at ${panelUrl(port)} returned no prompt configuration; its dsh-superagent may predate the ` +
        'per-role append field, so update dsh-superagent',
    )
  }
  if (!Number.isInteger(current.revision) || current.revision < 0) {
    throw new Error(`the deployment at ${panelUrl(port)} returned a prompt configuration without a valid revision`)
  }
  return { revision: current.revision, config: current.config }
}

/** 用最新 revision 写回：`PUT {config, baseRevision}`；409 由调用方重读后重试。 */
async function writePrompts({ port, config, revision, fetch: fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  await panelJson(port, PROMPTS_PATH, {
    method: 'PUT',
    body: { config, baseRevision: revision },
    fetch: fetchImpl,
    timeoutMs,
  })
}

/** 读一个项目两份角色文件；缺文件时报出安装路径与修法。 */
function readPromptFiles({ project, dir }) {
  const kind = projectKindOf(project)
  const files = {}
  for (const role of PROMPT_ROLES) {
    const file = join(dir, promptFileName(kind, role))
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new Error(`the installed prompt file ${file} is missing; run "bash install.sh --project ${project}"`)
      }
      throw new Error(`cannot read the installed prompt file ${file} (${messageOf(error)})`)
    }
    files[role] = { file, text, sha256: sha256(text) }
  }
  return { kind, files }
}

/** `--check` 的一行：状态、两个 sha 与修法。 */
function checkLine(project, role, state, detail) {
  if (state === 'absent') return `${project}: ${role} append is absent; run "wheelchair-agent deployment prompts"`
  if (state === 'stale') {
    return `${project}: ${role} append is stale (installed ${detail.installed.slice(0, 12)}…, file ${detail.file.slice(0, 12)}…); run "wheelchair-agent deployment prompts"`
  }
  if (state === 'hand-edited') {
    return `${project}: ${role} append keeps a hand-edited version, which differs from ${detail.file.slice(0, 12)}…; pass --force to overwrite`
  }
  return `note: ${project}: ${role} append is current (sha256 ${detail.file.slice(0, 12)}…)`
}

/**
 * 对选中的部署跑一次比较/写入。返回 exit code：0 全部成功（`--check` 时全部 current），1 有漂移或失败。
 */
export async function runDeploymentPrompts({
  project,
  check = false,
  force = false,
  env = process.env,
  out = process.stdout,
  fetch: fetchImpl = globalThis.fetch,
  presetRoot,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const registry = listDeployments({ env })
  if (!registry.exists) {
    if (check) {
      out.write(`no deployment registry at ${registry.file} yet; nothing to check\n`)
      return 0
    }
    throw new Error(`no deployment registry at ${registry.file} yet; run "wheelchair-agent deployment add <project>"`)
  }
  const selected = project === undefined ? registry.deployments : registry.deployments.filter(entry => entry.project === project)
  if (project !== undefined && selected.length === 0) {
    throw new Error(`no deployment is registered for project ${JSON.stringify(project)}; run "wheelchair-agent deployment list"`)
  }
  if (selected.length === 0) {
    out.write(`the deployment registry at ${registry.file} has no entries\n`)
    return 0
  }

  const dir = installedPromptDir({ env, presetRoot })
  const record = readAppendRecord({ env })
  const entries = structuredClone(record.entries)
  let code = 0

  for (const entry of selected) {
    const where = entry.project
    try {
      if (!Number.isInteger(entry.port)) throw new Error(`deployment ${where} has no port; run "wheelchair-agent deployment list"`)
      const { files } = readPromptFiles({ project: where, dir })
      const first = await readPrompts({ port: entry.port, fetch: fetchImpl, timeoutMs })
      const decide = config => {
        const decided = {}
        for (const role of PROMPT_ROLES) {
          const append = config?.append?.[role]
          decided[role] = planAppend({
            append,
            fileText: files[role].text,
            recorded: entries[where]?.[role],
            force,
          })
        }
        return decided
      }

      let revision = first.revision
      let config = first.config
      let decided = decide(config)
      const pending = PROMPT_ROLES.filter(role => decided[role].action === 'write')

      if (!check && pending.length > 0) {
        const next = { ...config, append: { ...(config.append ?? {}) } }
        for (const role of pending) next.append[role] = files[role].text
        try {
          await writePrompts({ port: entry.port, config: next, revision, fetch: fetchImpl, timeoutMs })
        } catch (error) {
          if (error.status !== 409) throw error
          const latest = await readPrompts({ port: entry.port, fetch: fetchImpl, timeoutMs })
          revision = latest.revision
          config = latest.config
          decided = decide(config)
          const retry = PROMPT_ROLES.filter(role => decided[role].action === 'write')
          if (retry.length > 0) {
            const merged = { ...config, append: { ...(config.append ?? {}) } }
            for (const role of retry) merged.append[role] = files[role].text
            try {
              await writePrompts({ port: entry.port, config: merged, revision, fetch: fetchImpl, timeoutMs })
            } catch (failure) {
              if (failure.status === 409) {
                throw new Error(`deployment ${where} kept changing its prompt settings; rerun "wheelchair-agent deployment prompts"`)
              }
              throw failure
            }
          }
        }
        for (const role of PROMPT_ROLES.filter(role => decided[role].action === 'write')) {
          entries[where] = { ...(entries[where] ?? {}), [role]: files[role].sha256 }
        }
      }

      for (const role of PROMPT_ROLES) {
        const state = decided[role].state
        const detail = { installed: entries[where]?.[role] ?? '', file: files[role].sha256 }
        if (check) {
          out.write(`${checkLine(where, role, state, detail)}\n`)
          if (state !== 'current') code = 1
        } else if (decided[role].action === 'write') {
          out.write(`${where}: wrote ${role} append from ${files[role].file}\n`)
        } else if (state === 'current') {
          out.write(`note: ${where}: ${role} append is already current (sha256 ${files[role].sha256.slice(0, 12)}…)\n`)
        } else {
          out.write(
            `note: ${where} keeps a hand-edited ${role} append (sha256 ${files[role].sha256.slice(0, 12)}…); ` +
              'run with --force to overwrite\n',
          )
        }
      }
    } catch (error) {
      code = 1
      out.write(`FAIL: ${where}: ${messageOf(error)}\n`)
    }
  }

  if (!check) {
    const changed = JSON.stringify(entries) !== JSON.stringify(record.entries)
    if (changed) writeAppendRecord(entries, { env })
  }
  return code
}

/**
 * 只读审计：给 doctor 用。返回每份部署、每个角色的 `{project, role, state, detail}`，读不到时
 * `state: 'unreadable'` 并带 `detail.error`。
 */
export async function auditDeploymentPrompts({ env = process.env, presetRoot, fetch: fetchImpl = globalThis.fetch, timeoutMs = AUDIT_TIMEOUT_MS } = {}) {
  const registry = listDeployments({ env })
  if (!registry.exists || registry.deployments.length === 0) return { installed: true, rows: [] }
  const dir = installedPromptDir({ env, presetRoot })
  // A checkout that never installed a preset has nothing to compare: report "not installed" so the doctor
  // can pass the source-layer claim instead of failing on files the operator was never told to install.
  if (!existsSync(dir)) return { installed: false, rows: [] }
  const record = readAppendRecord({ env })
  const rows = []
  for (const entry of registry.deployments) {
    let files
    try {
      files = readPromptFiles({ project: entry.project, dir }).files
    } catch (error) {
      const missing = /is missing; run "bash install\.sh/.test(messageOf(error))
      rows.push({ project: entry.project, role: '*', state: missing ? 'missing' : 'unreadable', detail: { error: messageOf(error) } })
      continue
    }
    let prompts
    try {
      if (!Number.isInteger(entry.port)) throw new Error('it has no port')
      prompts = await readPrompts({ port: entry.port, fetch: fetchImpl, timeoutMs })
    } catch (error) {
      rows.push({ project: entry.project, role: '*', state: 'unreadable', detail: { error: messageOf(error) } })
      continue
    }
    for (const role of PROMPT_ROLES) {
      const state = planAppend({
        append: prompts.config?.append?.[role],
        fileText: files[role].text,
        recorded: record.entries[entry.project]?.[role],
      }).state
      rows.push({
        project: entry.project,
        role,
        state,
        detail: { file: files[role].sha256, installed: record.entries[entry.project]?.[role] ?? '' },
      })
    }
  }
  return { installed: true, rows }
}
