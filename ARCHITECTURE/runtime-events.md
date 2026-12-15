# superagent 运行时事件 jsonl 与游标读取

`dsh-superagent` 在若干票/派工状态变化处向 `$WCA_EVENT_LOG` 追加一行 JSON；wca 的
`wca-tools advance` 按游标消费完整行。**jsonl 只记录变化、帮助感知，不做真相**：dispatch 行
仍只由 `orchestrator.sqlite` / subspv 文件证据推进（见 `ARCHITECTURE/dispatch.md`）。几条容易
被读成目标而非现状的边界：

- **当前不按事件触发推进**：`advance` 只在 watcher 的定时 tick 里跑（下一次 tick 优先于 PR 轮询）；
  jsonl 写入不会唤醒 timer 或立即触发一次 advance，新行要等下一次 tick 才被读取（延迟不超过
  `inbox.intervalSeconds`）。没有文件监听或后台扫描器；将来若要做事件触发，需要另加文件监听/唤醒
  机制。
- **不是完整状态机事件流**：当前只输出下表 7 个 kind；其它变化（`thread.*`、`decision.recorded`、
  `trigger.*`、`eval.*`、`policy.changed`、票据的 attention/notes/inputs、投递失败、`turnEnded`、
  follow 关线程等）不保证有行；retry/restart 没有独立的票级 kind（旧派工结束与新派工 pending
  仍记在 `assignment.*`）。被降级/adopted 的旧 report 不记 `ticket.reported`（见下）。新增 kind
  必须同时更新消费者的 `KNOWN_KINDS` 与本表。
- **丢行不靠 jsonl 重放**：每次 tick 的 sqlite/文件证据推进本身就是对账；丢一行只意味着这条
  提示没到，下一次 tick 仍能从 sqlite 纠正 dispatch。jsonl 目前不用于定位 `stateDir`；
  `advance` 的 `state_dirs` 来自部署注册表。`v` 字段不被校验，未知 kind 被静默忽略且不告警
  （旧消费者会静默丢掉后来新增的 kind）。

## 生产者：vendored `dsh-superagent`

- 实现：`dsh-superagent/src/app/runtime.ts` 的 `EventLog`、`eventLine`、`eventLogPath`，由同文件
  `Engine` 的 `emit` 回调调用；放在既有模块里，不新增 vendored 源文件（上游 `docs/**` 保持只读），
  不加运行时依赖。
- 行形状（一行一个事实、只增不改）：
  `{"v":1,"at":<ISO>,"kind":<kind>,"ticketId":<ticket id>,"state":<状态>}`。
  用 `O_WRONLY|O_CREAT|O_APPEND`、mode `0600` 打开，循环 `writeSync` 写完整行并关闭；短写重试剩余
  字节。`$WCA_EVENT_LOG` 未设/仅空白时完全不解析路径、不打开文件；收到**相对路径**时 warn 一次并
  跳过（不创建文件、不写）。短写告警与写入失败告警分别标记（短写后紧接失败不会吞掉失败告警），
  一次成功 append 后重置告警状态；打开/写入失败吞掉并只在该失败告警，不影响 orchestrator 主流程。
  不创建父目录。写盘仍在事件循环里同步做：每次事实要等 `open`/`writeSync`/`close` 完成，慢文件会
  阻塞该事件循环（已知代价，不强制改异步）。
- 事务时序：`EnginePart.emit` 仍**同步**调用监听器，其它监听器的相对顺序与“抛错回滚原事务”行为
  保持不变；只有 Runtime 的事件日志监听器把自己的文件写入用 `store.afterCommit` 排到最外层
  `atomic` 提交之后。`Store`/`MemoryRepositories` 回滚时都丢弃排队的写行回调；因此 SQLite/内存事务
  提交失败不会留下 jsonl 事实，提交成功后才同步写行（写失败只警告，不会回滚已提交的 SQLite）。

### kind 与触发点

| kind | `state` | 触发点（`dsh-superagent/src/core/`） |
|---|---|---|
| `ticket.created` | `open` | `tickets.ts` `Tickets.create`（accept 后保存票时发出） |
| `ticket.resumed` | `open` | `tickets.ts` `Tickets.wake`（人消息唤醒已结束票） |
| `ticket.reported` | `progress`/`waiting`/`ready`/`blocked`/`failed`/`dropped` | `assignments.ts` `Assignments.report`，仅当 report 替换了已存 report（adopted）并保存成功后；被 supersede 的 report 不记行，状态取实际保留的 `assignment.report.state` |
| `ticket.ended` | `completed`/`merged`/`closed`/`dropped`/`stopped`（`TicketOutcome`） | `tickets.ts` `Tickets.end` |
| `assignment.created` | `pending` | `tickets.ts` `Tickets.newAssignment`（create/wake/retry/restart 共用） |
| `assignment.started` | `running` | `assignments.ts` `Assignments.started` |
| `assignment.ended` | `ended` | `tickets.ts` `Tickets.endAssignment`（retry/restart 的旧 assignment）与 `Tickets.end`（结束票时被停掉的 assignments，逐个补发） |

