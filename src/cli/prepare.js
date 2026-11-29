import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { which, options, PREPARE } from './io.js'

/**
 * `prepare`：面板的 prepare 命令。
 *
 * 面板里存的是 `wheelchair-agent prepare`（命令名，不是绝对路径），项目路径来自执行环境变量
 * `DSH_SUPERAGENT_SPV_PROJECT` / `DSH_SUPERAGENT_DIR`。`--project` / `--dir` 是手动调试与测试用的显式
 * 覆盖，两者都给时显式参数优先（直接覆盖同名环境变量，`prepare.sh` 只读环境变量）。
 */
function commandPrepare(argv) {
  const parsed = options(argv, {
    command: 'prepare',
    usage: 'usage: wheelchair-agent prepare [--project tools/<name>|research/<name>] [--dir <ticket dir>]',
    flags: { '--project': 'project', '--dir': 'dir' },
  })
  if (!existsSync(PREPARE)) {
    process.stderr.write(`wheelchair-agent: the prepare command is missing at ${PREPARE}\n`)
    process.stderr.write('fix: run "bash install.sh" from the wheelchair-agent checkout\n')
    process.exit(1)
  }
  const env = { ...process.env }
  if (parsed.project !== undefined) env.DSH_SUPERAGENT_SPV_PROJECT = parsed.project
  if (parsed.dir !== undefined) env.DSH_SUPERAGENT_DIR = parsed.dir
  const shell = which('sh') ?? '/bin/sh'
  if (typeof process.execve === 'function') {
    try {
      process.execve(shell, [shell, PREPARE], env)
    } catch (error) {
      process.stderr.write(`wheelchair-agent: cannot run ${PREPARE}: ${error.message}\n`)
      process.exit(1)
    }
  }
  const child = spawnSync(shell, [PREPARE], { stdio: 'inherit', env })
  if (child.error) {
    process.stderr.write(`wheelchair-agent: cannot run ${PREPARE}: ${child.error.message}\n`)
    process.exit(1)
  }
  process.exit(child.status ?? 1)
}

export { commandPrepare }
