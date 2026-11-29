# Current State

**可用**：SPV 会话 + superagent 服务端到端跑通。链路
`spv_dispatch` → 文件队列 → Trigger → superagent 主 Session（评估/路由）→ Ticket → worker（项目 clone 内执行）
→ `reply` 写回队列 → 会话内注入器作为新消息推进对话。没有 `spv_result`、没有超时。

**入口**：`wheelchair-agent` 是唯一命令（`spv` / `prepare` / `service` / `jobctl` / `dispatch` / `status` /
`inbox` / `work` / `restart-all` / `session` / `hook` / `where` / `check`）。`superagent-service`、`jobctl`
是它的兼容薄壳；`spv` 装的是渲染过的启动器本身（`runSpvSession` 直接 exec 它）。

**数据根**：`~/.wheelchair-agent/`（`settings.json`、`inbox/`、`records/`、`logs/`、`deployments.json`），与
superagent 不耦合；队列归**每份部署**自己（`<stateDir>/spv/`），superagent 自己的 state 在
`~/.dsh/state/superagent/<slug>/`。
**一仓一部署**（`INSTRUCTIONS.md`）stage 1–3 已全部落地（`#42`/`#43`/`#44`/`#45`/`#46`/`#48`）：注册表
`~/.wheelchair-agent/deployments.json` 是**唯一**来源，`project → 部署` 决定队列、实例 overlay、端口与会话；
没有注册表的机器先 `wheelchair-agent deployment migrate` 认领旧安装。单部署**旧形态**已删除（裸 `service`、
裸 `restart-all`、默认项目的 `spv`、`resolveRoot` 的 legacy 回退、watcher 的全量轮询），见
`ARCHITECTURE/deployments.md`。

**三份自建 dsh profile**（`ARCHITECTURE/profiles.md`）：`wca`（浏览器面：面板 + 每份 orchestrator 实例）、
`wca-spv-tui`（终端面，跑 spv，默认形态）、`wca-spv-web`（浏览器面跑 spv，`spv.surface=web` 时由
`install.sh` 渲染）。三份都由 `preset/profiles/<id>.{package.json,patch.yml}` 模板渲染到
`~/.dsh/profiles/`（`wheelchair-agent profiles sync`），`superagent` → `wca`、`wca-tui` → `wca-spv-tui`
各是一次整体 `renameSync` 迁移；不再有"从一个 profile 镜像插件集"的机制（`#63` 那套已随 `#74` 删除，
`panel.profileFrom` 因此成了无读者的死键，见 issue #77）。

**面板**：`wheelchair-agent panel`（`#58`, `aabe316`）是一份**自己的 dsh 实例**，跑的就是 `wca` profile，
靠 `deployments/panel.yml` 关掉四行（`dsh-superagent`、两个 superagent preset、`wheelchair-spv`）。tmux
`wca-panel`，stateDir `<data root>/panel`，`127.0.0.1:3080`（`panel.port` 可改）；`panel status` 打
`plugins:`/`config:`/`drift:` 与 port/pid/带 token 的 url/`check: http <code>`/state，并说明没有 orchestrator
可报。所以它有完整 harness UI（会话列表/新会话/顶栏），但**不是部署**
（不进注册表）。`#62`（`ddb97d0`）起 `service stop --all` 停完部署再停它、`start --all` 起完部署最后起它
（面板失败不改部署退出码）；`install.sh` 装完与 `--check` 都会认出 `#58` 之前的
`cli.js panel --foreground` 旧宿主并打印其 pid 与 `kill -INT` 指路（只提醒，绝不 kill）。②dsh 插件宿主不变
**后台行为（收件箱轮询、`builtin:autoMerge`、`builtin:archiveSession`、冷安装提醒、hook runner）故意只留在
dsh 插件宿主**——没开面板也照常合并与提醒。`#58` 删掉了手工 `node:http` 宿主、`panel-shell.js` 的
`__ModuleLoader__` 垫片与 `webui/vendor/` 的 React UMD，`client.js` 只多了一条「打开该部署的完整 UI」链接
（URL 带 token，见 `src/spv/projects-view.js`）。

**服务**：当前跑在用户级瞬时 unit `wca-svc.service`（app.slice，不在任何 logind session scope 里），
不是从终端直接起的 tmux server。`wheelchair-agent service stop/start` 会把它拉回调用者 scope，慎用。

**插口（hooks）**：stage 1（`#28`, `27d4463`）、stage 2（`#29`, `2788bbc`）、stage 3 面板「插口」
（`#30`, main `35be1f5`）都已合并；新 host 需要一次冷安装才带 `hookView` 与第三段。
`#40`（`dcc9dc4`）加了第一个**服务侧内建效果** `builtin:archiveSession`：`ticket.delivered` 之后归档
`worker-<ticketId>`（有 running/stopping job 跳过，失败只 warning）；`#41`（`82b0d3d`）加第二个
`builtin:autoMerge`（五道闸门全绿才 `gh pr merge --squash --delete-branch`，开关 `merge.autoMerge` 默认关）。
两个都要冷安装才生效。

**SPV 系统提示词**：与普通 dsh 会话完全一致——preset 里已无 `persona` 行；派单契约（不自己实现、交付走
`spv_dispatch`、不等不轮询、复用 thread、插件/面板传 `cordis`、只转述 worker 说的）全在 `spv_dispatch`
的工具描述里，由 `tests/test-preset.mjs` 守着。

**Rust 核心**：`crates/wca-core` → `wheelchair-agent-core`（独立进程，JSON over stdin/stdout）。
已搬三个模块：`work-plan`（工单规划/回收，`src/shared/work.js`）、`queue-op`（队列原语，`src/shared/queue.js`）、
`schema-check`（校验器求值，`src/shared/schema.js`）；JS 侧只剩调用壳，**没有 JS 兜底**，唯一的进程桥是
`queue.js` 里的 `runCore`。
构建：`bash build/build-core.sh`（需 cargo）；`install.sh` 把它装到 `~/.local/bin`，从不跑 cargo。
边界与待办见 `ARCHITECTURE/core.md`。

**HARNESS 结构**：构建规则只在 `ARCHITECTURE` 里。`ARCHITECTURE.md`（5.4KB）只留定义 + 分册索引 +
角色与信息流；分册为 `boundaries` / `cli` / `layout` / `decisions` / `hooks` / `restart` / `spv-source` /
`work-gc` / `preset` / `delivery` / `webui/{index,settings,hooks,screenshots}`。`docs/` 只剩
`PITFALLS/`、`setup/`、`agentsmd-examples/`。`INSTRUCTIONS.md`（操作者维护、最高权威）与 `docs/agentsmd-examples/*.md` 已入 git（`4714fb0`、`b1d3d06`）。

# Completed

- **`#85` 合并（`66c078f`，`test(guards): make the maintainability rules mechanically checkable`，P4 批次）**：
  新增 `tests/test-guards.mjs`（499 行）+ `tests/budgets.json`（21 个已超限文件），把 `ARCHITECTURE/layout.md`
  的四条规则变成 CI 守卫：G1 体量预算（≤800 代码行 / ≤12 顶层导出，清单内**只准降**；降回预算内必须删条目）、
  G2 单一真源（`runCore([` 恒 5 处、hooks 超时常量与 `KEY_SPECS` 与 `resolveRoot(` 各一处、注释不许再指向退休的
  `ARCHITECTURE/hooks.md`）、G3 生成物自证（`webui/lib/client.js` 首行 `GENERATED` + `--check`，在 `npm test` 路径上）、
  G4 拷贝表 vs 面板真实依赖（漏一行即红并直接给出该粘进 `install.sh` 的字符串，多拷只告警）。
  接进 `package.json` 的 `test` 与 `check`。我复审时五条 mutation 逐条亲手验证：①清单内文件加两行 →
  `an exception may only shrink`；②`src/shared/schema.js` 多一处 `runCore` → `expected 5 … found 6: … schema.js:107`；
  ③`src/spv/paths.js` 加一句旧指针注释 → 点名 `:142 points at the retired ARCHITECTURE/hooks.md`；
  ④手改 `webui/lib/client.js` 一个字节 → `is out of date`；⑤删 `install.sh` 里 `spv/inbox/items.js` 那一对 →
  `the panel needs …; add "…" to render_webui_into`。复原后 `tests/test-guards.mjs` 6 passed；
  `bash build/build-core.sh` + 完整 `npm test` **EXIT=0**（723 条 ok/PASS，尾套件 `63 passed, 0 failed`）。
  我另核了 `tests/budgets.json` 的记录值确实是"当前值"而不是留了余量（21 条里代码行与我独立统计逐条相符），
  否则"只准降"会被写成"只准涨到记录值"。

