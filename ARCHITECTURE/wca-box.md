# wca-box：spv/subspv 的信箱

## 定义

- **谁用**：spv 与 subspv，共用一个信箱；worker、orchestrator、面板都不进这个信箱。
- **存什么**：待办与运行期异常。`kind` 是**开放字符串**，`anomaly` 与 `todo` 是当前两个约定分区，任何一层
  都不许把 `kind` 枚举死。
- **状态按分区不同**（互斥，没有父子关系）：`anomaly` 是 `open` / `read` / `resolved` / `auto`；`todo` 是
  `open` / `resolved`。只有 `open` 提醒；`read`（知道了但不动）、`resolved`（处理了）、`auto`（系统处理了）
  都不提醒，都算"已处理"。
- **`auto` 是系统状态**：agent 只能把 `auto` 改成别的状态（纠错口），不能把任何状态改成 `auto`。入口只有
  过期清扫与"同一工单后成功"。
- **分工**：数据面全在 Rust（`crates/wca-core/src/mailbox.rs`，子命令 `wca-box`）。JS 只做参数整形与展示，
  **从不直接读写**这两个文件。

## 落盘

`<data root>/wca-box/`（与收件箱、`work` 记录同源，所以备份/迁移跟数据根走）：

| 文件 | 内容 |
|---|---|
| `box.jsonl` | 一行一条 JSON：`id`/`kind`/`status`/`title`，可选 `detail`/`project`/`thread`/`ticket`/`assignment`/`source`/`eventAt`，`createdAt`；`read` 加 `readAt`/`readBy`/`readNote`，`resolved` 加 `resolvedAt`/`resolvedBy`/`resolution`，`auto` 加 `autoAt`/`autoReason`，reopen 加 `reopenedAt`/`reopenedBy`/`reopenNote`；**合并过的异常**另有 `count`（出现次数，缺省 1）、`lastAt`（最近一次记录时间）与 `assignments`/`lastAssignment`（合并进来的每个 assignment，去重追加，上限 64；`assignment` 仍是首条规范值） |
| `cursor.json` | 提醒游标 `{version, updatedAt, ids}`，`ids` 是"已提醒过的条目 id → 提醒时间" |
| `box.lock` | `O_EXCL` 跨进程锁，30 s 未动视为崩溃遗留、10 s 等不到以 `busy` 失败 |

写一律在锁内 read-modify-write：临时文件 + `rename`（0644），所以读者看不到半行，两个并发 `add` 都不会丢。

## 提醒语义（游标是 id 表，不是时间戳）

只要有新的 open 条目（`anomaly` 或 `todo`），下一次 spv/subspv 调用 `wca_box_list` 就先拿到提醒——这是信箱
存在的理由。`read`/`resolved`/`auto` 一律不进提醒。

- `remind` 返回游标里没有的 **open** 条目（`new`），随即把它们记进游标：**每条只报一次**。
- `unresolvedAnomalies` 是**整个信箱**里 open 的 `anomaly` 条数，与游标无关；`new` 才是本次增量。
- 已报过的条目改状态再回到 `open`：回到 open 时会把 id 从游标里删掉，它重新变成"新"，下次再报一次。
- 首次报之前就 `read`/`resolved`，之后回到 `open`：报一次（id 从未进游标）。
- 合并过的条目仍是一条：`new`/`unresolvedAnomalies` 都按条目数，行尾用 `×N` 标出它代表几次出现。
- 提醒正文（`reminderText`）只在 `new > 0` 时出现；没有新条目不重复唠叨，但 `unresolvedAnomalies`
  仍然如实反映信箱里还开着多少条 anomaly。
- `cursor.json` 损坏或版本不符：重放一次，而不是丢掉提醒。
- `detail` 截断到 1 KB 并注明 `…[truncated N bytes of M]`，一条异常不能撑爆提醒。
- 默认列表最多 10 行：一行 `unresolved=N (M anomalies)`、最多 5 条 open anomaly，其余用 `--all`/`--json`；处理过的条目不进默认输出。

## 合并：同一工单的重复异常

