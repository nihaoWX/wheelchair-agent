# subspv：我们自建的那一层

`INSTRUCTIONS.md` 把 agent 分成四种：**spv**（顶层，跨项目管理）、**subspv**（一项目一个）、
**orchestrator**（superagent 原生，薄）与 **worker**（每单一 clone）。这份文档只记 subspv 这一层怎么落地。

## 1. 它是什么、为什么存在

superagent 的 orchestrator 只做一次判断（trigger → assess → ticket → launch），规划与思考全压在 spv 身上，
所以 spv 的上下文会被项目细节淹没。subspv 就是为了把这层思考接过来：**一项目一个会话**、与 spv 权限基本一致
（完全权限），**只差**我们自己注册的一套工具（`message_spv` / `runtime_status` / `dispatch_worker` / `message_worker` / `wca_box_*`）；它只能被 `dispatch_subspv` 唤醒，工作完不得唤醒
自己；worker 交付的 PR 由它自己审查合并，合并结果照常进用户收件箱并注明"由 subspv 合并"。

不改 superagent 的 orchestrator 是硬约束（`INSTRUCTIONS.md`「dsh-superagent能不改就不改」），所以这一层
完全是我们自己的代码：profile + 宿主进程 + 插件 + 队列协议。

## 2. 进程与 profile

| 项 | 值 |
| --- | --- |
| profile | `wca-subspv`（第四份自建 profile，模板 `preset/profiles/wca-subspv.{package.json,patch.yml}`） |
| surface | `dsh-base` + **`dsh-web-app`** —— `ctx.sessionController`（`@deepseek-ai/dsh-api-session-controller`）只由 `dsh-web-app` 挂载（`dsh-web-app/cordis.patch.yml:121-122`），`dsh-headless` 是一次性 runner、起不了长会话 |
| 不含 | `dsh-superagent`（不要 orchestrator）、`wheelchair-webui`（不要面板）、`wheelchair-spv`（那是接单方，见 §6） |
| 模型 | `agent-default-model` = commandcode / `deepseek/deepseek-v4.1-flash` / high；`llm-commandcode` 不钉账号，默认槽优先、`accounts` 槽兜底 |
| 权限 | `danger-full-access` |
| 进程 | tmux 会话 `wca-subspv-<slug>`；overlay `<data root>/deployments/subspv-<slug>.yml`；端口在 **3100–3199** 里按 slug 的 sha256 取首个空闲 |
| 启动 | `wheelchair-agent subspv start|stop|status [--project <p>]`（`src/cli/subspv.js` + `src/spv/subspv-host.js`） |

`subspv` **不是部署**：不进 `deployments.json`，`service start/stop --all` 不碰它，它在 spv 侧按需起（批次 3b）。

## 3. 账本与会话（一个文件，两个写者）

- 位置：**`<SPV stateDir>/subspv/state.json`**（即 `<DSH_HOME>/state/superagent/subspv/state.json`），
  与批次 2 的 `dispatch_subspv` / `message_subspv` 写的是**同一个文件**——不是每 slug 一份。
- 字段分工：批次 2 写 `running` / `waiting` / `tasks`（两个槽位的账本）；宿主只加 `session: {id, createdAt}`。
  两边都用 `withStateLock` + 临时文件 rename，宿主是**读改写原始文本**，所以不会抹掉对方的字段。
  `session` 是 `state.js` 的一等字段：`emptyState`/`normalizeState` 保留 `{id, createdAt?}`（空/非法 id、
  非字符串 `createdAt` 丢弃），所以 `dispatch_subspv` / 关单 / 提升 / release 经 `readState`→`writeState`
  都不会把它弄丢。
- 会话：宿主起手 `controller.list({})`，**只认领 `<stateFile>` 里记的 id**——要求它还在 `list()` 里且
  `cwd` 等于项目检出；否则 `controller.create({ cwd: <项目路径> })`。不按 `cwd` 猜"最新会话"：部署进程
  （`dsh --profile wca`）的会话与 subspv 宿主同 `cwd`、同 session 目录，猜中它就撞上它的写租约
  （`SessionAlreadyOwnedError` / `session/writer-held`），真机首单即因此 0.3s 失败。认领/新建的会话若被
  别的进程持有写句柄，`bind()`/`prompt()` 丢掉它、`create` 一次新会话并 `persist` 新 id（仍失败才抛错）。
  重启宿主复用同一会话（PR #102 的真实验收里验过：第二次 prompt 没有新建会话）。

