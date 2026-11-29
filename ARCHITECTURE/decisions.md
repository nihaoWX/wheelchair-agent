# 已定型的约束（勿重复推导）

本文件收集**讨论已经结束**的结论。每一条都附了证据或实测结果，下一个 agent 不要重新推导一遍。
新增结论时写在这里，`ARCHITECTURE.md` 只留一行索引。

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
`spv_dispatch` 工具 import 同一个 `src/spv/dispatch.js`，`ACTOR` 常量只有一处定义。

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

## UI 主页：独立包 + 区块数组 + 自包含 core（2026-11-14）

- **面板叫 `wheelchair-agent`，不叫"审查收件箱"**：它是 UI 主页，收件箱只是第一个 section。`PANEL_ID`、
  左侧栏 label、页面 `<h1>` 都是 `wheelchair-agent`；包名仍是 `wheelchair-agent-webui`
  （`dsh-client-modules` 只扫裸包名，而 `wheelchair-agent` 已被主包占用且以子路径挂载）。
- **页面骨架由 `SECTIONS` 数组驱动**：`{ id, labelKey, titleKey, descriptionKey, Component }`（5 个键）；加 section = 一个数组项 +
  一个 React 组件，tab 条与内容区都从它生成。不引入插件系统。
- **安装后的包必须自包含**：`install.sh` 把 `src/spv/inbox.js`、`dispatch.js`、`paths.js`、
  `src/shared/queue.js` 拷进包的 `lib/core/`、`lib/shared/`。理由（实测）：22:55 另一个 worktree 的
  `install.sh` 覆盖了共享 preset，删掉了 `src/spv/inbox.js`；若包用 `file://<preset>/...` import，
  下次重启就会 mount 失败。现在的包不依赖 preset 也能加载。
- **每个 PR item 的 read-modify-write 走跨进程锁**：watcher 与评论 POST 是两个进程，单靠原子 rename
  只能防半文件，防不了丢更新；锁文件 + `randomUUID` 临时名同时解决两者。

## UI 主页改为原生 React 页面（2026-11-15）

- **页面在 `main` slot 里渲染 React，不用 iframe**：官方 `cordis-plugin-development` 的 `practices.md`
  明确禁止「Host 发 HTML 再 iframe 嵌入」——iframe 文档拿不到 host 的 theme token、light/dark 与
  `ctx.locale`。旧的 `pageHtml()`、`/wheelchair-inbox/page` 与独立页因此删除；Host 只保留
  `/wheelchair-inbox/items`、`/wheelchair-inbox/review` 两个 JSON 路由。
- **不 require `@deepseek-ai/dsh-client-ui-primitives`**：同一份规范禁止把 Harness Client 包当模块加载
  （无类型检查、随版本变动、组件抛错会清空 slot）。控件、Markdown 渲染器与 CSS 都写在
  `lib/client.js`，只 require `react` / `react/jsx-runtime`；class 一律加 `wca-` 前缀。
- **PR 正文用自带的 Markdown → React 渲染器**（标题、嵌套列表、fenced code、行内代码、粗斜体、链接、
  引用、水平线、GFM 表格、段落；图片渲染成 alt 文本链接，不支持 HTML 透传/脚注/公式）。产出 React 元素
  而非 `innerHTML`，所以 GitHub 正文不会变成 HTML 注入；默认折叠，展开才解析；嵌套深度有上限并有
  try/catch 兜底，恶意正文不会把 slot 打崩。
- **样式只用 `--dsw-alias-*` 等 host token**（颜色、边框、圆角、字号、代码字体），抄 Plugin Manager
  页的间距/字号节奏，不写死颜色，因此浅色/深色都跟 host 走。
- **页面是功能宿主，不是收件箱页**：导航列功能（`SECTIONS`），活动功能渲染在自己的带边框面板里（标题、
  说明、筛选/刷新工具栏、行列表）；PR 列表嵌在收件箱功能面板内。加功能 = 一个数组项 + 一个组件。
- **审查模型只有 `approve` / `issue`**：通过只记录、不发消息；有问题正文必填并给 SPV 入口会话发一条
  `notice`（PR 的 thread 是 `inbox-<pr>`，SPV 决策信回到自己的 thread），不派 worker 任务。
  状态不落盘，由最新 review 派生（`pending` / `approved` / `issue`）；旧 `question`/`fix` 只在读取时
  映射成 `issue`，不改磁盘记录。筛选默认「待审」，另有全部 / 有问题 / 已通过；已通过行降低对比度。

## SPV preset：普通 dsh 会话 + `spv_*`，纯增量（2026-11-14）

