# Current State

main 在 `a8d71a4`（2026-12-19）。`#171` 四份 profile 模板去掉 `activeAccount` 钉住（去钉后默认槽优先、accounts 槽兜底）；`#172` 注入数据面搬进 Rust `wca-core`（`inject` 子命令 mount/take/requeue/delivered/format/stop，JS 壳只留 `agent.followup` 与生命周期，所有 wca 注入统一 `source.kind = "wca"`；state 缺失/损坏/session 不符只 warning 不归档不消费，mount 失败每 tick 重试）。派活账的写侧与读侧都落了：`#167` 账本本体（`crates/wca-tools`，
`register|transition|get`），`#168` **双写**（`submitTask` `src/spv/dispatch.js:128` 与 subspv 派单
`src/shared/subspv/tasks.js:154` 都先记账再写 `pending/<id>.json`；库只一个 `<数据根>/dispatch.db`，换 `HOME` 会分叉；
语义拒绝不投递，账本故障重试一次后照旧投递并记去重 anomaly），`#169` **读侧状态推进**：`wca-tools advance` 由
60 秒 watcher tick（`src/spv/inbox/watcher.js:379-390`）调用——worker 派单按票（`orchestrator.sqlite`，票的
`queueId`=dispatch id）与 assignment/`ended.outcome` 判 `accepted→running→done|failed`，subspv 派单按 `state.json`、
任务文件与 `subspv/outbox/read`（`releasedAt`、`done` 无 report 都判终态 failed）；每行单事务、幂等、没证据不动、
单行失败不挡其它；`ticket_id` 只在空时填；`parent_id` 串联已接（`parent_missing` 降级 null + anomaly）。`#170` **运行时事件 jsonl**：TS 端在票/派工状态变化（提交后）往
`$WCA_EVENT_LOG` 追加 `{v,at,kind,ticketId,state}`，`advance` 按 `(inode,offset)` 游标消费（`kv` 里存 256 条
已消费行 sha256 环 + 4KiB 前缀指纹：截断/轮转不重放、同批新行照常交付、坏行救回最后一个可解析对象），输出带 `event_log:{consumed,cursor}`；只感知不做真相；路径由 manager/watcher/ledger 转绝对路径注入。**注入、面板、巡检都已读账本/新数据面**（`#172`、`#173`、`#176`）。

**未冷装**：真机装在 `452d386`，`#173`/`#176` 之后 preset/CLI/core 需要一次冷装（`install.sh --check` 会报 preset 与 core 落后）。上一次冷装是 **`452d386`**（2026-12-16，`install --check` 全绿，`doctor` 48/0/3——3 条警告是 3083/3084/3085 三个部署没起；`profiles check` ok，已装 preset 模板与各 profile 均已去钉）。`WCA_EVENT_LOG=/home/nihao/.wheelchair-agent/events.jsonl` 已注入 orchestrator。

装后清理已完成（2026-12-13）：两份 dsh-superagent 克隆已删、部署注册已移除、旧服务 3088 已停。

# Completed

- `#176` 巡检接管：`dispatch.db` 成为派单的权威索引（`wca-tools list`，快照读 0700/0600、`/tmp` 残留 1h 清扫；
  缺失/过期/损坏回落旧的 ticket 启发式，`absent`/`unavailable`/`fresh:false` 各写一行 warning 并把
  `账本：<state>` 追加进 anomaly 正文；`counts.ledger` 把 `ok+fresh:false` 记为 `stale`），纯巡检规则搬进
  Rust `wca-core liveness`（归因/重试、时长与档位、阻塞重试、四平面、本地环回 `probe` 带单一总超时 +
  非环回拒绝 + 端口不回绕；中文文本按字符边界分类不 panic）。`#173` 面板读 `dispatch.db`。