- **`#83` 合并（`c2dd14c`，`refactor(webui): generate the single client bundle from webui/src/`，P3 可维护性批次）**：
  `webui/lib/client.js`（5,958 代码行、0 个 `export`、整块闭包）拆成 `webui/src/` 的 18 个模块，由新增的
  `build/build-webui.mjs` 拼回**单文件**产物；浏览器仍只加载那一个文件（`window.__ModuleLoader__`），形状未变。
  产物首行 `GENERATED … from webui/src/{…}` + 逐源 sha256 + 合并摘要，`--check` 不一致非零退出；拼装顺序是
  `build/build-webui.mjs` 的 `ORDER`（18 项），`import` 只能指向更早的模块。等价判据（我复审时逐条跑）：
  字符串字面量全树多重集 **1716=1716、差集 0**、CSS 模板**逐字节相同**（41,382 B）、四段 Before/After 截图
  sha256 **成对完全相同**、`webui/lib/index.js` 未动、重跑生成**零 diff**（确定性）、最大源文件 687 代码行。
  第一次提交我打回了：`body()` 只剥**两tab** 的 `export `，我追加一行 `\texport const PROBE = 1`（一个 tab）时
  构建 exit 0、`--check` 报 current，产物把那行原样带进 `factory: (require) => {…}` 函数体——浏览器语法错误、
  面板白屏，而所有检查全绿。回炉后生成器改成**生成后逐行扫描**：任何残留 `import`/`export` 行一律非零退出并
  点名 `webui/src/<文件>.js:<行号>`，另加 `ORDER` 反向引用校验。我复验（`/tmp/wca-pr83`，tip `7540aa0`）：
  一个 tab 的 `export` → exit 1 且报 `webui/src/entry.js:73`；行首 `import x from './entry.js'` →
  exit 1 报 `webui/src/boot.js:16`；`boot` 里 `import { render } from './entry.js'` → exit 1 报
  `./entry.js' comes later in ORDER (boot is #0, entry is #17)`；源码未变时产物零 diff、`--check` 报
  `webui/lib/client.js is current`；`bash build/build-core.sh` + 完整 `npm test` **EXIT=0**（尾套件 `63 passed, 0 failed`）。
  这张 PR **没有**被我要求同步 HARNESS（`webui/src` 不进安装包：`webui/package.json` 的 `files = ["lib","package.json"]`，
  所以 `install.sh` 的两张拷贝表无需改），HARNESS 由我这笔提交补。

- **`#82` 合并（`d6a099a`，`refactor(restart): split the restart orchestrator into src/spv/restart/`，P2 可维护性批次）**：
  `src/spv/restart.js`（1691 代码行）拆成 `src/spv/restart/{plan,spawn,lease,execute,all,narrate,command}.js`
  七个模块 + 23 个导出的**显式门面**（`plan.js` 598 行是最大块，纯函数：不 spawn、不写文件、不发信号，
  文件头注释写着这条契约）。`merge.autoMerge` 先合掉了这张 PR，所以这轮是**合并后审计**：
  分支 tip `03bae91` 与 main `d6a099a` 树相同，我在 `/tmp/wca-pr82` 里跑 `bash build/build-core.sh` +
  完整 `npm test` **EXIT=0、654 passed / 0 failed**（59/40/7/4/101/213/114/53/63 全绿）；
  **门面导出名集合与 main 逐名相同（23=23，无增无减）**；**字符串字面量全树多重集 7092=7092、差集 0 条**；
  `install.sh` 的 `render_into` 清单与 `expected=` 清单都已含 `spv/restart/*.js` 七个新文件（漏一行会让装出来的
  preset `MODULE_NOT_FOUND`）；`grep -rn "runCore(\[" src/shared` 仍 5 行；HARNESS 未被 PR 触碰。
  缺口（记在 Next Steps 里）：我要的"步骤序列 golden"没有交付——`tests/test-restart.mjs` 零改动，
  顺序覆盖只靠既有那几条（`--run has exactly five steps in order…`、租约先于 spawn、stale dsh-spv 先关后杀）。
- **`#81` 合并（`837fdad`，`fix(panel): resolve the test host packages through the wca profile`，issue #80 /
  账本 `wheelchair-agent:R9`）**：`tests/test-panel.mjs` 的 `realPackage()` 候选顺序改为
  `wca → superagent → wheelchair-agent → dsh-tui → ~/opt/dsh-plugins`，缺包断言保留并列出全部查找位置
  （不降级成 skip），迁移用例仍保留旧名；`package.json` 的 `check` 从逐个手写 88 条改成
  `find src bin webui/lib build \( -name '*.js' -o -name '*.mjs' \) | sort | xargs -n1 node --check`，
  顺带抓到一个此前**从未被 `--check` 覆盖**的文件 `src/spv/spv-host.js`（`#76` 引入时的漏网）。
  我的复核：worktree 内 `bash build/build-core.sh` + `npm run check`（89 个文件）+ 完整 `npm test`
  **EXIT=0**（含 `test-panel` 53 passed）；合并后在一等 checkout 复跑 `node tests/test-panel.mjs` = 53 passed；
  `pitfalls-manager query --repo . tests/test-panel.mjs` 命中 `[R9-F1]`（`symbol realPackage`、
  `lines_before=43-51 lines_after=43-53`、`report #80`），`pitfalls-manager check --repo .` exit 0 零输出，
  issue #80 = `CLOSED`。
- **`#79` 合并（`6b9a97c`，`refactor: mechanically split five oversized source files into focused modules`，
  P1 可维护性批次）**：五个膨胀文件按职责机械拆分，`bin/wheelchair-agent.mjs` 1548→83 行（只剩 shebang、
  argv 第一段解析、子命令表分发、顶层 catch），`settings.js`/`hooks.js`/`profiles.js`/`inbox.js` 变成**显式
  facade**，实体搬进 `src/shared/settings/`、`src/shared/hooks/`、`src/spv/profiles/`、`src/spv/inbox/`
  与新的 `src/cli/`；最大文件降到 334 代码行，无 `export *`，`runCore` 仍 5 行。
  我的自验：`test-restart` 63 passed、**字符串字面量全树比对 main vs 分支差集 0 条**、CLI 十组命令
  stdout+stderr+退出码逐字节相同、`install.sh` 两张拷贝表（含新子目录）都已补齐、`crates/**`/HARNESS 零改动。
  注意这是 **autoMerge 先合、我来不及审查** 的一次；合并后审计才发现 `npm test` 在真机上是红的（见 Known Issues）。
  布局与"新代码往哪放"已写进 `ARCHITECTURE/layout.md` 的 module map。
- **`#78` 合并（`11c3b5a`，`fix(settings): drop the retired panel.profileFrom key`，issue #77 / 账本
  `wheelchair-agent:R8`）**：`SPECS` 从 13 键回到 12 键，`panel.profileFrom` 的 Spec、`normalize` 里针对它的
  profile-id 分支与 `is_profile_id` 一并删除；新增 `RETIRED_KEYS`（`crates/wca-core/src/settings.rs`）让旧
  `settings.json` 里的残留值**静默丢弃**（读 `values`/`filled` 两处都过一遍，`fill_missing_defaults` 写盘时顺手
  丢掉），真正拼错的键仍按原文案告警。我的复核（autoMerge 先合，故为合并后审计）：`bash build/build-core.sh` +
  `npm test` **EXIT=0、701 行全过**；产物二进制 `settings specs` = **12 键、无 `panel.profileFrom`**；
  `python3 docs/PITFALLS/round-data/wheelchair-agent:R8/test.py` 两条 PASS（0.02s）；`pitfalls-manager check --repo .`
  exit 0 零输出；`pitfalls-manager query --repo . crates/wca-core/src/settings.rs` 命中 `[R8-F1]` 并指向 issue #77。
  测试里那条「真错键 `panel.profilFrom` 仍然告警」是这次的关键约束——防止用"关掉告警"糊过去。
  顺带修掉三处 HARNESS 漂移（`#74` 没扫到的）：`webui/settings.md` 的该键行、`layout.md` 的「第五种安装目标/
  `panel-profile.js`/`panel-bundles.json`」段与 `profiles/superagent` 路径、`cli.md` 的 `panel` 行（仍写着镜像与
  `panel-profile.js`）；`decisions.md` 的 `#63` 条加「已被 `#74` 取代」注记；`webui/screenshots.md` 的旧截图注明是
  `#63` 时代。`ARCHITECTURE/profiles.md` §2 补了 `RETIRED_KEYS` 的约定。

- **`#76` 合并（`d9e465c`，`feat(profiles): add the browser-shaped SPV host and spv.surface switch`）**：第三种
  交互形状落地——`wca-spv-web` 自建 profile（`dsh-base` + `dsh-web-app` + commandcode + bili +
  `wheelchair-agent`，**不挂** `dsh-superagent`/webui）、`spv.surface`（`tui`|`web`，默认 `tui`）与
  `spv.webPort`（3081）两个 Rust 设置、`src/spv/spv-host.js`（探活三态 + 前台起 + `service --all` 一圈）、
  `preset/spv-web.patch.yml`（只覆盖端口）、面板「项目」页显示 spv 形态与链接。我审了三轮才合：
  ①删掉永远挂不上的 `wheelchair-spv` 行（`inject: ['orchestrator']` 而本 profile 无 superagent）；
  ②给手抄的三行（`spv-tools`/`spv-cron`/`restart-command`）加 parity 断言；③**探活语义写反**——
  原实现 `response.status === 200`，而真实 dsh web 在 `/` 上无 cookie 回 **401**，会让"host 真在跑"被判成
  端口被占、`spv.running` 永远 false；改成返回状态码（任何码都算"有人在服务"）+ 日志 token 与
  `--profile wca-spv-web` cmdline 佐证。我的验证：`bash build/build-core.sh` + `npm test` **EXIT=0、701 行全过**、
  CI 绿后 squash。同时开 issue #77（`panel.profileFrom` 死键）。

