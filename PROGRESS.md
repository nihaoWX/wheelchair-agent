# Current State

main 在 `9d32510`（2026-12-15）。派活账的写侧与读侧都落了：`#167` 账本本体（`crates/wca-tools`，
`register|transition|get`），`#168` **双写**（`submitTask` `src/spv/dispatch.js:128` 与 subspv 派单
`src/shared/subspv/tasks.js:154` 都先记账再写 `pending/<id>.json`；库只一个 `<数据根>/dispatch.db`，换 `HOME` 会分叉；
语义拒绝不投递，账本故障重试一次后照旧投递并记去重 anomaly），`#169` **读侧状态推进**：`wca-tools advance` 由
60 秒 watcher tick（`src/spv/inbox/watcher.js:379-390`）调用——worker 派单按票（`orchestrator.sqlite`，票的
`queueId`=dispatch id）与 assignment/`ended.outcome` 判 `accepted→running→done|failed`，subspv 派单按 `state.json`、
任务文件与 `subspv/outbox/read`（`releasedAt`、`done` 无 report 都判终态 failed）；每行单事务、幂等、没证据不动、
单行失败不挡其它；`ticket_id` 只在空时填；`parent_id` 串联已接（`parent_missing` 降级 null + anomaly）。`#170` **运行时事件 jsonl**：TS 端在票/派工状态变化（提交后）往
`$WCA_EVENT_LOG` 追加 `{v,at,kind,ticketId,state}`，`advance` 按 `(inode,offset)` 游标消费（`kv` 里存 256 条
已消费行 sha256 环 + 4KiB 前缀指纹：截断/轮转不重放、同批新行照常交付、坏行救回最后一个可解析对象），输出带 `event_log:{consumed,cursor}`；只感知不做真相；路径由 manager/watcher/ledger 转绝对路径注入。**注入、面板、巡检仍读旧文件**。

**已冷装的是 `a651b27`**（更早）；`#169`/`#170` 又动了 JS 与 Rust（`wca-tools`），对齐要再冷装
（**先 `build-core.sh`**；`install.sh --check` 当前 5 FAIL），subspv 旧宿主需 stop 再 start 才加载新代码。

装后清理已完成（2026-12-13）：`~/opt/dsh-plugins/dsh-superagent` 与 `tools/dsh-superagent` 两份克隆已删
（历史打包在 `/tmp/dsh-superagent-92540d0.bundle`，fork `nihaoWX/dsh-superagent@92540d0` 仍在），
`tools/dsh-superagent` 的部署注册已 `deployment remove`，它留下的旧服务（3088）已停。

# Completed

- `#165` wca-box 同一工单异常合并（subspv 试点自做自合并）：数据面在 Rust——`anomaly` 且 `ticket` 非空时，距旧条目
  最近一次出现（`lastAt`，旧行用 `createdAt`）**24 小时滑动窗口**内再次 add，只把 `count` 加一、`lastAt` 前移，保留
  首条的 `id`/`createdAt`/`title`/`detail`/`status`（新正文不追加）；`merged: true` 只回给写者、不落盘。`todo`、
  无 ticket、已 `resolved`/`auto`、窗口外、以及时间倒退的新一次都不合并。`lastAt` 参与过期判定
  `max(createdAt, reopenedAt, lastAt)`，`auto-ticket` 按条目最新时刻比较；`stats.occurrences` 是次数之和，
  `remind`/list/search/get 与 CLI 用 `×N` 标出。旧行零迁移。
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

- **安装欠账（现在该装了）**：`main` 到 `e800349`（含 `#159`–`#165`），比已装副本 `a651b27` 新；本轮 Rust 与
  installer 都变了，冷装必须 **先 `build-core.sh`**，且 `install.sh` 会跑 `pnpm install`（需要网络）。
- **subspv 在跑的时候，SPV 不要拿主树做验证**：同一份检出被两边同时读，subspv 的中间态会让
  `run-suite`/`doctor`/`install.sh --check` 读到假红，冷装提示也会把它的分支提交当成"checkout 已前进"
  （判断安装依据是 **main 的 HEAD**，不是工作树 HEAD）。SPV 验证一律在独立 worktree/临时克隆做，或等 subspv
  收工；反过来 worktree 里的 `doctor` 有 1 条必错 `profiles.dsh-superagent`（profile 指向主树），不要照它的
  `install.sh` 去改 profile，以主树 `doctor` 为准（`#165` 实测：主树 47/0、worktree 47/1）。