`assignment.created` 在 `newAssignment` 里发出，所以 `Tickets.create` 的日志顺序是
`assignment.created` 再 `ticket.created`；`Tickets.end` 的日志顺序是 `ticket.ended` 后逐个
`assignment.ended`。`ticket.reported` 后同一事务里若票真正结束，`ticket.ended` 仍另记一行。

### 路径注入

`commands/superagent-service.py` 的 `cmd_start` 在启动 dsh/tmux 时给进程带上 `WCA_EVENT_LOG`
（`event_log_path()`：非空且非空白的 `$WCA_EVENT_LOG` 优先，否则 `<数据根>/events.jsonl`，数据根取
`$WHEELCHAIR_AGENT_HOME` 或 `$HOME/.wheelchair-agent`）；instance（panel/spv）与独立 service 都注入。
空白 `$WCA_EVENT_LOG` 与未设同义，回退到数据根（与 watcher 一致）。注入方统一解析成绝对路径
（manager 用 `os.path.abspath`，watcher/`dispatch-ledger.js` 用 `path.resolve`，相对值按各自进程 cwd
解析）；superagent 源码自己不猜路径，收到相对路径会 warn 一次并跳过。不经过该 manager 手工启动且
不设 `WCA_EVENT_LOG` 时生产者什么都不写。watcher 消费侧用同一规则得到绝对路径（见下）。

## 消费者：`crates/wca-tools`

- 为什么放 `wca-tools` 而非 `wca-core`：读侧推进 `advance` 与 `dispatch.db` 已在本 crate；事件
  游标与 `dispatch.db` 使用同一 connection/事务边界，放这里不新增依赖，也符合蓝图"先独立成
  `wca-tools`，后续再与 `wca-core` 合并"。
- 实现：`crates/wca-tools/src/event_log.rs`；`advance` 输入可选 `{"event_log":"/abs/events.jsonl"}`
  （仍 `deny_unknown_fields`；旧的只含 `state_dirs` 请求不变）。`advance` 先消费事件日志，再照旧
  收集 sqlite/文件证据并推进行；事件本身不推导任何状态。日志读/写错误记入 `errors`
  （`state_dir` 字段填该路径），不阻断 sqlite 证据推进。
- 游标位置：`dispatch.db` 的 `kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)` 表，键
  `event_log.cursor`，值 `{"path":<绝对路径>,"inode":<u64>,"offset":<u64>,"prefix":<hex>,"recent":[<hex>,...]}`。
  `consume()` 在自己的 `BEGIN IMMEDIATE` 事务里读文件并写游标；它**不**和随后每个 dispatch 行的
  `apply_evidence` 事务同事务。游标事务先提交：之后某行推进失败不阻止游标已前进（dispatch 行会
  在下一次 tick 重新按证据推进，不靠重放事件）。缺文件/无变化不重写游标。
- 去重与重置：
  - `prefix` 是本次游标处已消费前缀 `[0, min(offset, 4096))` 字节的 SHA-256（按约定只覆盖前
    4KiB；旧游标无该字段时按旧语义升级：同 path/inode 且 `offset <= length` 则从旧 offset 续读，
    存入当前前缀指纹并从 `[0, offset)` 的完整行播种 `recent`；需要从头重读的旧游标用已有/空 `recent`）。
  - `recent` 是最多 256 条（`RECENT_CAPACITY`）、oldest-first 的环形集合，元素是已消费完整行的
    行字节 SHA-256（不含结尾 `\n`，包含 `\r`）；空行不入环。重复 hash 会移到最新，超出容量淘汰最旧。
  - 触发从 offset 0 重读并去重：`path` 不同、inode 变（轮转）、`offset > 文件长度`（截断），
    或同 path/inode 且 `offset <= length` 但当前前缀指纹与 `prefix` 不同（截断后重新长回旧
    offset 以上、或同长度改写）。
  - 重置读取在进入本批之前先对 `recent` 做**快照**判重：hash 已在快照里的完整行被跳过，游标
    照常越过；本批新加入环的 hash 不参与本批判重，所以重置后的新行 `B,B` 会交付两条 B，`B,D,D`
    也会交付全部三条。若新行的字节与重置前窗口内某条已消费行完全相同，它仍会被跳过（见下方
    “窗口内相同行”边界）。正常 forward 读取从不按环跳过，每条消费的完整行都进环。重置读取若没有
    读到任何完整行，offset 仍为 0 且 `recent` 非空时继续按重置读取去重，直到有完整行把 offset 推
    过 0（此时下一批仍以快照判重，直到 offset 前进）。
  - 损坏的 `event_log.cursor`（非法 JSON）不是“没有游标”：`consume` 返回错误，`advance` 把它记入
    `errors`（`state_dir` 为日志路径），不重放文件、不改写坏游标、不推进；修复游标后下一次 tick 才
    继续。游标摘要 `cursor_summary` 在消费事务提交后另起读取，所以并发 `advance` 时报告的可能已是
    更新后的游标；`advance` 的错误仍按本轮记录。
