import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { UsageError, version, load, INSTALLED, ROOT, DSH_HOME, PRESET_DIR, STATE_DIR, PROFILE_ID } from './io.js'
import { WHERE_USAGE } from './usage.js'

/**
 * `where`：只读地列出这次安装把东西放在哪。
 *
 * 它回答的是「这东西到底把什么写到了哪里」——此前要读三个文件再加一次 `--check`。数据根的布局
 * （new/old/both）和待迁移状态只是描述，不触发迁移；真正的搬迁发生在第一个读文件的进程里。
 */
async function commandWhere(argv) {
  let json = false
  for (const word of argv) {
    if (word === '--json') {
      json = true
      continue
    }
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${WHERE_USAGE}\n`)
      return
    }
    throw new UsageError(`unknown option ${JSON.stringify(word)} for "where"`)
  }
  const { dataPaths, describeData } = await load('src', 'shared', 'home.js')
  const { resolveRoot } = await load('src', 'spv', 'paths.js')
  const { resolveWorkRoot } = await load('src', 'shared', 'work.js')
  const { resolveCheckout, resolveServiceUrl } = await load('src', 'spv', 'restart.js')
  const paths = dataPaths({ env: process.env, stateDir: STATE_DIR })
  const described = describeData({ env: process.env, stateDir: STATE_DIR })
  // The four wrappers are installed into BIN_DIR (SPV_BIN_DIR or ~/.local/bin), never into the preset
  // directory, so an installed CLI reports the same directory as a checkout CLI.
  const binDir = String(process.env.SPV_BIN_DIR ?? '').trim() || join(homedir(), '.local', 'bin')
  const wrappers = ['wheelchair-agent', 'spv', 'superagent-service', 'jobctl'].map(name => {
    const path = join(binDir, name)
    return { name, path, exists: existsSync(path) }
  })
  const profile = String(process.env.DSH_SUPERAGENT_PROFILE ?? '').trim() || PROFILE_ID
  const webuiPackage = join(DSH_HOME, 'profiles', profile, 'node_modules', 'wheelchair-agent-webui')
  let checkout = null
  try {
    checkout = resolveCheckout({
      env: process.env,
      root: ROOT,
      presetDir: PRESET_DIR,
      cwd: process.cwd(),
      installed: INSTALLED,
    }) ?? null
  } catch {
    // A malformed installed package.json must not hide every other path.
  }
  let workRoot
  let workRootError
  try {
    workRoot = resolveWorkRoot({ stateDir: STATE_DIR })
  } catch (error) {
    workRootError = error instanceof Error ? error.message : String(error)
  }
  let queue
  let queueError
  try {
    queue = resolveRoot()
  } catch (error) {
    queueError = error instanceof Error ? error.message : String(error)
  }
  const payload = {
    root: paths.root,
    rootExists: existsSync(paths.root),
    layout: described.layout,
    migrationPending: described.migrationPending,
    legacyStateDir: paths.legacyStateDir,
    data: {
      settings: paths.settings.current,
      inbox: paths.inbox.current,
      records: paths.records,
      reclaimed: paths.reclaimed.current,
      logs: paths.logs,
      restartLog: paths.restartLog.current,
      prepareLog: paths.prepareLog.current,
      migrationLog: paths.migrationLog,
    },
    presetDir: PRESET_DIR,
    presetDirExists: existsSync(PRESET_DIR),
    binDir,
    wrappers,
    webuiPackage,
    webuiPackageExists: existsSync(webuiPackage),
    checkout,
    checkoutExists: checkout !== null && existsSync(checkout),
    queue: queueError === undefined
      ? { path: queue, exists: existsSync(queue) }
      : { path: null, exists: false, error: queueError },
    workRoot: workRootError === undefined
      ? { path: workRoot, exists: existsSync(workRoot) }
      : { path: null, exists: false, error: workRootError },
    logs: { dir: paths.logs, restartAll: paths.restartLog.current, prepare: paths.prepareLog.current },
    panelUrl: resolveServiceUrl({ env: process.env }),
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return
  }
  const yes = value => (value ? 'exists' : 'missing')
  const lines = [
    `wheelchair-agent ${version()}`,
    `  root:          ${payload.root} (${yes(payload.rootExists)}; layout ${payload.layout}` +
      `${payload.migrationPending ? ', migration pending' : ''})`,
    `    settings:    ${payload.data.settings}`,
    `    inbox:       ${payload.data.inbox}`,
    `    records:     ${payload.data.records}`,
    `    reclaimed:   ${payload.data.reclaimed}`,
    `    logs:        ${payload.data.logs}`,
    `  preset:        ${payload.presetDir} (${yes(payload.presetDirExists)})`,
    `  wrappers:      ${payload.binDir}`,
    ...payload.wrappers.map(wrapper => `    ${wrapper.name.padEnd(18)} ${wrapper.path} (${yes(wrapper.exists)})`),
    `  webui package: ${payload.webuiPackage} (${yes(payload.webuiPackageExists)})`,
    `  checkout:      ${payload.checkout ?? '(not resolved)'} (${yes(payload.checkoutExists)})`,
    `  queue:         ${payload.queue.path} (${yes(payload.queue.exists)})`,
    `  work root:     ${payload.workRoot.path ?? `(not resolved: ${payload.workRoot.error})`} ` +
      `(${yes(payload.workRoot.exists)})`,
    `  logs:          ${payload.logs.dir}`,
    `    restart-all: ${payload.logs.restartAll}`,
    `    prepare:     ${payload.logs.prepare}`,
    `  panel:         ${payload.panelUrl}`,
  ]
  process.stdout.write(`${lines.join('\n')}\n`)
}

export { commandWhere }