**结论**：SPV 就是一个普通 dsh 会话，只是额外有 `spv_*` 工具。`preset/agent.cordis.yml` 里那句
「本文件刻意不挂 subagent / todo / web / plugin-manager / goal / plan-mode」作废。现在照 dsh-tui 的
liangshen preset 原样挂全套标准工具行（`tool-fs-search`、`bootstrap-filesystem`、`tool-jobs`、
`tool-goal`、`planning`、`delegation`（含 `subagent`）、`tool-ask-user`、`tool-todo`、`tool-web`），
`tool-fs` 不再只读。`subagent` 用于不需要 PR 的调研，要交付 PR 的代码活仍走 `spv_dispatch`。

**修订（2026-11-18，操作者）**：这条分工原本写在 preset 的 `persona` 里，现在**整段 persona 已删除**——
SPV 的系统提示词与普通 dsh 会话完全一致，不再注入任何关于 wheelchair-agent / spv 的说明（`AGENTS.md`
与工具元数据已经交代过）。派单契约全部搬进 `spv_dispatch` 的工具描述；`tests/test-preset.mjs` 断言
渲染出的 preset 里没有 persona、且该描述含"交付走派单"和"不等不轮询"两条。

**不照抄 liangshen 的 preset 本地插件**：`tool-bootstrap.mjs` / `instruction-hint.mjs` /
`skill-search.mjs` / `custom-bash.mjs` 是 dsh-tui 包内的本地文件，不是 dsh 包。挂它们要把 **6 个**
`.mjs` vendor 进本仓库——那 4 个加 `compaction-epoch.mjs` 与 `session-events.mjs`
（`tool-bootstrap.mjs` 引 `compaction-epoch.mjs`；`instruction-hint.mjs` 引两者；`compaction-epoch.mjs`
又引 `session-events.mjs`）；而且 `tool-bootstrap` 把首轮工具面砍到
`[bash, str_replace_editor]`（首轮没有 `spv_dispatch`）并抑制 `agent-instructions` 与 skill
catalog，`instruction-hint` 则是**替换** `dsh-agent-instructions`，而 SPV 要保留真注入。
skill 改用 dsh 包 `skill-filesystem` + `tool-skill`（内容来自 PR #3 的 commit `6f38eef`；那条 PR 的
base 是 `agent/cli-restructure`，从未进过 `main`）。

**验证**：`install.sh` 与 `install.sh --check` exit 0；`dsh --dump-config --patch …` exit 0 且新行
都落在 `preset-spv` 块内；`tests/test-layout.sh` / `tests/test-prepare.sh` /
`tests/test-injector.mjs` / `npm run check` 全绿。

## 面板样式：fluid 默认，minimal 是逃生口（2026-11-16）

**结论**：`webui.style` 是普通 enum 设置，`fluid` 默认、`minimal` 可切，两者共用同一版面和控件；换样式
只换材质/动效，不换结构。版面用卡片和间距分组，**不用分隔线**：没有 day rail、卡片内的 inset seam 或
review 左侧竖线；分隔靠 group card、留白和字重。每封信有状态 spine，操作固定在卡片底部；PR 与
`spv_message` 只差 radius 8/14px、inset +4px、spine 4/5px、glyph 与 brand/info tint。

**材质**：颜色/边框/圆角全部走 `--dsw-alias-*` token；`backdrop-filter` 只给卡片，不支持的浏览器退回
不透明 token 背景 + 同一组两层阴影（tint 仍在）。动效只在 fluid 下：enter `cubic-bezier(.22,1,.36,1)`、
exit `cubic-bezier(.4,0,.2,1)`、无 `linear`、press `scale(.985)` 120ms、展开 240ms（内容晚 40ms）、
状态 pill `clip-path` 200ms、approve 让 spine 交叉淡入并让卡片下沉 1px、轮询新增信件按 id 做一次 30ms
错峰入场；`prefers-reduced-motion: reduce` 全部关掉，焦点只用 `:focus-visible` ring。

**草稿**：收件箱审查草稿按 item id 存 `localStorage`，切页回来还在，提交成功才清，卡片上有 `Draft`
标记；设置表单同样按 revision 存，409 后 Reload 保留草稿并重挂到新 snapshot。localStorage 被拒时两者
退回内存副本。空设置文件由 `install.sh` 与 host mount 以 `wx` 补上，绝不用解析后的默认值回写。

**证据**：`webui/docs/panel-style-{before,after}-*.png`（同 fixture、1440×900、light；另有 1000px 与
dark 截图），`tests/test-settings.mjs` 的 CSS/轮询/草稿断言，`tests/test-install.sh` 的 0644/空文件/
不覆盖断言。**2026-11-16 更正**：`backdrop-filter` 在不透明的页面底色上模糊的是底色本身，等于什么都不做，
所以 `fluid` 的层级**不靠** blur，而靠色调洗（tonal wash）+ 带色发丝边 + 两层阴影；`@supports` 退回分支保留，
用于完全没有模糊能力的环境。

