# Current State

- **一个入口**：`bin/wheelchair-agent.mjs`（路径解析 + 子命令表）→ `src/cli/` 分册；`src/{shared,spv}` 是纯
  函数库，Rust 核心独立进程（`build/artifacts/…-linux-x64`），无 JS 兜底。
- **一仓一部署**：`deployment`/`spv-project` 注册表；派单前必须写对 `policy.sources.spv.allowed` 与
  `executor.prepare`（`#64`），项目路径唯一归属、判等用 `realpath`（`#66`）。
- **四份自建 dsh profile**：`wca`（部署 + 面板）/ `wca-spv-tui` / `wca-spv-web` / `wca-subspv`；
  `profiles sync|check` 渲染与校验，数据根按 `--home` 隔离（默认 `~/.wheelchair-agent`）。
- **面板**是 Rust 进程 `wheelchair-agent-panel`（axum + maud + vendored htmx，SSR，默认 3086，只绑本机，
  token/cookie + CSRF + gzip）；dsh 侧只剩 103 行 `webui/lib/client.js` 用 iframe 嵌它。
- **流程**：SPV preset 纯增量（普通 dsh 会话 + `spv_*`）；hooks 三事件 + 两个 `ticket.delivered` 内建效果
  （归档、自动合并）；inbox 轮询部署上的 PR；重启链固定五步。
- **4 种 agent**：spv / **subspv**（自建、一项目一个会话、完全权限、只能被 `spv_dispatch_subspv` 唤醒，
  `question`(1h)/`report` 两级消息，自己审查合并 PR）/ orchestrator（superagent 原生，薄）/ worker。
  仓库那一层叫 **subspv 项目**（`#99`）；内部键 `workers` 与 `--orchestrator` 别名保留。
- **记忆**：自托管 Hindsight（docker `127.0.0.1:8888`）只给 spv 与 worker 挂——靠 `optInPaths` 划界，
  orchestrator 与面板天然在外（`docs/setup/hindsight.md`，`#95`）。
- **HARNESS**：`ARCHITECTURE.md` 只留定义与索引，细节在 `ARCHITECTURE/*.md` 与 `decisions/<主题>.md`；
  `tests/test-guards.mjs` 把模块体量、单一真源、生成物、安装拷贝表、文档体量变成守卫。

# Completed

- `#107`/`#108` 失败不许静默 + prepare worktree：收件箱轮询读本部署 loopback API，`failed report` 或「ended
  无 report 且 reason 是中断」→ **先**写 `wca-box` anomaly（写不进就下轮重试）→ 再投递 `kind: failure`
  （`source: spv|subspv:<queueId>`），`ticketId+assignmentId` 双道幂等、投递失败留 `open` 等 `remind`、
  `seen` 游标按 `updatedAt` 跳过未变工单（实测首轮 5 条真失败全落库、第二轮 0 次详情）（`38a140f`）；
  worktree 模式（`WHEELCHAIR_PREPARE_MODE=worktree`，只对 `research/*`）拒绝一切歧义、`mkdir` 原子占位、
  从不 `git worktree prune`、分支留证据，未跟踪 `AGENTS.md` 用带变体标记的一对 exclude 行隐藏并在 cleanup
  逐字节还原（文件原本不存在则删回不存在）（`cbcb358`/`393d7a2`）
- `#99`–`#105` subspv 四批：改名（`dc45246`）→ 队列与协议（`<stateDir>/subspv/*` 全走 Rust `queue-op`、
  每 spv 项目 2 槽、四个工具、两个插口事件；`136dd60`/`d068d7a`）→ 宿主 profile `wca-subspv` + `subspv-watch`
  + `subspv start|stop|status`（端口 3100–3199；`34b4692`/`d5436d8`）→ 3b 消费循环（`pending/` → claim →
  `ask` → 关闭 → 提升，失败留证据仍提升、无 `report` 写"没回话"、`question` 到期催一次，派活前按需起宿主；
  `10cbd76`）；`wca-box` 第一批（`box.jsonl` + id 游标：`reopen` 摘掉 id 好再提醒一次、`unresolvedAnomalies`
  数全箱、`detail` 截 1 KB；`wca_box`/`wca_box_resolve` 双端注册 + CLI；`893e2e1`）
- `#97` 收件箱列表/卡片对齐原版：按天分组 + 日期栏、四段计数 + Refresh、**服务端**过滤、`+N −M K files`、
  描述折叠并渲染 Markdown（零依赖、转义、只放行 http(s)）（`b8081b4`）
- `#96` `profiles` 把手工装的插件当"用户的东西"：`check` 只在模板行缺失/乱序时报 problem、多出的报 note，
  `sync` 写回模板行 + extras 并保留用户加的字段（`7aa92ad`）
- `#95` 自托管 Hindsight：`install-hindsight.sh` + `docs/setup/hindsight.md`——镜像钉 `1.3.0`+digest、
  `.env` 600、插件只进 `wca`/`wca-spv-tui`、`coding-agent.json` 由部署注册表推导并带反向闸（`b271534`）
- `#93`/`#94` Rust 面板入装并回落原版：panel 与 core 同目录、一份 `core-stamp.json` 管两个二进制、
  `install-stamp` 五项；`webui/src/`、生成链、`css_drift`、G3/G4 全删（+322/−15,392）；外壳 `head → nav`、
  `data-wca-style` 读设置、iframe 补 `allow-popups`、项目页三端点并发、文案进 `copy.rs` + `?lang=`
  （`44d1cf3`/`51c7670`）
