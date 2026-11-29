/**
 * 插口（hook）引擎的入口：**在项目事件上自动跑一段脚本**，跑完就把结果写进记录，绝不影响 core path。
 *
 * 两条路径，必须分清（契约见 `ARCHITECTURE/hooks/contract.md`，其余细节在 `ARCHITECTURE/hooks/` 的其他三册）：
 *   - **core path**：review 落盘、notice 进 SPV 队列、合并后的 `git pull --ff-only`、队列 rename 式消费——
 *     这些永远发生，不可配置、不可取消。它们的实现分别在 `src/spv/inbox.js`、`src/spv/injector.js` 与
 *     `src/superagent/spv.js`，本模块**不碰**。
 *   - **hook**：额外的副作用。它可以失败、超时、exit 1；引擎记录后继续下一个。hook 从不包裹、不 gate、
 *     不重试 core path。
 *
 * 实现按职责拆在 `hooks/` 下，本文件只是显式 re-export 门面，导出的名字与拆分前完全一致：
 *   - `hooks/payload.js`：示例负载、occurrence id、cwd、白名单环境的参数整形；
 *   - `hooks/records.js`：设置 → 插口模型、`records/hooks.jsonl` 的追加与读取；
 *   - `hooks/cursor.js`：`records/events-cursor.json` 的认领与锁；
 *   - `hooks/spool.js`：`records/hook-events/` 的写入/读取/隔离，以及只读的队列事件读取；
 *   - `hooks/exec.js`：spawn 脚本、超时与有界输出（执行面单独成册）；
 *   - `hooks/prompt.js`：给操作者的「新增 hook」中文提示词；
 *   - `hooks/panel.js`：面板只读视图与运行状态。
 *
 * 全部是纯 Node builtins、无 dsh import、无 `process.exit`（`install.sh` 会把它复制进 preset 与 webui 包，
 * 它必须能单独存在，见 `ARCHITECTURE/layout.md` 规则 3）。
 */
export { EVENTS, BUILTIN_ROWS, builtinRowById, builtinRowsFor, eventById } from './hook-events.js'
export { HOOK_INTERVAL_DEFAULT, HOOK_INTERVAL_MAX, HOOK_TIMEOUT_CAP, HOOK_TIMEOUT_DEFAULT } from './settings.js'

export {
  HOOKS_RECORD_FILE,
  EVENTS_CURSOR_FILE,
  readHooks,
  hooksRecordPath,
  hookRecord,
  readHookRecords,
} from './hooks/records.js'
export { CURSOR_VERSION, eventsCursorPath, readCursor, writeCursor, hasEvent, claimEvent } from './hooks/cursor.js'
export {
  HOOK_SPOOL_DIR,
  HOOK_SPOOL_VERSION,
  QUEUE_TEXT_LIMIT,
  QUEUE_EVENT_KINDS,
  hookSpoolDir,
  writeHookSpoolEvent,
  readHookSpoolEvents,
  removeHookSpoolEvent,
  quarantineHookSpoolEvent,
  resolveQueueRoot,
  readQueueEvents,
} from './hooks/spool.js'
export { OUTPUT_LIMIT, KILL_GRACE_MS, runOneHook, runHooksFor } from './hooks/exec.js'
export {
  requireEvent,
  samplePayload,
  eventIdFor,
  resolveHookTimeout,
  hookCwd,
  hookEnv,
} from './hooks/payload.js'
export { buildHookPrompt } from './hooks/prompt.js'
export {
  HOOK_PANEL_RUN_LIMIT,
  HOOK_PANEL_STDERR_LIMIT,
  describeHookRun,
  latestHookRuns,
  buildHookPanel,
} from './hooks/panel.js'
