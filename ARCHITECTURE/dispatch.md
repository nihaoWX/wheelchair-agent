# dispatch 账本（`dispatch.db`）

`dispatch.db`（`<数据根>/dispatch.db`，SQLite）是 wca 自己的派单索引：全局看得到每一次派活，并沿它指向
superagent 的票、subspv 的队列/回信。写入口是独立的 `wca-tools` 二进制（`crates/wca-tools`），JS
（`src/shared/dispatch-ledger.js`）只做薄壳、一次 spawn、JSON on stdin/stdout；账本写不进去不能挡住派活
（降级为一条异常）；父 id 丢失（`parent_missing`）也降级为 `parent_id: null` + 一条去重异常，照常投递。
只有确证的输入/冲突拒绝（如 `bad_input`、`duplicate_id`）才抛给调用方。

## 状态机

`dispatched -> accepted -> running -> done`，任意非终态可 `failed`；`done`/`failed` 是终态，不得离开。
状态名之外不新增状态：`accepted` 表示对方已接单/建票，`running` 表示工作已开始，`done`/`failed`
表示已经结束。

## 读侧推进（`wca-tools advance`）

每条 `dispatch` 只有证据证明时才前进；证据不足、未知值、匹配歧义、源损坏都不猜也不抛，**该行不动，其它行
照常推进**。一次 pass 按状态机顺序补齐证据证明的每一步（例如票已 `ended.completed` 而台账还是
`dispatched` 时，会写 `dispatched -> accepted -> running -> done` 三条事件）。每行的写入在一个
`BEGIN IMMEDIATE` 事务里重读当前状态再算步，两个轮询并发也不会重复推进。

### 证据映射

| target | 状态 | 判定字段（只读证据） |
|---|---|---|
| `worker` | `accepted` | `<stateDir>/orchestrator.sqlite` 的 `ticket(id, value)` 中**唯一**一条 `value.mandate.basis.scope.queueId == dispatch.id` 的票存在；`ticket_id` 只在账本原值为空时填入该票 id |
| `worker` | `running` | 该票任一 `assignments[]` 的 `startedAt` 非空，或 `state == running` |
| `worker` | `done` | 该票 `ended.outcome` ∈ `completed` / `merged` |
| `worker` | `failed` | 该票 `ended.outcome` ∈ `stopped` / `dropped` / `closed` |
| `subspv` | `accepted` | `<stateDir>/subspv/state.json` 的 `tasks[id].state` 是 `queued-to-subspv` / `waiting-slot` / `processing` / `done`，或 `subspv/{done,pending}/<id>.json` 中任一个携带上述已知 state；或 outbox 里有 `kind=report` 且 `taskId == dispatch.id` |
| `subspv` | `running` | `state == processing`，或任务文件/state 条目的 `claimedAt` 非空 |
| `subspv` | `done` | `subspv/outbox/*.json` 或 `subspv/outbox/read/*.json` 中有**非 synthetic** 的 `kind=report`，或 `reportAt` 非空（且无明确失败证据） |
| `subspv` | `failed` | `failedAt` / `releasedAt` / `releasedBy` 非空（优先），或 synthetic report / 条目 `synthetic: true`，或 `endedAt` 非空且无 report，或 `state == done` 且没有 `reportAt`/真实 report |

- worker 的票缺失、同名 dispatch 匹配到多张票、`ended.outcome` 未知（或票还没结束）都只保留已证明的
  accepted/running，不猜终态。
- subspv 的 state 值未知时该值不作为证据；但同一任务有已知 report/任务文件证据时仍可用。
- worker 的完成与否以票的 `ended.outcome` 为准；`<stateDir>/spv/outbox` 的 `reply`（带 `ticketId`）和
  `notice`（只有 `thread`）是回信投递记录，不承载 outcome（无法区分答复/注意），不作为终态证据。
- subspv 的 `synthetic` close（宿主的无回信兜底）记 `failed`，不得记成 `done`；优先级是：显式失败证据
  （`failedAt`/`releasedAt`/`releasedBy`）> 真实 report/`reportAt` > synthetic 或 `state == done` 无 report。
  因此 `subspv stop` 的 release（`state=done` + `releasedAt`，无 `reportAt`）和 synthetic report 写失败后
  consumer 写下的 `state=done`/`doneAt` 都是终态 `failed`，不会停在 `running`；release 后迟到的真实 report
  仍按明确失败记 `failed`。
- 同一个 worker ticket id 在两个 `stateDir` 同时命中时按歧义处理，该行不动。

### 谁触发