- **`#75` 合并（`fd195dd`，`refactor(profiles): rename the spv terminal profile to wca-spv-tui`）**：只改名
  （`WCA_SPV_TUI_PROFILE_ID`、`preset/profiles/wca-spv-tui.*`、`install.sh` 的 `expected=` 与文案、
  `preset/spv-launcher.sh`、`bin` usage、`deployment-restart.js`），加一次整体 `renameSync` 迁移
  （`migrateLegacyWcaTui()`：新目录在就不动只 note、旧目录在而新目录缺才搬）与 `LEGACY_WCA_TUI_PROFILE_ID`。
  我的验证：`/tmp/wca-pr75` 里 build + `npm test` **EXIT=0、648 项全过**；`grep -rn wca-tui` 只剩旧名与本单
  改动的必要引用；CI 绿；`gh pr merge 75 --squash --delete-branch`。
  留一个小坑给下一单（已写进 step 2 工单）：`checkProfiles()` 在"新旧目录并存"时报的是 problem，但 fix
  写的是"跑 profiles sync"——sync 在新目录已存在时故意不搬，所以那个 fix 永远无效，`--check` 会一直红。
- **`#74` 合并（`c6c71b4`，`refactor(profiles): split into the wca and wca-tui dsh profiles`）**：两个自建
  profile 从 `preset/profiles/` 渲染（新增 `src/spv/profiles.js`，827 行；删掉 `src/spv/panel-profile.js`
  1111 行与 `panel sync`），`superagent` 整体搬成 `wca`、注册表 `profile` 字段迁移、面板改跑
  `wca + deployments/panel.yml`（关 `dsh-superagent`、两个 superagent preset、`wheelchair-spv` 四行）、
  `wca-tui` 靠 `profile-links.json` 软链 dsh-tui 的包。**这次是 `merge.autoMerge` 先合掉的**（我打开 PR
  时已 MERGED，45 文件、删 1111 行都过了），所以我做的是合并后审计：`npm test` EXIT=0、9 套件 **602 项全过**、
  新文件里 `/home/nihao` 零命中、面板关的四行与 `dsh-superagent/cordis.patch.yml:5/24/133` 的真实 entry id
  一致、`renameSync` 保 `node_modules`、坏 `deployments.json` 一律不重写。真机只读体检（`node
  src/spv/profiles.js check`）给出四条待办（`wca` 缺失、`wca-tui` 缺失、注册表仍是 `superagent`、缺
  `deployments/panel.yml`）与三条 note（`profiles/wheelchair-agent` 可删、`profiles/dsh-tui` 要留、`dsh-tui`
  里 `wheelchair-agent 0.1.0` 是早期残留可删），全部只由 `install.sh` 处理。
- **`#73` 合并（`4abd36b`，`refactor(spv): rename worker projects to orchestrator projects`）**：按
  `INSTRUCTIONS.md` 新定的三种 agent（spv / orchestrator / worker）把用户可见的词统一——`spv-project add
  --orchestrator`（`--worker` 仍等价可用）、"worker project" → "orchestrator project"（全仓 grep 归零）、
  面板「项目」段文案、`install.sh --check` 判语。**没动的**：`spv-projects.json` 的 `workers` 键、内部标识、
  `worker-<ticketId>` 会话名。我的验证：`npm test` **505 PASS / EXIT=0**、CI 绿、diff 里没有
  `src/spv/panel-*.js`（面板 profile 名按操作者要求未改）、别名测试断言 `--worker` 与 `--orchestrator` 写出
  字节相同的 `spv-projects.json`。
- **`#66` 合并（`5430d0f`，`feat(spv): bind each worker project path to one deployment`——提交标题是当时的叫法，`#73` 起统一称 orchestrator 项目）**：一个 orchestrator 项目路径
  只归一份部署，判等走 `canonicalProjectPath()`（`<projectsRoot>/<project>` 再 `realpathSync`）。`deployment add`
  拒绝另一个名字认领同一份 checkout（报现有 slug 与端口），同一项目重复 add 仍幂等；`spv-project add --worker`
  要求已有部署；新增 `resolveDeploymentEntry()`——多于一份认领同一路径就**不猜**、报错列全部认领者；
  `deployment list` 与 `install.sh --check`（新增 `check_deployment_registry()`）只读报告，绝不改注册表。
  我验的：worktree `bash build/build-core.sh` + `npm test` **EXIT=0 全绿**（`test-worker-binding.mjs` 7 条全过，
  其余同基线 49/40/7/4/101/200/28/39/63）、两次 `ci pass`（`BEHIND` → `update-branch --rebase`）；沙箱真跑三条
  行为（`ln -s alpha alpha-link` 后同名路径被拒、同项目重复 add 回 `nothing changed`、`--worker tools/nope` 被拒）；
  真机 `install.sh --check` 那时打出 `OK: every worker project path belongs to exactly one deployment`（`#73` 起判语里的词已换成 orchestrator）。这次也是
  `merge.autoMerge` 自己合的（我去合时回 `already merged`）。
- **`#65` 合并（`cd5012b`，`Rename the panel's dsh profile to wheelchair-agent`）**：面板 profile id
  `panel` → `wheelchair-agent`，只改 id（overlay `preset/panel.patch.yml`、设置键 `panel.port`/`panel.profileFrom`、
  tmux `wca-panel`、stateDir `<data root>/panel` 全不动）。`install.sh` 一次性 `mv` 旧目录（`panel-bundles.json`
  与软链随之过去），两者都在时只用新目录并打 note、旧目录留给操作者；`--check` 只报"还在旧路径"、永不写。
  我验的：`bash build/build-core.sh` + `npm test` **EXIT=0 全绿**（`test-install.sh` 39、`test-panel-profile` 200、
  `test-panel` 39），新增 case 22 覆盖"只有旧目录时 `--check` 仍失败 + 报迁移"、"install 搬一次并保住
  `panel-bundles.json`"、"两个目录并存时不删旧的"；卡片里说的 `ci` pass、合并前两次 `BEHIND`（`update-branch --rebase`）。
- **`#64` 合并（`be60fcd`，`fix(spv): fill per-deployment admission and prepare before dispatch`）**：新部署
  "能起、能派、不能干活"——`policy.sources.spv.allowed` 为空让每个任务以 `not_a_member` 被静默 ignore
  （`spv_dispatch` 却报成功），`executor.prepare` 为空让工单在空目录里开跑。新增
  `src/spv/deployment-policy.js`（只走面板 loopback API）：`ensureAllowed()` 补 `operator`（幂等、保留其余来源、
  409 重读一次、写后重读确认）、`ensureExecutorPrepare()` 只在空时写默认命令；`deployment setup` 成功时补齐并打
  note、`spv_dispatch`/`dispatch` 在写队列**之前**补齐（失败即报错且不写）、`install.sh --check` 用 `audit` 只读巡检。
  我验的：`bash build/build-core.sh` + `npm test` **482 PASS / 0 FAIL（EXIT=0）**、`gh pr checks 64` = `ci pass`；
  真机 3084 `readPolicy()` 读到 `revision 1, allowed ["operator"]`（我先前手工补的那次），`audit` 只报没在跑的两份。
  这张 PR 是 **`merge.autoMerge` 自己合的**（CI 绿 + 未碰 HARNESS），我审完之后才看到 `already merged`。
- **`#63` 合并（`10d28c3`，`Mirror the source profile's plugins and patch into the panel`）**：3080 面板以前只有
  `dsh-base` + `dsh-web-app`，所以在 3082 装/配的插件到面板里连包都不存在。新增 `src/spv/panel-profile.js`，
  按设置 `panel.profileFrom`（默认 `superagent`，`a-z0-9-`）镜像来源 profile 的两样东西：`package.json` 的
  `dsh.profile.bundles`（原序复制，只去掉 `dsh-superagent`）与 `cordis.patch.yml` 的顶层行（跳过
  `webserver`、`dsh-superagent`、`insert` 里 `wheelchair-agent/*` 的项；`wheelchair-webui` 与
  `ui-settings-general` 两行由面板自己持有、固定首末；字面 `apiKey`/`token`/`password` 丢弃并打 note，
  `apiKeyEnv`/`activeAccount` 这类 ref 照抄；块标量正文逐字保留）。dsh 解析不到的包从来源 profile 的
  `node_modules` 软链，并记进 `panel-bundles.json`，`panel sync` 只回收自己建的链接。`install.sh` 装与
  `--check`、`panel sync`/`start`（自动 sync）/`status` 共用同一实现；来源 profile 消失时 `start` 保留现状并打
  note。`status` 现在先打 `plugins:`/`config:`/`drift:`。
  **我审出了三处并让它回来补**：usage 与 `panel-instance.js` 的注释还写着 `--all` 不碰面板（`#62` 之后是假话）；
  逐行剥注释/秘密会把块标量 `systemPrompt: |` 里的正文当注释删掉；列表形态 `- apiKey: …` 漏了秘密判定。
  我的验证：worktree 里 `bash build/build-core.sh` + `npm test` **510 全绿 EXIT=0**（补前 507）、
  `npm run check` OK、CI `ci` pass；写目标只在 `profiles/panel/**`（`writeIfChanged` 先 tmp 再 rename），
  `profiles/superagent` 只读。真机安装/重启仍未做——要等操作者那次冷安装。