同一张工单反复失败时，信箱只保留**一条** anomaly，而不是每次追加一行——否则一个来回抖动的工单就能把信箱刷满。

- **键与条件**：`kind` 相同（只有 `anomaly`；`todo` 是一条请求而不是症状，永不合并）、`ticket` 相同且非空、**`project` 两边都非空且相同**（一边缺失或不同都不合并——否则 `tools/a` 与 `tools/b` 下同名 ticket 会串成一条，B 项目在自己的视图里看不见它）、旧条目仍 `open`/`read`（`resolved`/`auto` 表示已结算，再犯是新事件，另开一条）。
- **窗口**：24 小时，**滑动**——从现在到旧条目**最近一次出现**（`lastAt`；没合并过的旧行用 `createdAt`）。所以长期抖动始终是一条（`count` 增长、`lastAt` 前移）；安静满 24 小时后再犯才算新事件、新条目。
- **保留什么**：首条的 `id`/`createdAt`/`title`/`detail` 保持规范，新一次的正文不追加；`count` 从 2 起（旧行视为 1），`lastAt` 是最近一次的**记录**时间。**每个 assignment 的身份都留下**：新值去重追加进 `assignments`、`lastAssignment` 指最新，所以 `alreadyInBox` 对同票的任意一次失败都能查到自己的卡。合并进 `read` 条目时条目改回 `open` 并清掉提醒游标——「看过但没处理」的条目再次复发要重新提醒，不能静默吸收。返回给写者的那一份带 `merged: true`，**不落盘**。
- **时间倒退**：新一次的 `now` 早于旧条目 `lastAt` 时不合并（那是更早的一次，不是本次重复），否则 `lastAt` 与过期窗口会被拉回去。
- **不合并**：没有 `ticket` 的手工条目（`wca_box_add` 的常见用法）、没有 `project` 的条目（`#165` 之前的历史行，两个方向都不合并，所以也不会补 `count`/`lastAt`）、`todo`、已结算条目、窗口外。
- **过期与结算**：`lastAt` 参与过期判定（见下）；`auto-ticket` 按条目最新时刻比较，所以"成功后又被合并进来的复发"不会被误结算。
- `stats` 的 `occurrences` 是 `count` 之和（条目数仍看 `total`）；`remind` 与 list/search/get 的行尾用 `×N` 标出。

## 自动解决（`auto`）

两个系统入口，agent 都没有直接写 `auto` 的路径：

1. **过期**：所有读（`list`/`search`/`get`/`stats`/`remind`，以及工具的 summary/json）恒做一次懒清扫——
   `open` 且 `max(createdAt, reopenedAt, lastAt)` 超过 7 天的 `anomaly` 改成 `auto`（`autoReason: "expired"`）。
   工具与 CLI 传当前时间，测试/回放传模拟时钟。无候选时先无锁读、不写盘；只有存在过期候选才加锁重读并写。
   候选存在但 `box.lock` 被占时，读**降级返回刚读到的旧快照**、不报 `busy`（下轮再扫），因为调用方把读失败
   当"没有卡"，报错会让他们重复建卡。重开的条目从 `reopenedAt` 重新计时，不会被下一次读立刻打回 `auto`。
   不跑定时器；`todo`、`read`/`resolved` 不动。
2. **同一工单后成功**：收件箱轮询拿到工单详情后，`src/spv/inbox/recoveries.js` 找出 `ended` 且
   `report.state` 为 `ready`/`dropped` 的 assignment（`dropped` 表示请求已在别处满足，不是失败；因此算成功收尾），用最晚成功时间作 `before` 调核心 `auto-ticket`，只把
   更早的 open anomaly 改成 `auto`（`autoReason: "ticket-succeeded"`）。异常上的 `eventAt` 记首次失败时刻、`lastAt` 记最近一次（合并条目），
   `auto-ticket` 用条目的**最新**时刻 `max(eventAt, lastAt)`（都没有则 `createdAt`）与成功时刻比较，
   所以同一轮才入库的旧失败也能结算，而成功后新出现的失败仍保持 open。`blocked`/`failed` 不结算。

