# 运行模型、成本与上游

本册收集运行形态、成本取舍、版本锁、派单入口、长任务与上游错误的定型结论。

本册由 `ARCHITECTURE/decisions.md` 按主题拆出（2026-11-29）；每条结论与证据保持原文，只修正失效路径。

## 压缩成本：接受一次性 worker

原规划是单会话 worker 持续长期推进，靠上下文压缩节省 token，但 superagent 是一次性 worker。
疑问：新开一次性 worker 会不会省一次压缩的成本？

一次性 worker 会把 `ARCHITECTURE.md`、`PROGRESS.md` 等再读一遍，所以两种方案不一定谁成本更低。
实测里一次性或单会话、不干预的话，一个任务上下文占用都能到 90% 以上，**两者都避免不了压缩**。
既然避免不了，就顺着 superagent 做一次性 worker。

**未解决**：压缩时机应是「上下文已用 20% 左右 + 小阶段目标完成」，这个判断需要模型介入，目前没有方案。

## 降噪靠架构，不靠规则

痛点是「spv 和 worker 间收发消息会淹没用户跟 spv 的交流」。根因不是消息太多，而是**消息承担了状态的职责**。
过滤来自两处：superagent 的 worker 权限（worker 不会有任何信息外发）和它自带的机会触发 orchestrator（第二层过滤）。

**因此不要在本项目里加任何"消息分级规则"**——那是在架构之上叠规则，反而更脆。

## dsh 版本锁 `0.2.1-rc.3`

superagent 的 `engines.dsh = ^0.2.1-alpha.2`，semver 对 `0.x` 预发布版的规则使 `0.2.2-rc.1` 不满足。
`dsh-tui@0.19.0` 的 peer 列表含 `0.2.1-rc.3`，两个 profile 共用同一个全局 dsh。
**`dsh-tui update` 会升回 `0.2.2-rc.1`**，届时须手动降回并带 `--allow-scripts`（否则 `node-pty` 不编译）。

## GOAT 套餐可驱动任意 harness

`BYOK` 是"key 进 Command Code"（不耗额度），`Provider API` 是"key 出去"（耗额度）。要的是后者，
官方原文 *"any client or agent can use them. No lock-in. Use it anywhere."*，已实测
`/provider/v1/{models,messages}` 均 200。**CLI 与 API 共用同一份额度**（5 小时 $20 / 每周 $50），
所以 `maxWorkers=2`。

## 派任务入口：CLI 可以，沙箱暂不做（2026-11-14 修订）

**旧结论**（已作废）：派任务入口必须是 agent 工具，不能是 CLI 脚本，因为 `spv_send.py` 可被任何有 bash 的
agent 调用，而它投递的任务默认以 `operator` 身份进入 superagent，worker 跑一下就能伪造成用户派活。

**修订理由（实测）**：这个洞**现在就已经开着**，加 CLI 不新增它。

- `scripts/spv_send.py` 的 `--actor` 默认 `None`，不传就不写 `actor` 字段；
- `src/superagent/spv.js` 在任务文件没写 `actor` 时回落到 `config.actor`，而 `DEFAULT_ACTOR = 'operator'`。

所以今天任何有 bash 的 worker 跑一句 `spv_send.py "..."` 就已经是 operator 身份。in-process 工具从来没
提供过隔离，它只是让**文档里的入口**看起来是 agent 工具。

**用户裁决**：worker 本来就没有沙箱，想破怎么都能破（一般来说不会，worker 只专注下派的任务）。
**沙箱暂时不做**，`wheelchair-agent` 形态干净更重要。

**仍然成立的部分**：`actor` 由代码写死为 `operator`、不接受参数。CLI 的 `dispatch` 子命令与
`dispatch_worker` 工具 import 同一个 `src/spv/dispatch.js`，`ACTOR` 常量只有一处定义。

## 长任务不留在 worker 会话里

worker 回合结束后其 shell job 最多再跑 30 分钟即被杀（`src/executor/dsh.ts` 的 `BACKGROUND_LIMIT_MS`），
所以长时间分析不能留在 worker 会话里。交给 systemd user manager 持有（`jobctl`），
下一阶段的触发器是**作业自己的结束事件**（`ExecStopPost` 写队列），不依赖 worker 自觉、全局 goal 状态
或定时轮询。`/spv-cron` 每小时机械检查一次，漏挂的作业顶多一小时内被发现。

## SPV 遇上游 API error 停下：`wontfix`（账本 `R3-F1`）

