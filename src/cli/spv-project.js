import { UsageError, load } from './io.js'

/** `spv-project`：维护数据根下的 spv 项目表；参数错误同样转成 exit 2。 */
function commandSpvProject(argv) {
  return load('src', 'spv', 'spv-project.js').then(({ runSpvProjectCommand }) => {
    try {
      runSpvProjectCommand(argv)
    } catch (error) {
      if (error?.code === 'SPV_PROJECT_USAGE') throw new UsageError(error.message)
      throw error
    }
  })
}

export { commandSpvProject }
