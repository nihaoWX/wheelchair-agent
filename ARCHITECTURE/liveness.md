# 中断可见性与「永不放弃」

## 为什么需要这一层

`#107` 让失败 report 不静默，`#113` 让每张结束的 assignment 回一句话，但两者都要求**有人写 report**。
宿主机（部署进程）整个死掉时没有任何 report；而部署内的 inbox watcher 恰恰住在死掉的进程里，无法报告
自己的宿主死亡。另一条断法是 worker 的 LLM 请求被 provider 拒掉（最常见：余额用尽、限流），会话直接
结束：ticket 级重试的首次间隔只有 30 秒，等下一次需要人再问一句，长任务就卡在那里。

这一层补三个东西：

1. 部署内 patrol：四个平面 + stale assignment 检测，把「worker 掉了」写成 wca-box anomaly 并注入派单方；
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

## 只报一次

游标 `<dataRoot>/records/liveness.json`，键 `ticketId:assignmentId:liveness`。先写 wca-box、再写游标、
再注入派单方；同一 assignment 恢复后不重报，同一工单后续新 assignment 会重新报。anomaly 标题
`worker 掉了（<cause>）：<脱敏后的 ticket 标题> / <assignment 短 id>`，正文写出最后活动、派单方、平面与
原因、处置命令。
重试记录会向同一条 anomaly **追加**一行（`src/spv/liveness/box-update.js`，按 Rust `box.lock` 协议），
不新建条目，因此操作者一个工单只看到一条主线。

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
自动释放；连续 24h 挂起提醒一次；`retry --stop-all` 全部停止。没有可用凭据时判 `network`：无法判断就
不能扣住派单。

## 重试梯子（supervisor 侧）

`records/retries.json` 按 `ticketId:assignmentId` 保存：梯子固定 `1m/5m/15m`，之后每 15m 一次，**永不
放弃**（可用 `SPV_RETRY_LADDER`/`SPV_RETRY_TAIL` 覆盖）。每次尝试前先 preflight：credit/rate 只等
tail、不消耗梯级；network 消耗梯级。只有 `POST /orchestrator/api/tickets/:id/retry` 返回
`notRetryable`（记录服务端给出的具体条件）或操作者 `retry --stop <ticket>` 才停止；每 24h 在同一个
anomaly 里写一行「仍在重试中」。进程重启后按 `nextAt` 继续。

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

`src/spv/llm-retry-always.js`，插件名 `wheelchair-agent/llm-retry-always`，挂在 dsh 公开水位线
`agent/request-error`：先 `await next()`，其他 handler（如 `dsh-llm-retry`）已有决定就返回它；否则对
credit/rate/5xx/429/timeout/transport 返回 `{kind:'retry'}`，同一会话重发本次请求，assistant 消息不落盘。
梯子同样是 `1m/5m/15m` 后 15m 无限；`failure.providerRetryAfterMs` 不超过 15m 时优先用它。等待可被
`payload.signal` 取消（不泄漏 timer），超过 setTimeout 上限的等待分段重挂。尝试次数、最后原因、
首次重试时间、24h 摘要时间存 `<dataRoot>/records/llm-retries.json`；每次重试一行日志，连续 24h 一行
`still retrying`。开关：插件配置 `retryForever`（缺省读 `WHEELCHAIR_LLM_RETRY_FOREVER`）、
`wheelchair-agent retry --stop-all`（写 `<dataRoot>/records/llm-retry-always.stop`，运行中的会话在下一次
失败/等待结束时停止；`--resume-all` 删除标记）与 `WHEELCHAIR_LLM_RETRY_FOREVER=0`。不重试 401/上下文/
413/请求结构错误，只记一条 warning。`wheelchair-agent doctor` 有一条锚在
`INSTRUCTIONS/reliability.md` 的静态检查，确认 patrol/preflight/retry/watchdog/plugin 仍接在 inbox 轮询上。

## 文件与变量

- 代码：`src/spv/liveness/{planes,patrol,retry,held,gate,release,preflight,cause,tickets,box-update,service-watch,round}.js`、
  `src/cli/{preflight,retry}.js`、`src/spv/llm-retry-always.js`；inbox 接入在 `src/spv/inbox/watcher.js`。
- 记录：`records/{liveness,retries,held,service-watch,llm-retries}.json`。
- 环境变量：`SPV_LIVENESS_STALE_MS`、`SPV_LIVENESS_SESSION_IDLE_MS`、`SPV_RETRY_LADDER`、`SPV_RETRY_TAIL`、
  `SPV_SERVICE_WATCH{,_INTERVAL_MS,_DOWN_MS}`、`WHEELCHAIR_LLM_RETRY_FOREVER`。
- 已知边界：重试/held 账本是单宿主读改写（无锁）；patrol 只评估 open 工单，7 天未变的快照会被清掉；
  preflight 每次真实派单最多增加 8s。