- **`#62` 合并（`ddb97d0`，`fix(panel): include the panel in service --all and report older panel hosts`）**：
  面板不属于任何部署，所以 `service stop/start --all` 以前完全不碰它——冷安装把新 `webui/lib/client.js` 换进去后，
  `#58` 之前的旧宿主（`node …/cli.js panel --foreground --port 3080`，按请求读盘）继续用旧外壳发新 bundle，
  浏览器死在 `ReferenceError: Cannot access 'jsxRuntime' before initialization`（操作者 3080 白屏就是它）。
  现在：`--all` 停完部署再停面板、起完部署最后起面板，面板失败只打一行、不改部署退出码；旧宿主由
  `looksLikeLegacyPanelHost(argv)`（读 `/proc/<pid>/cmdline`，不凭端口猜）识别，只发 **SIGINT** + 有界等待，
  绝不 `SIGKILL`；`install.sh` 装完与 `--check` 都打印其 pid 与 `kill -INT` 指路（只提醒、不 kill）。
  **我打回过第一版**：tip 只带了 `bin` 改动、另外 4 个文件丢了，`panel.stopLegacyPanelHost` 在分支上根本不存在
  （`service stop --all` 会 `TypeError`），且 0 测试。修正版（`2eef924`，5 文件 +520/−6）我在 worktree 里
  `bash build/build-core.sh` + `npm test` **EXIT=0**、八个带计数的套件全绿，CI `ci` pass、MERGEABLE/CLEAN。
  `ss -lptnH` 读不到 PID（没装 iproute2、容器、权限）时降级为"没有旧宿主"，只影响这条提醒。
- **`#61` 合并（`80b480b`，`dispatch: refuse a paused deployment even when its instance is running`）**：`#60` 只在
  "这次刚起它"时判 paused，实例本来就在跑时 `probe()` alive 就放行——我实测第二次派单会成功、`pending/` 落文件。
  现在 `ensureDeploymentStarted()` 起手就读实例的 `/orchestrator/api/state`，两条路径共用同一个判断，措辞分开
  （刚起的说 `started but is paused`，本来在跑的说 `is paused`）。
  **第一版按字符串判 `setup.problem`、在真机上不生效**（真机是对象 `{place,code,values,detail}`，见
  `dsh-superagent/src/setup.ts:24`），我验出来后让它同分支补 commit：新增 `setupProblemText()` 归一化
  （对象取 `detail` 优先、退化到 `code`，字符串形态兼容，`null`/`{}` 视为没问题），`health.js`/`dispatch.js`/
  `projects-view.js`/`deployment-setup.js` 四处共用——顺带修掉两处早就存在的同类误解：真机上「项目」卡片的
  `setupProblem` 永远是 `null`、`deployment setup` 超时永远报 "did not report a setup problem"。
  我的验证：worktree build + `npm test` **506 全绿**；真起 `repositoryUnset` 部署，第一次派单
  `started but is paused (The GitHub Source names no repository.)`、第二次 `is paused (…)`，两次 `pending/` 都为空。

- **`#60` 合并（`00df1a0`，`dispatch: tell a paused deployment apart from a failed start`）**：`service start`
  在 `setup: waiting — repositoryUnset` 时**实例已起来但 exit 3**，`ensureDeploymentStarted()` 原来把非零退出
  一律当"起不来"。现在先探活再看退出码：实例可达 + 输出含 `setup: waiting` → 报 `started but is paused` 并指向
  `deployment setup --project <p>`；可达但其他非零退出 → 报 `manager reported exit <n>`；不可达才 `could not start`。
  三种情形都不写 `pending/`。我的验证：worktree build + `npm test` **504 全绿**；真机复现同一场景，输出与文案逐字相符。
  **我随后又抓到一个洞并派了票**：该判定只在"这次刚起它"时做，实例本来就在跑时 `probe()` alive 直接返回，
  于是 paused 的部署第二次派单会**成功**（我实测 `dispatched bbe5716…` 且 `pending/` 落了文件）。修法：读实例自己的
  `/orchestrator/api/state`（`setup.problem` 非空 = paused），两条路径共用；解析不出来时 fail open。

- **`#59` 合并（`7c45916`，`Fix the refusal-notice crash, target deployments from their checkout, start backends on demand`）**：
  三件事，都是操作者真机踩出来的：①`build/refusal-notice.mjs` 自 `#48` 起就在无参 `resolveRoot()` 上抛错，所以
  每一条"冷安装被拒"的 SPV 通知其实都没送出过——现在收 `--project`（`install.sh` 传 `$PROJECT_NAME`），任何解析
  失败降级为一行 `skipped: <原因>` + exit 0，refusal 仍是 exit 3。②`service` 删掉 `--project`（和 `spv` 同理：部署
  就是你所处的项目 checkout），目标由 cwd 推断、`SPV_QUEUE_DIR` 兜底、`--all` 动全部；39 处教用户敲
  `service … --project` 的文案一并清掉，`restart-all --project` 保留。③`spv` 不再一次拉起所有后端（一份都不起），
  改成派单路径按需启动：`ensureDeploymentStarted()` 用与 `service start` 完全相同的 argv 起实例、等它自己的 URL
  可答，**成功之后**才写 `pending/`（先写后起会被实例启动时的基线吞掉）；失败则不留下任何队列文件。
  新增 `src/spv/service-instance.js`（argv 单一来源）、`tests/test-on-demand-start.mjs`（顺序/失败不留文件/已在跑
  不重启/`spv` 不调管理器）、`tests/test-refusal-notice.mjs`。我的验证：worktree build + `npm test` **504 项全绿**；
  手验无注册表时 `skipped:` exit 0、注册表内有项目时真写出 `outbox/<id>.json`、`service --project` 被拒并指路、
  `/tmp` 里 `service start` exit 2 列注册表、`spv` 里已无任何 `start` 调用。
  **我随后发现并派了收尾票**：`service start` 在 `setup: waiting — repositoryUnset` 时**实例已起来但 exit 3**，
  `ensureDeploymentStarted()` 把它当成"起不来"，文案还是 `could not start`。要改成"先探活再看退出码"，并给出真正的
  下一步（`deployment setup --project <p>`）。

- **`#58` 合并（`aabe316`，`panel: run as its own dsh instance instead of the minimal host`）**：
  独立面板从手工 `node:http` 宿主改成一份自己的 dsh 实例；新增 `preset/panel.patch.yml`（`!!js` 读
  `WHEELCHAIR_PANEL_PORT`，`wheelchair-webui: {background: false}`）、`src/spv/panel-instance.js`、
  `commands/superagent-service.py --mode panel`、`install.sh` 的第五种安装目标 `$DSH_HOME/profiles/panel/`；
  删掉 `src/spv/panel.js`、`panel-shell.js`、`webui/vendor/`。我的验证：worktree 内 build + `npm test`
  **462 passed / 0 failed**；`node tests/test-panel.mjs`（真起实例、临时 DSH_HOME）**31 passed / 0 failed**，
  其中 `the page is the dsh web app mount point`、`the page loads our client bundle`、`the inbox route answers
  200 JSON`、`panel stop closes the port`、`install.sh --check exits 0 after installing the panel`、`a changed
  panel dsh version fails --check` 都过了；`git diff -- webui/lib/client.js` 只有 i18n 两条、三行 CSS、一个
  链接元素；CI `ci` pass、CLEAN；After 截图我逐眼看：真 harness 侧栏 + 我们的四段 + 每行「打开该部署的完整
  UI」。我否决过把 `dsh-superagent` 塞进 panel profile 的提议（那等于再开一份 orchestrator），
  `panel status` 因此只报 port/pid/url/`check: http`/state。
