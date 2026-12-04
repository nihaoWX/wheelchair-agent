# Current State

- **一个入口**：`bin/wheelchair-agent.mjs`（路径解析 + 子命令表）→ `src/cli/` 分册；`src/{shared,spv}` 是纯
  函数库，Rust 核心独立进程（`build/artifacts/…-linux-x64`），无 JS 兜底。
- **一仓一部署**：`deployment`/`spv-project` 注册表；派单前必须写对 `policy.sources.spv.allowed` 与
  `executor.prepare`（`#64`），项目路径唯一归属、判等用 `realpath`（`#66`）。
- **三份自建 dsh profile**：`wca` / `wca-spv-tui` / `wca-spv-web`；`profiles sync|check` 渲染与校验，
  数据根按 `--home` 隔离（默认 `~/.wheelchair-agent`）。
- **面板**是 Rust 进程 `wheelchair-agent-panel`（axum + maud + vendored htmx，SSR，默认 3086，只绑本机，
  token/cookie + CSRF 头 + gzip）；dsh 侧只剩 103 行 `webui/lib/client.js` 注册侧栏 section 并用 iframe 嵌入；
  旧前端（`webui/src/`、生成器、压缩器）已随 `#93` 删除。
- **流程**：SPV preset 纯增量（普通 dsh 会话 + `spv_*`）；hooks 三事件 + 两个 `ticket.delivered` 内建效果
  （归档、自动合并）；inbox 轮询部署上的 PR；重启链固定五步。
- **HARNESS**：`ARCHITECTURE.md` 只留定义与分册索引，细节在 `ARCHITECTURE/*.md` 与 `decisions/<主题>.md`；
  `tests/test-guards.mjs` 把模块体量、单一真源、生成物、安装拷贝表与文档体量变成 CI 守卫。
- **记忆**：自托管 Hindsight（docker `127.0.0.1:8888`）只给 spv 与 worker 挂——靠 `optInPaths` 划界，
  orchestrator 与面板天然在外（`docs/setup/hindsight.md`，`#95`）。
- **4 种 agent**：spv / **subspv**（自建、一项目一个会话、完全权限、只能被 `spv_dispatch_subspv` 唤醒，
  `question`(1h 超时)/`report` 两级消息，自己审查合并 PR）/ orchestrator（superagent 原生，薄）/ worker。
  仓库改称 **subspv 项目**（`#99`）；内部键 `workers` 与 `--orchestrator` 别名保留。

# Completed

- `#99` 用户可见文案"orchestrator 项目"→"subspv 项目"，`describe()` 打 `subspvProjects=`，
  内部键 `workers` 与两个旗标别名不动（`dc45246`）
- `#100` subspv 队列与协议：`<stateDir>/subspv/{pending,done,outbox,inbox,questions,state.json}`（全走 Rust
  `queue-op`）、任务 schema、四个 subspv 工具、两个新插口事件、**每 spv 项目 2 槽**其余 `waiting-slot`（`136dd60`）
- `#102`/`#103` subspv 宿主（批次 3a）：第四份 profile `wca-subspv`（base + `dsh-web-app`，因为
  `ctx.sessionController` 只由它挂载）、`subspv-watch` 插件（认领/创建会话 + `prompt`/`ask`）、
  `wheelchair-agent subspv start|stop|status`（tmux `wca-subspv-<slug>`、端口 3100–3199）、
  账本与批次 2 同一个 `<SPV stateDir>/subspv/state.json`（`34b4692`/`d5436d8`）
- `#97` 收件箱列表/卡片对齐原版：按天分组 + 日期栏、四段计数 + Refresh、**服务端**过滤（类型/仓库/时间）、
  `+N −M K files`、描述折叠并渲染 Markdown（零依赖、转义、只放行 http(s)）（`b8081b4`）
- `#96` `profiles` 把手工装的插件当"用户的东西"：`check` 只在模板行缺失/乱序时报 problem、多出来的报 note，
  `sync` 写回模板行 + extras 并保留用户加的字段（`7aa92ad`）
- `#95` 自托管 Hindsight：`install-hindsight.sh` + `docs/setup/hindsight.md`——镜像钉 `1.3.0`+digest、
  `.env` 600、插件只进 `wca`/`wca-spv-tui`、`coding-agent.json` 由部署注册表推导并带反向闸（`b271534`）
- `#94` 面板外壳回落原版：`head → nav` 顺序、`data-wca-style` 从 `webui.style` 读、iframe 补
  `allow-popups`、项目页三端点并发并在跑工单、文案进 `copy.rs` + `?lang=`（`51c7670`）
- `#93` Rust 面板入装 + 旧前端退休：panel 与 core 同目录、一份 `core-stamp.json` 管两个二进制、`install-stamp`
  五项、`--check` 按内容比对；`webui/src/`、生成链、`css_drift`、G3/G4 全删，只剩 103 行 `client.js` +
  265 行 `index.js`（+322/−15,392）（`44d1cf3`）
