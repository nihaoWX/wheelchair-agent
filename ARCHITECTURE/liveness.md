# 中断可见性与「永不放弃」

## 为什么需要这一层

`#107` 让失败 report 不静默，`#113` 让每张结束的 assignment 回一句话，但两者都要求**有人写 report**。
宿主机（部署进程）整个死掉时没有任何 report；而部署内的 inbox watcher 恰恰住在死掉的进程里，无法报告
自己的宿主死亡。另一条断法是 worker 的 LLM 请求被 provider 拒掉（最常见：余额用尽、限流），会话直接
结束：ticket 级重试的首次间隔只有 30 秒，等下一次需要人再问一句，长任务就卡在那里。

这一层补三个东西：

1. 部署内 patrol：四个平面 + stale assignment 检测 + 部署 `/orchestrator/api/state` 的 `health` 错误条目
   （`src/spv/liveness/health-watch.js`），把「worker 掉了」和 superagent 的 health error 写成 wca-box
   anomaly 并注入派单方；
2. SPV 父进程的外部 watchdog：探测每个部署的宿主，宿主从 running 变 down 时发一条消息；
3. 两条重试：supervisor 侧 ticket 级梯子（宿主可死可重启），以及会话内 `agent/request-error` 重发
   （worker 会话不因一次 provider 报错结束）。

## 四个平面（`src/spv/liveness/planes.js`）

每一轮 inbox watcher 在失败/结束扫描之后调用 `scanLiveness()`；平面各自给出 `running|stale|unknown`：

| 平面 | 证据 | stale 判定 |
|---|---|---|
| service | 部署 HTTP（`src/spv/health.js`）+ `portListenerPid` | HTTP 无响应；或 HTTP 说活着但监听 pid 已死 |
| spv session | 最新 `~/.dsh/.artifacts/*.log` | 0 字节或超过 24h 没更新；缺失算 unknown |
| orchestrator | `probe()`/`deploymentState()` + pid | 与 service 相同：HTTP 与 pid 必须同时成立 |
| subspv | `<SPV stateDir>/subspv/host.json` + `subspvLifecycle()` | 消费 `#122` 的四态结论，不重写状态机 |

stale assignment：`state === 'running'`、最后活动（`startedAt|deliveredAt|report.at|updatedAt` 取最大）
早于 `SPV_LIVENESS_STALE_MS`（默认 30m），且**所属平面**的 orchestrator 不是 running（按 mandate 区分
spv / subspv）。只读宿主事实：不探测非部署端口，`/proc` 只读。

## health error → anomaly（`src/spv/liveness/health-watch.js`）

部署 `/orchestrator/api/state` 的 `health` 记录（dsh-superagent 的 `worker`、`models` 等）以前没人读：
worker 后台事件出错（例如 `AggregateError: Stopping the background work of worker-<ticket> failed`）在
webui 可见，box 里却没有 anomaly。现在 `orchestratorPlane` 把 `state:'error'` 的条目挂到
`planes.orchestrator.health`（没有健康板时为 `undefined`，不是「全部恢复」），`scanLiveness` 每轮交给
`watchHealth()`：

- 只处理 `state === 'error'`；`starting|paused|ready` 不算异常。
- **去抖**：同一 entry + `detail` 原文的指纹要连续存在超过 `SPV_HEALTH_GRACE_MS`（默认 5 分钟）才写
  anomaly；30s 级抖动或两次 tick 之间恢复的不报。
- **去重**：游标 `<dataRoot>/records/health-watch.json` 记 `{fingerprint, firstSeenAt, lastSeenAt,
  recorded:{boxId,at}}`；同一指纹只记一次，恢复（条目消失/变 ready）清掉该 entry，之后的新错误重新计时。
  内容变了（新指纹）从当前时刻重新计时。
- **归因**：`detail` 里的 `worker-<ticketId>` 对到本轮已知工单的 project/thread；未知 ticket 也用该票号，
  project 取部署 project、thread `main`；`subspv-<slug>` 与同款匹配器（`sessionIdsIn`）一致，按部署 slug 对到已知
  工单；没有会话名/对不上时用部署 project + 合成 ticket `superagent-health-<entry>`。`assignment` 是
  `health-<entry>`，`source` 是 `superagent-health`，正文保留 `detail` 原文、开始时间与实际去抖窗口
  （`graceMs`，不是硬编码的默认值）。