## 插口（hooks）：可配置的是副作用，不可配置的是核心（2026-11-16）

在核心事件上挂用户脚本，手感对齐 superagent 的 `executor.prepare`。三条边界定死：

- **core path 不可配置、不可取消**：review 落盘、notice 进 SPV 队列、合并后的 `git pull --ff-only`、队列的
  rename 消费永远发生。hook 失败/超时/输出洪水只记账，不 gate、不包裹、不重试 core path——否则一个写坏的
  脚本就能让收件箱罢工。
- **内建行只描述、不执行**：`builtin:prepare / injection / prIssue / spvObjection / reviewRecord / mergePull /
  coldInstallNotice` 在设置里可见、可改名（`labels`），但不可删除；其中"文本可编辑、触发不可取消"的（注入消息、
  issue 通知）指向现有模板 id，不新造第二份文案。
- **新增 = 一段可复制的提示词，不是 UI 里的 shell 输入框**：`wheelchair-agent hook prompt <事件>` 生成中文说明
  （事件含义 / 何时触发 / 能触发几次 / 载荷字段 / 该写成什么 `hook add`），面板原样展示。加脚本永远由 agent 落笔。

事件名的诚实性：`ticket.delivered` 而不是 `ticket.ended`——队列只给 `acknowledgement / reply / notice`，
拿不到工单终态，叫 `ended` 的名字会被后来的人用错。冷安装挂 `inbox.merged` 而不是 `ticket.delivered`：
挂在 worker 报告上会在 PR 存在之前就触发。

## orchestrator 保留在派单路径上（2026-11-16）

`spv_dispatch` 的 trigger 会先进主 Session（评估→`orchestrator_route`）再建票。对 explicit 请求它没有判断要做，
只有命名（title / worktree_name）和一句 acknowledgement，但**决定不删这条快路**：它在推断型触发（GitHub/飞书）
上是真正的产品能力，且作为质量门成本很低。若将来要加速，只做"explicit 且 source=spv 时直接 accept"的最小快路，
保持 `leftToWorkers` 语义；**不要**把整个评估层去掉。

## 主 Session 也要按水位线压缩（2026-11-16）

`dsh-compaction-basic` 的默认阈值是 **80%**，主 Session 活整个部署周期，20%→80% 这一段每一轮都在为历史付费。
因此在 dsh-superagent 里加 `eval.compactRatio`（默认 0.2，0 关闭）与 `eval.compactMinIntervalMs`（默认 60s）：
只对主 Session、复用 `sessions.compact()` 的软失败语义、压成功后**必须重新测到一次低于阈值**才允许下一次（防陈旧
样本反复压）。它只**前置**通用策略，不替换。已知缺口：这两个键目前只有 API，面板没有输入项。

## 服务必须离开调用者的 cgroup scope（2026-11-16）

`service start` 用 tmux 起服务时，node 进程继承调用者的 systemd cgroup scope：从 dsh 的工具 shell 起就落在
`dsh-terminal-<pid>-<hash>.scope`，那个 scope 一被拆（会话重置），服务被整组 SIGKILL，且**没有任何日志**。
从操作者终端起则落在 `session-N.scope`，宿主 logind 一崩（本机实测 `systemd-logind/resolved/timesyncd` 会在开机
191 秒时 SIGABRT）同样连坐。所以：起服务必须**离开调用者 scope**（用户级瞬时 unit：
`systemd-run --user --unit=… --property=RemainAfterExit=yes --property=KillMode=none`，PATH 需含
`~/.local/bin` 与 `~/.npm-global/bin`），并在启动后**验证** `/proc/<pid>/cgroup` 与调用者不同，否则不许打印
`OK: running`。

## 面板宽度与 fluid 材质（2026-11-16）

收件箱与设置页共用 **一条**宽度变量 `--wca-content-max: 1200px`（`AGENTS.md` 之外的 960 旧值 × 1.25，操作者口径），
两页不可能再各走各的。收件箱不再有左侧 104px 日期栏，时间落到每封信自己的元信息行——空列是"太偏右"的根因。
`fluid` 的可见性靠材质与**挂载即播**的入场动画（不再门控 `data-new`），`minimal` 严格静止；两者布局结构完全相同。

## Rust 核心：独立进程，不是 Node addon（2026-11-18）

**决定**：把能用类型检查守住的一部分逻辑搬进 Rust，产物是**独立可执行文件**
（`crates/wca-core` → `wheelchair-agent-core`），JS 用 `spawnSync` 走 JSON 契约调用；不用 napi-rs 的 `.node`。

