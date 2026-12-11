# Current State

main 在 `5f13524`（2026-12-12）。本轮十二单落地：`#144`–`#153`（box 四态、面板 Box 页含乐观锁、doctor 出处只展示、
`message_worker`、doctor-truth、worker 等触发通知、`stop_ticket`、逐单状态、doctor 工具扫描、`run-suite` 驱动）
以及 `dsh-superagent` 的 `#5`/`#6`/`#7`（静默回合上报、`ticket-command` Source、队列命令以 `spv/operator` 身份）。

本机已核：`node tests/run-suite.mjs` **57 条全绿**（`passed: 57 / failed: 0 / not run: 0`，`SUITE_EXIT:0`）、
`doctor` `46 checks: 0 failed`、`stop_ticket` 在活部署上端到端跑通（工单 `17137c5e` 已 `ended { by: human,
outcome: stopped }`）。

**已装副本落后 checkout**（`#152`/`#153` 改了预设里的 doctor 与 `tests/run-suite.mjs`），等操作者退会话后冷装一次。
装完即用新的 `npm test` 语义：默认跑完全部、失败与"没跑"分开计、core stamp 只在 Rust 源码变化时才拦。

# Completed

- `#153` `run-suite` 驱动：默认跑完所有套件再汇总（`passed` / `failed` / `not run` 分开，有失败或没跑即非 0 退出）；
  `--fail-fast` 保留但收尾写明未运行条数；core stamp 前置检查——Rust 源码或 artifact 摘要不一致才阻断，
  **仅 commit 不同只警告**（docs-only 提交是常态，不能因此拒跑 `npm test`）。变异验证：改成恒 fail-fast → 2 条
  测试红；commit 警告改阻断 → 1 条测试红。
- `#152` doctor 工具扫描：`SPV_TOOL_FILES` / `SUBSPV_TOOL_FILES` 是"工具住在哪个模块"的唯一清单，另加
  `unlistedToolModules` 扫 `src/spv/`、`src/subspv/`、`src/shared/`，模块注册了工具却没登记 → FAIL 并点名。
  实测把 `src/spv/queue-status.js` 从清单摘掉 → `FAIL spv.tool-set … src/spv/queue-status.js (queue_wca_status)`。
- `dsh-superagent#7` 队列命令身份：`ticket-command` 的 Trigger 取 `spv` Source 自己的 actor（缺省 `operator`），
  策略侧未改。实测改前 `refused: A stop needs an explicit request from a sender on the list`，改后 `state: stopped`。
- 更早（同一轮）：`#144`–`#151`、`dsh-superagent#5`/`#6` 见各 PR 描述与更早的 PROGRESS 快照（git 历史）。

# In Progress

- 无（下一次动作是冷装，见 Next Steps 1）。

# Known Issues

- **box 的 `resolve`/`reopen` 仍无条件覆盖**（`crates/wca-core/src/mailbox.rs:418-449`）：面板走 `Set` 已防，
  `wca_box_resolve` 与 CLI 未防。
- **`ticket-command` 的"工单被删"路径不给 notice**：`consume()` 先查工单再 `receive()`，记录会被反复跳过
  （生产 Store 无 delete API，暂不可达）。
- **`queue_wca_status` 的 `undelivered` 把"注入器基线搁浅文件"也计入**（本机常驻 13 条，最早 2026-11-12）：
  `src/spv/queue-status.js:45-51` 注释已承认，但语义从"还会投递"漂成"磁盘上没搬走"（已记 `box-1797004323677`）。
- **两个 `run-suite` 进程并发跑会互撞**（共享临时根/端口）：单次运行内部已隔离，同时起两个仍会红或挂住。
- **wca-box 三处**：写入侧不记 actor；结算扫描无游标；同工单多条异常未合并。
- **`message_worker` 四个小尾巴**：陈旧注释、`human:true` 会 resume 已结束票、提示词与闸门口径不一致、空锁文件。
- **部署没跑时 inbox 轮询与冷装提醒不触发**（钩子在部署宿主里，不是 bug）。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE。
- **裸 `spv` 薄壳没有身份**：绕过四路判定，拿不到 `WHEELCHAIR_SPV_PROJECT`。
- **subspv 三处待硬化**：宿主存活只看 pid + HTTP；`subspv stop` 不释放 `running` 槽位；`pending` 无超时告警。

# Next Steps

1. **冷装（操作者执行，顺序不能换）**：
   1. `cd /home/nihao/bioagentforge/tools/wheelchair-agent && bash build/build-core.sh`（本轮 Rust 未变，可跳过；
      跑一次可让装后不再有 commit 警告）
   2. `wheelchair-agent service stop`
   3. 在本会话按 Ctrl-D 退出
   4. `bash install.sh --project tools/wheelchair-agent`
   5. `wheelchair-agent service start`
   6. `wheelchair-agent spv`（新会话接手，读本文件）
   装后核：`install.sh --check` 全绿；`doctor` 0 failed；`queue_wca_status` 显示 `scope: spv project …` 与逐单状态；
   `node tests/run-suite.mjs` 仍是 `failed: 0 / not run: 0`。
2. **下一批（攒着一起装）**：box 写契约补全（`resolve`/`reopen` 可选 `expected`、记 actor、结算游标）；
   `ticket-command` 预检前移；`undelivered` 语义修正（归档基线条目）；subspv 三处硬化；
   `dsh-superagent` 建 HARNESS 并拆 `007`。
3. **派一单真实 subspv 试点**（宿主自动拉起 + 汇报链路 + `stop_ticket` 各验证一次），再决定是否继续扩 subspv。