- 结果计入 `scanLiveness().health`（`observed/errors/recorded/duplicates/pending`）；写库失败不推进，
  下轮重试。

## 一次中断一条 anomaly（三种结局）

游标 `<dataRoot>/records/liveness.json`，键 `ticketId:assignmentId:liveness`。先写 wca-box、再写游标、
再注入派单方；同一 assignment 恢复后不重报，同一工单后续新 assignment 会重新报。anomaly 标题
`worker 掉了（<cause>）：<脱敏后的 ticket 标题> / <assignment 短 id>`，正文写出最后活动、派单方、平面与
原因、处置命令。

`src/spv/liveness/interrupt.js` 管理这张卡的生命周期，**一次中断只增删这一条**：

- 仍在重试（未解决）：第 1–3 次重试静默，从第 4 次起标题改成「（重试中，下次 HH:MM）」（本地时间），
  并只注入派单方一次；之后每次尝试只向同一条追加一行（`src/spv/liveness/box-update.js`，按 Rust
  `box.lock` 协议重写 title/detail，不新建条目）。
- 重试成功（已解决）：同一个 id 自动 resolved，追加 `recovered after N attempts, <耗时>`，不再注入。
- 确定性失败（不解决）：保持 open，标题加「（不会自动重试）」，追加失败原因（密钥无效/上下文超长/
  请求体畸形/`notRetryable`/操作者 stop），正文说明不会自动重试。

**派单方通知通道**（`src/spv/inbox/notify.js`，SPV 走 outbox `kind: reply`、subspv 走
`<stateDir>/subspv/inbox/` 的数字文件；**不再写操作者的用户收件箱 `kind: failure` 信**）：失败扫描、
stale patrol、重试梯子的确定性失败、LLM 中断的 notRetryable/耗尽都通过它按确定性 id 去重投递；
`retry.js` 的不可重试 cause 与 `failures.js` 的 400 `invalid_request_error` `blocked`/`waiting` 结束都会
有一次 anomaly + 一次派单方通知，幂等键是 `failure-<ticket>-<assignment>`，失败扫描与重试梯子先到先写。
旧 inbox 里已有的 `kind:'failure'` 信仍可读（`items.js` 保留为 legacy kind），只是不再新增。
干净的结束/空回复/挂起/等待审查事件不走 `notify.js` 的 anomaly 路径：`ends.js`、`silent.js`、`idle.js`、
`ready.js` 各自写同一种 SPV outbox `kind: reply` 或 subspv `inbox/` 通道，但 ready 通知**不是** `wca-box`
anomaly（只有失败/中断入库）。合成通知 id 前缀 `end-`/`ready-` 不记进回信记录。

`cause.js` 在 credit/rate/network/interrupt/other 之外增加 `auth`（401/403、invalid key/credential、
unauthorized），`auth` 不进入可重试集合：ticket 级梯子直接写 must-fail，preflight 只有**全部**槽位
都 401/403 时才标 `auth:true` 并停在 held 的 auth 原因上。重启后从 `retries.json`/`llm-retries.json`
继续同一条中断，不重复注入。

## 原因分类与处置

`src/spv/liveness/cause.js`：`provider-credit`（insufficient credits/额度）、`provider-rate`（429/限流）、
`provider-network`（timeout/ECONN*/5xx）、`interrupt`（宿主重启/中断）、`other`。前三类各带一句可执行
处置（换 `COMMANDCODE_API_KEY_2/_3`、充值后 `wheelchair-agent retry`、检查网络后重试）；标题带类别，
摘要经 `safeSummary()` 脱敏截断。

## 派单预检与 held

