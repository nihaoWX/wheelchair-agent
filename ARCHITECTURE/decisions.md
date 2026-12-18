# 已定型的约束（勿重复推导）

本文件收集**讨论已经结束**的结论，按主题分册存放。每册都附了证据或实测结果，下一个 agent 不要重新推导一遍。
新增结论时写进对应分册，并在这里补一行索引；`ARCHITECTURE.md` 只留一行指向本文件。

| 分册 | 收起什么 |
|---|---|
| [operating-model](decisions/operating-model.md) | 压缩成本、版本锁、派单入口、长任务、上游错误、交付目标 |
| [profiles](decisions/profiles.md) | 四份 dsh profile、SPV preset、面板 profile 命名与迁移 |
| [webui](decisions/webui.md) | 面板宿主、页面结构、样式、宽度、`--all` 中的位置、前端生成物 |
| [hooks](decisions/hooks.md) | hook 三条边界、`ticket.delivered` 的两个内建效果 |
| [orchestration](decisions/orchestration.md) | 派单评估层、主 Session 压缩、服务 cgroup、Rust 核心、重启恢复 |
| [deployments](decisions/deployments.md) | 部署接单前置、项目路径归属、三层 agent 术语 |

## 索引

- [压缩成本：接受一次性 worker](decisions/operating-model.md) — 两种会话都避免不了压缩，顺 superagent 用一次性 worker；时机仍未解决。
- [降噪靠架构，不靠规则](decisions/operating-model.md) — 消息承担状态才吵；过滤靠 worker 权限与 orchestrator，不再加分级规则。
- [dsh 升级到 `0.2.2-rc.5`](decisions/operating-model.md) — engines 按 includePrerelease 判、优先于 peers；dsh-tui 须 0.20.2。
- [GOAT 套餐可驱动任意 harness](decisions/operating-model.md) — Provider API 与 CLI 共用额度，`maxWorkers=2` 为成本结论。
- [派任务入口：CLI 可以，沙箱暂不做](decisions/operating-model.md) — CLI 不新增伪造 actor 的洞；`actor` 写死 `operator`，入口共用 `dispatch.js`。
- [长任务不留在 worker 会话里](decisions/operating-model.md) — worker 回合结束后 shell job 最多 30 分钟，长任务交 systemd/`jobctl`。
- [SPV 遇上游 API error 停下：`wontfix`](decisions/operating-model.md) — provider 的 transport 预算先抛普通 Error；绕行是 proxy 或调高 `transportMaxRetries`。
- [交付目标随项目走：不与环境变量对抗](decisions/operating-model.md) — 环境变量永远指面板仓库，改在 worker 的 `AGENTS.md` 说明该不该推送。
- [SPV preset：普通会话 + 自定义工具](decisions/profiles.md) — 挂全套标准工具，persona 已删，派单契约在 `dispatch_worker` 描述里。
- [面板 profile 镜像来源（`#63`）](decisions/profiles.md) — 已被 `#74` 取代；保留排除规则与镜像理由。
- [面板的 dsh profile 叫 `wheelchair-agent`](decisions/profiles.md) — 只改 id，overlay/端口/tmux/stateDir 不变；迁移在 `install.sh`，`--check` 只读。
- [两个 profile 对应两种交互形状](decisions/profiles.md) — 终端 `wca-spv-tui` 或纯浏览器 `wca`；后者因 preset 自包含整表暂缓。
- [`wca-spv-web` 用自建 profile](decisions/profiles.md) — 复用 preset 会变成两份 registry 互追；改为第三份 profile + 进程级工具行 + parity。
- [subspv 去掉四组原生工具](decisions/profiles.md) — 复刻 `standard` 整表并 disable 四组；doctor 钉住。
- [UI 主页：独立包 + 区块数组 + 自包含 core](decisions/webui.md) — 面板叫 `wheelchair-agent`，`SECTIONS` 驱动，item 走跨进程锁。
- [UI 主页改为原生 React 页面](decisions/webui.md) — 不用 iframe/primitive 包，自带 Markdown 渲染器与 host token 样式；审查只有 approve/issue。
- [面板样式：fluid 默认，minimal 是逃生口](decisions/webui.md) — 同版面换材质；层级不靠 blur，靠 tonal wash + 发丝边 + 双层阴影。
- [面板宽度与 fluid 材质](decisions/webui.md) — 两页共用 `--wca-content-max:1200px`，收件箱去掉 104px 日期栏。
- [面板不是部署，但在 `--all` 那一圈里](decisions/webui.md) — 不进注册表；`stop/start --all` 带它，旧宿主只提醒不 kill。
- [面板前端改成生成物](decisions/webui.md) — `webui/src` 拆 18 模块，`build-webui` 拼回单文件；等价判据进 CI，生成后扫描残留 `import`/`export`。
- [插口（hooks）：可配置的是副作用，不可配置的是核心](decisions/hooks.md) — core path 不可配置；内建行只描述；新增等于一段可复制提示词。
- [交付后归档 worker 会话](decisions/hooks.md) — `builtin:archiveSession` 挂在 `ticket.delivered`；有 job 跳过，turn 未结束重试，超时不重试。
- [交付后自动合并（已下线）](decisions/hooks.md) — `builtin:autoMerge` 已删；合并由 spv/subspv 审核后手动执行，历史见册。
- [orchestrator 保留在派单路径上](decisions/orchestration.md) — 评估层是 GitHub/飞书推断型触发的产品能力，最多加 explicit 快路，不删层。
- [主 Session 也要按水位线压缩](decisions/orchestration.md) — `eval.compactRatio=0.2` 前置通用 80% 策略，目前只有 API、无面板输入。
- [服务必须离开调用者的 cgroup scope](decisions/orchestration.md) — 否则 scope 一拆服务静默死；用用户级瞬时 unit 并验证 `/proc/<pid>/cgroup`。
- [Rust 核心：独立进程，不是 Node addon](decisions/orchestration.md) — 目的是编译器与爆炸半径，不是性能；搬过去只有一份实现，无 JS 兜底。
- [重启恢复的目标由"发命令的会话"决定](decisions/orchestration.md) — `resume.txt` 降为兜底；外来 holder 开新会话，不抢占。
- [派单前必须证明这份部署会接单](decisions/deployments.md) — 先补 `policy.sources.spv.allowed` 与 `executor.prepare` 再写队列，`audit` 只读巡检。
- [一个 orchestrator 项目路径只归一份部署](decisions/deployments.md) — 判等用 `realpath`；`add` 拒绝、orchestrator 项目要求已有部署、读取侧只报告。
- [术语按三种 agent 收紧](decisions/deployments.md) — spv/orchestrator/worker 是唯一口径；只改用户可见词，JSON 键与内部标识不变。