- **`#57` 合并（`09c187f`，`fix(core): fail --check when the built core predates its Rust sources`）**：
  `build/build-core.sh` 编完写 `build/artifacts/core-stamp.json`（源码摘要 + commit + cargo 版本 + 产物
  sha256/size）；`install.sh --check` 先比"戳里的源码摘要 vs 现在 `crates/**`"，陈旧就 FAIL 并打印
  `bash build/build-core.sh`（exit 2），再用 `cmp` 比已装副本；真装在写数据根前拒绝陈旧产物，
  `--allow-stale-core` 只告警。`install-stamp.js` 的 `core` 组件把 `sources` 折进指纹，所以"两份一样旧"
  也不再显得一致——这正是 `#52` 加 `panel.port` 后 `--check` 仍全绿的真因。缺戳的旧 checkout 退化为
  mtime 比较并打一行 note。我的验证：worktree 内 build + `npm test` **465 passed / 0 failed**；给
  `crates/wca-core/src/lib.rs` 加一行注释后 `core-stamp.js check` 退出 3、`install.sh --check` 打出
  `the Rust core artifact predates the current Rust sources`，`git checkout` 还原后回到 0；只 `touch`
  不改内容不算陈旧（摘要只看内容）。合并后我把 `build-core.sh` 丢掉的执行位补回、两个测试夹具里的
  8 空格缩进改回 4 空格。
- **`#55`/`#56` 合并（`30820cd`/`7387131`）**：裸 `service status|start|stop|restart` 改为按 cwd 推断
  部署（认不出则 exit 2 列注册表），`panel.port` 与"PUT `values` 是覆盖补丁"补了回归测试。
  合并时我修了两件事：把 `#56` 的 squash 标题改成它真正做的事（源码里 `panel.port` 早在 `#52` 就在
  schema 里，`#56` 只加测试与文档指针）；我自己关于"部分 PUT 会重置别键"的报告是**误判**，真正的
  症状是产物陈旧（已由 `#57` 修好）。
- **四份部署 + 自动合并开关 + 文档第一批去重（运维，`23aa57e` 之后）**：注册
  `tools/manuscripts_skills`（3083）/`tools/pitfalls-manager`（3084）/`tools/svg_grid`（3085），各自
  进各自 checkout `service start`（当时还要 `--project`，`#59` 起改由 cwd 决定）后 `deployment setup --project` 写进
  GitHub 仓库，四份全部 `runtime: ready`；
  注册 spv 项目 `/home/nihao/bioagentforge` 绑四个 worker；`merge.autoMerge` 从 `false` 改成 `true`
  （`~/.wheelchair-agent/settings.json` revision 3）。同时发现两个设置面 bug 已派票
  （`d15a826a7cda43bf921ddfe7dd8c8ea7`：`panel.port` 不在 `KEY_SPECS` 里所以被当未知键丢掉、部分
  `PUT /wheelchair-settings` 会把没出现的键重置成默认值并记进 `filled`）。

- **Rust 第四步：插口数据面（`#54`, `9c98064`）**：`crates/wca-core/src/hooks.rs` + 子命令 `hooks`
  （`payload|eventId|timeout|cwd|env|record|records|cursor-read|cursor-write|texts`）。搬的是数据面
  （payload 采样、事件 id、超时夹取、cwd/env 推导、`hooks.jsonl` 追加与读取、游标读写、12000 code point
  截断），**执行面留 Node**（spawn/流式/强杀/超时），游标锁与 claim 协议也留 Node。事件表仍在
  `hook-events.js`，二进制不认识事件名。自验：`cargo test --release --workspace` 56 passed；
  `npm test` 446 passed / 0 failed；我自己写的 65 项对比脚本（九个事件 payload、eventId、timeout、cwd、
  env 白名单与凭证过滤、记录字节、游标格式与 claim 幂等）在 `c655edf` 与 PR 之间**逐字相同**（只差时间戳）；
  生产代码 `unwrap/expect/panic` 零命中；`spawn` 仍只有 `hooks.js:622`。已知**既有**抖动（与本 PR 无关）：
  `tests/test-hooks.mjs:435` 的"the timeout bounds the run"在 main 上也会 ~1/8 概率失败。

- **spv 项目 + 面板「项目」段（`#53`, `16d0a97`）**：`<data root>/spv-projects.json`
  （`{version:1,spvProjects:[{root,workers}]}`，坏 JSON 报错且一字不改、相同内容不写盘）+
  `spv-project list|add|remove` + `deployment add --spv`（唯一祖先可推断才自动）+
  `deployment remove` 同步解绑。四条校验都有测试：spv 根不能是已登记 orchestrator 项目、两个 spv 根不能嵌套、
  orchestrator 项目必须在根之下、一个项目只绑一个 spv。面板第四个 section「项目」只读：
  core 路由 `GET /wheelchair-projects`（两宿主都有）+ `src/spv/projects-view.js` 并发探测每份部署
  `GET /orchestrator/api/{state,overview,tickets?state=working}`，**单份 2s 超时**、失败只把那一行标
  `unavailable`、30s 刷新。自验：`npm test` 全绿；临时数据根手验 `add`/幂等/嵌套/worker 当根/`--force`
  五种报错文案；真起面板 3998 + 假部署 API 3084 → `state.kind:"ok"` 带 `running` 与 `queued`;
  截图 `webui/docs/panel-projects-1440.png`。
- **独立面板（`#52`, `25b8e29`）**：`webui/lib/` 里的三个 JSON 路由抽成不 import `@deepseek-ai/*` 的
  `src/spv/panel-routes.js`，新增 `wheelchair-agent panel [start|stop|status] [--port] [--detach]`
  （`src/spv/panel.js`，`127.0.0.1:3080`、`panel.port` 设置键、`<data root>/panel.pid`、自己的
  Host/Origin 栅栏）与 `src/spv/panel-shell.js`（`window.__ModuleLoader__` + 槽位/locale 垫片 + vendored
  React 18.3.1 UMD，`webui/vendor/` 带 LICENSE 与版本 SHA）。**`webui/lib/client.js` 一个字节没改**，
  Before/After 截图在 `webui/docs/panel-standalone-{before,after}-1440.png`。`service open` 只开面板、
  `service status` 分列面板与部署、`service stop --all` 不停面板。后台行为（轮询/自动合并/归档/提醒/
  hook runner）**故意留在 dsh 插件宿主**。我的自验：`npm test` 全绿；真起面板 3999 端口 →
  `/client.js` 与仓库文件 `cmp` **字节一致**、`/` 200、`/vendor/react.production.min.js` 200、外域
  `Origin`/伪造 `Host` 都 403、`GET /wheelchair-settings` 里 `effective` 有 `panel.port: 3080`、
  `PUT` 写入 + stale revision 409、`panel stop` 后端口释放。
- **每份部署自己的仓库（`#51`, `315b17f`）**：注册表条目加可选 `repository`（`deployment add --repo`
  或从项目 checkout 的 GitHub origin 推断，https/`git@`/scp 三种写法），`deployment list` 显示；
  新增 `deployment setup --project <p>`：走实例面板 API（loopback + `x-orchestrator-request: 1`，
  无 token）写 `source:github`，PUT 后轮询 `GET /orchestrator/api/state` 直到 setup 重新 configured
  （默认 90s/2s）；`service start` 成功后若 setup 为空就给一行指路。我的自验：`npm test` 368 全绿；
  手验 `--repo` 推断、冲突报错指路 remove/add、非法 repo 与无 origin 的明确报错；`DEPLOYMENT_USAGE`
  首行漏 `setup`（已在 `#52` 顺手修）。
- **`spv` 去掉假语义（`#50`, `31c105e`）**：`spv` 是整台机器唯一的会话，`--project`/`--all` 一律
  UsageError；启动前启动每份已注册部署的后端并清掉继承来的 `SPV_QUEUE_DIR`/`DSH_SUPERAGENT_STATE_DIR`；
  注册表缺失只打一行 note 不阻断；`mergeNoticeText` 打出的冷安装配方改成 `--project` 形式。
- **SPV 起不来（dsh schema 子集）+ 启动器保活（`#49`, `6dde246`）**：`src/spv/tools.js:285` 的
  `project: { type: ['string','null'] }` 用的是 type 数组，而 dsh 只接受单个 type 字符串，整份 preset 在
  `failed to create agent` 时被拒（`#48` 的 `1ba0587` 引入）——改成 `oneOf: [{type:'string'},{type:'null'}]`。
  `tests/test-preset.mjs` 新增 schema 子集 walker（`type/oneOf/properties/required/additionalProperties/
  items/enum/const` + 四个注释键，递归 `properties`/`items`/`oneOf`），把回归挡在测试里。
  另修启动器：`#48` 后裸 `service status`/`start` 必失败（无 `--patch` 匹配 / `UsageError`），
  `preset/spv-launcher.sh` 于是每次都报 "superagent did not start"。现在 `commandService` 在既无
  `--project` 也无 `--all` 时先用 `ownDeployment()`（读 `SPV_QUEUE_DIR`，与 `restart-command.js` 同一套）
  反查本进程所属部署；`wheelchair-agent spv` 会把该变量导出给启动器，所以启动器裸跑 status/start 就落在
  自己那份实例上。没有身份的普通终端行为不变（裸 start/stop 仍 exit 2，测试 `test-deployments.mjs` 未动）；
  直接敲 `spv` 时如实报告"不知道属于哪份部署"（`#50` 之后启动器回到薄壳，`spv` 本身不再带部署身份）。
  验证：`npm test` 63 passed / 0 failed（`test-deployment-instance.mjs` 新增假 python3 记录器，
  断言 `--patch`/`--queue-dir` 指向 alpha、`--project` 压过环境、匿名 start 不触达 service manager）；
  冷安装后 `SPV_QUEUE_DIR=… spv --version` 自动起后端并打印 `superagent: ready`；
  `wheelchair-agent spv --project tools/wheelchair-agent` 在 tmux 里正常渲染 SPV TUI（状态行 `SPV`，
  无 schema 错误、无 superagent 警告）。
