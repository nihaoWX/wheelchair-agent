# 插口与交付效果

本册收集 hook 的三条边界，以及挂在 `ticket.delivered` 上的服务侧内建效果的决策与退役记录。

本册由 `ARCHITECTURE/decisions.md` 按主题拆出（2026-11-29）；每条结论与证据保持原文，只修正失效路径。

## 插口（hooks）：可配置的是副作用，不可配置的是核心（2026-11-16）

在核心事件上挂用户脚本，手感对齐 superagent 的 `executor.prepare`。三条边界定死：

- **core path 不可配置、不可取消**：review 落盘、notice 进 SPV 队列、合并后的 `git pull --ff-only`、队列的
  rename 消费永远发生。hook 失败/超时/输出洪水只记账，不 gate、不包裹、不重试 core path——否则一个写坏的
  脚本就能让收件箱罢工。
- **内建行只描述、不执行**：`builtin:prepare / injection / prIssue / spvObjection / reviewRecord / mergePull /
  coldInstallNotice` 在设置里可见、可改名（`labels`），但不可删除；其中"文本可编辑、触发不可取消"的（注入消息、
  issue 通知）指向现有模板 id，不新造第二份文案。
- **新增 = 一段可复制的提示词，不是 UI 里的 shell 输入框**：`wheelchair-agent hook prompt <事件>` 生成中文说明
  （事件含义 / 何时触发 / 能触发几次 / 载荷字段 / 该写成什么 `hook add`），面板原样展示。加脚本永远由 agent 落笔。

事件名的诚实性：`ticket.delivered` 而不是 `ticket.ended`——队列只给 `acknowledgement / reply / notice`，
拿不到工单终态，叫 `ended` 的名字会被后来的人用错。冷安装挂 `inbox.merged` 而不是 `ticket.delivered`：
挂在 worker 报告上会在 PR 存在之前就触发。

## 交付后归档 worker 会话挂在 `ticket.delivered` 的内建效果上（2026-11-24）

**决定**：把 `worker-<ticketId>` 从默认侧栏归档，做成 hook 的**服务侧内建效果** `builtin:archiveSession`
（`src/spv/archive-effect.js`，由 `src/spv/hook-runner.js` 的 `effects` 注入调用），执行
`workspaceRegistry.archiveSession(id, { stopActivity: false })`。不新增 `ticket.ended` 事件，不改 superagent。

**理由**：superagent 自己只在 `ticket.ended` 归档（`src/app/sessions.ts:218-225`），而工单可以长时间停在
delivered，默认侧栏就一直列着已交付的 worker 会话；缺口恰好是 delivered→ended 这段。dsh 的归档只是往
registry-global 集合里加一个 id（日志原地保留、可取消、下次唤醒前 `revive()` 取消），是安全的软隐藏。
"移走会话目录"的方案已否决：`--resume` 会硬失败，superagent 的 master 会话会被 `src/app/runtime.ts:218`
的 `ensure(masterId)` 静默重建成空日志，运行中移动还会让写端继续往旧 inode 追加。

**为什么不在 `runHooksFor()` 的 items 循环里**：delivered 通常没有自定义行，`src/shared/hooks.js` 在
`items.length === 0` 时认领 occurrence 后提前返回，效果会被整个跳掉。所以效果由 runner 在脚本跑完后按
`builtinRowsFor(event)` 执行，且只在 occurrence 真的被认领时执行。

**取舍**：有 running/stopping job 的会话**完全跳过**——job 结束后的唤醒不走 `revive()`，归档落下会把那次唤醒
拒成 `blocked`，这种会话留给 `ticket.ended` 的归档（那条先杀 job）。turn 尚未结束（`WorkspaceActiveSessionError`）
→ `{ retry: true }`，后续 drain 最多重试 3 次；单次效果 15s 上限（效果跑在串行 drain 里，永不 settle 的调用会
让所有 hook 脚本停摆），超时不重试。会话从未创建（`WorkspaceUnknownSessionError`）→ 静默。

