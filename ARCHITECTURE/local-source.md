# 本地派活层（local source）

我们**不实现**授权、开票、执行、结局——那是 superagent 的域。我们只做**本地 source**：把人 / 监督者 /
项目负责人的"派活"翻译成一条 trigger 交给对方的 Source，再把对方的状态翻译回"现状 + 引用"，还给等的人。

这条边界由操作者 2026-12-13 定案（讨论见 `PROGRESS.md` 的 Current State）：

> 我们只需要补上游我们自己搞的 spv/subspv 的东西，剩下的不和 superagent 的数据库混在一起记录。

## 五块

| 块 | 一句话 | 输入 | 输出 |
|---|---|---|---|
| 来源层 | 判断"这个身份能不能发这种活" | 发起者身份、目标项目 | 准入 / 拒绝（附可执行的下一步） |
| 派活层 | 生成 trigger、落盘、登记 | 任务内容、话题线、约束 | trigger 编号 + 登记行 |
| 回流层 | 把对方状态翻译成"现状更新"，并找到该通知谁 | 对方的票/执行/成果 | 现状 + 引用 + 通知 |
| 追溯层 | 按项目 / 人 / 话题线 / 上级 查这一套活 | 登记表 | 视图 |
| 交代层 | 定期扫"该有结果却没有"的 | 登记表 + 时钟 | 异常箱条目 |

## 两样数据

**登记表**（一跳一行，每个部署一份，和对方的库物理隔离）：

| 字段 | 含义 |
|---|---|
| trigger 编号 | 我们发的；与对方票号对应 |
| 谁发的、以什么身份 | 人 / 监督者 / 项目负责人 |
| 发去哪 | 项目、部署 |
| 话题线 + 上级 trigger | 追溯；父链只在这里 |
| 等谁 | 结果该还给谁 |
| 现状 | 已送出 / 已接单 / 有结果 / 超时无动静 / 送不出去 / 被人停掉 |
| 引用 | 对方票号、执行号、成果编号、终态 |

**异常箱**（`ARCHITECTURE/wca-box.md`）：需要人知道的事，收敛在这一处。

**事件流水暂不做**：它是审计用的，等主线跑顺再补；现在做会重复对方已经在做的事。

## 四条边界

1. **不读对方的库**，只经两条适配器（出：写对方队列；入：读对方的票）。
2. **不复制对方的票**，只存编号与终态；对方的字段变了，改适配器。
3. **一个部署一个写者**：常驻服务写登记表，会话 / 面板 / 命令行只读。
4. **一层只记自己那一跳**，跨层靠"上级 trigger"拼链——嵌套是查询时拼出来的，不是写时纳进一张大表。

## 不变量

| 不变量 | 违反了会怎样 |
|---|---|
| 每条 trigger 必有现状，且只能沿既定迁移走 | 出现"薛定谔的活"，人以为在跑 |
| 同一 trigger 只登记一次（幂等键） | 重放导致重复派活 |
| 送不出去必须留痕 | 派了等于没派，且没人知道 |
| 上级 trigger 只能指向已存在的 trigger 或为空 | 追溯链断裂、孤儿行 |
| 现状"有结果"之后不得被自动改回 | 已结案的活被旧轮询复活 |

## 为什么不自建 source（2026-12-13 决定，勿重新推导）

官方扩展点是"写一个 Source"（`dsh-superagent/docs/008-cookbook.md`，11 步）。**我们不走**：

- Source 只解决两件事——**进来**（派单变 Trigger）和 **回话**（Channel），**不解决"票运行到哪了/结局是什么"**；
  后者仍要读管理 API。所以自建 Source 换不来我们最缺的那块。
- 代价是实打实的：TypeScript 代码长在 `dsh-superagent/src/sources/` 里、每个部署一份、升级要跟（已有 8 个补丁）。
- 结论：入口继续借官方现成的两个 Source（`pending/` 的人消息队列与 `ticket-command/`），回传走我们自己的注入层，
  状态读管理 API。

**重开条件**（满足任一再议）：① 管理 API 出现破坏性变更或开始频繁变；② 结果送达延迟成为真问题，
需要它主动推而不是我们轮询；③ 文件形状开始限制表达（追加要求、父链语义）。

## 与对方的接触面

- **出**：把 trigger 写成对方 Source 能吃的形状（现在就是排队目录）。对方内部怎么变与我们无关。
- **入**：读对方的票（管理视图），只取编号、终态、成果引用。

`ARCHITECTURE/spv-source.md` 讲这条接入的机械细节（队列位置、字段形状）；本篇只定模型，两者冲突时以本篇的边界为准。

## 分步替换（每步可回滚）