不是"没接上重试"，也不是"code 不在白名单"。实测 SPV 会话里真实报错的 code 是 `TRANSPORT`——它**在**
provider 白名单里（`EMPTY_RESPONSE / RATE_LIMIT / THROTTLED / SERVER / TIMEOUT / TRANSPORT`，
`maxRetries: 1000`）。真正先动手的是 provider 自己注册的 `agent/request-error` 监听器：它用一份**独立的
transport 预算**（`transportMaxRetries`，默认 5、上限 50）吸收前 5 次失败（实测 6 次尝试、间隔约 770ms），
第 6 次抛出一个**普通 `Error`**；普通 Error 不是 `HarnessError`，`dsh-llm` 只能把它的 code 记成 `UNKNOWN`，
于是轮次以 `turn/end reason=error` 结束。59 份会话日志里**没有任何 `llm/retry` 事件**，说明
`dsh-llm-retry` 从未被轮到——provider 的监听器抢在它前面。

这是上游的**刻意设计**（issue #39：把 transport 宽限压到约 15.5s，避免整轮卡死几分钟），本仓库没有任何
代码参与，故按外部/上游限制处理、不改代码。

**绕行**：① 在启动 DSH 的 shell 里导出 `HTTPS_PROXY`/`HTTP_PROXY`（DSH 只读环境变量，不读 Windows
系统代理/PAC）——报错文案本身就这么说；② 调高 `llm-commandcode` 的 `transportMaxRetries`（0–50），
代价是网络真断时轮次会卡更久。

**注意**：旧结论里"把 `retryPolicy` 调成 `always`"对这条失败**无效**，因为 provider 的监听器在策略被查询
之前就抛了。worker 侧不受影响是因为 superagent 自带独立重试（`TRANSIENT_TRIES = 3`、15s 退避、
认 408/429/5xx 与 ECONNRESET 等）。

## 交付目标随项目走：不与环境变量对抗

worker 环境里的 `DSH_SUPERAGENT_GITHUB_REPOSITORY` 永远是面板那一个单值，而任务自带 `project`，
两者可以指向不同项目且无任何标记。**曾因此把一个 `tools/pitfalls-manager` 的 PR 开到了
`nihaoWX/bioagentforge`。**

三条配置绕行路已实测堵死（关 github Source 会停在 `setupPending`；`spv` 声明同名变量只是并排渲染两行；
编排器 API 锁死在配置仓库）。**已定方向：不与环境变量对抗，改为给 worker 一份它读得到的 `AGENTS.md`，
说明这个项目该不该推送。** 实现是 `commands/prepare.sh` + `install.sh`；六条约束记在 `ARCHITECTURE/preset.md`。

## 记忆系统按路径挂，不按 profile 名挂（`#95`）

自托管 Hindsight（docker，`127.0.0.1:8888`/`9999`）挂载现状：只有 `wca` 与 `wca-spv-tui` 两个 profile 装了插件，`optInPaths` 覆盖四个部署的 `<stateDir>/work` 与 spv 根。因此 **spv 读写**；**worker 只有 hook 层生效**（turn-end 自动 retain + 注入，会话工具被 `WORK_TOOLS` 白名单挡掉）；orchestrator 与面板的 cwd 落在 opt-in 之外；**subspv 未挂**（`wca-subspv` 还没装插件，缺口，目标是读写）；**任何 subagent 全禁**（`origin === "subagent"` → `workspaceForAgent` 返回 undefined，读写都没有，操作者已裁定维持现状）。

**判据是路径，不是 profile**：插件在 `~/.hindsight/coding-agent.json` 里配 `optInOnly: true` +
`optInPaths` = 四个部署的 `<stateDir>/work` + spv 根（`/home/nihao/bioagentforge`）。orchestrator 会话的
workspace 是部署的 `stateDir` **本身**（`dsh-superagent/src/app/runtime.ts:218`），worker 会话的 workspace 是
`ticket.execution.directory`（`src/executor/dsh.ts:354`/`:482`）——只 opt-in `work/` 前缀，orchestrator 与面板
就天然落在外面，不需要给它们单独裁 profile。插件侧 `isOptedIn()` 是前缀匹配且 **fail closed**
（`hindsight-integrations/coding-agents/src/core/bank.ts:265`）。

**为什么不靠 profile 区分**：`wca` 同时承载 orchestrator、worker 与面板（三者共享一份 profile、不同实例/overlay），
按 profile 名挂记忆必然把面板和 orchestrator 一起带上。装插件时仍写进 profile 的 `dsh.profile.bundles`
（dsh 的正规装法），但"谁能用"由 `optInPaths` 决定。

**安全闸**：生成 `coding-agent.json` 的脚本会拒绝任何覆盖 `stateDir` 本身或 `~/.wheelchair-agent/panel` 的
`optInPaths`——宁可写盘失败，也不要把记忆发给 orchestrator 或面板。