- `#165` wca-box 同一工单异常合并（subspv 试点自做自合并）：数据面在 Rust——`anomaly` 且 `ticket` 非空时，距旧条目
  最近一次出现（`lastAt`，旧行用 `createdAt`）**24 小时滑动窗口**内再次 add，只把 `count` 加一、`lastAt` 前移，保留
  首条的 `id`/`createdAt`/`title`/`detail`/`status`（新正文不追加）；`merged: true` 只回给写者、不落盘。`todo`、
  无 ticket、已 `resolved`/`auto`、窗口外、以及时间倒退的新一次都不合并。`lastAt` 参与过期判定
  `max(createdAt, reopenedAt, lastAt)`，`auto-ticket` 按条目最新时刻比较；`stats.occurrences` 是次数之和，
  `remind`/list/search/get 与 CLI 用 `×N` 标出。旧行零迁移。
- `#158` subspv 宿主硬化：心跳（15s，独立定时器）+ pid/HTTP 四条才算 `running`，否则 `stale`/`crippled`；
  `subspv stop` 立即释放槽位并收尾在跑文件；`waiting.js` 算等待时长并在状态工具里显示。
- `#155` 测试并发隔离：run-scoped 名字 + 跨进程锁（超时报持有者、死者锁可回收）；`test-install.sh` 面板窗口 15s。
- `#156` preflight 探测模型默认 `deepseek/deepseek-v4.1-flash`，`WCA_PREFLIGHT_MODEL` 覆盖（空白视为未设置），
  显式 `--model` 最高；结论与 `--json` 都写明实际模型。实测：env→pro 生效、显式→覆盖 env。
- `#154` `undelivered` 只算真正能投递的结果：baseline 判定后移入 `outbox/read/superseded/`（保留原名 + `meta/` 记
  `{file, by, at, reason}`）；新增 `wheelchair-agent outbox prune [--older-than 7d] [--apply] [--json]`，默认 dry-run，
  只归档"超期且工单已结束"的。真机 dry-run：13 条 → 9 可归档、4 保留并给理由。
- `#153` `run-suite` 驱动改造 + `#152` doctor 工具模块清单（详见 git 历史里的上一版快照）。
- 更早：`#144`–`#151` 与 `dsh-superagent#5`/`#6` 见各 PR 描述与更早快照。

# In Progress

- 未派出：`message_worker` 四个小尾巴；`waiting` 报告从外部不可见；`user-inbox` 接入 wca-box 门面。

# Known Issues

- **`subspv status` 留着旧宿主的陈旧记录**（pid 1442664 已不在、port 3147 unreachable）：需要时 `subspv stop`
  清掉再 `start`，跨过冷装后给它 `subspv start --project tools/wheelchair-agent` 重新拉起。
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

1. ~~冷装~~（2026-12-16 完成，到 `452d386`）。**装后核清单**留作复用：
   1. `cd /home/nihao/bioagentforge/tools/wheelchair-agent && bash build/build-core.sh`（本轮 Rust 变了：`#172` 的 `inject`）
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
3. ~~派活读侧~~ 已完成（`#169`/`#170`/`#172` 注入搬 `wca-core`、`#173` 面板读 `dispatch.db`、`#176` 巡检读
   `dispatch.db` 并搬 `wca-core`）。之后跑几天对账（文件 vs 库）确认无差，再删 `tasks/<id>.json` 与
   `state.json` 的汇总副本。非阻塞遗留见 box todo（`dispatch.md` / `liveness.md` 里记的）。
4. **下一批**：① `message_worker` 四个小尾巴；② 派单/汇报链路上还没走到的分支（`waiting` 报告从外部不可见）；
   ③ `user-inbox` 接入 wca-box 门面。

**已决定不做（2026-12-13）**：不给 subspv 也开 worktree。它与 worker 的差异是有意的——worker 拿一份
独立克隆，subspv 直接在项目目录改（它是项目的负责人）。改成 worktree 会连带打碎两件事：subspv 的
hindsight 记忆是按项目根路径映射的（`~/.hindsight/coding-agent.json` 的 `optInPaths` 只含项目 work 目录与
spv 根），以及"它在项目目录里"是它身份判定的一部分。代价用流程规避：SPV 施工/验证期间不派 subspv；
subspv 在跑时 SPV 只做只读，或去 worker 的克隆里验。