- `#90`–`#92` Rust 面板三步：`crates/wca-panel` 骨架（token/cookie + CSRF + gzip，3086）→ 四页与两件写操作
  （设置走 `wca-core` specs/revision、409、只写差值）→ 接进 dsh（section 换 iframe、`appendReview` 拆写入/投递、
  审阅决定经 `records/review-notices/<id>-<index>-<kind>.json` 幂等交回、`panel.uiPort` 与 `panel ui`）
  （`87efdcd`/`61e1077`/`b644b19`）
- `#83`–`#89` 可维护性批次：`webui/src/` 18 模块 + 生成器（`c2dd14c`）、P4 四条 CI 守卫 + 21 条预算
  （`66c078f`）、决策册拆六册 + `PROGRESS.md` 压快照 + G5（`a5074d9`）、restart 五步 golden（`08dc4fd`）、
  产物 233,863 → 184,179 B（`660b667`）、`service detach` 与重启链末步 `service open`（`444e98f`）
- `#79`–`#82` 机械拆分：五个膨胀文件（`6b9a97c`）、`test-panel` 按 `wca` 找宿主包 + `check` 遍历（`837fdad`）、
  restart 拆七册 + 23 导出显式门面（`d6a099a`）、删退休键 `panel.profileFrom`（`11c3b5a`）
- `#73`–`#78` 术语与 profile：orchestrator 项目改名（`4abd36b`）、profile 拆两种交互形状（`c6c71b4`）、
  `wca-tui` → `wca-spv-tui`（`fd195dd`）、浏览器形态 SPV + `spv.surface`（`d9e465c`）
- `#42`–`#66` 一仓一部署、路径唯一归属、派单前 admission、面板改独立 dsh 实例、核心产物戳、暂停部署拒绝派单
- `#21`–`#41` Rust 核心三步、压缩策略、自动合并、重启恢复、数据根、冷安装、hooks 三阶段、面板
- 更早：技能安装、pitfalls v13 首轮、HARNESS 第一/二批（见 git）

# In Progress

- **subspv 批次 3c**：让 subspv 自己审查合并 PR（不走部署宿主的 `builtin:autoMerge`）。

# Known Issues

- **没有部署在跑时 `merge.autoMerge`、inbox 轮询、冷安装提醒都不触发**：钩子住在部署宿主里，不是 bug，
  但和"自动合并"的承诺放在一起像坏了。
- **自动合并会赶在评审之前进 main**（`#101`/`#102` 各一次）：绿只覆盖被走到的分支，我必须在合并后也读新分支。
- **宿主 systemd 在 WSL2 时钟跳变时 SIGABRT**（logind 一崩就销毁 session scope）；`wsl --update` 仍是待试项。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE；拆分前先改
  `tests/docs.spec.ts` 里硬编码的路径。
- **发布前多一步前置**：需要 `bash build/build-core.sh`（cargo + crates.io）；`CORE_BINARY`/`CORE_ARTIFACT_REL`
  仍写死 `linux-x64`，发布前要按平台预编译并拼名。
- **直接敲 `spv` 没有部署身份**：只能提示 `spv --project <p>`；"薄壳"与"唯一部署兜底"二选一（待定夺）。
- **HARNESS 仍有约 55 处规则重述**：单一出处清单与第一批清理记录在 `#55`/`#56` 的 PR 描述里。
- **prepare 的 padded 变体按字节数还原**：exclude 原本无结尾换行时，我们补一个换行并用 `(padded a trailing
  newline)` 标注；若用户在我们写完**之后**又往 exclude 追加内容，cleanup 会多吃掉一个末尾换行（内容不变、
  git 仍能解析，低危；`(created this file)` 那条不受影响）。
- **两个 2 s 死等会偶发红**：`tests/test-injector.mjs:291`（`both results after a transient consume failure`）与
  `tests/test-hooks.mjs:435`（`the timeout bounds the run`）都是"等固定时长"而不是"等条件"，重跑即绿；待改成可注入时钟。
- **`tests/test-inbox-refresh.mjs` 偶发 `.git/index.lock` 残留**：沙箱仓 git 没退干净，重跑即过，不是产品缺陷。

# Next Steps

1. **冷安装**（`#94`–`#104` 一次装上：面板外壳/卡片、Hindsight、subspv 队列与宿主、四份 profile）：
   `wheelchair-agent service stop --all` → 退出 SPV → `bash install.sh --project tools/wheelchair-agent` →
   `service start --all` → `wheelchair-agent spv`。装后核 `install.sh --check`、`profiles check`（应出现
   `wca-subspv`）、`panel status`（`drift: none`）、`panel ui status`（3086）、`deployment list`，并在 `/tmp`
   跑一次 `wheelchair-agent --help` 与 `wheelchair-agent subspv --help`。
2. 建 `dsh-superagent` HARNESS，拆 `007` 并 repoint `tests/docs.spec.ts:17-38`；冷安装后在 worker 工具表里
   验证 bili 六个工具可见。
3. 按清单继续清 HARNESS 重述。
4. `wca-box` 批次 2（`error-injection` 单）：worker 失败路径调 `addEntry(..., kind: 'anomaly')`，并按"谁派
   的注给谁"投递；第一批只落了信箱本体、工具与调用时提醒。
5. 发布前：核心按平台预编译、`CORE_BINARY`/`CORE_ARTIFACT_REL` 按 `process.platform`/`arch` 拼名。
