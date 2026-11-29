import { join } from 'node:path'

import { UsageError, load, CLI_PATH, INSTALLED, ROOT, PRESET_DIR, STATE_DIR } from './io.js'
import { RESTART_USAGE } from './usage.js'

/**
 * `restart-all`：解析开关后交给 `src/spv/restart.js`（服务停止 → SPV 链停止 → 冷安装 → 服务启动 →
 * 由 `spv` 终端叙述并重开 TUI；tmux 只在终端消失时兜底）。
 *
 * `--session <id>` 是恢复目标（命令处理器传入调用会话的 id）；缺省时才回退到 `~/.dsh-tui/resume.txt`，
 * 并在日志里说明。任何未知项都在读服务/扫 `/proc` 之前报用法错误。退出码由实现返回，这里只写
 * `process.exitCode`，不结束进程。
 */
async function commandRestartAll(argv) {
  const parsed = {
    dryRun: false, force: false, noInstall: false, detach: false, run: false, all: false,
    session: undefined, project: undefined,
  }
  const booleans = {
    '--dry-run': 'dryRun',
    '--force': 'force',
    '--no-install': 'noInstall',
    '--detach': 'detach',
    '--run': 'run',
    '--all': 'all',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${RESTART_USAGE}\n`)
      return
    }
    if (word === '--session') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError('--session needs a value')
      if (value.trim() === '') throw new UsageError('--session needs a non-empty session id')
      if (parsed.session !== undefined) throw new UsageError('--session was already given')
      parsed.session = value.trim()
      index += 1
      continue
    }
    if (word === '--project' || word.startsWith('--project=')) {
      let value
      if (word === '--project') {
        value = argv[index + 1]
        if (value === undefined || value.startsWith('-')) throw new UsageError('--project needs a project name, e.g. tools/<name>')
        index += 1
      } else {
        value = word.slice('--project='.length)
        if (value === '') throw new UsageError('--project needs a project name, e.g. tools/<name>')
      }
      if (parsed.project !== undefined) throw new UsageError('--project was already given')
      parsed.project = value
      continue
    }
    const name = booleans[word]
    if (name === undefined) throw new UsageError(`unknown option ${JSON.stringify(word)} for "restart-all"`)
    if (parsed[name]) throw new UsageError(`${word} was already given`)
    parsed[name] = true
  }
  // --run is the detached child's mode. Combining them would spawn a child that immediately arms another.
  if (parsed.detach && parsed.run) throw new UsageError('--detach and --run cannot be combined')
  if (parsed.project === undefined && !parsed.all) {
    throw new UsageError(
      'restart-all needs --project <p> or --all: a bare restart of the whole machine is gone with the single ' +
        'deployment. Use --all to restart every registered deployment, or --project <p> for one. Run ' +
        '"wheelchair-agent deployment list" to see them.',
    )
  }
  const context = {
    root: ROOT,
    installed: INSTALLED,
    presetDir: PRESET_DIR,
    presetPatch: join(PRESET_DIR, 'preset-default.patch.yml'),
    stateDir: STATE_DIR,
    env: process.env,
    cwd: process.cwd(),
    cliPath: CLI_PATH,
  }
  if (parsed.all) {
    const { runRestart } = await load('src', 'spv', 'restart.js')
    process.exitCode = await runRestart(context, parsed)
    return
  }
  const { armProjectRestart, runProjectRestart } = await load('src', 'spv', 'deployment-restart.js')
  if (parsed.detach && !parsed.run && !parsed.dryRun) {
    process.exitCode = armProjectRestart(context, parsed)
    return
  }
  process.exitCode = await runProjectRestart(context, parsed)
}

export { commandRestartAll }