## 4. 插件 `subspv-watch`（`src/spv/subspv-watch.js`）

`inject: ['sessionController']`，职责只有三件：认领/创建会话、把一段文本作为 user prompt 交出去
（`{requestId, sessionId, mode:'queue', content:[{type:'text',text}]}`）、以及给批次 3b 用的 `ask(text,{timeoutMs})`。
注意 controller 的 `prompt(request)` **不接受 source**，dsh 内部固定记为 `{kind:'user', rpcId}`，所以 subspv
自己的 prompt 仍是一条 user 消息；`source.kind: 'wca'` 只用于 subspv 结果从 `<stateDir>/subspv/outbox/`
被注入 SPV 会话时（`channel: 'subspv-report' | 'subspv-question' | 'subspv-result'`），`subspv-task` 暂无实现
（`follow({address:{kind:'session',sessionId}, assistantStream:true})` 收集本次 turn 的 `assistant/message`）。
**消息格式（`question`/`report`）不在这里**——那是批次 2 的纯函数，宿主只负责把文本送进去。
`project` 与 `stateDir` 从进程环境读（`WHEELCHAIR_SUBSPV_PROJECT` / `WHEELCHAIR_SUBSPV_STATE_DIR`），
所以一份 `wca-subspv` profile 服务所有 subspv 项目，overlay 里的 `!!js` 表达式不会把项目钉死。

### 4b. 插件 `subspv-consumer`（`src/spv/subspv-consumer.js`，批次 3b）

宿主的"自己醒来"那半：每 `WHEELCHAIR_SUBSPV_POLL_MS`（默认 2 s）扫 `<stateDir>/subspv/pending/`，
只接 `project` 等于本宿主项目的任务，然后

```
claim（queue-op 把文件 rename 进 done/）→ ask(renderTaskPrompt(task)) → 关闭任务 → promoteWaitingTasks()
                                          └→ 没拿到 report 就往 outbox 写一条 synthetic report
```

- **喂一次就够**：claim 是 rename，正常路径不再回 `pending/`。唯一会重复的是"claim 后宿主崩了"——
  那时文件停在 `done/` 里的 `processing`，只有超过该任务自己的 `timeoutMs` 且没打过 `refedAt` 才重喂一次。
  `subspv stop` 释放槽位时会把已经进 `done/` 的文件一并收尾成 `done`（`releasedAt`/`releasedBy`），所以被
  操作者停掉的任务不会再被当成崩溃重喂——前者是"不要再跑了"，后者才是"没跑完"。
- **心跳**：consumer 用自己的定时器（`min(2×poll, 5s)`，独立于 `pollOnce`，因为后者会等整个任务）写
  `<stateDir>/subspv/heartbeat.json`。`subspv status` 只有在"pid 活着且 `/proc` 的 start time 对得上、HTTP
  应答、心跳新鲜"三条同时成立时才说 `running`；否则 `stale`（crippled）并给 `subspv stop` 再 `start` 的修法
  ——进程活着但插件没挂上时，第二份 host 也占不到端口。
- **失败不静默也不停链**：`ask` 抛错 → 仍然关闭任务（`state: done`）→ 把 `error`/`failedAt` 合并进
  `done/<id>.json`（不覆盖原记录）→ 写"执行失败"通知 → 照样提升下一个。通知走 SPV 会话真正监听的通道：
  `deliverNotice({dispatcher:'spv', id: noticeId('subspv-failure', taskId), thread: task.thread,
  spvQueueDir}).outbox/<id>.json`（`kind: 'reply'`，由注入器交进 SPV 会话）；`spvQueueDir` 从
  `config.spvQueueDir` / `<stateDir>/spv` / `queueDirs({env})` 推导，解析不到时退回用户收件箱并 warn。