`pending-stale` 对同一张卡即使被标成 `read`/`resolved`/`auto` 也会重新 `reopen`：卡住的派单任务本身仍是唯一
信号，`read`（知道但不处理）不构成永久静音；只有任务不再 `pending` 时才把卡 `resolve`。

## 表面

| 层 | 位置 | 说明 |
|---|---|---|
| Rust | `crates/wca-core/src/mailbox.rs` + `main.rs` 的 `wca-box` | op：`add`/`list`/`search`/`get`/`resolve`/`set`/`reopen`/`remind`/`stats`，以及系统专用的 `auto-ticket` |
| 壳 | `src/shared/box.js` | `resolveBoxRoot`（`migrate:false`，只解析路径）、`addEntry`/`listEntries`/`resolveEntry`/`autoResolveTicket`/`remind`/`reminderText` 等 |
| 工具 | `src/shared/box-tools.js` | `wca_box_list`（先 `remind`，默认只给 open 计数 + 少量 anomaly；`all`/`json` 才展开）、`wca_box_add`（写一条）、`wca_box_resolve`（`resolved` 默认，可 `read`/`open`；拒绝 `auto`）；spv 与 subspv 共用一份定义 |
| 注册 | `src/spv/tools.js`（spv 表）、`src/spv/subspv-tools.js`（subspv 表） | |
| CLI | `src/cli/box.js` | `wheelchair-agent wca-box add\|list\|search\|get\|resolve\|reopen\|remind\|stats`，`resolve/list/search` 的 `--status` 认新状态，`--json` 打核心信封 |
| 跨界 | `src/shared/queue.js` 的 `coreOp()` → `mailboxOp()` | 保持 `runCore([…])` 只有 5 个调用点（`tests/test-guards.mjs`） |

## worker 失败 → anomaly → 注入派单方（`#107`，`src/spv/inbox/failures.js`）

住在收件箱轮询里（不是新进程、不是新配置开关）：每轮读**本部署**的 loopback API，按
`mandate.basis.scope.queueId` 认派单方，然后**先** `addEntry(KIND_ANOMALY)`、**再**经
`src/spv/inbox/notify.js` 注入派单方自己的队列通道（SPV 走 outbox `kind: reply`，subspv 走
`<stateDir>/subspv/inbox/` 的数字文件；**不再写操作者的用户收件箱 `kind: failure` 信**）。

| 判据 | 结果 |
|---|---|
| `report.state === 'failed'` | 记 `failed`；摘要取 `report.summary`（前 3 行 / 400 字，`sk-…`、`Bearer`、`token=` 脱敏） |
| `state === 'ended'`、无 `report`、`endedReason` 命中 `/restart\|interrupt\|shutdown\|crash\|host\|killed\|abort/i` | 记 `ended without report`（宿主重启/被杀） |
| `state === 'ended'`、有 `report`、`report.state` 是 `blocked`/`waiting`、摘要或 `endedReason` 命中 400 `invalid_request_error`/`PROVIDER_HTTP_ERROR, status 400` | 记 `report blocked/waiting (400 request rejected)`，标题 `worker 请求被拒（400）：…`（不可重试的请求被拒也通知派单方一次） |
| `state === 'ended'`、无 `report`、`endedReason` 为空 | 只打一行 `warning:`，不投递（历史残留；`endAssignment()` 恒写 reason） |

- **幂等**：`<数据根>/records/failure-notices.json` 的 `handled[ticketId:assignmentId]` + 写库前按 assignment 查一次信箱；
  通知 id 固定为 `failure-<ticket>-<assignment>`，`notify.js` 再按 id 查派单方目录（outbox/outbox read 或 subspv inbox），
  与重试梯子的确定性失败通知共用同一个 id，先到先写。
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
- **`records/spv-replies.json`** 只记**真正注入成功**的回信；注入失败不记，所以下一轮仍会通知。写侧已搬到
  Rust `inject`（`mount` 首次播种、`delivered` 在 JS `followup` 成功后记账）；`src/spv/replies.js` 只剩
  `readReplies`/`replyReached`/`repliesFileExists` 的读侧。合成通知的 id 前缀 `end-` **和** `ready-` 都不是
  worker 的回信：Rust `record_reply` 与 `seed_replies` 都跳过这两种前缀（JS 常量 `READY_NOTICE_PREFIX`），
  否则 `replyReached` 会把随后的结束/空回复通知压掉。

