import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { listDeployments } from '../shared/deployments.js'
import { deploymentForPath } from '../spv/ownership.js'
import { which, options, PREPARE } from './io.js'

/**
 * 工单目录属于哪份部署，就 clone 那份部署的项目。属性来自注册表（`WHEELCHAIR_AGENT_HOME` 下的
 * `deployments.json`），不来自执行环境变量：工单目录位于该部署的 `<stateDir>/work/` 下，取最长匹配。
 * 注册表缺失/坏掉时返回 undefined，交给 `prepare.sh` 的过渡兜底或它自己的报错。
 */
function projectFromDeployment(env) {
  let deployments
  try {
    deployments = listDeployments({ env }).deployments
  } catch (error) {
    process.stderr.write(
      `wheelchair-agent: cannot read the deployment registry (${error.message}); continuing without it\n`,
    )
    return undefined
  }
  for (const candidate of [env.DSH_SUPERAGENT_DIR, env.DSH_SUPERAGENT_STATE_DIR, process.cwd()]) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    const entry = deploymentForPath(candidate, deployments)
    if (entry !== undefined) return entry.project
  }
  return undefined
}

/**
 * `prepare`：面板的 prepare 命令。
 *
 * 面板里存的是 `wheelchair-agent prepare --project <项目>`（命令名，不是绝对路径）。项目解析顺序：
 * `--project` > 当前部署的注册表条目 > `DSH_SUPERAGENT_SPV_PROJECT`（已弃用的过渡兜底，由 prepare.sh
 * 打 note）。`--dir` 仍是手动调试/测试用的显式覆盖。显式参数传给 `prepare.sh`，不再改写环境变量。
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
  if (parsed.dir !== undefined) env.DSH_SUPERAGENT_DIR = parsed.dir
  const project = parsed.project ?? projectFromDeployment(env)
  const args = [PREPARE]
  if (project !== undefined) args.push('--project', project)
  const shell = which('sh') ?? '/bin/sh'
  if (typeof process.execve === 'function') {
    try {
      process.execve(shell, [shell, ...args], env)
    } catch (error) {
      process.stderr.write(`wheelchair-agent: cannot run ${PREPARE}: ${error.message}\n`)
      process.exit(1)
    }
  }
  const child = spawnSync(shell, args, { stdio: 'inherit', env })
  if (child.error) {
    process.stderr.write(`wheelchair-agent: cannot run ${PREPARE}: ${child.error.message}\n`)
    process.exit(1)
  }
  process.exit(child.status ?? 1)
}

export { commandPrepare }