- **去单部署（`#48`,`1ba0587`）**：注册表成了唯一来源——`resolveRoot`/`resolveRoots` 删掉 legacy 回退、
  `install.sh --project` 必填（唯一推断是 checkout 唯一对上已登记部署）、`service` 要 `--project`/`--all`
  （裸 `status` 例外）、`spv` 三级推断不再默认 `tools/wheelchair-agent`、watcher 认不出自己就什么都不轮询、
  `deployment remove` 删最后一条要 `--force`、`migrate` 只剩"认领旧安装"。`restart-all --all` 改成逐份
  stop → 等 lease → 装一次 `install.sh --project` → 逐份 start（原先那条计划里是裸 `install.sh`/裸
  `service start`，真跑会停光起不回）；`--all --dry-run` 需 `--detach` 才出计划。三轮自验：第一轮抓到
  `--all` 的洞、第二轮抓到 dry-run 的 `preflight(detached:false)` 回归、第三轮全绿；基线 355 → **367 passed
  / 0 failed**，CI pass，+1578/−465。
- **一仓一部署 stage 2 第二片（`#45`,`d9115a5`）**：`restart-all --project <p>` 与
  `/restart-wheelchair-agent --project <p>` 只停/起那一份实例、不跑 install、只 resume 该部署自己的会话
  （`--session` → 该 stateDir 的 `deployment-session.json`，**绝不**读全局 `~/.dsh-tui/resume.txt`）；
  实例匹配抽成纯函数 `selectInstanceProcesses()`（profile + `--patch` 双条件）；`service status` 在多份部署时
  追加 `deployments:` 段。我手验纯函数：a.yml → 只有 a 那一个 pid、旧无 patch 服务 → 只有旧 pid、
  `dsh plugin` 与别的 profile 都不命中；`npm test` 373 PASS/0 FAIL。stage 2 到此完成，剩下的是操作者起第二个实例。
- **Rust 核心第三步（`#47`,`a7147ff`）**：`settings` 的数据模型搬进 `wheelchair-agent-core`（新 `settings`
  子命令：键表/默认值、`filled` 只补一次、合并优先级、校验、`revision` 语义），`src/shared/settings.js` 只剩
  文件与 HTTP 面 + `runCore(['settings'], …)`；`webui/lib/*` 未动。门：`tests/test-settings.mjs` 零改动、
  `npm test` 377 PASS/0 FAIL、`cargo test` 46 passed。我另做了逐字对比：`defaultValues()`、缺键
  `settings.json` 的解析结果、写回字节、stale-revision 与非法值的错误文案，改动前后 **IDENTICAL**。
  注意：装之前要先 `bash build/build-core.sh`（`install.sh` 从不跑 cargo）。
- **一仓一部署 stage 3（`#46`,`e32b0e6`）**：收件箱 watcher 只轮询本实例注册表条目对应的项目（归属靠
  `queueDir` 对上运行实例、`src/spv/ownership.js`，读不到注册表就退回旧的全量行为并记一行降级），别家项目
  的 PR 不再被重复 `pull`/发通知；审查别家 PR 的结果以 `kind: "review"` 消息转发到**拥有它的**部署队列
  （`thread: inbox-<pr>`、稳定 id 幂等），接收侧注入文本标明"转来的审查结论"。`npm test` 377 PASS/0 FAIL。
  一仓一部署三阶段到此全部实现。
- **一仓一部署 stage 2 第一片（`#44`,`a83f2b5`）**：每部署一份实例 overlay
  `<data root>/deployments/<slug>.yml`（端口 + `dsh-superagent` 的 stateDir + `wheelchair-spv` 的 queueDir），
  `deployment add`/`install.sh --project` 共用 `renderInstance()`；`writeInstance()` 只在文件不存在时创建。
  `service … --project <p>` 按注册表找实例文件、端口、会话（`wca-<slug>`）与日志，只动那一份；当时不带
  `--project` 仍沿用旧行为（`#48` 已改成必须 `--project`/`--all`）。`commands/superagent-service.py` 的进程匹配从 profile 细化到「profile + `--patch` 文件」。
  我自己验：`dsh --profile superagent --patch <实例文件> --dump-config` 真的把 `port: 3099`（516 行）、
  `stateDir`（1283 行）、`queueDir`（1484 行）套进去了；`deployment add` 幂等、`--queue-dir` 不一致
  `exit 2`、手改注册表 `exit 1`；`npm test` 368 PASS/0 FAIL。
- **一仓一部署 stage 1 收尾（`#43`,`07c9b24`）**：注入器改用 `resolveRoots()` 每轮解析**所有**部署队列
  （显式 `queueDir`/`$SPV_QUEUE_DIR` 仍然独占一根），去重身份是「队列根 + 文件名 + thread」、每根各自取基线，
  新 `deployment add` 的部署在运行期被接上且不重放积压；`spv_status` 按部署分组（`project` 参数只看一份）；
  当时注册表不存在时输出与旧版逐字相同（`#48` 已改成给出指路错误）。我实测：三个根（两个部署 + 旧规则根）各投一条 reply → 三条都注入一次，
  随后再向其中一个队列追加一条 → 也注入，共 4 条不重复。
- **一仓一部署 stage 1（`#42`,`4a24e4f`）**：注册表 `~/.wheelchair-agent/deployments.json`（项目 → 部署，
  坏文件报错且一字不改、原子写入）+ `wheelchair-agent deployment list|add|remove|migrate` +
  `dispatch`/`spv_dispatch` 按注册表写对应部署的队列（缺条目报错并指路 `deployment add`，绝不自动建）+
  `install.sh --project` 装成功后记账（`--check`/`--fingerprint` 只读）。当时注册表不存在时行为逐字不变，
  所以升级本身不改变任何现有行为（`#48` 已翻转：注册表是唯一来源）；`deployment migrate` 认领旧安装。
- **交付后自动合并（`#41`,`82b0d3d`）**：内建效果 `builtin:autoMerge` 挂在 `ticket.delivered`，用
  `work-plan` 找到工单 clone → 分支名 + `remote.origin.url` → `gh pr list --head <branch>` 反推 PR；
  五道闸门（唯一 open PR 且 head 匹配 / 非 draft / `MERGEABLE` / `statusCheckRollup` 非空且全 SUCCESS /
  files 不含 `ARCHITECTURE*`、`PROGRESS.md`、`INSTRUCTIONS.md`）全绿才 `gh pr merge --squash --delete-branch`；
  120s 逐项超时、内存幂等、`merge.autoMerge` 默认 `false`。**没有 CI 的仓库（如 dsh-superagent）永远不会被合。**
- **重启恢复错会话（`#36`,`19e71c4`）**：`/restart-wheelchair-agent` 现在按**发起命令的会话**恢复
  （命令插件取 `invocation.agent.session.id` → CLI `--session`），`~/.dsh-tui/resume.txt` 降级为兜底；`releaseSession`
  只对**重启链内**的 holder 发信号（`holderInRestartChain` 走 `/proc` 祖先链），另一个终端占着会话时
  **不抢占**、有界等待后开新会话并说明。`tests/test-restart.mjs` +182 行（含外来 holder 断言 `kill` 零调用）。
  **装完才生效**（`cli.js`/`src/spv/**` 随冷安装）。
- **压缩策略2（`#34`,`1ae93c0`）**：SPV preset 的 `compaction-basic` 改为 `auto: false`（行保留，作为不部署
  billion-context 的兜底），`command-compact`（`/compact`）与 `tool-result-pruner` 保留；`tests/test-preset.mjs`
  新增一条读**渲染后 YAML** 的断言（`auto: false` + 两条旧行仍在 + isolate realm 不变）。`npm test` 247 PASS。
  配套的 `dsh-superagent` 侧已在前一笔（`#2`,`94e6a77`）关掉 worker/router preset 的自动压缩。
- **Rust 核心第二步（`#33`,`5c151a4`）**：`queue`（`queue-op`：目录布局、pending 顺序、读、原子消费 rename、
  `.bad` 隔离与 EXDEV/EPERM 回退、outbox 写入）与 `schema`（`schema-check`：`object()` 的 `key:` 前缀与
  `safeParse` 的错误文案逐字保留）搬进同一二进制；`runCore` 收进 `queue.js`（`install.sh` 只拷它一个文件）；
  `serde_json` 开 `float_roundtrip`（>2^53 的数字与 `JSON.parse` 一致）、outbox 保持 Node 的 umask `0o644`。
  parity 门：`test-work/hooks/inbox/settings/home` 五个套件**零改动**；`cargo test` 34 passed、`npm test` 246 PASS。