## running ready（等待审查）→ 派单方通知（`src/spv/inbox/ready.js`）

一个 **running**（未结束）的 **latest** assignment 报了 `report.state === 'ready'`（web UI 显示
awaiting review）、工单还没结束，现有四条通道都不管这个状态：`ends.js` 只认 `ended`，`silent.js`/`idle.js`
只认 `waiting`，`failures.js` 只认 failed。这里补一条「审查该做了（review is due）」通知，给派单方。

| 判据 | 结果 |
|---|---|
| 工单 `state === 'ended'` 或 `ended` 非空、`delivery` 非空、`attention` 非空 | 不归这里（结束 / needs-person / answer 各有通道） |
| 只看 **latest** assignment（`assignments.at(-1)`，同 UI `ticketStage` 顺序） | 旧 assignment 的 ready 被后续 assignment 覆盖 |
| `assignment.state === 'running'` 且 `report.state === 'ready'` 且 `report.at` 可解析 | 发一条普通 `kind: reply` |
| `report.at` 之后已有回信（`records/spv-replies.json`） | 不发（worker 其实说过话） |

- **与其它通道不相交**：`ends.js` 拥有 `state === 'ended'` 的 assignment，`silent.js`/`idle.js` 拥有
  running + waiting，`failures.js` 拥有 failed/中断/400 请求被拒；这里只认 running + ready 且工单未结束。
- **幂等**：`records/ready-notices.json` 游标，键 `<ticketId>:<assignmentId>:<report.at>`（规整成 ISO），
  确定性 id `ready-<ticket>-<assignment>-<sha256(report.at)[0..8]>`（`alreadyDelivered()` 按 id 查派单方
  目录，`ends.js` 的 subspv 分支与 `notify.js` 一样**只按 id**，同 assignment 别的通道的通知不互相压住）。
  带 `report.at` 摘要而不是只用 ticket+assignment：同一 assignment 被 blocked 后再 ready 的新报告也要有自己的
  通知。投递失败不记游标，下轮重试同一个 id。
- **首轮只播种**：游标里没有 `seededAt` 时只把当前可见的 ready 记成 handled（`seeded: true`）、不投递；
  `openComplete === false`（`collectOpenTickets()` 列表不完整）时不播种，等下一轮完整列表再播。
- **不写 `wca-box`**：一次干净的 ready 不是 anomaly（与 `ends.js` 相同）；只有失败/中断才入库。
- **投递**：spv 派写进 SPV 队列 outbox（`kind: 'reply'`，带 `ticketId`/`assignmentId`/`reportAt`），
  注入器照常注入会话；subspv 派写 `<stateDir>/subspv/inbox/` 的数字文件（`source: ready-review:subspv`、
  `dispatcher: 'subspv'`，其余字段同 SPV），`deliverSpvInbox()` 负责交给会话。
- **归档边界**：本通道只看仍然 open（还在等待审查）的工单。若工单在首次 ready 扫描观察之前就 ended/归档，
  `ends.js` 的结束通知（`ended without a reply from the worker (report: ready)`）告诉派单方，这里不补发；
  一个先 ready 后 ended 的工单先收到 ready 通知，再收到 `end-…` 通知，各一次。
  ready 通知本身**不是 worker 回信**：它虽然以 `kind: 'reply'` 写进 SPV outbox（注入器要这个 kind），
  但 hook 队列读取器 `readQueueEvents()` 会按合成 id 前缀（`ready-` 等，见 `src/shared/hooks/spool.js`
  的 `isSyntheticNoticeId()`）跳过它，不产生 `ticket.delivered`，也不触发 `builtin:archiveSession`——
  因此不会把仍在等待审查的 `worker-<ticketId>` 会话提前归档；归档仍只由真正的 worker 回信触发。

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
- **首轮只播种**：没有 `seededAt` 时只把当前可见的 waiting 记成 handled，首次部署不补历史。
  watcher 现在每轮喂**全量** open 列表（`collectOpenTickets()`），已播种的游标在升级后会看到之前漏掉的
  空回复 waiting 并补一封信；同一回合若 `idle.js` 已经报过，则不会重复。

