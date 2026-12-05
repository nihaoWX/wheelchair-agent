# 部署与项目归属

本册收集部署可接单的前置证明、项目路径的唯一归属与三层 agent 术语。

本册由 `ARCHITECTURE/decisions.md` 按主题拆出（2026-11-29）；每条结论与证据保持原文，只修正失效路径。

## 派单前必须证明这份部署会接单（`#64`，2026-11-26）

**问题**：`ensureDeploymentStarted()` 只证明实例活着，而"会接单"是另一份**每部署独立**的配置：
`policy.sources.spv.allowed` 为空时，队列里的任务照常被消费、然后以 `not_a_member` 被 ignore——
`dispatch_worker` 报成功，工单表 0 行，操作者在面板上只看到"没人能发起工单"。同一个坑还有一面：
新部署的 `executor.prepare` 是空串，工单会在空目录里开跑，不 clone、不建分支。
根因是 dsh-superagent 的 `validatePolicy()` 只对**已存在**的 `policy.sources.<id>` 套用 Source 声明的默认值，
而新部署的 `policy.sources` 是 `{}`——所以默认值永远不会自己出现。

**决定**：把这四项设置变成派单的前置条件，并且**先证明再写队列文件**。新增
`src/spv/deployment-policy.js`（只走面板 loopback API，不碰 dsh-superagent 源码）：`ensureAllowed()` 往
`policy.sources.spv.allowed` 补 `operator`（幂等、保留其余来源与手填条目、409 重读一次再写、写后重读确认），
`ensureExecutorPrepare()` 只在 `prepare` 为空时写默认命令（非空一律不动）。三个入口共用：
`deployment setup` 成功时补齐（把 note 打给操作者）、`dispatch_worker`/`dispatch` 写队列**之前**补齐（补不上就报错且
不写队列）、`install.sh --check` 用 `audit` 子命令只读巡检（每份部署一行事实，不把"没在跑"当成安装失败）。

**理由**："派成功但被静默丢弃"是最坏的失败形态——没有任何一方会报错，人只会以为智能体偷懒。
把它降级成"派单个就报错、并给出可照抄的修法"，代价只是一次 GET/PUT。

**取舍**：不把这条修进 dsh-superagent（让 `allowedSender` 对缺失的 part 也套默认值会更根本，但那是另一个仓库的
行为变更，且会影响所有人）；因此**每份新部署都必须被我们的 CLI/工具碰过一次**才可用——`deployment add` 只复刻
端口/stateDir/queueDir，实例级设置不在它的责任里，`setup` 与派单路径负责补齐。

## 一个 orchestrator 项目路径只归一份部署，判等用 realpath 而不是项目名（`#66`，2026-11-26）

**问题**：`INSTRUCTIONS.md` 要求"一个 orchestrator 项目路径只能绑定一个实例"（`#73` 之前称 worker 项目）。注册表原先只拒绝重复的项目名/端口/
实例名，两个不同的项目名照样能指向同一份 checkout（符号链接、目录改名、`tools/x` 与 `tools/x-link`）——
那种情况下 `dispatch_worker` 按项目名能找到唯一一条，但"这份 checkout 到底归哪个实例"没有答案，同一个仓库会被
两份实例同时 clone、两份 worker 同时提交。

**决定**：所有"这两个项目是不是同一处"的判定都先拼 `<projectsRoot>/<project>` 再 `realpathSync`，然后比较规范
路径（`canonicalProjectPath()` / `deploymentsAtProjectPath()` / `projectPathConflicts()`，全在
`src/shared/deployments.js`）。三条入口各有明确行为：`deployment add` 拒绝新增（点名现有 slug 与端口，并给出
`deployment remove <project>`），`spv-project add --orchestrator`（旧名 `--worker`）要求该项目已有部署，`resolveDeploymentEntry()`
发现多于一份认领同一路径时失败而不是取第一个。读取侧（`deployment list`、`install.sh --check`）只报告，不修
注册表——那是操作者的文件。

**理由**：判等的对象是**磁盘上的那份 checkout**，不是注册表里的字符串。用名字判等只能挡住最笨的重复，而符号链接
正是实际会发生的那种（我们自己也用了一层 `~/opt/dsh-plugins/dsh-superagent` → 工具目录的软链）。

**取舍**：`realpathSync` 对不存在的路径会抛，所以退化用 `resolve()` 的绝对路径（还没 clone 的部署照样能登记）。
同一个项目重复 `deployment add` 保持幂等（只在**别的**名字认领同一路径时才拒绝），否则改端口/改仓库这类正常
重复调用会被自己的保护挡住。

## 术语按 `INSTRUCTIONS.md` 的三种 agent 收紧：spv / orchestrator / worker（`#73`，2026-11-28）

**问题**：旧文档与 CLI 把每个小仓叫"worker 项目"，于是"worker"同时指**项目**（`tools/x`）和**一线 agent**
（clone 到 `<stateDir>/work/<ticket>/` 里干活的那个）。两个东西混在一个词里，讲"一个 worker 只能提交 PR"和
"一个 worker 路径只归一份部署"时读者要靠上下文猜。

**决定**：`INSTRUCTIONS.md` 定的三层命名成为唯一口径——**spv**（入口会话，位于 `~/bioagentforge` 这类顶层
目录，该目录是 spv 项目、**不部署** superagent）、**orchestrator**（每个小仓各自部署的 superagent 实例，它的
项目叫 **orchestrator 项目**）、**worker**（每张工单真正干活的一线 agent）。代码侧只改**用户能看见的词**：
`spv-project add --orchestrator`（`--worker` 仍等价可用，帮助里点明），文案与面板 i18n 值、`install.sh --check`
的判语都改成 orchestrator project。

**不改的部分**：`spv-projects.json` 的键名仍是 `workers`（操作者手改这份文件，改键名等于破坏它）；内部标识
（`resolveDeploymentEntry`、`checkDeploymentRegistry`、`projects.workerCount` 这类 i18n 键、`worker-<ticketId>`
会话名）一律不动——它们不是给用户读的句子，改名只增加回归面。`describe()` 的 `workers=` 计数换成
`orchestratorProjects=` 是唯一动到的机器可读输出，仓库内没有任何解析方（我 grep 过）。

**取舍**：保留 `--worker` 别名而不是直接删——`docs/` 与历史工单里到处是这个旗标，硬删会让旧命令突然报错，
而别名成本是一行 `parse(rest, { repeat: ['--orchestrator', '--worker'] })`。