- `#92` Rust 面板接进 dsh：section 换 iframe（现读 token）、`appendReview` 拆成写入/投递、审阅决定经 `records/review-notices/<id>-<index>-<kind>.json` 幂等交回 dsh 侧（`issue` → notice，`approve` → 插口 + 转发）、`panel.uiPort`(3086) 与 `panel ui`（tmux `wca-panel-ui`）（`b644b19`）
- `#91` Rust 面板四页齐（设置/插口/项目 + 收件箱）：设置走 `wca-core` 的 specs/revision（409 冲突、只写差值、`filled` 保留回退），审阅决定按 `items.js` 的 `{at,kind,text}` 锁内追加，插口只读、项目页探活计数；**写操作无副作用**（不发通知、不跑 hook、不合并）（`61e1077`）
- `#90` Rust 面板骨架：`crates/wca-panel` → `wheelchair-agent-panel`（axum + maud + vendored htmx，只读收件箱 SSR、token/cookie + CSRF、gzip，默认 3086）（`87efdcd`）
- `#89` 产物体积 233,863 → 184,179 B：生成时去独占行注释/缩进，模板（CSS）逐字节不动 + 190 KiB 守卫（`660b667`）
- `#87` restart 五步顺序固化成 golden + `plan.js` 纯度断言 + 最后一条旧指针清理（`08dc4fd`）
- `#88` `service detach`（`--all`/`--dry-run`/`--off`，用户级瞬时 unit + 私有 tmux socket）与重启链末步 `service open`（`444e98f`）
- `#86` 决策册拆六册 + `PROGRESS.md` 压回快照 + G5 体量守卫（`a5074d9`）
- `#85` 四条可维护性规则变成 CI 守卫 + 21 条预算清单（`66c078f`）
- `#83` 面板前端拆 `webui/src/` + 生成器与生成后校验（`c2dd14c`）
- `#82` restart 拆 `src/spv/restart/` 七册 + 23 导出显式门面（`d6a099a`）
- `#81` `test-panel` 按 `wca` 找宿主包；`check` 改遍历（`837fdad`）
- `#79` 五个膨胀文件机械拆分，`bin`/`settings`/`hooks`/`profiles`/`inbox`（`6b9a97c`）
- `#78` 删 settings 里退休的 `panel.profileFrom`（`11c3b5a`）
- `#76` 浏览器形态 SPV + `spv.surface`（`d9e465c`）
- `#75` `wca-tui` 更名 `wca-spv-tui`（`fd195dd`）
- `#74` profile 拆成 `wca` / `wca-tui` 两种交互形状（`c6c71b4`）
- `#73` worker 项目统一称 orchestrator 项目（`4abd36b`）
- `#42`–`#66` 一仓一部署、项目路径唯一归属、派单前 admission、面板 profile 改名与 `--all` 含面板、
  核心产物戳、暂停部署拒绝派单、面板改独立 dsh 实例（多 sha，见 git）
- `#21`–`#41` Rust 核心三步、压缩策略、自动合并、重启恢复、数据根、冷安装、hooks 三阶段、面板（多 sha）
- 更早：技能安装、pitfalls v13 首轮、HARNESS 第一/二批（见 git）

# In Progress

- **下一次冷安装**：已装副本停在 `2d9946e`，`#89`–`#97` 全在等这一次（步骤见 Next Steps）。

# Known Issues

- **没有部署在跑时 `merge.autoMerge`、inbox 轮询、冷安装提醒都不触发**：钩子住在部署宿主里，不是 bug，
  但和“自动合并”的承诺放在一起像坏了。
- **宿主 systemd 在 WSL2 时钟跳变时 SIGABRT**（logind 一崩就销毁 session scope）；`wsl --update` 仍是待试项。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE；拆分前先改
  `tests/docs.spec.ts` 里硬编码的路径。
- **冷安装多一步前置**：需要 `bash build/build-core.sh`（cargo + crates.io）；`src/shared/queue.js` 与
  `install.sh` 仍写死 `linux-x64`，发布前要按平台预编译并拼名。
- **直接敲 `spv` 没有部署身份**：只能提示 `spv --project <p>`；“薄壳”与“唯一部署兜底”二选一（需操作者定夺）。
- **HARNESS 仍有约 55 处规则重述**：单一出处清单与第一批清理记录在 `#55`/`#56` 的 PR 描述里。
- **`tests/test-inbox-refresh.mjs` 偶发 `.git/index.lock` 残留**：它自己的沙箱仓里 git 没退干净，重跑即过（`#88` 审单时见过一次，连跑三次不复现）；不是产品缺陷。

# Next Steps

1. 冷安装（`#89`–`#93` 一次装上，`installed.json` 变五项组件）：`wheelchair-agent service stop --all` → 退出 SPV → `bash install.sh --project tools/wheelchair-agent`
   → `service start --all` → `wheelchair-agent spv`。装后核 `install.sh --check`、`profiles check`、
   `panel status`（`drift: none`）、**`panel ui status`**（新，port 3086）、`deployment list`，并在 `/tmp` 跑一次 `wheelchair-agent --help`。
2. 建 `dsh-superagent` HARNESS，拆 `007` 并 repoint `tests/docs.spec.ts:17-38`；冷安装后在 worker 工具表里
   验证 bili 六个工具可见。
3. 按清单继续清 HARNESS 重述（`hooks.js:4` 的旧指针与守卫 allowlist 已随 `#87` 清空）。
4. 发布前：核心按平台预编译、`CORE_BINARY`/`CORE_ARTIFACT_REL` 按 `process.platform`/`arch` 拼名。
5. **subspv 落地**：批次 1（`#99` 改名）与批次 2（`#100`+`#101` 队列与协议）已合并；批次 3 是
   `wca-subspv` profile + `subspv-host.js` + 工具挂载与 `question` 到期处理。
   队列写入的权威数据仍是 `items.json` + 幂等凭据 `records/review-notices/<id>-<index>-<kind>.json`。