## 所有 running waiting → 挂起通知（`src/spv/inbox/idle.js`）

`silent.js` 只处理「空回复」这个更窄的子集；这里把**挂起本身**注入派单方：assignment 仍是
`running`、`report.state === 'waiting'`、工单未结束，且已经静置 `IDLE_DEBOUNCE_MS = 3 分钟`
（取 `report.at`、`deliveredAt`、`idleAt`、`turnEndedAt` 里最晚的一个起算，刚被补过话的
worker 不会立刻又算「静置很久」）。**`deliveredAt >= report.at` 是「忙」不是「等」**：waiting
报告之后又投过输入，说明 worker 正在跑新回合，哪怕已经 5 分钟也直接判为 null，等新报告再计时。

- **回合键**：`episodeKey = report.at`，只有新报告才开启新回合（投递不算）；同一回合只投递一次，
  工单结束或不再 waiting 时清理。
- **存储**：`records/idle-notices.json`，`notices[ticketId:assignmentId] = {episodeKey, reportedAt,
  waitingReportAt, deliveredAt, waitedMs, dispatcher}`；`snapshot` 缓存 open 工单详情的指纹。
  **首轮只播种**：没有 `seededAt` 时把此刻所有 waiting 回合记成已报、不投递；从下一次扫描起才
  通知新出现的回合（升级不给历史工单补一屏）。首轮拿到不完整的 open 列表时不播种，等下一轮完整列表。
- **与空回复去重**：同一回合 `silent.js` 已经投递过（非 `seeded`）时，这里跳过；空回复即时通道先说话。
- **投递**：先 `addEntry(KIND_ANOMALY)`（`source: idle-waiting`，按 `ticket`+`assignment` 复用旧卡），
  新回合复用旧卡时用 `box-update.js` 的 `updateEntry` 把 detail 换成本回合的「等了多久 / 最后报告」，
  已读/已解决的卡同时重开；再写普通 `kind: reply` 到 spv outbox，或写 `<stateDir>/subspv/inbox/`
  （数字文件名，`deliverSpvInbox()` 负责交给 subspv 会话）。信封带 `episodeKey`。确定性 id
  `idle-<ticket>-<assignment>-<episode hash>`：同回合重试命中、新回合不撞旧文件。
- **数据来源**：每轮 `GET /orchestrator/api/tickets?state=open&limit=200` 拿全量 open 工单，
  详情按 `updatedAt`/inputs/assignments 指纹缓存；列表失败时退回本轮 `failures.tickets`，
  至少还能处理刚变过的工单。历史工单只在新部署后的第一轮付出一次详情请求。

## 不做什么

- **不做部署隔离**：信箱在数据根下，一个数据根一个信箱。
- **不只按 ticket 合并**：键必须带 `project`（见「合并」一节），否则跨项目的同名 ticket 会互相吞掉。
- **不解析 `subspv/inbox/` 里的失败**：subspv 派的失败由 `notify.js` 写成 subspv inbox 的数字文件（带
  `source: subspv:<queueId>`、`dispatcher: 'subspv'`），由 `deliverSpvInbox()` 交给 subspv 会话；旧用户收件箱里
  已有的 `kind: 'failure'` 信只作 legacy 读取，不再新增。

证据：`crates/wca-core/tests/mailbox.rs`（并发、截断、游标边界、reopen 重提醒、全量计数）、
`tests/test-box.mjs`（CLI 八子命令、
用法错误、两个工具在 spv 表上）、`tests/test-idle.mjs`（去抖、回合键、跨通道去重、subspv 通道、全量 open 收集）
与 `tests/test-ready.mjs`（ready 选择器、首轮播种、定 id、真实注入器不记回信、subspv 通道、ended 边界）。
