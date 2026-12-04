/**
 * `src/cli/` 的显式门面：入口按绝对路径 import 本文件，再从这里取子命令。
 *
 * 之所以用绝对路径而非相对 import：安装后入口是 `<preset>/cli.js`，checkout 里是
 * `bin/wheelchair-agent.mjs`，两者到 `src/cli/` 的相对路径不同；入口先用 preset.yml 判定布局，
 * 再 import 这一份门面。所有导出都显式列出，不做 `export *`。
 */
export { configureCli, UsageError, usage, version, JOBCTL } from './io.js'
export { USAGE } from './usage.js'
export { commandPrepare } from './prepare.js'
export { commandPython } from './job.js'
export { commandService } from './service.js'
export { commandPanel } from './panel.js'
export { commandProfiles } from './profiles.js'
export { commandSpv } from './spv.js'
export { commandSubspv } from './subspv.js'
export { commandDispatch } from './dispatch.js'
export { commandDeployment } from './deployment.js'
export { commandSpvProject } from './spv-project.js'
export { commandStatus } from './status.js'
export { commandInbox } from './inbox.js'
export { commandWork } from './work.js'
export { commandRestartAll } from './restart.js'
export { commandSession } from './session.js'
export { commandWhere } from './where.js'
export { commandBox, WCA_BOX_USAGE } from './box.js'
export { commandHook } from './hook.js'
export { commandCheck } from './check.js'