**守住它的测试**：`tests/test-hooks.mjs` 的 `builtin:archiveSession` 用例组——turn 中途重试、job 跳过、
未知会话静默、超时与放弃、`stopActivity: false`、同一 occurrence 不重复归档。

## 交付后自动合并：挂在 `ticket.delivered`，PR 身份从工单 clone 反推（2026-11-24）

**决定**：新增服务侧内建效果 `builtin:autoMerge`（`src/spv/auto-merge-effect.js`），由 `webui/lib/index.js` 以
`{ run, timeoutMs: 120_000 }` 交给 `src/spv/hook-runner.js`。开关 `merge.autoMerge` 默认 `false`（等于跳过人工
审查）。PR 身份不来自队列负载，而是 `work-plan` → 工单执行目录 → `git rev-parse --abbrev-ref HEAD` +
`git config --get remote.origin.url` → `gh pr list --head <branch>`。

**理由**：队列 reply 只带 `ticketId`/`thread`，改负载属于 superagent 侧（禁令下不做）；而工单的 clone 已经
知道自己是从哪个仓库、哪个分支提交的，这是唯一不需要新字段就能拿到 PR 身份的来源。五道闸门里
"`statusCheckRollup` 非空且全绿"把"仓库没有 CI"排除在外（dsh-superagent 就是这种），宁可留给人合。

**取舍**：合并之后不自己 `git pull`、不发冷安装通知——`inbox.merged` 的 watcher 会观察到 MERGED 并走既有
core path，两个事件职责不重叠。clone 被回收后效果只记一行日志（`no unique work directory`）。效果跑在串行
drain 里，120s 上限是显式代价：最坏情况下后续 hook 脚本推迟两分钟；`archiveSession` 仍保留 15s。
HARNESS 文件（`ARCHITECTURE*`、`PROGRESS.md`、`INSTRUCTIONS.md`）在 PR 里出现即不合并，因为那部分归操作者。

**守住它的测试**：`tests/test-hooks.mjs` 的 `builtin:autoMerge` 用例组——没有 PR、两个 open PR、draft、
`CONFLICTING`、检查为空、检查失败、命中 HARNESS、全绿合并一次、第二次 delivered 不动、开关关闭不动、
gh 失败只 warning。

## 自动合并整体下线：合并改为 spv/subspv 审核后手动执行（2026-12-05）

**决定**：按用户新规则（worker 只能提 PR，spv/subspv 审核后手动合并），删除 `src/spv/auto-merge-effect.js`、
`builtin:autoMerge` 内建行与 `merge.autoMerge` 设置键；`install.sh`、preset 拷贝表与面板分组同步删除。
`merge.autoMerge` 进入 `wca-core` 的 `RETIRED_KEYS`：旧 `settings.json` 仍能加载，读取时静默丢弃、不报
unknown key，下一次 fill/save 不再写回，其他值不变。

**理由**：2026-11-24 的实现把"合并"放进服务侧效果，等于在人工审查之前自动合入 main（`#106`/`#109`/`#111`
三次）。新规则把合并权收回到 spv/subspv，代码里不应保留第二套合并路径。`gh pr merge` 仍可手动执行，但不是
内建效果。

**取舍**：`ticket.delivered` 的内建行从三行降为两行（`injection`、`archiveSession`），设置键从 13 个降为
12 个；doctor 的 `worker.no-merge` 改为"源码里不得出现合并命令"，`merge.no-auto-merge` 改为"effect 文件/
内建行/设置键/安装拷贝都不得回来"。

**守住它的测试**：`crates/wca-core/src/settings.rs` 的 `legacy_auto_merge_key_is_retired`；
`tests/test-settings.mjs` 的 `testRetiredAutoMergeKey`；`tests/test-hooks.mjs` 的内建行契约（8 行，delivered
只有 `injection`/`archiveSession`）。