`src/spv/inbox/watcher.js` 的 60 秒 `tick` 在 PR 轮询之前先调用一次 `advanceDispatches()`（下一次 tick
优先跑）：从部署注册表 `deployments.json` 收集所有 `stateDir`，定义事件日志路径
`$WCA_EVENT_LOG`（非空时）或 `<数据根>/events.jsonl`，以 `{state_dirs:[...],"event_log":"..."}` spawn
`wca-tools advance`。`state_dirs` 每项必须是绝对路径，相对路径按 `invalid_path` 拒绝。`advance` 先按游标
消费事件 jsonl（`crates/wca-tools/src/event_log.rs`，游标在 `dispatch.db` 的 `kv` 表
`event_log.cursor`），但该消费目前只说明自上次游标以来 jsonl 里发生了什么；它不单独触发一次 advance，
也不改变任何 dispatch 行状态。行状态仍只由每次 tick 按注册表里的 sqlite/文件证据决定，详见
`ARCHITECTURE/runtime-events.md`。jsonl 写入不会唤醒或立即推进 watcher；新行要等下一次定时 tick
才会被读到（已知限制，尚无文件监听/事件唤醒路径）。暂停的轮询器不跑。不新增守护进程、不新增后台扫描器；
`inbox.intervalSeconds` 是唯一节拍。

### `parent_id`

SPV 的 `dispatch_worker`/`dispatch_subspv` 顶层派单 `parent_id` 仍为空。subspv 派 worker 时，正在运行的
subspv 任务 id 就是父 dispatch id：`subspv-watch` 的 `ask(text, {taskId})` 在轮次进行期间持有
`currentTaskId`，`subspv-consumer` 喂任务时传入 `claimed.id`，`subspv-tools` 的 `dispatch_worker` 把它交给
`submitTask(..., {parentId})`，落成账本的 `parent_id`。模型不需要、也无法伪造这个参数。
如果父 id 已不在账本（`parent_missing`），`recordDispatch` 用 `parent_id: null` 重试并照常投递，同时记一条
去重的 `PARENT_ANOMALY_TITLE` 异常（detail 注明丢失的父 id）；派活不会因父行丢失而失败。

## 读侧（`wca-panel`，只读）

面板的 `GET /dispatches` 页读取 `<数据根>/dispatch.db` 的 `dispatch` 表并展示：

- 按 `project` / `thread` 分组；每条显示 `id`、`state`、`project`、`thread`、`actor`、`target`、`created_at`、`updated_at`，`parent_id` 与 `ticket_id` 非空时才出现且均为纯文本；不读取 `ask`。
- `crates/wca-panel/src/dispatch.rs` 以只读方式打开 SQLite（不创建主库/表、不写行），因此不替代 `wca-tools advance`，也不需要面板里的写入口。`wca-tools` 启用 WAL，所以读该库会让 SQLite 使用/创建并可能遗留 `dispatch.db-wal`、`dispatch.db-shm` sidecar；主库字节/mtime 不变。数据根不可写时读降级为 `unreadable`。
- 面板固定读 `<数据根>/dispatch.db`，不识别 `wca-tools` 的 `$WCA_DISPATCH_DB` / `--db` 覆盖；若登记表被放到别处，面板按缺失库降级。
- 当前全量读取和渲染，没有 `LIMIT` 或行数上限；登记表增长后需要补上限/分页。
- 库缺失、空文件、损坏、缺少 `dispatch` 表或数据根不可写时页面保持 200，显示降级横幅（`dispatch` 表存在但 0 行时显示“还没有派单记录”）；其它页面照常。
- 服务端渲染与降级测试见 `crates/wca-panel/tests/panel.rs`（`dispatch_ledger_groups_fields_and_degrades`、`dispatch_ledger_readonly_data_root_degrades`）与 `crates/wca-panel/src/dispatch.rs` 单测（覆盖 WAL sidecar 遗留、不可写数据根、无表空库与主库字节不变）。

## 只读索引（`wca-tools list`）

`wca-tools list` 以 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` 读 `dispatch` 表（不取 `ask`，按 rowid 顺序），`present:false` 表示库不存在/空文件/无 `dispatch` 表，损坏或不可读为 `storage_error`。它不创建库、目录或表，也不在数据根写 sidecar：`list` 先把主库与 `-wal`（若存在）整库复制到进程临时根下的 `wca-tools-list-*` 目录再打开该副本，读完删除；因此不可写的数据根仍能读，未 checkpoint 的 WAL 行也可见，主库字节、目录内容与 mtime 都不变。**副本含 `ask` 原文**（查询和输出不取 `ask`，但整库字节拷贝会带上它），所以快照目录权限是 `0700`、每个副本文件 `0600`（仅当前用户可读）；进程被杀留下的快照在下一次 `list` 且超过 1 小时后清理（活进程的年轻快照不会被删）。`list` 没有 LIMIT/分页/列过滤，每次调用都整库（加 WAL）拷贝，开销随账本增长（约 80MB 的库每次一轮巡检约 56ms 拷贝），减负留给未来分页/重建副本。liveness 的 `scanLiveness` 每轮以它为首选索引（缺失/旧二进制/损坏时退回旧票字段启发式），状态摘要记在 `records/liveness.json` 的 `lastPatrol.ledger`（含 `fresh`/`ageMs`）。