**理由**（按权重）：
1. 目的只是编译器，不是性能。实测 spawn ≈ 0.7–1.0 ms，而轮询节奏 1–60 秒，进程边界不花钱。
2. `.node` 里的一次 panic 会让 dsh 服务或 SPV 会话 abort；二进制里只是一条命令失败。降低爆炸半径是这个决定的主因。
3. 二进制是单文件、不耦合 Node-API/glibc；schema 由 `schemars` 生成、两侧用 `src/shared/schema.js` 校验，
   比 FFI 值转换更容易独立测试。
4. loader 事实上两条都允许（它只约束入口是一次 ESM `import()`），所以这条是**取舍**而不是限制。

**配套的硬规则**：搬过去的模块**只有一份实现**——`src/shared/work.js` 在二进制缺失时抛错并打印
`bash build/build-core.sh`，永不退回 JS。Rust 侧对调用方输入一律 `Result`，`src/` 里不出现
`unwrap`/`expect`/`panic!`。

**已知未了**：冷安装多了一步前置（要有 cargo），与"面向大众一键安装"冲突，发布前必须改为按平台预编译；
`CORE_BINARY` 与 `CORE_ARTIFACT_REL` 目前写死 `linux-x64`。两者都记在 `ARCHITECTURE/core.md`。

## 重启恢复的目标由"发命令的会话"决定，不由 `resume.txt` 决定（2026-11-24）

**决定**：`/restart-wheelchair-agent` 的恢复目标是**发起命令的那个 Session**（命令插件从
`invocation.agent.session.id` 取，CLI 以 `--session` 接收）；`~/.dsh-tui/resume.txt` 降级为**兜底**，并且只
在没有 `--session`、或那个 id 在工作区解析不到时才用。任何 lease holder 只有在**重启链内**才会被发信号。

**理由**：`resume.txt` 是 dsh-tui 的**全局"最后打开"指针**。操作者在 A 终端发命令、B 终端后开时会话，指针
指向 B —— 重启于是"恢复"了 B 的会话，并且 `releaseSession` 把 B 终端持有该会话租约的进程 SIGTERM/SIGKILL
掉。这是实打实的两个 bug 叠加（`#36`/`19e71c4`），不是配置问题。拿"谁发命令"当唯一可信来源，就不再依赖
任何跨终端的全局状态。

**取舍**：真遇到"同一会话被另一个终端占着"时**开新会话并说明被占用**，不抢占。抢的收益是省一次手动 `/resume`，
代价是结束别人的终端；我们选省掉那个代价。显式的 `session release` 行为不变（它不传 chain，仍释放所有
非服务 holder）。

**守住它的测试**：`tests/test-restart.mjs` 的 `testForeignHolderIsNotKilled`（外来 holder → `kill` 一次都没
被调用，dry run 里出现在 `other:` 行而非 kill 集合）与 `--session` 优先于 `resume.txt` 的用例。

## 交付后归档 worker 会话挂在 `ticket.delivered` 的内建效果上（2026-11-24）

**决定**：把 `worker-<ticketId>` 从默认侧栏归档，做成 hook 的**服务侧内建效果** `builtin:archiveSession`
（`src/spv/archive-effect.js`，由 `src/spv/hook-runner.js` 的 `effects` 注入调用），执行
`workspaceRegistry.archiveSession(id, { stopActivity: false })`。不新增 `ticket.ended` 事件，不改 superagent。

**理由**：superagent 自己只在 `ticket.ended` 归档（`src/app/sessions.ts:218-225`），而工单可以长时间停在
delivered，默认侧栏就一直列着已交付的 worker 会话；缺口恰好是 delivered→ended 这段。dsh 的归档只是往
registry-global 集合里加一个 id（日志原地保留、可取消、下次唤醒前 `revive()` 取消），是安全的软隐藏。
"移走会话目录"的方案已否决：`--resume` 会硬失败，superagent 的 master 会话会被 `src/app/runtime.ts:218`
的 `ensure(masterId)` 静默重建成空日志，运行中移动还会让写端继续往旧 inode 追加。

**为什么不在 `runHooksFor()` 的 items 循环里**：delivered 通常没有自定义行，`src/shared/hooks.js` 在
`items.length === 0` 时认领 occurrence 后提前返回，效果会被整个跳掉。所以效果由 runner 在脚本跑完后按
`builtinRowsFor(event)` 执行，且只在 occurrence 真的被认领时执行。

**取舍**：有 running/stopping job 的会话**完全跳过**——job 结束后的唤醒不走 `revive()`，归档落下会把那次唤醒
拒成 `blocked`，这种会话留给 `ticket.ended` 的归档（那条先杀 job）。turn 尚未结束（`WorkspaceActiveSessionError`）
→ `{ retry: true }`，后续 drain 最多重试 3 次；单次效果 15s 上限（效果跑在串行 drain 里，永不 settle 的调用会
让所有 hook 脚本停摆），超时不重试。会话从未创建（`WorkspaceUnknownSessionError`）→ 静默。