**bank 划分**：`mapPathToBank` 按部署 work 前缀最长匹配 → `wca::<部署 slug>`，加 `wca::spv`。不靠插件的
`{gitProject}` 模板，因为我们的 prepare 是 `git clone`（独立仓库），而 `{gitProject}` 只对 linked worktree 共享。

**代价与已知缺口**：LLM 走 commandcode `deepseek/deepseek-v4.1-flash`（`retain`/`reflect` 都调 LLM，
retain 异步），`recall` 不调 LLM；`profiles sync` 会把 bundles 行按模板重写掉，见 Known Issues 里的
`profiles-extras` 单。

## subspv 是我们自建的一层，superagent 的 orchestrator 保持原样（`#99`）

**问题**：`spv → orchestrator → worker` 这条链上，orchestrator 的系统提示词只做一次判断（trigger → assess →
ticket → launch），所以"规划与思考"全压在 spv 身上——spv 的上下文被项目细节淹没，用户会感觉话题断续。

**决定**：不动 superagent 的 orchestrator（`INSTRUCTIONS.md`「dsh-superagent能不改就不改」），另加一层
**subspv**：一项目一个会话、与 spv 权限基本一致（读写 + 完全权限）、只差我们自建的 subspv 工具（message_spv / runtime_status / dispatch_worker / wca_box_list / wca_box_add / wca_box_resolve）；它只能被
`dispatch_subspv` 唤醒，工作完不得自唤醒；消息两级 `question`（1 小时 timeout，超时自行决策并写
`wca_box_add` 留痕）与 `report`（一次 dispatch 对应一次）；worker 交付的 PR 由 subspv 自己审查合并，合并结果
照常进用户收件箱并注明"由 subspv 合并"。

- **并发**：一个 subspv 项目只有一个 subspv，所以项目内部串行；上限 **2** 属于**spv 项目**（同时最多两个
  subspv 在跑，其余排队）——早期草稿把它写成 subspv 项目级，已由操作者纠正。
- **记忆**（目标）：spv 与 subspv 读写，worker 与 orchestrator 只读；subagent 不挂（维持现状）。现状与目标不一致的三处见上一节：subspv 未挂、worker 只有 hook、subagent 全禁。
- **工作区**：subspv 就地读源仓（不 clone、不 worktree），所以 prepare 那套对它不适用；它要保证的是别把源仓
  搞脏（只读 + 跑测试 + 合并时用分支）。
- **信息流**：抄 superagent 的队列与工单机制（`<stateDir>/subspv/{pending,done,outbox,inbox,questions}`），
  但**不抄 orchestrator 那一跳**——spv → subspv 是直达，否则等于又多一个中转。

## 自动合并会在评审之前把 PR 合进 main（`#101`）

批次 2（`#100`）的 CI 是绿的，`merge.autoMerge` 在五道闸门后先合了它，而 `promoteWaitingTasks()` 里有一处
`taskFileOf(queueRoot, …)` 的 `queueRoot` **全文没有声明**——只在"账本记录缺 `file`"这条分支上才会抛
`ReferenceError`，所以测试与 CI 都看不见，带病进 main 后才由 `#101` 修掉。

- **绿只覆盖被走到的代码**：自动合并不是评审的替代品，跨函数边界的路径推导（"这个值从哪来"）与崩溃分支
  要单独写测试，否则 CI 全绿也可能一运行就断。
- **让测试能盯住崩溃分支**：修的时候要求"把修复回退 → 测试必须红"，mutation 是这类缺陷唯一可靠的证据。
- **我不会为此关掉自动合并**：它是操作者要的模型（合完进收件箱审查）；代价是我必须在**合并后**也读一遍
  新增的分支，而不是只看 CI。

## subspv 的宿主用 `dsh-web-app` 而不是 `dsh-headless`（`#102`）

批次的初稿写"headless 面"，实现时发现 `ctx.sessionController`（`@deepseek-ai/dsh-api-session-controller`）
只由 **`dsh-web-app`** 挂载（`dsh-web-app/cordis.patch.yml:121-122`）：`dsh-headless` 是一次性 runner，没有
会话控制器，建不了、也喂不了长会话。所以 `wca-subspv` 的 surface 是 `dsh-base` + `dsh-web-app`，只是**不带**
`wheelchair-webui`／`wheelchair-spv`／`dsh-superagent` —— 一个 subspv 宿主要是被浏览器打开，看到的是空 harness。

- 代价：每个 subspv 宿主会占一个回环端口（3100–3199，按 slug 取首个空闲），即使没人访问。
- 换来的：会话可以跨宿主重启复用（`controller.list` 认领 + `create` 只调一次），并且 `prompt`/`follow`
  都是正式 API，不用碰 dsh 内部实现。