- 读取规则：
  - 只看以 `\n` 结尾的行；尾行没有换行就保留在游标之后，下次字节到达后再读。
  - 一行若不是单个完整合法事件 JSON：若它是合法 JSON 但不是已知事件（未知 kind/缺字段）则整行
    丢弃；否则从后往前尝试各 `{` 后缀，取第一个能解析成完整合法事件的 JSON（安全恢复 append-only
    生产者在半行残片后直接追加的完整事件）；都失败则丢弃。未知字段忽略；游标仍越过完整行。
  - 文件缺失不是错误：返回空、不创建游标、不建文件。已读过的字节不再读，重复 `advance` 幂等。
- **代价/已知限制**：
  - 去重窗口只有最近 256 条完整行：更早的旧行在轮转/截断后重读时可能再次被消费（advance 仍以
    sqlite 证据为准，不因重复事件改错状态）。
  - 窗口内逐字节相同的行会被当成已消费而跳过：生产者在重置后若合法地写出与窗口内某行（重置前
    已消费并仍在 `recent` 里的行）完全相同的完整行（同一字节，包括 at/kind/ticketId/state），该行
    不会再被消费；同一重置批次里新行之间的相同字节不受影响（见快照判重）。`recent` 是集合，重复
    hash 只保留一条，这种歧义是 256 条去重窗口的已知代价。
  - 前缀指纹只覆盖前 4KiB（约定上限）：同 inode 改写若前 4KiB 完全不变、只改 4KiB 之后且
    `offset <= length`，检测不到而没有重置（此时可能从旧 offset 续读并漏掉新行）；每个同 inode
    tick 最多多读 4KiB 算 SHA-256。
  - 不校验 `v`；未知 kind 不告警。新增 kind 需要发版消费者同步识别，否则旧消费者会静默跳过。
- 接线：`src/spv/inbox/watcher.js` 的 `tick` 先 `await advanceDispatches()`，再 `poll()`；暂停的
  轮询器不跑。`advanceDispatches` 从部署注册表收集 `state_dirs`，按
  `$WCA_EVENT_LOG`（非空且非空白）或 `<数据根>/events.jsonl` 算路径，并把显式值或数据根拼出的
  路径解析成绝对路径后经 `src/shared/dispatch-ledger.js` `advance(stateDirs, { eventLog })`（该函数
  也会 `resolve`）传给 `wca-tools advance`；JS 解析器把成功 JSON 里的 `event_log` 原样带回。
  持续来自同一路径的 `errors` 每个 path 只 warn 一次，恢复后再次失败会重新 warn；顶层 advance
  失败（`binaryMissing` 除外）每次 tick 记一条，`binaryMissing` 静默且继续 poll。
- `advance` 成功输出（`event_log` 排在 `errors` 之后，始终存在）：
  `{"ok":true,"advanced":[...],"errors":[...],"event_log":{"consumed":N,"cursor":{"path":...,"inode":...,"offset":...}}}`；
  输入没有非空 `event_log` 时为 `"event_log":null`。`consumed` 是本轮新消费的已知合法完整事件行数
  （含重置后新行；跳过、未知 kind、忽略对象、畸形行、尾部半行不计）。`cursor` 是消费后的持久
  `{path,inode,offset}`，无游标/文件缺失时为 `null`。读取失败时报告 `consumed:0`、能读到的
  已存游标并同时给出 error；损坏游标会被 `consume` 与 `cursor_summary` 报错，`cursor` 为 `null`，
  不重放文件。

## 测试

- TS：`dsh-superagent/tests/runtime.spec.ts` 的 `event log writer` / `event log domain source`
  用例：临时目录逐 kind 一行、未设/空白 env 不解析路径不开文件（用 resolver/spy 锁住默认路径）、
  相对路径不写并 warn 一次、短写与写失败分别 warn 且成功后重置、非票/派工事件不写、真实引擎转换
  发出对应行、SQLite 与 `MemoryRepositories` 事务回滚不出行并在提交后写行、同步监听器抛错回滚
  SQLite 且丢弃延迟的 jsonl、被 supersede 的 report 不写行而 adopted 的写行。
- Rust：`crates/wca-tools/tests/event_log.rs`：缺失文件、尾部半行与补换行、半行后粘着的完整事件
  后缀恢复、垃圾行最后合法后缀、轮转/截断/截断重长越过旧 offset/同长度改写前缀、
  重置后同批 `B,B` 与 `B,D,D` 新行全部交付、快照判重窗口边界、损坏游标报错不重放、
  recent 环有界、旧游标升级、重置后半行再补齐仍去重、未知字段/kind/坏行忽略、幂等、
  `advance` 输出 `consumed`/游标、以及真实二进制消费 jsonl 后不改 dispatch 行状态。
- JS：`tests/test-dispatch-ledger.mjs` 验证 watcher 先 advance 后 poll、真实二进制消费
  `<数据根>/events.jsonl` 并落游标、尾部半行不越过、同一错误路径只 warn 一次、JS 解析器透传
  `event_log`；`tests/test-sys-prompt.mjs` 验证 manager 注入及空/空白/未设/自定义 env 的回退口径；
  `tests/test-guards.mjs`/`npm run check` 守住预算与文档。