`wheelchair-agent preflight` 对**全部** commandcode 槽位各发一次 `max_tokens:1` 请求，结果
`ok|credit|rate|network`，退出码 0/1/2/3。`dispatch_worker` / `dispatch_subspv` 在 `ok` 或 `network`
时照常派单，`credit|rate` 时把完整任务写入 `<dataRoot>/records/held.json` 并返回
`state:'held'` + 原因，**不静默排队**；`--force` 释放同任务并立即派单。held 每 15m 重新预检，恢复后
自动释放；连续 24h 挂起提醒一次；`retry --stop`/`--stop-all` 停止时把卡改成
「已停止（operator stop）」并追加 `不会自动重试：operator stop`，不再承诺自动释放；若 stop 落在
一次正在进行的释放上而释放随后失败，也按 stop 收尾（`stopRequested`），不会退回 15m 探测。释放成功
时同一张卡改成「已释放（<新 id>）」，不留在「已挂起」状态。预检抛错/无凭据时沿用已挂起记录（`已挂起
（provider 无法确认）`），不会重复派单。没有可用凭据时判 `network`：无法判断就不能扣住派单。

## 重试梯子（supervisor 侧）

`records/retries.json` 按 `ticketId:assignmentId` 保存：梯子固定 `1m/5m/15m`，之后每 15m 一次，**永不
放弃**（可用 `SPV_RETRY_LADDER`/`SPV_RETRY_TAIL` 覆盖）。`attempts` 数已发生的尝试（含 credit/rate
等待），`rungs` 只数真正消耗梯级的尝试，所以 credit/rate 等 tail 不会把下一次变成 15m。
每次尝试前先 preflight：credit/rate 只等 tail、不消耗梯级；network 消耗梯级。只有
`POST /orchestrator/api/tickets/:id/retry` 返回 `notRetryable`（记录服务端给出的具体条件）或操作者
`retry --stop <ticket>` 才停止；停止时把该卡改成「（不会自动重试）」并追回 `operator stop`，不留下
「重试中」的假承诺。每 24h 在同一个 anomaly 里写一行「仍在重试中」。进程重启后按 `nextAt` 继续。

**stale assignment 不 POST retry**：宿主还活着时 assignment 仍是 running，上游 `canRetry` 会拒绝；
这种记录进入 `host-resume` 观察模式，等宿主重启后自己 `executor.resume()` 接管（新 assignment 出现或
活动时间前进即视为 recovered）。宿主真死了的恢复责任在宿主，不在 SPV。

## 外部 service watchdog

部署内的 watcher 报告不了自己的死亡，所以 `wheelchair-agent spv` 启动时在 SPV 父进程里运行
`startServiceWatch()`（`src/spv/liveness/service-watch.js`）：读 `listDeployments()` 的每个部署，每 60s
探测一次，服务连续 down 超过 `SPV_SERVICE_WATCH_DOWN_MS`（默认 60s）才告警，每个 outage 一条
「服务掉了」、恢复一条「服务恢复」，状态存 `<dataRoot>/records/service-watch.json`（重启不重报）。
`SPV_SERVICE_WATCH=0` 关闭；注册表坏了只记一行并继续启动 SPV 会话。局限：SPV 会话本身也死了就没有
外部观察者，真正 always-on 的监控（launchd/systemd）不在本层范围。

## 会话内无限重试插件