- **去掉 SPV persona（`#32`,`ac916b4`）**：`preset/agent.cordis.yml` 的 `persona` 行整段删除，SPV 的系统
  提示词与普通 dsh 会话一致；派单契约（不自己实现、交付走 `spv_dispatch`、不等不轮询、复用 thread、
  插件/面板传 `cordis`、只转述 worker 说的）搬进 `spv_dispatch` 的工具描述；新增 `tests/test-preset.mjs`
  当防回归门，并进了 `npm test`。
- **Rust 核心第一步（`#31`,`54013f0`）**：回收计划搬进 `wheelchair-agent-core`（`work-plan` / `schema`
  子命令，envelope + 稳定错误码，输入全走 `Result`，畸形 stdin 不 panic）；`build/build-core.sh` 出产物、
  `install.sh` 拷到 `~/.local/bin` 并用 `cmp` 校验、CI 先 build 再跑 `cargo test`；parity 门是
  `tests/test-work.mjs` 零改动 + `work gc --dry-run` 输出逐字一致。
- **HARNESS 整理（第二批次）**：`docs/{hooks,restart,spv-source,work-gc}.md`、`preset/README.md`、
  `webui/README.md` 全部移入 `ARCHITECTURE/`（webui 拆成 `index/settings/hooks/screenshots`）；
  操作者删掉的 `docs/delivery-target.md` 不再保留副本，其中仍然成立的六条约束落进 `ARCHITECTURE/preset.md`；
  新增 `boundaries.md`；
  `ARCHITECTURE.md` 13.9KB → 5.4KB，细节全部下沉到分册；`layout.md` 补「当前目录布局」并修正
  「两个路由」的旧说法；仓库内旧路径引用全部重指（17 个文件、`src/` 与 `install.sh`、`commands/prepare.sh`、`tests/`、`ARCHITECTURE/` 都有），`webui/package.json` 去掉已不存在的 README；
  `AGENTS.md` 的 `<20kb` 改为 `<10kb`；R2 历史夹具的路径与本仓现状对齐。证据：`npm test` 全绿。
- **插口 stage 3（`#30`,`35be1f5`）**：面板第三段「插口」——事件含义/行/最近 5 次执行/可复制的
  `hook prompt`，内建行改名走 revision 检查的同一 PUT，面板不执行脚本。
- **面板（`#27`）**：960→1200px 共用宽度变量；收件箱去掉 104px 日期栏、时间进每封信；`fluid` 重做材质
  （色调洗 + 发丝边 + 两层阴影 + 挂载即播的错峰入场），`minimal` 严格静止。
- **插口 stage 1（`#28`, `27d4463`）**：8 个事件 id、7 条内建行、脚本执行（stdin JSON + `WCA_*` 白名单、
  超时/截断/串行/软失败）、cursor 去重、`records/hooks.jsonl` 记账、`hook prompt` 生成可复制提示词。
- **插口 stage 2（`#29`, `2788bbc`）**：service 侧唯一 runner；队列 acknowledgement/reply/notice、
  收件箱 approved/issue/merged、prepare 与 dispatch 的 spool 全部接线；`hooks.intervalSeconds`；
  核心路径先完成，hook 只记录、不阻塞。
- **orchestrator 自压缩**（dsh-superagent `6aec7c5` 本地）：`eval.compactRatio` 0.2 + 60s 滞回，只对主 Session，
  失败软；`lib/` 已 build，服务重启后生效。
- **数据根 / 冷安装 / 重启链**（`#21`/`#22`/`#24`/`#25`）：`~/.wheelchair-agent` 一次性迁移 + 票 clone 守卫；
  `install.sh` 冷安装 only（占用 `exit 3` + 一条 notice，`--check` 只读 `exit 2`）；`/restart-wheelchair-agent`
  同终端 `--resume` 拉回会话、`session release` 清租约。
- **收件箱审查史恢复**：12 条历史 review 按 `recovered: true` 写回（8 条原话 + 4 条只剩决定），备份在
  `~/.wheelchair-agent/records/inbox-backup-20261116T155846/`。
- **技能安装**：`~/.dsh/skills/` 四个（`agent-tool-design` / `cordis-plugin-development` / `harness-guide` /
  `pitfalls-manager`）；`tools/HARNESS-guide` 新增 `install.sh`（校验 dsh 要求的小写 kebab 名字，`--check` 只读）。
- **HARNESS 整理（本批次）**：`ARCHITECTURE.md` 修子命令表/目录树/参考索引、面板一节砍到边界、新增 hooks 三原则、
  已定型表格改为指向 `decisions.md`；`ARCHITECTURE/layout.md` 补 `install.sh` 契约与 tests 清单；
  `ARCHITECTURE/decisions.md` 新增 5 条定案并更正 2 处失真；`PROGRESS.md` 重写为快照。
