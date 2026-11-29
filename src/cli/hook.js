import { UsageError, load } from './io.js'

/**
 * `hook`：插口（hook）引擎的增删改查、试跑与提示词。
 *
 * 实现全在 `src/spv/hook.js`（纯函数库，返回退出码 0/1）；这里只做两件事：把 argv / 用法错误翻译成既有的
 * `UsageError`（退出码 2），并把返回码写进 `process.exitCode`。事件表在 `src/shared/hook-events.js`。
 */
async function commandHook(argv) {
  const { runHookCommand } = await load('src', 'spv', 'hook.js')
  try {
    process.exitCode = await runHookCommand(argv, { env: process.env, cwd: process.cwd() })
  } catch (error) {
    if (error?.code === 'HOOK_USAGE') throw new UsageError(error.message)
    throw error
  }
}

export { commandHook }