**守住它的测试**：`tests/test-hooks.mjs` 的 `builtin:archiveSession` 用例组——turn 中途重试、job 跳过、
未知会话静默、超时与放弃、`stopActivity: false`、同一 occurrence 不重复归档。

## 交付后自动合并：挂在 `ticket.delivered`，PR 身份从工单 clone 反推（2026-11-24）

**决定**：新增服务侧内建效果 `builtin:autoMerge`（`src/spv/auto-merge-effect.js`），由 `webui/lib/index.js` 以
`{ run, timeoutMs: 120_000 }` 交给 `src/spv/hook-runner.js`。开关 `merge.autoMerge` 默认 `false`（等于跳过人工
审查）。PR 身份不来自队列负载，而是 `work-plan` → 工单执行目录 → `git rev-parse --abbrev-ref HEAD` +
`git config --get remote.origin.url` → `gh pr list --head <branch>`。

**理由**：队列 reply 只带 `ticketId`/`thread`，改负载属于 superagent 侧（禁令下不做）；而工单的 clone 已经
知道自己是从哪个仓库、哪个分支提交的，这是唯一不需要新字段就能拿到 PR 身份的来源。五道闸门里
"`statusCheckRollup` 非空且全绿"把"仓库没有 CI"排除在外（dsh-superagent 就是这种），宁可留给人合。

**取舍**：合并之后不自己 `git pull`、不发冷安装通知——`inbox.merged` 的 watcher 会观察到 MERGED 并走既有
core path，两个事件职责不重叠。clone 被回收后效果只记一行日志（`no unique work directory`）。效果跑在串行
drain 里，120s 上限是显式代价：最坏情况下后续 hook 脚本推迟两分钟；`archiveSession` 仍保留 15s。
HARNESS 文件（`ARCHITECTURE*`、`PROGRESS.md`、`INSTRUCTIONS.md`）在 PR 里出现即不合并，因为那部分归操作者。

**守住它的测试**：`tests/test-hooks.mjs` 的 `builtin:autoMerge` 用例组——没有 PR、两个 open PR、draft、
`CONFLICTING`、检查为空、检查失败、命中 HARNESS、全绿合并一次、第二次 delivered 不动、开关关闭不动、
gh 失败只 warning。

## 面板不是部署，但在 `--all` 那一圈里（`#62`，2026-11-26）

**问题**：`service stop/start --all` 只遍历注册表，面板恰好不在注册表里——于是冷安装之后，`#58` 之前的旧面板宿主
继续占着 `panel.port`，一边按请求读新 `webui/lib/client.js`、一边用自己那份旧页面外壳，浏览器撞 TDZ
（`Cannot access 'jsxRuntime' before initialization`）。操作者看到的是"3080 白屏、其它部署正常"。

**决定**：面板仍**不进注册表**（它不执行工单，`deployment list`/`spv-projects.json` 都不该出现它），但
`service stop --all` 停完部署再停它、`start --all` 起完部署最后起它；面板的任何失败只打一行、不改部署的退出码。
旧宿主由 cmdline 判定（`looksLikeLegacyPanelHost`），只发 `SIGINT` + 有界等待，绝不 `SIGKILL`；`install.sh` 的
装完路径与 `--check` 都只提醒 pid 与 `kill -INT`，不动进程。

**理由**：`--all` 是"整机器一圈"的语义，面板是这一圈里唯一不属于任何部署的东西，漏了它就等于漏了升级过程中
最容易被旧进程绊住的那一环。反过来，把面板塞进注册表会污染 `project → 部署` 这个唯一映射（它没有项目、没有
队列、没有 repo）。退出码上区分"部署失败"与"面板失败"，是因为两者的修复动作完全不同：前者要查实例与 setup，
后者只是 `panel start` 或 `kill -INT` 一个旧进程。

**取舍**：不自动 kill 旧宿主——那是操作者机器上的进程，我们只有 cmdline 的间接证据；不 `SIGKILL`——宁可留一个
需要手粘的 `kill -INT`，也不猜着强杀。`ss` 读不到 PID 时这条提醒静默失效（只影响提醒，不影响安装与 `--all`）。

## 面板 profile 镜像来源 profile，而不是维护自己的清单（`#63`，2026-11-26）

> **已被 `#74` 取代**：镜像机制（`src/spv/panel-profile.js`、`panel sync`、设置键 `panel.profileFrom`）整体删除，
> 改为每份 profile 都由 `preset/profiles/*` 模板渲染、面板跑 `wca` + `deployments/panel.yml`。保留本条是因为
> 它记着三条排除规则与「文本行镜像而非解析对象」的理由，那两条结论仍然成立（见 `ARCHITECTURE/profiles.md`）。

