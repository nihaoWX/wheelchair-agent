# profile 与 preset

本册收集 dsh profile 的集合、命名、渲染与迁移，以及 SPV preset 的边界。

本册由 `ARCHITECTURE/decisions.md` 按主题拆出（2026-11-29）；每条结论与证据保持原文，只修正失效路径。

## SPV preset：普通 dsh 会话 + `spv_*`，纯增量（2026-11-14）

**结论**：SPV 就是一个普通 dsh 会话，只是额外有 `spv_*` 工具。`preset/agent.cordis.yml` 里那句
「本文件刻意不挂 subagent / todo / web / plugin-manager / goal / plan-mode」作废。现在照 dsh-tui 的
liangshen preset 原样挂全套标准工具行（`tool-fs-search`、`bootstrap-filesystem`、`tool-jobs`、
`tool-goal`、`planning`、`delegation`（含 `subagent`）、`tool-ask-user`、`tool-todo`、`tool-web`），
`tool-fs` 不再只读。`subagent` 用于不需要 PR 的调研，要交付 PR 的代码活仍走 `dispatch_worker`。

**修订（2026-11-18，操作者）**：这条分工原本写在 preset 的 `persona` 里，现在**整段 persona 已删除**——
SPV 的系统提示词与普通 dsh 会话完全一致，不再注入任何关于 wheelchair-agent / spv 的说明（`AGENTS.md`
与工具元数据已经交代过）。派单契约全部搬进 `dispatch_worker` 的工具描述；`tests/test-preset.mjs` 断言
渲染出的 preset 里没有 persona、且该描述含"交付走派单"和"不等不轮询"两条。

**不照抄 liangshen 的 preset 本地插件**：`tool-bootstrap.mjs` / `instruction-hint.mjs` /
`skill-search.mjs` / `custom-bash.mjs` 是 dsh-tui 包内的本地文件，不是 dsh 包。挂它们要把 **6 个**
`.mjs` vendor 进本仓库——那 4 个加 `compaction-epoch.mjs` 与 `session-events.mjs`
（`tool-bootstrap.mjs` 引 `compaction-epoch.mjs`；`instruction-hint.mjs` 引两者；`compaction-epoch.mjs`
又引 `session-events.mjs`）；而且 `tool-bootstrap` 把首轮工具面砍到
`[bash, str_replace_editor]`（首轮没有 `dispatch_worker`）并抑制 `agent-instructions` 与 skill
catalog，`instruction-hint` 则是**替换** `dsh-agent-instructions`，而 SPV 要保留真注入。
skill 改用 dsh 包 `skill-filesystem` + `tool-skill`（内容来自 PR #3 的 commit `6f38eef`；那条 PR 的
base 是 `agent/cli-restructure`，从未进过 `main`）。

**验证**：`install.sh` 与 `install.sh --check` exit 0；`dsh --dump-config --patch …` exit 0 且新行
都落在 `preset-spv` 块内；`tests/test-layout.sh` / `tests/test-prepare.sh` /
`tests/test-injector.mjs` / `npm run check` 全绿。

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

**例外（2026-12-07）**：subspv 必须"减组"时没有增量办法，只能复刻整表——见下一条。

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

## subspv 去掉四组 dsh 原生工具（2026-12-07）

**问题**：`INSTRUCTIONS/4_agent.md` 要求 subspv 没有 `tool-goal`/`tool-schedule`/`tool-ask-user`/
`exit_plan_mode`；subspv 会话不带 preset id，走 profile 名册的默认 `standard`。

**证据**：preset 是 `@deepseek-ai/dsh-agent-preset` 的 `config.plugins` 整表，`applyEntryPatches` 只按 id
覆盖顶层行的 `config`，内层工具行不可寻址——没有"继承 preset 再减几行"的机制。

**决定**：`preset/profiles/wca-subspv.patch.yml` 复刻 `dsh-web-app@0.2.1-rc.3` 的 `standard`，给四组
（`planning` 连同 `plan-mode`）置 `disabled: true`；`command-goal` 保留（斜杠命令，不是模型工具）。
细节、取舍与闸门见 `ARCHITECTURE/profiles.md` §7。