`src/spv/llm-retry-always.js`，插件名 `wheelchair-agent/llm-retry-always`（四份 profile 都挂：`wca`、`wca-spv-tui`、`wca-spv-web`、`wca-subspv`），挂在 dsh 公开水位线
`agent/request-error`：先 `await next()`，其他 handler（如 `dsh-llm-retry`）已有决定就返回它；否则对
credit/rate/5xx/429/timeout/transport 返回 `{kind:'retry'}`，同一会话重发本次请求，assistant 消息不落盘。
梯子同样是 `1m/5m/15m` 后 15m 无限；`failure.providerRetryAfterMs` 不超过 15m 时优先用它。**上游压力错误**
（`OUTPUT_TOKEN_LIMIT`/`EMPTY_RESPONSE`/`REASONING_LIMIT`，以及 provider 的「N 次自动重试后仍失败」文案）
是**有界**重试：默认最多 6 次（`transientAttempts` 可配），之后转成 must-fail 卡（`不会自动重试`）并发一次
派单方通知；400 `invalid_request_error`/401/413/上下文超长仍是立即不重试。`verdict.retry === false` 或耗尽时
都会 `mustFailCard` + 通知派单方一次（`llm-notretryable-<ticket>-<session>`，`state.notified` 去重）。**派单方判据不靠会话名前缀**：`worker-<ticketId>` 会话读部署 API 的工单（端口取 `entryPort`/`port` 配置，其次环境 URL/端口，再次注册表条目），按 `mandate.basis.scope` 的 `source`/`queueId`（`queueKind`，source 优先）投 subspv 或 SPV；subspv 宿主会话是真实的 `session-<uuid>`，按 `<stateDir>/subspv/state.json` 的 `session.id` 匹配；其余按 SPV 宿主会话投 SPV outbox。等待可被
`payload.signal` 取消（不泄漏 timer），超过 setTimeout 上限的等待分段重挂。插件也维护「一次中断一条
anomaly」：第 1–3 次静默，第 4 次起改标题并只注入一次；`agent/turn-stopping` 是**成功**信号，resolve
同一 session/turn 的卡（`attempts>0`）并写 `recovered after N attempts`，取消的 turn 写
`中断结束（会话已取消）`；`next()` 返回任何决定都不算成功（卡保持 open 等 turn-stopping）；
must-fail 会 reopen。账本 `<dataRoot>/records/llm-retries.json` 按中断键（`session:turn:step`；无
session 的 fallback 用 `provider/model:<首次失败时间>`）各存一条，字段含 `attempt`、
`displayAttempts`、`injected`、`cardId`、`baseTitle`、`firstRetryAt`；并发中断各占一条、互不继承梯级。
解决/确定性失败（含 1–3 次静默恢复）时删除该中断的条目，因此**下一次中断从 1m 重新开始**，而同一
中断的进程重启仍从已用尝试数继续且不重复注入；写入前重新读一次账本再改，避免两个会话并发时丢掉
对方的槽位；超过 7 天没更新的槽在写入时清理（被 kill、没等到 turn-stopping 的会话最终会消失）。每次
重试一行日志，连续 24h 一行 `still retrying`。开关：插件配置 `retryForever`（缺省读
`WHEELCHAIR_LLM_RETRY_FOREVER`）、`wheelchair-agent retry --stop-all`（写
`<dataRoot>/records/llm-retry-always.stop`，运行中的会话在等待结束后停止；`--resume-all` 只删除该
标记）与 `WHEELCHAIR_LLM_RETRY_FOREVER=0`。不重试 401/上下文/413/请求结构错误，只记一条 warning。
`wheelchair-agent doctor` 有一条出处标注为 `INSTRUCTIONS/reliability.md` 的**静态**检查（只确认接线与导出
存在，不能发现 preset/install 配错；那由 install 测试覆盖）。

## 文件与变量

- 代码：`src/spv/liveness/{planes,patrol,retry,held,gate,release,preflight,cause,tickets,box-update,service-watch,round,interrupt,health-watch}.js`、
  `src/cli/{preflight,retry}.js`、`src/spv/llm-retry-always.js`、`src/shared/{llm-retry-stop,subspv/lifecycle}.js`；
  inbox 接入在 `src/spv/inbox/watcher.js`。
- 记录：`records/{liveness,retries,held,service-watch,llm-retries,health-watch}.json`。
- 环境变量：`SPV_LIVENESS_STALE_MS`、`SPV_LIVENESS_SESSION_IDLE_MS`、`SPV_HEALTH_GRACE_MS`、`SPV_RETRY_LADDER`、`SPV_RETRY_TAIL`、
  `SPV_SERVICE_WATCH{,_INTERVAL_MS,_DOWN_MS}`、`WHEELCHAIR_LLM_RETRY_FOREVER`。
- 已知边界：重试/held 账本是单宿主读改写（无锁）；patrol 只评估 open 工单，7 天未变的快照会被清掉；
  preflight 每次真实派单最多增加 8s。

## 账本优先与 Rust 判定（巡检接管）