**问题**：面板是独立 profile，之前在 3082 的 web 端交互装的插件与改的配置只写进 `superagent` profile，面板连包都不
存在；即使补齐插件，缺 `agent-default-model` 也会让对话回落到 `deepseek-official` 并因没有 `DEEPSEEK_API_KEY` 报
`MISSING_CREDENTIAL`——看起来像"面板坏了"，实际是一行配置。

**决定**：新增 `src/spv/panel-profile.js`，按设置 `panel.profileFrom`（默认 `superagent`）把来源 profile 的
`dsh.profile.bundles` 与 `cordis.patch.yml` 顶层行镜像进面板自己的 profile 目录（当时叫 `~/.dsh/profiles/panel/`，`#65` 起改名 `wheelchair-agent`）。排除项是三条可复述的规则：
`dsh-superagent`（会在面板里再开一份 orchestrator 与 Sources）、`webserver`（面板端口自己定）、`insert` 里
`name` 以 `wheelchair-agent/` 开头的项（spv Source 等，要 dsh-superagent 才活）。面板自己的两行
（`wheelchair-webui` 的 loader、`ui-settings-general`）由面板持有、固定在首末。字面秘密（`apiKey`/`token`/
`password`）不抄并打 note，凭据 ref 名照抄。dsh 解析不到的包从来源 profile 的 `node_modules` 软链，并记在
`panel-bundles.json` 里，下次 sync 只回收自己建的链接。

**理由**：维护一份"面板也要装的插件清单"必然漂移——操作者在 3082 装一个插件，面板就落后一步，而且没人会记得
同步。镜像把"面板 = 3082 去掉 superagent"变成代码里的三条排除规则，而不是文档里的一句话。

**取舍**：镜像的是**文本行**而不是解析后的对象——patch 里有 `!!js` 标签与块标量，解析再序列化会改变形状，
所以逐行复制、只做"跳过整块/整键"这种可解释的删除。代价是必须自己处理块标量（`|`/`>` 之后更深缩进的行逐字保留，
否则会把用户 prose 里的 `#` 与 `apiKey:` 当注释和秘密删掉）。写目标只有面板自己的 profile 目录（当时 `profiles/panel/**`），
`profiles/superagent` 只读；来源 profile 消失时 `start` 保留现状并打 note，不让面板因此起不来。


## 派单前必须证明这份部署会接单（`#64`，2026-11-26）

**问题**：`ensureDeploymentStarted()` 只证明实例活着，而"会接单"是另一份**每部署独立**的配置：
`policy.sources.spv.allowed` 为空时，队列里的任务照常被消费、然后以 `not_a_member` 被 ignore——
`spv_dispatch` 报成功，工单表 0 行，操作者在面板上只看到"没人能发起工单"。同一个坑还有一面：
新部署的 `executor.prepare` 是空串，工单会在空目录里开跑，不 clone、不建分支。
根因是 dsh-superagent 的 `validatePolicy()` 只对**已存在**的 `policy.sources.<id>` 套用 Source 声明的默认值，
而新部署的 `policy.sources` 是 `{}`——所以默认值永远不会自己出现。

**决定**：把这四项设置变成派单的前置条件，并且**先证明再写队列文件**。新增
`src/spv/deployment-policy.js`（只走面板 loopback API，不碰 dsh-superagent 源码）：`ensureAllowed()` 往
`policy.sources.spv.allowed` 补 `operator`（幂等、保留其余来源与手填条目、409 重读一次再写、写后重读确认），
`ensureExecutorPrepare()` 只在 `prepare` 为空时写默认命令（非空一律不动）。三个入口共用：
`deployment setup` 成功时补齐（把 note 打给操作者）、`spv_dispatch`/`dispatch` 写队列**之前**补齐（补不上就报错且
不写队列）、`install.sh --check` 用 `audit` 子命令只读巡检（每份部署一行事实，不把"没在跑"当成安装失败）。

**理由**："派成功但被静默丢弃"是最坏的失败形态——没有任何一方会报错，人只会以为智能体偷懒。
把它降级成"派单个就报错、并给出可照抄的修法"，代价只是一次 GET/PUT。

**取舍**：不把这条修进 dsh-superagent（让 `allowedSender` 对缺失的 part 也套默认值会更根本，但那是另一个仓库的
行为变更，且会影响所有人）；因此**每份新部署都必须被我们的 CLI/工具碰过一次**才可用——`deployment add` 只复刻
端口/stateDir/queueDir，实例级设置不在它的责任里，`setup` 与派单路径负责补齐。

