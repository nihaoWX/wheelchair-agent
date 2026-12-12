#!/usr/bin/env node
/**
 * `wheelchair-agent` —— 操作者与 worker 的唯一命令入口（契约见 `ARCHITECTURE/cli.md`）。
 *
 * 本文件只做三件事：解析 argv、把子命令交给实现、决定退出码。**`process.exit` 只出现在这里**：
 * `process.exit` 只出现在 CLI 层（本入口与 `src/cli/`）：`src/` 是纯函数库，插件与 CLI 都 import 它，
 * 谁都不许自己结束进程。
 *
 * 子命令的实现分三类：
 *   - `prepare` / `service` / `jobctl`：`exec` 一个异构实现（sh / python3）。CLI 是门面，
 *     门面后面挂异构工具是正常的；`prepare.sh` 刻意保持 POSIX sh，不重写（`ARCHITECTURE/layout.md`）。
 *   - `spv`：把启动器当子进程跑（终端用 `stdio: 'inherit'` 继承），子进程因 `restart-all --detach`
 *     留下的 marker 退出时，由本进程叙述日志并在**同一终端**重新拉起；普通退出原样返回子进程的退出码。
 *     实现在 `src/spv/restart-ux.js`，所以 CLI 不再用 `exec` 换掉自己。
 *   - `dispatch` / `status`：直接 import `src/spv/*.js`，**不 spawn 子进程**——队列格式只有
 *     一份实现，`dispatch_worker` 工具与这里走同一个 `submitTask`。
 *   - `check`：`src/spv/check.js` 的四项运行时检查。
 *
 * 路径解析与共享 helper 在 `src/cli/io.js`（`configureCli`）：安装后本文件是 `<preset>/cli.js`，`prepare.sh`、`spv-launcher.sh`、`commands/`、`src/` 都在
 * 同一目录下；在 checkout 里它是 `bin/wheelchair-agent.mjs`，对应文件在 `../commands/`、`../preset/`、
 * `../src/`。`INSTALLED` 用「同目录有没有 preset.yml」区分这两种布局，不猜、不向上找。
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 安装后本文件是 `<preset>/cli.js`，checkout 里是 `bin/wheelchair-agent.mjs`：两种布局到 `src/cli/`
// 的相对路径不同，所以入口先用 preset.yml 判定布局，再按绝对路径 import 子命令门面。
const SELF_FILE = fileURLToPath(import.meta.url)
const SELF_DIR = dirname(SELF_FILE)
const INSTALLED = existsSync(join(SELF_DIR, 'preset.yml'))
const ROOT = INSTALLED ? SELF_DIR : join(SELF_DIR, '..')
const cli = await import(pathToFileURL(join(ROOT, 'src', 'cli', 'index.js')).href)
// `doctor` is loaded on its own so the CLI facade (src/cli/index.js) keeps its reviewed export budget.
const doctor = await import(pathToFileURL(join(ROOT, 'src', 'cli', 'doctor.js')).href)
// `preflight` and `retry` are loaded the same way, for the same budget reason.
const preflight = await import(pathToFileURL(join(ROOT, 'src', 'cli', 'preflight.js')).href)
const retry = await import(pathToFileURL(join(ROOT, 'src', 'cli', 'retry.js')).href)
const outbox = await import(pathToFileURL(join(ROOT, 'src', 'cli', 'outbox.js')).href)

cli.configureCli(SELF_FILE)

const [command, ...rest] = process.argv.slice(2)

try {
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      process.stdout.write(`${cli.USAGE}\n`)
      break
    case '--version':
    case '-v':
    case 'version':
      process.stdout.write(`wheelchair-agent ${cli.version()}\n`)
      break
    case 'spv':
      await cli.commandSpv(rest)
      break
    case 'subspv':
      await cli.commandSubspv(rest)
      break
    case 'prepare':
      cli.commandPrepare(rest)
      break
    case 'panel':
      await cli.commandPanel(rest)
      break
    case 'profiles':
      await cli.commandProfiles(rest)
      break
    case 'service':
      await cli.commandService(rest)
      break
    case 'jobctl':
      cli.commandPython(cli.JOBCTL, rest, 'jobctl')
      break
    case 'dispatch':
      await cli.commandDispatch(rest)
      break
    case 'status':
      await cli.commandStatus(rest)
      break
    case 'deployment':
      await cli.commandDeployment(rest)
      break
    case 'spv-project':
      await cli.commandSpvProject(rest)
      break
    case 'inbox':
      await cli.commandInbox(rest)
      break
    case 'work':
      await cli.commandWork(rest)
      break
    case 'restart-all':
      await cli.commandRestartAll(rest)
      break
    case 'session':
      await cli.commandSession(rest)
      break
    case 'hook':
      await cli.commandHook(rest)
      break
    case 'where':
      await cli.commandWhere(rest)
      break
    case 'wca-box':
      await cli.commandBox(rest)
      break
    case 'outbox':
      await outbox.commandOutbox(rest)
      break
    case 'check':
      await cli.commandCheck()
      break
    case 'preflight':
      process.exitCode = await preflight.commandPreflight(rest)
      break
    case 'retry':
      process.exitCode = await retry.commandRetry(rest)
      break
    case 'doctor':
      await doctor.commandDoctor(rest)
      break
    default:
      cli.usage(`unknown command ${JSON.stringify(command)}`)
  }
} catch (error) {
  // `doctor` uses exit 2 for "the doctor itself is broken": a bad anchor, a crashed check, or a usage
  // mistake. Every other command keeps the ordinary usage/error paths.
  if (command === 'doctor' && (error instanceof cli.UsageError || error instanceof doctor.DoctorError)) {
    process.stderr.write(`doctor: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
  if (error instanceof cli.UsageError) cli.usage(error.message)
  process.stderr.write(`wheelchair-agent: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}

