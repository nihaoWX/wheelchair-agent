import { UsageError, load, PRESET_DIR } from './io.js'

/** `deployment`：维护项目 → 部署的注册表；参数错误按 CLI 约定转成 exit 2。 */
async function commandDeployment(argv) {
  const { runDeploymentCommand } = await load('src', 'spv', 'deployment.js')
  try {
    const code = await runDeploymentCommand(argv, { presetRoot: PRESET_DIR })
    if (typeof code === 'number' && code !== 0) process.exitCode = code
  } catch (error) {
    if (error?.code === 'DEPLOYMENT_USAGE') throw new UsageError(error.message)
    throw error
  }
}

export { commandDeployment }