## 面板的 dsh profile 叫 `wheelchair-agent`，不叫 `panel`（`#65`，2026-11-26）

**问题**：面板自 `#58` 起是一份自己的 dsh 实例，profile id 当初随手定了 `panel`。这个名字在 dsh 的命名空间里与
"dsh 的交互方式"（`web`/`headless`/`tui`/`sdk`）撞概念，而且和我们的产品名不一致——操作者的要求是
"这一份属于 wheelchair-agent，只是不属于任何 superagent 部署"。

**决定**：profile id 改成 `wheelchair-agent`（`src/spv/panel-instance.js` 的 `PANEL_PROFILE_ID` 与
`install.sh` 的同名变量保持一致），**只改 id**：overlay 文件名仍是 `preset/panel.patch.yml`，设置键仍是
`panel.port` / `panel.profileFrom`，tmux 会话仍是 `wca-panel`，stateDir 仍是 `<data root>/panel`——那些是"面板"
这个功能的标识，不是 profile 名。`install.sh` 负责一次性迁移：`profiles/panel` 存在而新名不存在 ⇒ `mv`
（`panel-bundles.json` 与软链随之过去，打印 `moved the panel profile from panel to wheelchair-agent`）；
两者都在 ⇒ 只用新目录并打 note，旧目录由操作者自己删；`--check` **永不写**，只报"还在旧路径，跑 install.sh 迁移"。

**理由**：profile 名是机器可见的身份（`--profile <id>`、目录名、日志），改名后"面板属于谁"不再需要解释；
而迁移放在安装里，是因为那是唯一已经会写 profile 的入口，`--check` 保持只读是它自己的契约。

**取舍**：不自动删旧目录（`profiles/panel` 里可能有操作者手放的东西）；`#58` 之前那种
`cli.js panel --foreground` 旧宿主识别保持不变，而"另一个 `dsh --profile panel` 实例"不属于那个形状——它由
端口占用检查拦住并报出 pid，代价是操作者要自己 `kill -INT`。

## 一个 orchestrator 项目路径只归一份部署，判等用 realpath 而不是项目名（`#66`，2026-11-26）

**问题**：`INSTRUCTIONS.md` 要求"一个 orchestrator 项目路径只能绑定一个实例"（`#73` 之前称 worker 项目）。注册表原先只拒绝重复的项目名/端口/
实例名，两个不同的项目名照样能指向同一份 checkout（符号链接、目录改名、`tools/x` 与 `tools/x-link`）——
那种情况下 `spv_dispatch` 按项目名能找到唯一一条，但"这份 checkout 到底归哪个实例"没有答案，同一个仓库会被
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

## 两个 profile 对应两种交互形状：终端跑 spv，或纯浏览器（`#74`，2026-11-28）

**问题**：`INSTRUCTIONS.md` 要求 spv 用自己那个 profile、面板与 orchestrator 实例用另一个；但"用户喜欢在终端
跟 spv 说话"和"用户只想用浏览器"是两种真实形态，profile 集合要能同时表达，而 dsh 的 profile 是整进程粒度。

**决定**（操作者 m05635）：profile 集合固定为两份，按交互形状选装。

- **终端形态**（默认、已实现）：`wca` = 浏览器面（面板 + 四份 orchestrator 实例，靠 `deployments/<slug>.yml`
  与 `deployments/panel.yml` 覆盖同一份 profile）；`wca-spv-tui` = 终端面（`dsh-base` + `dsh-tui` +
  commandcode + bili），spv 会话跑在它上面（`preset/spv-launcher.sh` 设 `DSH_TUI_PROFILE`，目录缺失时回落
  dsh 自带的 `dsh-tui` 并打一行 note，绝不因此起不来）。
- **纯浏览器形态**（未实现）：只装 `wca`，把 spv 当一个额外会话跑在里面。这条路要用 dsh 原生 agent preset
  （`@deepseek-ai/dsh-agent-preset` 的 `config.plugins` roster；registry 已由 `dsh-web-app` 的 patch 插入，
  `config.default: standard`），因为 **CLI 与 dsh-tui 都没有"选 preset"的入口**（`dsh --help` 只有
  `--profile`/`--patch`/`--from-default-profile`；dsh-tui 里 `preset` 零命中），preset 只在建会话时由
  api-session-controller 解析，目前只有 web 面能指定。

**取舍**：没有先做纯浏览器形态，是因为 preset 是**自包含的整张工具表**——要复刻
`dsh-web-app/presets/standard.patch.yml` 那 40 行 persona/tool/skill/command，dsh 每次升级都得手动跟；而
`--patch` 叠加在已组合好的 profile 上，只有增量、零漂移。所以默认给"整进程隔离 + 零漂移"，把"单会话隔离"
留成可选路线。命名 `wca` / `wca-spv-tui` 是操作者定的：前者是产品缩写，后者点明"终端面、专跑 spv"。