`scanLiveness` 每轮先跑 `wca-tools list`（只读、不取 `ask`；`list` 先把主库与 `-wal` 整库快照到 `0700` 临时目录（文件 `0600`，含 `ask` 原始字节，读后删除，崩溃残留 1 小时后由下一次 `list` 清理）再读，数据根不产生 `-wal/-shm`，不可写数据根也能读，未 checkpoint 的 WAL 行可见，见 `ARCHITECTURE/dispatch.md`）。账本行是派单的权威索引：归属（`actor` 以 `subspv` 开头或 `target=subspv` 为 subspv，其余为 orchestrator）、`project`、`thread`、`queueId`（先按行 `id == ticket.scope.queueId` 命中，否则按 `ticket_id` 取首个命中行）。assignment/report/title/ended/mandate 明细仍来自票 API（HTTP），管理器缺失/旧二进制/损坏库时整段降级为旧票字段启发式，不阻塞 patrol；`lastPatrol.ledger` 记录 `ok|absent|unavailable|skipped`、行数、`fresh` 与 `ageMs`。**账本新鲜度判据**：取 `dispatch.db`/`-wal`/`-shm` 中最新的 mtime，超过 `SPV_LIVENESS_LEDGER_STALE_MS`（默认 24h）即 `fresh:false`（`ok` 且过期也算 degraded）；`unavailable`、`absent`、`fresh:false` 都会写一行 warning、把`账本：<state>…` 注记追加到 anomaly 正文与收件箱信正文，并进结果 `ledger`；watcher 输出 `counts.ledger` 记 `stale`（`ok` 且 `fresh:false`）、`ok`、`absent`、`unavailable` 或 `skipped`——不让"账本没跟上"看起来像"一切正常"。判定逻辑搬到 `crates/wca-core/src/liveness.rs`（`livenessOp`）：cause 分类/可重试、`parseDuration`/`retryConfig`/`rungFor`、`retryBlocker`、`service`/`orchestrator`/`session` 平面、`staleAssignments`；`wca-core` 另提供 `probe`（`std::net::TcpStream` GET，只允许环回地址/`localhost`，非环回直接拒绝；无重定向/重试；端口必须是 1..=65535 的整数，否则在任何 socket 尝试前返回 `invalid port`，不会像旧实现那样经 `as u16` 回绕；整个交换共用一个总截止，滴流响应到期返回 `did not answer within {N}ms`）；四平面的 HTTP 探活目前仍由 JS 的 `node:http`（异步、不阻塞 watcher）注入，`probe` 作为不可注入场景的独立能力与测试覆盖。held 释放、`agent/request-error` 插件、box/inbox 写、`/proc` 与日志文件选择仍在 JS。

**等价性边界（有意变更或已对齐，均带断言）**：`402` 是裸子串（JS 原规则）；`rate.?limit` 的 `.` 不匹配 `\n`/`\r`/U+2028/U+2029（`rate\nlimit` 为 `other`）且按 UTF-16 码元只匹配一个字符（`rate中limit` 为 `provider-rate`，`rate😀limit` 为 `other`）；`staleAssignments` 的年龄边界是 `ageMs <= staleMs` 不判 stale；`rungFor` 的分数 attempt 在梯子长度内返回 `null`（JS `undefined`）、超出梯子返回 tail；空/非数组梯子回落 `[15m]` 而非 tail；显式 `null` tail 返回 `null`、缺省 tail 为 15m；`classify` 对任意非 ASCII/中文文本不再 panic。

| 判断 | 账本能给 | 仍要的源 |
|---|---|---|
| 派单身份/归属/project/thread/queueId | `dispatch` 行（`id`、`actor`、`target`、`project`、`thread`、`state`、`parent_id`、`ticket_id`） | — |
| 四平面 | 无 | `/proc` 端口 pid、环回 HTTP、`~/.dsh/.artifacts` mtime、`subspv/host.json`、outbox |
| 巡检 stale/report | 行 owner 收窄归属 | `orchestrator.sqlite`/票 API 的 assignments、report、ended、`records/liveness.json` |
| retry 梯子 | `state`（仅参考） | `records/retries.json`、票 API、preflight、`POST retry` |
| held 释放 | — | `records/held.json`、preflight、宿主拉起/`submitTask` |
| watchdog | 无 | 部署注册表 + HTTP 探活 |
| agent/request-error | 无 | 会话事件 jsonl、`records/llm-retries.json` |