- **pitfalls-manager 首次按 v13（issue-first）真实跑通一轮**：`pitfalls-manager` 升到 v13（`record` 不再接受
  `docs/PITFALLS/*.md` path 形态，报告入口是**目标仓库**的 GitHub issue；旧 path 轮次只读兼容），本仓 skill 已更新。
  `c7795a8` 修掉真正的卡点：受管 worker 模板让人把坑报到**工具仓库** `nihaoWX/pitfalls-manager`，改成"待处理 =
  本项目仓库 open 的 `[pitfall:blocker]`/`[pitfall:suggestion]`"。第一轮：issue
  [#67](https://github.com/nihaoWX/wheelchair-agent/issues/67)（migrate 用例会真的在宿主机 3082 上拉起实例）
  → `#68`（`208605f`：动态端口 + 假 service manager + 3082/tmux 现场守卫）→ 账本 `wheelchair-agent:R5`（`4ddfb0e`）
  → issue 关闭。我按新机制自己 `query` 反查到 `[R5-F1]`/`[R5-F2]`，实测"跑完 3082 与 tmux 不变"。
- **pitfalls 第二轮**：issue [#69](https://github.com/nihaoWX/wheelchair-agent/issues/69)（`tests/test-deployments.mjs`
  每次白等 90 秒——负例子用例靠耗尽 `deployment-setup.js:32` 的 90 s 默认超时"通过"，而它断言的那句
  `dispatch settings could not be completed … policy write failed` 也是超时后才出现）→ `#70`（`5503fe5`）：
  三个 `deployment setup` 调用统一钉 `FAST_SETUP_ENV`（300 ms / 50 ms）、负例加"耗时 < 2 s"断言、整份文件
  加 15 s 上界，**文件从 94.1 s 降到 4.3 s**；顺带删掉 `docs/PITFALLS/round-data/R5/`（无 `meta.toml` 的改名
  残留）。账本 `wheelchair-agent:R6`（`code_after` 见 round），我的验证：`npm test` 495 PASS / EXIT=0、
  `time node tests/test-deployments.mjs` = 4.3 s、账本 `query` 能查到 R5+R6。
  另：R5 当初交的是 `repro.sh` 而非 `test.py`，`check` 因此一直给一条"run_before 指向的旧轮次没有可跑证据"
  的非阻断提示；我补了 `docs/PITFALLS/round-data/wheelchair-agent:R5/test.py`（薄壳跑 `repro.sh` 并透传退出码，
  4.5 s 通过），`check` 现在完全无声。
- **pitfalls 第三轮**：重装后启动四份部署时 `node src/spv/deployment-policy.js audit` 抓到 3083/3085 是
  "注册过、从未 setup"——`#64` 的派单前补齐只接了 `ensureAllowed()`，`executor.prepare` 仍为空，于是
  "注册 → 直接派单"会在没 clone 的空目录里跑任务。我先就地 `deployment setup` 补了这两份（audit 变空），
  再开 issue [#71](https://github.com/nihaoWX/wheelchair-agent/issues/71) → `#72`（`d139187`：
  `ensureDispatchAllowed()` 在 `ensureAllowed()` 之后也 `ensureExecutorPrepare()`，两条 note 合并、失败按
  phase 给不同建议、仍"Nothing was queued"；三条新测试）→ 账本 `wheelchair-agent:R7` → issue 关闭。
  我的验证：`npm test` 495 PASS / EXIT=0；**mutation 检验**——把 prepare 那行换成空实现，新测试立刻红
  （`did not match /note: filled the empty executor.prepare/`），改回即 `ok`；R7 的 `test.py` 三族全过（1.85 s）；
  账本 `check` 无声。

# In Progress

- **下一次冷安装**（已装副本停在 `f8bd82c`，`#82` 的 `restart/` 拆分与 `#83` 的 `webui/src` + 生成步骤都还没进去）：
  退出 SPV → `wheelchair-agent service stop --all`（`--all` 连面板一起）→
  `bash install.sh --project tools/wheelchair-agent` → `wheelchair-agent service start --all` →
  `wheelchair-agent spv`。装前跑 `install.sh --check`；装后核 `wheelchair-agent profiles check`、
  `panel status`（`drift: none`）、`deployment list`（四份 `profile=wca`）、以及在 `/tmp` 里跑
  `wheelchair-agent --help`（能暴露新子册缺失导致的 `MODULE_NOT_FOUND`）。
- **下一批可维护性批次**：只剩 **P5（文档瘦身）**——`PROGRESS.md` 已 62KB（规则要求它只是状态快照）、
  `ARCHITECTURE/decisions.md` 已 43KB（该按主题拆册，像 `hooks/`、`restart/` 那样）。P1–P4 已合并。
- **`INSTRUCTIONS.md` 已对齐，没有待派的产品票**：`### spv_dispatch`（相同 superagent profile、不同实例）、
  spv/orchestrator 项目、profile 与实例、实例-orchestrator 项目保护机制由 `#64`–`#66` 落成；「项目」页要看的三样
  （spv 路径 / 绑定的 orchestrator 项目 / 正在跑的工单）在 `#53` 就已全部渲染——`webui/lib/client.js` 的
  `wca-project-running` 列表逐条打印 `ticket.title`（缺标题时退回 `ticket.id`），数据来自
  `src/spv/projects-view.js:67 runningTickets()`。我曾在 Known Issues 里记过"只显示数量"，那是看错旧截图，
  已于 2026-11-27 核实并删除。
# Known Issues

- **没有任何部署在跑的时候，`merge.autoMerge` 不会发生**（实测：PR #81 CI 绿、`MERGEABLE`，因为面板与
  四份部署全停，`ticket.delivered` 这个钩子没有宿主触发，PR 一直 OPEN，最后是我手动 `gh pr merge` 合的）。
  同一原因也意味着收件箱轮询、冷安装提醒在此期间都不工作。这不是 bug，是"钩子住在部署宿主里"的直接后果；
  但与"自动合并"这个承诺放在一起容易让人以为合并坏了。

- **宿主环境的 systemd 在崩**：`dmesg` 记录 `systemd-logind / systemd-resolved / systemd-timesyncd` 在开机 191 秒
  时 SIGABRT（WSL2 时钟跳变），logind 一崩就销毁 session scope。这是这一夜服务"静默死亡"的宿主级原因；
  `wsl --update` / 避免宿主睡眠是待试项。
- **`service-detach` 票被停**：它的 e2e 反复杀掉真服务（在自己的 e2e 里对真进程表动手）。成果留在
  `~/.dsh/state/superagent/work/service-cgroup-detach-0343d962753e/`（`M commands/superagent-service.py`、
  `M tests/test-restart.mjs`、`?? .e2e-detach.sh`、`?? docs/service-cgroup.md`）。重派时必须禁止任何基于
  `/proc`、tmux、端口的实时探测。
- **dsh-superagent 没有 HARNESS**：dsh-superagent 的 `docs/007-architecture.md`（71KB）在充当 ARCHITECTURE，渐进式披露失守。
  拆分前必须先改 `tests/docs.spec.ts` 里硬编码的 `docs/007-architecture.md` 路径。
- **worker / router 两个 preset 的 bili 工具待实机确认**：`INSTRUCTIONS.md` 的「压缩策略2」要求 worker、orchestrator、
  spv 全部交给 billion-context。三处策略1 已关（`dsh-superagent` `#2`、本仓 `#34`），SPV 会话本来就在用
  billion-context；worker/router 的 preset 里**没有 bili 的行**（bili 只往四个内置 preset 注入），工具可见性靠
  `dsh-superagent` `#3`（`c79f104`）的 `BILI_TOOLS` + `allowTools()` 解决——它放宽 `tools.restrict` 的白名单，
  插件不在时白名单与旧版完全一致。`#3` 随下次冷安装生效，**要等下一次真派单在 worker 工具表里看到
  `compress`/`acp_status` 等六个工具**才算验证完成。
- **冷安装现在多一步前置**：`install.sh` 需要 `bash build/build-core.sh` 的产物，所以装的人要有 cargo +
  crates.io。这与"面向大众一键安装"冲突，发布前必须改成按平台预编译产物（`dsh` 的做法：按平台拆包 +
  `os`/`cpu` 门禁）。
- **平台写死**：`src/shared/queue.js` 的 `CORE_BINARY` 与 `install.sh` 的 `CORE_ARTIFACT_REL` 都写死
  `linux-x64`；多平台前要改成按 `process.platform` / `process.arch` 拼名。
- **"待冷安装"判定依赖戳**（`#39`）：`install.sh` 写 `<data root>/installed.json`，`--check` 与 `spv`
  的 `detectInstallPending` 共用同一指纹（preset 注释不敏感、块标量逐字保留）；没戳的老部署仍按旧行为提醒一次。
- **直接敲 `spv` 没有部署身份**：`~/.local/bin/spv` 装的是渲染过的启动器本身（不是
  `exec wheelchair-agent spv` 的薄壳），所以直接调用时环境里没有 `SPV_QUEUE_DIR`——启动器无法反查会话属于
  哪份部署，只能如实提示改用 `wheelchair-agent spv --project <p>`（见 `ARCHITECTURE/cli.md`「保留独立命令名」）。
  两条路二选一：把 `spv` 改成薄壳（则必须在项目目录里或带 `--project` 才能起），或让启动器在只有一个注册
  部署时也直接用它（与 `#48`「不猜默认部署」冲突，需操作者定夺）。
- **HARNESS 里仍有规则重述**：一次全树审计量到 14 条规则、66 处出现（47 处在 `ARCHITECTURE/**`、
  19 处在代码与 UI 文案），去掉 11 处合法指针后还剩约 55 处重述（此前记的"23 处"漏了文件内重复）。
  单一出处已定：冷安装契约 `layout.md`、面板必须是真包 `webui/index.md`、受管 AGENTS.md 六条 `preset.md`、
  队列 rename 协议 `spv-source.md`、不动线上服务 `restart/lease.md`、`queueDir ≡ <stateDir>/spv`
  `deployments.md`、重启顺序 `restart/order.md`、`delivered` 非终态与内建行 `hooks/contract.md`、
  revision/409 `webui/settings.md`、一个 hook 读者 `hooks/runtime.md`。清理按这份清单逐条做。
  **第一批已收**：`preset.md` 的「重启整套部署」整段（约 2.2KB 重述，且里面"`resume.txt` 是唯一来源"
  自 `#36` 起已作废）换成三行指针 + 两条易错提醒；`webui/index.md` 的路由清单从"三条"改成四条并指向
  `src/spv/panel-routes.js`，`hooks.md` 拆分后遗留的"面板段"歧义也一并改准。
- **编译产物曾可能比源码旧而 `--check` 看不出来**（`crates/**` 在 `#52` 加了 `panel.port`，checkout 的
  产物是 12 小时前编的，装好的二进制因此不认识这个键）——`#57` 已修：产物戳 + 三道关。以后改过
  `crates/**` 仍要记得 `bash build/build-core.sh`，但现在忘了会被 `--check` 与真装拦下。
- **文档里仍有约 55 处规则重述**（见上一条），`#56` 已把 8 处代码注释指针改到
  `hooks/{contract,execution,runtime}.md`；只剩 `src/shared/hooks.js:4` 一句"`ARCHITECTURE/hooks.md`
  是完整说明"改成了指向 `hooks/` 四册。

# Next Steps

0. **P3（可维护性的下一批，操作者已授权"后面自动都完成"）**：`webui/lib/client.js`（5,958 代码行、0 export、
   整块一个闭包）拆成 `webui/src/*` + 新增 `build/build-webui.mjs` 生成 `webui/lib/client.js`
   （产物带 `GENERATED` 头，`--check` 比对），要求前后截图对比、渲染行为零变化、`install.sh` 两张拷贝表同步。
   之后是 **P4**（守卫：行数/export 预算、单一真源 grep、生成物头校验）与 **P5**（本文件与
   `ARCHITECTURE/decisions.md` 瘦身：前者 55KB 大半是历史 Completed，按规则应是状态快照）。
1. **`#82` 的缺口**：restart 的"步骤序列 golden"没交付。补三场景（单部署 / `--all` 含面板 / 某环节失败）
   的步骤序列断言，防止将来再拆再漂；同时保留 `plan.js` 的纯度断言（不 spawn、不写文件、不发信号）。
2. 重派 `service-detach`（带禁令：禁止实时探测 `/proc`/tmux/端口），并把 `service open` 作为最后一步并入
   `/restart-wheelchair-agent`（见 `docs/PITFALLS/dsh-web-panel-token-is-per-instance.md` 的「改法」一节）。
3. 建 `dsh-superagent` 的 HARNESS 脊梁（`ARCHITECTURE.md` + `core/executor/sources/panel/operations/modules/tests`），
   把 007 拆开并 repoint `tests/docs.spec.ts:17-38`；顺带把两个压缩设置做进面板。
4. 冷安装一次让 `#79`/`#80`/`#81`/`#82` 生效（`installed.json` 现在停在 `f8bd82c`）：`service stop --all` →
   退出 SPV → `bash install.sh --project tools/wheelchair-agent` → `service start --all` → `spv`。
   装完核 `install.sh --check`、`wheelchair-agent profiles check`、`panel status`、从 `/tmp` 跑一次
   `wheelchair-agent --help`（验证子册在 preset 目录里可解析）。