- **`queue_wca_status` 的 `undelivered` 现在只统计可投递条目**；`read/superseded/` 里的归档不再计数。
- **`<stateDir>/work` 里 29 份克隆按设计不会被自动删**（`#163` 三道闸保留"有未推送提交"的克隆）：
  它们大多带着从未 push 的本地提交（例：`subspv-queue-e53f7a0cf09f` 有 6 个），要回收需要人工判断。
- **`message_worker` 四个小尾巴**：陈旧注释、`human:true` 会 resume 已结束票、提示词与闸门口径不一致、空锁文件。
- **部署没跑时 inbox 轮询与冷装提醒不触发**（钩子在部署宿主里，不是 bug）。
- **`dsh-superagent` 已入库**（`dsh-superagent/`，`#160`），构建/安装由 `install.sh` 接管；它的官方
  `docs/007-architecture.md` 仍是上游文档，本仓的基线/补丁记录在 `ARCHITECTURE/dsh-superagent.md`。
- **裸 `spv` 薄壳没有身份**：绕过四路判定，拿不到 `WHEELCHAIR_SPV_PROJECT`。
- **升级过渡期**：装新代码后，用旧代码启动的 subspv 宿主会被判 `crippled`（它不会写心跳），需 `subspv stop` 再
  `start` 一次才恢复正常判定。

# Next Steps

1. ~~冷装~~（2026-12-13 完成）。**装后核清单**留作复用：
   1. `cd /home/nihao/bioagentforge/tools/wheelchair-agent && bash build/build-core.sh`（本轮 Rust 变了：`#161` 的 mailbox）
   2. `wheelchair-agent service stop`
   3. 在本会话按 Ctrl-D 退出
   4. `bash install.sh --project tools/wheelchair-agent`
   5. `wheelchair-agent service start`
   6. `wheelchair-agent spv`（新会话接手，读本文件）
   装后核：`install.sh --check` 全绿；`doctor` 0 failed；`queue_wca_status` 显示 `scope:` 与逐单状态；
   `subspv status --project tools/wheelchair-agent` 对新起的宿主报 `running`（心跳生效）；
   派一次单看 preflight 是否已被 flash 取代（`wheelchair-agent preflight --json` 的 `model` 字段）。
2. ~~派活登记表第二步（双写）~~（2026-12-14 完成，`#168`）。留下来的是：装一次（新增 `src/shared/dispatch-ledger.js`、
   `src/shared/doctor/checks/ledger.js`、`install.sh`、`build/build-core.sh`，Rust 侧也是新的）。
3. **派活读侧剩下的三步**（`#169`状态推进、`#170`运行时 jsonl 已完成）：③ 注入数据面搬 `wca-core`（JS 留
   `followup`）+ `source.kind` 统一 `wca`；④ `wca-panel` 读 `dispatch.db`；⑤ `liveness` 读 `dispatch.db` 并搬
   `wca-core`。`#170` 非阻塞遗留见 box todo。
   之后跑几天对账（文件 vs 库）确认无差，再删 `tasks/<id>.json` 与 `state.json` 的汇总副本。
4. **下一批**：① `message_worker` 四个小尾巴；② 派单/汇报链路上还没走到的分支（`waiting` 报告从外部不可见）；
   ③ 先冷装一次（见 Current State）。

**已决定不做（2026-12-13）**：不给 subspv 也开 worktree。它与 worker 的差异是有意的——worker 拿一份
独立克隆，subspv 直接在项目目录改（它是项目的负责人）。改成 worktree 会连带打碎两件事：subspv 的
hindsight 记忆是按项目根路径映射的（`~/.hindsight/coding-agent.json` 的 `optInPaths` 只含项目 work 目录与
spv 根），以及"它在项目目录里"是它身份判定的一部分。代价用流程规避：SPV 施工/验证期间不派 subspv；
subspv 在跑时 SPV 只做只读，或去 worker 的克隆里验。
