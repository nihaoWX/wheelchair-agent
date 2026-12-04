# subspv：派单、串行队列与 SPV 项目级两槽位

本文只记 subspv 的**存储/状态机契约**。spv 与 subspv 的分工见 `ARCHITECTURE/boundaries.md`，
一仓一部署见 `ARCHITECTURE/deployments.md`，SPV 项目绑定见 `ARCHITECTURE/spv-projects.md`。

## 定义

- **一个 subspv 项目只有一个 subspv 会话**：项目内部没有并发，任务串行处理，后到的排队。
- **并发上限 2 属于 SPV 项目，不属于 subspv 项目**：同一个 SPV 项目下同时最多 2 个 subspv
  任务处于可唤醒/执行状态；第 3 个及以后是 `waiting-slot`。
- subspv 只能由 spv 的 `spv_dispatch_subspv` 唤醒，不能自唤醒；完成一次派工发一次 `report`。

## 两套目录

| 位置 | 内容 | 归属 |
|---|---|---|
| `<deployment.stateDir>/subspv/{pending,done,outbox,outbox/read,inbox,questions}` | 该 subspv 项目的任务与消息文件 | 每个 subspv 项目一套 |
| `<spv stateDir>/subspv/state.json` | 该 SPV 项目的槽位账本：`{spvProject, running[], waiting[], tasks{}, updatedAt}` | **每个 SPV 项目一套**（生产会话取 CLI 的 state dir；显式挂载时也可由 queue root 推导） |

任务文件里带 `spvStateFile`，所以 subspv 项目回报时能找到 SPV 项目的账本；账本用临时文件 +
rename 原子替换，损坏时按空账本处理并告警一次，不抛出。`promoteWaitingTasks` 必须显式调用：
`report`/`done` 只释放槽位，不自动唤醒、不起 timer。

## 任务与状态

`src/shared/subspv/tasks.js`：

- `dispatchSubspvTask({root,spvProject,task,stateFile})`：在账本锁内读 `running.length`，
  `< 2` 标 `queued-to-subspv`，否则 `waiting-slot`；写任务文件、更新账本 `running`/`waiting`/`tasks`。
- `claimSubspvTask`：把 `pending/<id>.json` rename 进 `done/` 并原子 patch 成 `processing`。
- `markSubspvTaskDone`：读任务记录拿 `spvStateFile`，释放对应账本槽位；可选
  `promote=true` 调 `promoteWaitingTasks`。
- `promoteWaitingTasks(spvProjectId, now, {root})`：容量已满返回 `[]`；否则按 `createdAt`
  再按 id 只提升**最老的一个** `waiting-slot`，返回提升列表。

状态集合：`queued-to-subspv`（可唤醒）、`waiting-slot`（排队）、`processing`、`done`。

## 消息与状态查询

`src/shared/subspv/messages.js`：

- `subspvMessageSpv(root,{kind:'question'|'report',...})`：`question` 写 outbox +
  `questions/<id>.json`（默认 1h，`deadlineAt = askedAt + timeout`）；`report` 每个 `taskId`
  只允许一次（账本、`outbox/`、`outbox/read/` 三处查重），并释放槽位。
- `expireQuestions(root,now)`：把 `deadlineAt <= now` 的 question 标 `resolvedAt`，返回待通知列表。
- `subspvStatus(root)`：`{queued, busy, lastReportAt, openQuestions, inbox}`；**只有 `busy`**，
  不再有 `running` 或 “≤2”。`busy` 为真表示该 subspv 队列当前有可唤醒或正在处理的任务（`queued-to-subspv`、`processing`，含已派工未 claim）；`waiting-slot` 排队中不算 busy。

## 工具与钩子

- SPV 侧：`src/spv/tools.js` 的 `spv_dispatch_subspv`（解析注册表里的部署、准入、写任务、
  发 `spv.dispatchsubspv`）、`spv_subspv_message`（SPV→subspv 收件箱）。
- subspv 侧：`src/subspv/tools.js` 的 `subspv_message_spv`、`subspv_status`、`subspv_notify`
  （写用户收件箱；`mergedBySubspv` 时正文注明“由 subspv 合并”）。
- 钩子事件：`spv.dispatchsubspv`（SPV 派工后、subspv 收到前）、`subspv.dispatch`
  （subspv 派 worker 后、orchestrator 收到前，本批只定义事件与样例）。
- 注入器：`src/spv/injector.js` 的 `queuesOf()` 同时覆盖每个部署的 `subspv/outbox`，
  `question`/`report` 都注入，question 文本带 `deadlineAt`。

## 当前边界

第二批只交付**队列、消息、槽位状态机与工具定义**；还没有宿主进程/会话来 claim 任务、
执行并调用 `promoteWaitingTasks`。因此本批不唤醒 subspv、不起 timer，槽位提升由后续宿主或
测试显式调用。
