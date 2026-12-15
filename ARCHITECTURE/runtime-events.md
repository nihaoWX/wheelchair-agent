# superagent 运行时事件 jsonl 与游标读取

`dsh-superagent` 在票/派工状态变化时向 `$WCA_EVENT_LOG` 指向的文件追加一行 JSON；wca 的
`wca-tools advance` 按游标消费完整行，只把它当作**新鲜度提示**，不改状态机、不做真相：
dispatch 行的推进仍只由 `orchestrator.sqlite` / subspv 文件证据决定（见 `ARCHITECTURE/dispatch.md`）。
jsonl 丢行由 sqlite 对账补齐；sqlite 不可读时 jsonl 只提示该去哪个 stateDir 查。

## 生产者：vendored `dsh-superagent`

- 实现：`dsh-superagent/src/app/runtime.ts` 的 `EventLog` + `eventLine`（放在既有模块里，
  不新增 vendored 源文件，保持上游 `docs/**` 只读），由同文件的 `Engine` `emit` 回调调用，**先写日志，再发原有
  notice/relay**；不改引擎语义、不加依赖。
- 行形状（一行一个事实、只增不改）：`{"v":1,"at":<ISO>,"kind":<kind>,"ticketId":<ticket id>,"state":<状态>}`。
  用 `O_WRONLY|O_CREAT|O_APPEND` 打开，一次 `writeSync` 写完整行并关闭。`$WCA_EVENT_LOG`
  缺失或空白时完全不写；打开/写入失败吞掉，每个 Runtime 只 `warn` 一次，不影响 orchestrator 主流程。
- 只输出中间信息；未知字段/未知 kind 由消费者忽略。

### kind 与触发点

| kind | `state` | 触发点（`dsh-superagent/src/core/`） |
|---|---|---|
| `ticket.created` | `open` | `tickets.ts` `Tickets.create`（accept 后保存票时发出） |
| `ticket.resumed` | `open` | `tickets.ts` `Tickets.wake`（人消息唤醒已结束票） |
| `ticket.reported` | `progress`/`waiting`/`ready`/`blocked`/`failed`/`dropped` | `assignments.ts` `Assignments.report`（每次保存 worker/executor report 后） |
| `ticket.ended` | `completed`/`merged`/`closed`/`dropped`/`stopped`（`TicketOutcome`） | `tickets.ts` `Tickets.end` |
| `assignment.created` | `pending` | `tickets.ts` `Tickets.newAssignment`（create/wake/retry/restart 共用） |
| `assignment.started` | `running` | `assignments.ts` `Assignments.started` |
| `assignment.ended` | `ended` | `tickets.ts` `Tickets.endAssignment`（retry/restart 的旧 assignment）与 `Tickets.end`（结束票时被停掉的 assignments，逐个补发） |

`assignment.created` 在 `newAssignment` 里发出，所以 `Tickets.create` 的日志顺序是
`assignment.created` 再 `ticket.created`；`Tickets.end` 的日志顺序是 `ticket.ended` 后逐个
`assignment.ended`。`ticket.reported` 在票真正结束时后面的 `ticket.ended` 仍另记一行（两者都是事实）。

### 路径注入

`commands/superagent-service.py` 的 `cmd_start` 在启动 dsh/tmux 时给进程带上 `WCA_EVENT_LOG`
（`event_log_path()`：显式非空 `$WCA_EVENT_LOG` 优先，否则 `<数据根>/events.jsonl`，数据根取
`$WHEELCHAIR_AGENT_HOME` 或 `$HOME/.wheelchair-agent`），instance（panel/spv）与独立 service 都注入。
superagent 源码自己不猜路径；不经过该 manager 手工启动且不设 `WCA_EVENT_LOG` 时生产者什么都不写。
watcher 消费侧用同一规则得到路径（见下），所以两侧都以部署数据根为准。

## 消费者：`crates/wca-tools`

- 为什么放 `wca-tools` 而非 `wca-core`：读侧推进 `advance` 与 `dispatch.db` 已在本 crate；事件
  游标要和 `advance` 共享同一个 SQLite connection/事务，放这里不新增依赖，也符合蓝图"先独立成
  `wca-tools`，后续再与 `wca-core` 合并"。
- 实现：`crates/wca-tools/src/event_log.rs`；`advance` 输入新增可选字段
  `{"event_log":"/abs/events.jsonl"}`（仍 `deny_unknown_fields`；旧的只含 `state_dirs` 请求不变）。
  `advance` 先 `consume()` 事件日志，再照旧收集 sqlite/文件证据并推进行；事件只触发/提示，不经事件
  推导任何状态。事件日志读/写错误记入 `errors`（`state_dir` 字段填该路径），不阻断 sqlite 证据推进。
- 游标位置：`dispatch.db` 的 `kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)` 表，键
  `event_log.cursor`，值为 JSON `{"path":<绝对路径>,"inode":<u64>,"offset":<u64>}`。与
  `advance` 的游标更新同在一个 `BEGIN IMMEDIATE` 事务里；没变化不重写。
- 读取规则：
  - 只看以 `\n` 结尾的行；**尾行不完整就丢弃**，游标停在该半行之前，下次补上换行后再读。
  - 文件缺失不是错误：返回空、不创建游标、不建文件。
  - `path` 不同、inode 变（轮转）或 `offset > 文件长度`（截断）时从 offset 0 重读并去重；新游标
    记当前 path/inode/offset，同批完整行仍按已知 kind 过滤。
  - 未知字段忽略；未知 kind（不在上表 7 个内）、畸形 JSON、缺字段的行忽略，但游标照常越过完整行。
  - 已读过的字节不再读，重复 `advance` 幂等。
- 接线：`src/spv/inbox/watcher.js` 的 `tick` 把 `advanceDispatches` 放到 `poll()` **之前**
  （下一次 tick 优先跑），`advanceDispatches` 计算
  `event_log = $WCA_EVENT_LOG（若非空）或 <数据根>/events.jsonl`，经
  `src/shared/dispatch-ledger.js` `advance(stateDirs, { eventLog })` 传给
  `wca-tools advance`。`state_dirs` 仍来自部署注册表；暂停的轮询器不跑。

## 测试

- TS：`dsh-superagent/tests/runtime.spec.ts` 的 event log 用例（临时目录逐 kind 一行、未设/空白 env 不写、
  写失败只 warn 一次且不抛、非票/派工事件不写、引擎真实转换发出对应行）。
- Rust：`crates/wca-tools/tests/event_log.rs`（缺失文件、半行丢弃与补齐、inode 轮转、截断重读、
  未知字段/kind/坏行忽略、幂等、`advance` 持久化游标）。
- JS：`tests/test-dispatch-ledger.mjs` 的 watcher tick 用例验证真实二进制消费
  `<数据根>/events.jsonl` 并把游标写进 `dispatch.db`；`tests/test-sys-prompt.mjs` 验证 manager
  注入 `WCA_EVENT_LOG`。
