# Current State

main 在 `e4c20c7`（2026-12-12）。本轮十六单落地：`#144`–`#156`（box 四态、面板 Box 页含乐观锁、doctor 出处只展示、
`message_worker`、doctor-truth、worker 等触发通知、`stop_ticket`、逐单状态、doctor 工具扫描、`run-suite` 驱动、
`outbox` 归档 + `prune`、测试并发隔离、preflight 默认 v4.1 flash）以及 `#158`（subspv 宿主三条硬化，由 subspv
自己做完交回来复审）；`dsh-superagent` 侧 `#5`/`#6`/`#7`（静默回合上报、`ticket-command` Source、队列命令身份）。

本机已核（全部在 main 的干净树上或目标分支的独立 worktree 里跑）：`node tests/run-suite.mjs`
`passed: 58 / failed: 0 / not run: 0`、`doctor` `46 checks: 0 failed`、`tests/test-guards.mjs` 9 passed、
`stop_ticket` 端到端跑通（工单 `17137c5e` 已 `ended { by: human, outcome: stopped }`）、
subspv 试点交回 `#158` 且我已复审合并。

**已装副本落后 checkout**（预设 14 个文件、webui 4 个文件），等操作者退会话后冷装一次。
装完之后三件事才有真效果：preflight 不再打 V4 Pro、`outbox` 的 `undelivered` 语义恢复、subspv 宿主能识别"活着但瘫痪"。

# Completed

- `#158` subspv 宿主硬化（subspv 自做、spv 复审）：`<stateDir>/subspv/heartbeat.json` 由 consumer 插件**独立定时器**
  写（不进 `pollOnce`，否则长任务期间心跳会假过期），`subspv status` 要"pid 活 + `/proc` start time 一致 + HTTP
  应答 + 心跳新鲜（15s）"四条才算 `running`，否则 `stale` 并区分 `crippled`（端口被占 → 必须先 stop 再 start）；
  `subspv stop` 立即释放 `running` 槽位并把在跑的文件收尾成 `done`（`releasedAt`/`releasedBy`）；`waiting.js` 给
  pending 条目算等待时长，`queue_wca_status` / `runtime_status` 显示并对超阈值给出提示。
- `#155` 测试并发隔离：`tests/lib/test-resources.mjs` 提供 run-scoped 名字与跨进程锁（锁文件记 pid/runId/起始时间，
  超时后**报出持有者**而不是挂住，死者锁可回收）；`test-concurrency.mjs` 在干净 worktree 里连跑两次 15 passed；
  `test-install.sh` 的面板启动窗口从 2s 抬到 ~15s 且失败时打印 `ui-start.out`。
- `#156` preflight 探测模型默认 `deepseek/deepseek-v4.1-flash`，`WCA_PREFLIGHT_MODEL` 覆盖（空白视为未设置），
  显式 `--model` 最高；结论与 `--json` 都写明实际模型。实测：env→pro 生效、显式→覆盖 env。
- `#154` `undelivered` 只算真正能投递的结果：baseline 判定后移入 `outbox/read/superseded/`（保留原名 + `meta/` 记
  `{file, by, at, reason}`）；新增 `wheelchair-agent outbox prune [--older-than 7d] [--apply] [--json]`，默认 dry-run，
  只归档"超期且工单已结束"的。真机 dry-run：13 条 → 9 可归档、4 保留并给理由。
- `#153` `run-suite` 驱动改造 + `#152` doctor 工具模块清单（详见 git 历史里的上一版快照）。
- 更早：`#144`–`#151` 与 `dsh-superagent#5`/`#6` 见各 PR 描述与更早快照。

# In Progress

- 无（下一次动作是冷装，见 Next Steps 1）。

# Known Issues

- **`ticket-command` 的"工单被删"路径不给 notice**：`consume()` 先查工单再 `receive()`，记录会被反复跳过
  （生产 Store 无 delete API，暂不可达）。
- **安装欠账（现在该装了）**：`main` 到 `9e9fd8d`（含 `#159` thread 守卫、`#160` dsh-superagent 入库、
  `#161` box 写契约），比已装副本新；本轮 Rust 与 installer 都变了，冷装必须 **先 `build-core.sh`**，
  且 `install.sh` 会跑 `pnpm install`（需要网络）。
- **冷装提示会跟着工作树的临时状态走**：subspv 占着主树时，系统提示会把它的分支提交当成"checkout 已前进"来报。
  判断安装依据应当是 **main 的 HEAD**，不是工作树 HEAD。
- **SPV 的验证与 subspv 的施工不能在同一棵树里并行**：subspv 直接在项目目录改（设计如此），它跑的时候整棵树是脏的，
  测试与冷装都必须等。要么给 subspv 也开 worktree，要么 SPV 期间只做只读的事。
- **`queue_wca_status` 的 `undelivered` 现在只统计可投递条目**；`read/superseded/` 里的归档不再计数。
- **wca-box 剩余一处**：同一工单的多条异常仍未合并（`#161` 只补了 `expected`/actor/结算游标）。
- **`message_worker` 四个小尾巴**：陈旧注释、`human:true` 会 resume 已结束票、提示词与闸门口径不一致、空锁文件。
- **部署没跑时 inbox 轮询与冷装提醒不触发**（钩子在部署宿主里，不是 bug）。
- **`dsh-superagent` 已入库**（`dsh-superagent/`，`#160`），构建/安装由 `install.sh` 接管；它的官方
  `docs/007-architecture.md` 仍是上游文档，本仓的基线/补丁记录在 `ARCHITECTURE/dsh-superagent.md`。
- **裸 `spv` 薄壳没有身份**：绕过四路判定，拿不到 `WHEELCHAIR_SPV_PROJECT`。
- **升级过渡期**：装新代码后，用旧代码启动的 subspv 宿主会被判 `crippled`（它不会写心跳），需 `subspv stop` 再
  `start` 一次才恢复正常判定。

# Next Steps

1. **冷装（操作者执行，顺序不能换）**：
   1. `cd /home/nihao/bioagentforge/tools/wheelchair-agent && bash build/build-core.sh`（本轮 Rust 变了：`#161` 的 mailbox）
   2. `wheelchair-agent service stop`
   3. 在本会话按 Ctrl-D 退出
   4. `bash install.sh --project tools/wheelchair-agent`
   5. `wheelchair-agent service start`
   6. `wheelchair-agent spv`（新会话接手，读本文件）
   装后核：`install.sh --check` 全绿；`doctor` 0 failed；`queue_wca_status` 显示 `scope:` 与逐单状态；
   `subspv status --project tools/wheelchair-agent` 对新起的宿主报 `running`（心跳生效）；
   派一次单看 preflight 是否已被 flash 取代（`wheelchair-agent preflight --json` 的 `model` 字段）。
2. **装后清理**（冷装成功、`doctor` 与 `profiles check` 都绿之后才做）：删 `~/opt/dsh-plugins/dsh-superagent`
   （旧克隆，回滚锚点）、`wheelchair-agent deployment remove tools/dsh-superagent` 并删该目录的克隆。
3. **下一批**：① `ticket-command` 预检前移；② subspv 与 worker 的工作目录是否统一改成 worktree（SPV 现在
   不能与 subspv 并行施工）；③ 同工单多条异常合并；④ `message_worker` 四个小尾巴。
3. **再派一单 subspv 试点**（这次观察它"占着主树"时的副作用，以及 `stop` → 立即重派是否顺畅）。