- **不假报成功**：一轮结束若 `outbox/` 里没有同 `taskId` 的 `report`，往 outbox 写一条
  `synthetic:true` 的 `report`（正文说"没回话"，且不写 `reportAt`）；之后真 report 到了仍会被接受，
  注入器也优先真 report。兜底消息写失败时同样写一条 SPV 队列 outbox 的 reply 通知
  （`noticeId('subspv-fallback-failure', taskId)`），不再静默结束，也不再写用户收件箱。
  这条兜底是"这一轮没回话"的唯一证据，所以注入器的挂载基线不跳过它（普通旧消息仍然跳过）：宿主恰好
  在"先压一轮等真 report"那个 tick 里重启时，旧实现会把它当成积压消息永久丢掉；现在它最多晚一个 tick
  注入，代价是重启后可能多一条占位。
- **`question` 到期**：`deadlineAt` 过了、没解决、没催过，用 `prompt()` 催一次并打 `nudgedAt`。
- 派活前由 `subspv-ensure.js` 保证宿主在跑（形状照 `#59`/`#60`）：起不来就**不写任务文件**。
- **`inbox/` 有消费者了**（`#116`）：每轮最后 `deliverSpvInbox()` 读 `<stateDir>/subspv/inbox/`，跳过空 `body` 与
  已盖 `deliveredAt` 的，`prompt(body)` 成功后用 `queue-op update-task` 写 `deliveredAt`；失败只警告、下轮重试。
  `message_subspv` 的"下次醒来投递"由此兑现；结束、空回复、挂起与等待审查（ready）通知都从同一个
  `<stateDir>/subspv/inbox/` 进（见 `ARCHITECTURE/wca-box.md` 与 `src/spv/inbox/ready.js`）。
- 这套工具靠 `subspv-tools.js` 挂进 `wca-subspv` 的工具表——否则模型会在文件系统里找它们。
- 反方向也钉住了：`wca-subspv` 覆盖 `standard` preset，把 `tool-goal`/`tool-schedule`/`tool-ask-user`/
  `plan-mode` 设成 `disabled`（`INSTRUCTIONS/4_agent.md`「去掉的工具」），`doctor` 的
  `subspv.native-tools-off` 检查它；做法与取舍见 `ARCHITECTURE/profiles.md` §7。
- `runtime_status` 默认一行一个组件（host/queue/questions/inbox，ready/paused/down + 原因），`json` 才给整份结构；不打印完整健康树。

## 5. 并发与记忆

- 并发上限 **2 属于 spv 项目**（"单个 subspv 项目只有一个 subspv，没有并发这个概念"）；超出标 `waiting-slot`，
  `promoteWaitingTasks()` 一次提升一个、按 `createdAt` 最早先来。
- 记忆：目标 **spv 与 subspv 读写，worker 与 orchestrator 只读**；现状 `wca-subspv` profile **还没装 hindsight 插件**（`preset/profiles/wca-subspv.package.json` 无该 bundle），所以 subspv 目前完全没有记忆——缺口，操作者已知并同意先维持现状（`INSTRUCTIONS/4_agent.md:114`）。
- 工作区：subspv **就地读源仓**，不 clone、不 worktree；它要保证的是别把源仓搞脏（只读 + 跑测试 + 合并走分支）。

## 6. 和 "spv Source" 的区别（别混淆）

`wheelchair-spv`（`src/superagent/spv.js`）是**接单方**：它读 `<queueDir>/{pending,done,outbox}` 并调用
superagent 的 orchestrator 建工单；subspv 宿主**不是**它——subspv 发出去的是活（给 worker），收回来的是
`question`/`report`，走的是我们自己的 `<stateDir>/subspv/` 那套队列。`runtime_status` 另外只读同层的
`<stateDir>/orchestrator.sqlite` 来显示这个部署的工单状态（见 `ARCHITECTURE/spv-source.md` §9）。

## 7. 已知缺口

- **批次 3c 未做**：subspv 还不能自己审查合并 PR（要先有"它自己的合并路径"）。
- 会话长期只增不换（`INSTRUCTIONS.md` 说"定期更换方式待定"）。
- subspv 自己合并 PR 走的是 `merge.autoMerge` 那条内建效果吗？**不是，而且自动合并已整体下线**：
  `builtin:autoMerge`、`merge.autoMerge` 与 `src/spv/auto-merge-effect.js` 都已删除；subspv 在批次 3b/3c 里
  自己审查、手动合并 PR。