1. **骨架只写**：建登记表 + 两条适配器，不参与任何决策。
2. **派活双写**：现有路径照旧，额外写一份登记行。
3. **回流接管**：读的一方改用登记表回答"到哪了 / 结果如何"。读侧收尾的 ④（面板读侧）已落地：`crates/wca-panel/src/dispatch.rs` 只读 `<数据根>/dispatch.db` 并在 `/dispatches` 按 project / thread 展示现状与引用（见 `ARCHITECTURE/dispatch.md` 的读侧一节与 `ARCHITECTURE/webui/index.md` 的派单页形态）；⑤ `liveness` 读 `dispatch.db` 已接上（`ARCHITECTURE/liveness.md` 的账本优先一节）。
4. **巡检接管**：超时与"没交代"改由交代层产生。
5. **断旧路径**：旧目录 JSON 只当"给对方送信"，被架空的模块删除。

每一步都跑全量测试；第 5 步之前，任何一块都能单独回退。

## 留给实现的自由度

这些由实现时按情况定，不必回到操作者：

- 状态的具体名字与个数（"已接单"是否单独存在）；
- 超时阈值（按活的性质分档）；
- 登记表用文件还是 SQLite；
- 从看护到兜底通知的间隔。

## 运行时数据通道：对方多写一行 jsonl，我们按游标读

操作者已定（`INSTRUCTIONS/architecture.md` "数据回传给 wca"）：对方 TS 端**只输出中间信息**，不加超出这一点
的改动。实现时按这四条，不必再议：

- **一行一个事实、只增不改**：`{"v":1,"at":…,"kind":…,"ticketId":…,"state":…}`；我们忽略不认识的字段。
- **写的方式抗崩**：`O_APPEND`、一次写一行；尾行不完整就丢弃，不猜。
- **游标记 `(inode, offset)`**：轮转/截断后从头读并去重。
- **路径由 `$WCA_EVENT_LOG` 注入**：不设就不写。

**jsonl 只用于感知，不做真相**：终态仍以管理 API 为准（jsonl 丢一行，用 API 对账补；API 不可读，
jsonl 告诉我们该去哪读）。这条与"不自建 source"是同一个理由的两面。

蓝图落点同样已定：代码放 Rust 库（`wca-core`），对外经独立二进制 `wca-tools` 的子命令暴露（2026-12-14
操作者的说法：先独立成 `wca-tools`，后续再谈与现有 napi 面合并）；JS 工具只做注册与一次 spawn。

## 注入消息的 source：`wca`（操作者 2026-12-15 定）

结果/提醒进入 dsh 会话时，`source` 的 `kind` 全局只用 **`wca`** 一种；`source.form` 用 `notice`（见
`src/spv/injector.js#wcaMessage` 与 `crates/wca-core/src/inject.rs` 的 `Delivery`）：

```json
{
  "id": "spv-result-<message id>",
  "role": "user",
  "content": [{"type": "text", "text": "…"}],
  "source": {
    "kind": "wca",
    "form": "notice",
    "channel": "worker-result",
    "summary": "≤120 个 UTF-16 code unit",
    "thread": "main",
    "ticketId": "…",
    "project": "tools/…"
  }
}
```

**channel 的取值**（谁写的、从哪条线来的；不是 dsh 的 `MessageSource.kind`）：

| channel | 谁注入 | 说明 |
|---|---|---|
| `worker-result` | SPV 会话的结果注入器（`src/spv/injector.js`） | worker 的 `reply` / `notice` / `review` / `question` / `report` 从 spv 队列进入会话 |
| `subspv-report` | 同一个注入器，但队列是 subspv 流（`stream: 'subspv'` 或 root basename 为 `subspv`） | subspv 的 report |
| `subspv-question` | 同上 | subspv 的 question（含 `deadlineAt`） |
| `subspv-result` | 同上 | subspv 的 reply/notice/review |
| `cron-brief` | `src/spv/cron-plugin.js` | `/spv-cron` 到点的提醒 |
| `subspv-task` | 预留/未实现 | subspv 会话的 prompt 走 `SessionController.prompt(request)`，它**不接受 source**，内部固定盖 `{kind:'user', rpcId}`；没有可用的 RPC 字段可传，所以暂不伪造 |

**dsh 侧的限制，如实记录**：

- `MessageSource` 的 TS 类型是闭合的 user 联合，但运行时会把未知 `source.kind` 原样存进消息并用它决定渲染；
  `wca` 会显示为一条 injected（非操作者）行，标题/标签取自 kind。
- `form: 'notice'` 要求 `summary`（上限 120 个 UTF-16 code unit，超出由 `wcaMessage` 截断并加 `…`）；`form`
  的已知值包含 `notice`。
- 会话标题只从 `role: 'user'` 且没有注入 source 的消息推导；`wca` 注入不会改会话标题。
- `subspv-watch` 的 `prompt()` 仍是 controller RPC 的 user prompt，不带 wca source；`subspv-task` 在
  `promptRequest` 的注释与本节里都明确写成未实现，不塞假字段。
- 注入动作只能走 JS 的 `agent.followup` / `steer` / `inject` / `send` 与 `ctx.effect`；Rust 只产出
  `{deliveries, warnings}` 这样的数据，不碰 dsh 对象。
