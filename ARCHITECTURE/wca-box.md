# wca-box：spv/subspv 的信箱

## 定义

- **谁用**：spv 与 subspv，共用一个信箱；worker、orchestrator、面板都不进这个信箱。
- **存什么**：待办与运行期异常。`kind` 是**开放字符串**，`anomaly` 只是第一个约定值（`todo` 等以后再加），
  任何一层都不许把它枚举死。
- **状态只有两个**：`open`（未解决）/ `resolved`（已解决）。没有"处理中"。
- **分工**：数据面全在 Rust（`crates/wca-core/src/mailbox.rs`，子命令 `wca-box`）。JS 只做参数整形与展示，
  **从不直接读写**这两个文件。

## 落盘

`<data root>/wca-box/`（与收件箱、`work` 记录同源，所以备份/迁移跟数据根走）：

| 文件 | 内容 |
|---|---|
| `box.jsonl` | 一行一条 JSON：`id`/`kind`/`status`/`title`，可选 `detail`/`project`/`thread`/`ticket`/`assignment`/`source`，`createdAt`；解决时加 `resolvedAt`/`resolvedBy`/`resolution` |
| `cursor.json` | 提醒游标 `{version, updatedAt, ids}`，`ids` 是"已提醒过的条目 id → 提醒时间" |
| `box.lock` | `O_EXCL` 跨进程锁，30 s 未动视为崩溃遗留、10 s 等不到以 `busy` 失败 |

写一律在锁内 read-modify-write：临时文件 + `rename`（0644），所以读者看不到半行，两个并发 `add` 都不会丢。

## 提醒语义（游标是 id 表，不是时间戳）

只要有新的未解决 `anomaly`，下一次 spv/subspv 调用 `wca_box_list` 就先拿到提醒——这是信箱存在的理由。

- `remind` 返回游标里没有的 open 条目（`new`），随即把它们记进游标：**每条只报一次**。
- `unresolvedAnomalies` 是**整个信箱**里 open 的 `anomaly` 条数，与游标无关；`new` 才是本次增量。
  所以"还有未解决的 anomaly"看前者 > 0，而"这次要不要提醒"看前者剩余中有没有新的。
- 已报过的条目 `resolve` 再 `reopen`：`reopen` 会把 id 从游标里删掉，它重新变成"新"，下次再报一次。
- 首次报之前就 resolve、之后 `reopen`：报一次（id 从未进游标）。
- 提醒正文（`reminderText`）只在 `new > 0` 时出现；没有新条目不重复唠叨，但 `unresolvedAnomalies`
  仍然如实反映信箱里还开着多少条 anomaly。
- `cursor.json` 损坏或版本不符：重放一次，而不是丢掉提醒。
- `detail` 截断到 1 KB 并注明 `…[truncated N bytes of M]`，一条异常不能撑爆提醒。
- 默认列表最多 10 行：一行 `unresolved=N (M anomalies)`、最多 5 条 open anomaly，其余用 `--all`/`--json`；resolved 不进默认输出。

## 表面

| 层 | 位置 | 说明 |
|---|---|---|
| Rust | `crates/wca-core/src/mailbox.rs` + `main.rs` 的 `wca-box` | op：`add`/`list`/`search`/`get`/`resolve`/`reopen`/`remind`/`stats` |
| 壳 | `src/shared/box.js` | `resolveBoxRoot`（`migrate:false`，只解析路径）、`addEntry`/`listEntries`/`remind`/`reminderText` 等 |
| 工具 | `src/shared/box-tools.js` | `wca_box_list`（先 `remind`，默认只给 unresolved 计数 + 少量 anomaly；`all`/`json` 才展开）、`wca_box_add`（写一条）、`wca_box_resolve`（解决/重开）；spv 与 subspv 共用一份定义 |
| 注册 | `src/spv/tools.js`（spv 表）、`src/spv/subspv-tools.js`（subspv 表） | |
| CLI | `src/cli/box.js` | `wheelchair-agent wca-box add\|list\|search\|get\|resolve\|reopen\|remind\|stats`，`--json` 打核心信封 |
| 跨界 | `src/shared/queue.js` 的 `coreOp()` → `mailboxOp()` | 保持 `runCore([…])` 只有 5 个调用点（`tests/test-guards.mjs`） |

## worker 失败 → anomaly → 注入派单方（`#107`，`src/spv/inbox/failures.js`）

住在收件箱轮询里（不是新进程、不是新配置开关）：每轮读**本部署**的 loopback API，按
`mandate.basis.scope.queueId` 认派单方，然后**先** `addEntry(KIND_ANOMALY)`、**再**投递收件箱 `kind: failure`。

