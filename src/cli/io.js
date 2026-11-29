import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * CLI 的路径解析与共享 helper（`ARCHITECTURE/cli.md`）。
 *
 * 安装后入口是 `<preset>/cli.js`，`prepare.sh`、`spv-launcher.sh`、`commands/`、`src/` 都在同一目录下；
 * 在 checkout 里它是 `bin/wheelchair-agent.mjs`，对应文件在 `../commands/`、`../preset/`、`../src/`。
 * `INSTALLED` 用「同目录有没有 preset.yml」区分这两种布局，不猜、不向上找。
 *
 * 这些绑定由 `configureCli()` 在入口模块里一次性填好：命令模块只在函数体里读它们，模块加载时还没有值。
 */
export let SELF_DIR = ''
export let CLI_PATH = ''
/** 安装形态：`<preset>/cli.js` 旁边就有 preset.yml。 */
export let INSTALLED = false
/** 仓库根（checkout）或 preset 根（安装后）。 */
export let ROOT = ''
/** 安装后 `prepare.sh` 与 `spv-launcher.sh` 在 preset 根；checkout 里在 `commands/` 与 `preset/`。 */
export let PREPARE = ''
export let LAUNCHER = ''
export let SERVICE = ''
export let JOBCTL = ''
/** 面板与 `check` 都按命令名引用本程序，所以默认 preset 目录由 DSH_HOME 推出。 */
export let DSH_HOME = ''
export let PRESET_DIR = ''
export let STATE_DIR = ''
export let DATA_ROOT = ''
export let PROJECTS_ROOT = ''
/** The installed webui package keeps the same `lib/client.js` + `vendor/` layout as the checkout. */
export let PROFILE_ID = ''
export let WEBUI_ROOT = ''

/** 由入口模块传入自身的绝对路径；其余路径全部从这里推出。 */
export function configureCli(cliPath) {
  CLI_PATH = cliPath
  SELF_DIR = dirname(cliPath)
  INSTALLED = existsSync(join(SELF_DIR, 'preset.yml'))
  ROOT = INSTALLED ? SELF_DIR : join(SELF_DIR, '..')
  PREPARE = INSTALLED ? join(ROOT, 'prepare.sh') : join(ROOT, 'commands', 'prepare.sh')
  LAUNCHER = INSTALLED ? join(ROOT, 'spv-launcher.sh') : join(ROOT, 'preset', 'spv-launcher.sh')
  SERVICE = join(ROOT, 'commands', 'superagent-service.py')
  JOBCTL = join(ROOT, 'commands', 'jobctl.py')
  DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
  PRESET_DIR = INSTALLED ? SELF_DIR : join(DSH_HOME, '.agent-presets', 'spv')
  STATE_DIR = process.env.DSH_SUPERAGENT_STATE_DIR || join(DSH_HOME, 'state', 'superagent')
  DATA_ROOT = process.env.WHEELCHAIR_AGENT_HOME || join(homedir(), '.wheelchair-agent')
  PROJECTS_ROOT = process.env.SPV_PROJECTS_ROOT || join(homedir(), 'bioagentforge')
  PROFILE_ID = String(process.env.DSH_SUPERAGENT_PROFILE ?? '').trim() || 'wca'
  WEBUI_ROOT = INSTALLED
    ? join(DSH_HOME, 'profiles', PROFILE_ID, 'node_modules', 'wheelchair-agent-webui')
    : join(ROOT, 'webui')
  process.env.WHEELCHAIR_AGENT_WEBUI ??= WEBUI_ROOT
}

/** 用法错误：退出码 2，与「命令失败」（1）分开。 */
class UsageError extends Error {}

/** 打印用法错误并退出 2。 */
function usage(message) {
  process.stderr.write(`wheelchair-agent: ${message}\n`)
  process.stderr.write('fix: run "wheelchair-agent --help" to see the commands and their options\n')
  process.exit(2)
}

/**
 * 在 PATH 里找一个可执行文件，返回绝对路径；找不到返回 undefined。
 *
 * `process.execve` **不做 PATH 查找**（它直接调 execve(2)），所以 `python3` 这样的名字必须先解析成
 * 绝对路径，否则 execve 以 ENOENT 失败——而那个失败是致命的，连 catch 都来不及。
 */
function which(name) {
  if (name.includes('/')) return existsSync(name) ? name : undefined
  for (const dir of String(process.env.PATH ?? '').split(':')) {
    if (dir === '') continue
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * 用 `exec` 换掉本进程，让子进程直接继承终端、信号与退出码。
 *
 * `process.execve` 在 Node 22.15+ / 24 上可用；不可用时退回 `spawnSync` + 转发退出码，行为等价，
 * 只是多一个进程。两者都不经过 shell，所以参数里的空格与引号不会被重新解释。
 */
function exec(file, args) {
  const resolved = which(file)
  if (resolved === undefined) {
    process.stderr.write(`wheelchair-agent: cannot find ${file} on PATH\n`)
    process.exit(1)
  }
  if (typeof process.execve === 'function') {
    try {
      process.execve(resolved, [resolved, ...args])
    } catch (error) {
      // execve 的失败在部分平台上不可捕获（进程直接退出），所以能走到这里时只补一句说明。
      process.stderr.write(`wheelchair-agent: cannot run ${resolved}: ${error.message}\n`)
      process.exit(1)
    }
  }
  const child = spawnSync(resolved, args, { stdio: 'inherit' })
  if (child.error) {
    process.stderr.write(`wheelchair-agent: cannot run ${resolved}: ${child.error.message}\n`)
    process.exit(1)
  }
  process.exit(child.status ?? 1)
}

/** 取一个子命令自己的参数；`--help` 就地打印该命令的用法。 */
function options(argv, spec) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${spec.usage}\n`)
      process.exit(0)
    }
    const name = spec.flags[word]
    if (name === undefined) throw new UsageError(`unknown option ${JSON.stringify(word)} for "${spec.command}"`)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`${word} needs a value`)
    }
    parsed[name] = value
    index += 1
  }
  return parsed
}

/** 读版本号：checkout 用仓库 package.json，安装后用 preset 的 package.json。 */
function version() {
  for (const file of [join(ROOT, 'package.json'), join(SELF_DIR, 'package.json')]) {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof value.version === 'string' && value.version !== '') return value.version
    } catch {
      // 下一个候选；都没有时退回下面的常量。
    }
  }
  return '0.0.0-unknown'
}

/** 动态 import 一个 `src/` 模块（安装后与 checkout 的相对位置不同，所以按绝对路径 import）。 */
function load(...segments) {
  return import(pathToFileURL(join(ROOT, ...segments)).href)
}

/** 一行预览：把正文压成单行，避免 CLI 输出被长文本淹没。 */
function preview(text, limit) {
  const flat = String(text ?? '').trim().replace(/\s+/g, ' ')
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

export { UsageError, usage, which, exec, options, version, load, preview }