## `wca-spv-web` 用自建 profile 而不是原生 agent preset（`#76`，2026-11-29）

**问题**：`#74` 只落地了终端形态（`wca-spv-tui`）。"用户只想用浏览器"那种形态要么复用 `preset-spv`、要么自己
一份 profile。我一开始倾向复用 preset（"单一真源"），核完 dsh 的实现后改了主意。

**证据**：`build/render-preset.mjs` 渲染出的 `~/.dsh/.agent-presets/spv/preset-default.patch.yml` 末尾用
`- id: dsh-tui-agent-preset-registry` + `config: {default: spv}` 把名册默认指向 spv —— **这个行 id 是 dsh-tui
专属的**；web 面的名册由 `dsh-web-app/cordis.patch.yml:591` 插入成 `id: agent-preset-registry,
config: {default: standard}`。同一份渲染文件在 web 面打不中，复用就得为 web 面再写一份 registry 覆盖，
"单一真源"变成两份文件互相追。

**决定**：`wca-spv-web` 做成第三份自建 profile（`dsh-base` + `dsh-web-app` + commandcode + bili +
`wheelchair-agent`），SPV 的工具行以**进程级插件行**挂上（`spv-tools`/`spv-cron`/`restart-command`），
三行从 `preset/agent.cordis.yml` 镜像，由 `tests/test-profiles.mjs` 的 parity 断言逐字钉住。
`spv.surface`（`tui`|`web`，默认 `tui`）决定 `wheelchair-agent spv` 起哪一份。

**取舍**：镜像三行有漂移风险，但有闸门；而"为 web 面再造一个 preset registry"是持续的认知负担，且
web-app 自带的 `standard` preset 与我们的 `spv` preset 差别只剩 `agent-instructions maxBytes` 与 compaction
细节。`wheelchair-spv`（`inject: ['orchestrator']`）**不**挂进这份 profile —— 它不带 dsh-superagent，挂上会
永远 pending；spv 只发单、不接单。

**顺带定下的契约**：dsh web 在 `/` 上无 cookie 回 **401**，所以"活体"判定必须接受任何状态码
（`probeSpvWebHost` 与 `probePanelHttp` 同形：返回 `statusCode`，连不上才 `null`）；"是不是我们的 host"靠
日志里的 token URL + `--profile wca-spv-web` 的 cmdline 佐证。`#76` 第一版写 `status === 200` 把正在跑的
host 判成"端口被占"，这条写进 `ARCHITECTURE/profiles.md` §4 以免重犯。

## 面板前端改成生成物：`webui/src/*` 是真源，`webui/lib/client.js` 是产物（`#83`，2026-11-29）

**问题**：`webui/lib/client.js` 长到 5,958 代码行、0 个 `export`、0 个顶层函数——一个闭包里塞了 i18n 610 行、
Markdown 600 行、内联 CSS 1,150 行、收件箱 825 行、设置 1,400 行。改一行要在六万行里找，review 也没法按主题看。

**决定**：拆成 `webui/src/` 的 18 个模块（一个屏幕一件事），由 `build/build-webui.mjs` 按固定的 `ORDER`
拼回**一个** `webui/lib/client.js`；浏览器侧一行不改（仍由 `window.__ModuleLoader__.load({…})` 加载单文件）。

**为什么保留单文件产物**：dsh 的 web client 插件是通过 profile 里的 `insert` 行加载 `wheelchair-agent-webui`
包的 `lib/`，宿主不跑打包器、也没有 ES module 解析；多文件 + `import` 会在浏览器里 404。生成物是唯一能
"作者侧多文件、运行侧单文件"的形态。

**等价判据**（都进 CI）：字符串字面量全树多重集差集为 0、CSS 模板逐字节相同、i18n 键集合一致、四段面板截图
sha256 成对相同、重跑生成零 diff、`--check` 与 `install.sh --check` 都跑。

**取舍**：多了一步构建。代价用闸门抵掉——产物首行 `GENERATED` + 逐源 sha256，`--check` 不一致就非零退出；
"改了源码忘重新生成"由 `tests/test-webui-build.mjs` 直接钉死。`#83` 第一次提交就暴露了闸门本身的漏洞
（只剥两 tab 的 `export `，一个 tab 的 `export` 能悄悄进 bundle 变浏览器语法错误），所以生成器现在**生成后
逐行扫描**任何残留 `import`/`export` 并点名 `webui/src/<文件>.js:<行号>`，同时校验 `import` 只能指向
`ORDER` 里更早的模块（反向引用是 TDZ 隐患，构建期看不见）。
