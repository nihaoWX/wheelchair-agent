# Current State

main 在 `3d3e72c`（2026-12-14）。`#167` 落了账本本体（`crates/wca-tools`，`register|transition|get`，50 个测试），
`#168` 落了**双写**：`submitTask`（`src/spv/dispatch.js:128`）与 subspv 派单（`src/shared/subspv/tasks.js:154` 起）
都在写 `pending/<id>.json` **之前**先记账，三条派单路径（spv→worker、spv→subspv、subspv→worker）都覆盖；库是
**一个**——`<数据根>/dispatch.db`（由进程环境 `$WHEELCHAIR_AGENT_HOME`/`$HOME` 决定，不同环境会静默分叉，客户端
头部注释里有写）。失败语义：语义拒绝（`duplicate_id` 字段不同 / `parent_missing` / `bad_input`）不投递；账本故障
（缺失 / 超时 / `storage_error` / `invalid_path`）重试一次后**照旧投递**并记一条去重 anomaly；`pending/` 写失败则
`transition(failed)`。`wca-tools` 由 `install.sh` 装进 `BIN_DIR`，doctor 新增一条账本可用性检查（装后生效）。
**读侧仍走旧文件**——这一步只写不读。

**已冷装的是 `a651b27`**：`#163`/`#164`/`#165` 又改了 `src/`
与 Rust 源，`install.sh --check` 现在报 6 处 `FAIL`（preset、webui、profiles/overlays 三处内容不一致；核心与面板
二进制都比 checkout 旧，`installed.json` 的戳随之不符），对齐需要再冷装一次（**先 `build-core.sh`**）。本轮十七单
落地：`#159`–`#165`（默认 thread 守卫、`dsh-superagent` 入库、box 写契约、`ticket-command` 缺票归档、工单克隆终态
清理、清理读对顶层 `directory`、box 同工单异常合并）以及此前的 `#144`–`#158`。

装后核过（`a651b27` 那次）：`install.sh --check` `All checks passed.`、`doctor` `47 checks: 0 failed, 0 warnings`、
`preflight --json` `result: ok`、`subspv status` 报 stopped、`outbox` 未投递 0 条、`profiles check` 只剩提示。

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
- **冷装提示会跟着工作树的临时状态走**：subspv 占着主树时，系统提示会把它的分支提交当成"checkout 已前进"来报。
  判断安装依据应当是 **main 的 HEAD**，不是工作树 HEAD。
- **subspv 在跑的时候，SPV 不要拿主树做验证**：这不是 subspv 的问题（它开工前 `prepare` 过的树是干净的，
  在项目目录里干活是设计），而是**同一份检出被两边同时读**——subspv 的中间态会让 `run-suite`/`doctor`/
  `install.sh --check` 读到假红，冷装提示还会把它的分支提交当成"checkout 已前进"（12-12 两次实测）。
  规避方式：SPV 的验证一律在独立 worktree 或临时克隆里做；必须动主树时，等 subspv 收工。反过来，subspv 在
  独立 worktree 里跑 `doctor` 会有 1 条必错 `profiles.dsh-superagent`（已装 profile 指向主树的 vendored 副本），
  它建议的 `install.sh` 会把操作者的 profile 指到一次性 worktree，**不要照做**——以主树的 `doctor` 为准
  （`#165` 试点实测：worktree 4 个脏文件时主树 0 脏、`doctor` 47/0；worktree 自己的 doctor 47/1）。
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
3. **派活登记表第三步（读侧）**：注入器/队列/面板改读账本，`parent_id` 跨层串联（`submitTask` 已能透传，缺的是
   调用点把"上一跳的 dispatch id"带下来）；跑几天对账（文件 vs 库行数、状态）确认无差再删 `tasks/<id>.json`
   与 `state.json` 的汇总副本。
4. **下一批**4. **下一批**：① 同工单多条异常合并；② `message_worker` 四个小尾巴；③ 派单/汇报链路上还没走到的分支
   （`waiting` 报告从外部不可见，见 Known Issues）。

**已决定不做（2026-12-13）**：不给 subspv 也开 worktree。它与 worker 的差异是有意的——worker 拿一份
独立克隆，subspv 直接在项目目录改（它是项目的负责人）。改成 worktree 会连带打碎两件事：subspv 的
hindsight 记忆是按项目根路径映射的（`~/.hindsight/coding-agent.json` 的 `optInPaths` 只含项目 work 目录与
spv 根），以及"它在项目目录里"是它身份判定的一部分。代价用流程规避：SPV 施工/验证期间不派 subspv；
subspv 在跑时 SPV 只做只读，或去 worker 的克隆里验。
3. **再派一单 subspv 试点**（这次观察它"占着主树"时的副作用，以及 `stop` → 立即重派是否顺畅）。