| 判据 | 结果 |
|---|---|
| `report.state === 'failed'` | 记 `failed`；摘要取 `report.summary`（前 3 行 / 400 字，`sk-…`、`Bearer`、`token=` 脱敏） |
| `state === 'ended'`、无 `report`、`endedReason` 命中 `/restart\|interrupt\|shutdown\|crash\|host\|killed\|abort/i` | 记 `ended without report`（宿主重启/被杀） |
| `state === 'ended'`、无 `report`、`endedReason` 为空 | 只打一行 `warning:`，不投递（历史残留；`endAssignment()` 恒写 reason） |

- **幂等**：`<数据根>/records/failure-notices.json` 的 `handled[ticketId:assignmentId]` + 写库前按 assignment 查一次信箱。
- **顺序不可换**：入库失败整条跳过、下轮重来；投递失败**不**标已投递，anomaly 留 `open` 等 `wca_box_list` 的 `remind`。
- **稳态成本**：`seen[ticketId] = updatedAt` 让没变的工单不再拉详情（实测第二轮 2 次列表、0 次详情）。

## 结束通知 → 回信派单方（`#116`，`src/spv/inbox/ends.js`）

和失败扫描同住在收件箱轮询里，判据互补：失败走 `#107`，**其余**「已结束、worker 没回信」的工单走这条。

| 判据 | 结果 |
|---|---|
| `report.state === 'failed'`，或没有 `report` | 不归这里（前者是 `#107`，后者是历史残留，只打 `warning:`） |
| `ended`、有 `report`、`state !== 'failed'`、派单方没收到过该工单的回信 | 投递一条普通 `kind: reply` 结果，带 `report.state` 与摘要 |

- **谁派给谁**：`queueKind()` 认派单方；spv 派的走 outbox，注入器照常交给 spv；subspv 派的写
  `<stateDir>/subspv/inbox/`，由 `src/spv/subspv-consumer.js` 的 `deliverSpvInbox()` 盖 `deliveredAt` 后交给会话。
- **幂等**：`records/end-notices.json` 游标 + 定 id `end-<ticket>-<assignment>`（`write_message` 按 id 命名文件），
  写成功才推进；写失败下轮重试，同一个 id 不会变成两封。
- **首轮只播种**：游标里没有 `seededAt` 时只把当前可见的结束记下、不投递，升级不会把历史工单全补发一遍。
- **`records/spv-replies.json`**（`src/spv/replies.js`）只记**真正注入成功**的回信；注入失败不记，所以下一轮仍会通知。

## running 空 waiting → anomaly → 回信派单方（`src/spv/inbox/silent.js`）

assignment 仍是 `running`（结束归 `ends.js`），`report.state === 'waiting'`，摘要为空或恰好是
`No response requested.`；带 `?`/`？` 或超过 120 字算实质内容（问句走原有 `attention`）。工单上
`ticket.attention` 不存在、`ticket.follows` 为空，才算「空回复」。

- **先** `addEntry(KIND_ANOMALY)`：标题 `worker 空回复：<ticket 标题> (<assignment 短 id>)`，正文含
  `ticketId`/`assignmentId`/原始摘要与「worker 没有交付任何东西（没有分支、没有 PR、没有询问）」；
  **再**投递普通 `kind: reply`。spv 派走 outbox（`source: spv`），subspv 派写 subspv `inbox/`
  （`source: silent-waiting:subspv`，并带 `dispatcher: subspv`）。
- **幂等**：`records/silent-notices.json` 游标 + 定 id `silent-<ticket>-<assignment>`（复用
  `alreadyDelivered()` 查派单方目录；anomaly 也按 `ticket`+`assignment`+`source` 去重）。写成功才推进，
  失败下轮重试。`report.at` 之后已有回信（`records/spv-replies.json`）不发。
- **首轮只播种**：没有 `seededAt` 时只把当前可见的 waiting 记成 handled，升级不补历史。

## 不做什么

- **不做部署隔离**：信箱在数据根下，一个数据根一个信箱。
- **不解析 `subspv/inbox/` 里的失败**：subspv 派的失败写成同一份 `kind: failure` 收件箱信
  （`source: subspv:<queueId>`）。该目录现在由 `deliverSpvInbox()` 消费，但只消费 `#116` 的结束通知。

证据：`crates/wca-core/tests/mailbox.rs`（并发、截断、游标边界、reopen 重提醒、全量计数）与
`tests/test-box.mjs`（CLI 八子命令、
用法错误、两个工具在 spv 表上）。
