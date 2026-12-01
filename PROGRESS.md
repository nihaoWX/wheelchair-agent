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

# Completed

- `#97` 收件箱列表/卡片对齐原版：按天分组 + 104px 日期栏、四个状态段带计数 + Refresh、类型/仓库/时间
  三类**服务端**过滤（含自定义区间）、`+N −M K files`、描述折叠并渲染 Markdown（零依赖、原始 HTML 转义、
  只允许 http(s) 链接）（`b8081b4`）
- `#96` `profiles` 把手工装的第三方插件当"用户的东西"而不是漂移：`check` 只在**模板行缺失/乱序**时报 problem，
  多出来的报 `note: … keeps N extra bundle(s) added by hand`（退出码不变）；`sync` 写回模板行 + extras，
  并保留用户加的 `package.json` 字段（`7aa92ad`）
- `#95` 自托管 Hindsight：`install-hindsight.sh` + `docs/setup/hindsight.md`——镜像钉 `1.3.0`+digest、
  `.env` 600、插件只进 `wca`/`wca-spv-tui`、`coding-agent.json` 由部署注册表推导并带反向闸（`b271534`）
- `#94` 面板外壳回落原版：`head → nav` 顺序（tab 不再贴顶）、`data-wca-style` 从 `webui.style` 读、iframe 补
  `allow-popups`（外链能开）、项目页三端点并发（`/state` + `/overview` + `/tickets?state=working`）并列出在跑工单、
  文案进 `copy.rs` 的 zh/en 字典 + `?lang=`（`51c7670`）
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
- `#66`/`#65`/`#64`/`#63`/`#62` 项目路径归属、面板 profile 改名、派单前 admission、面板镜像、`--all` 含面板
  （`5430d0f`/`cd5012b`/`be60fcd`/`10d28c3`/`ddb97d0`）
- `#61`/`#60`/`#59` 暂停部署拒绝派单、拒绝通知、按需起后端（`80b480b`/`00df1a0`/`7c45916`）
- `#58` 面板改为独立 dsh 实例（`aabe316`）
- `#57` 核心产物戳 + `--check` 拦截过期二进制（`09c187f`）
- `#55`/`#56` 文档去重、注释指针改到 `hooks/`（`30820cd`/`7387131`）
- `#53`/`#52`/`#51`/`#50`/`#49`/`#48` 项目段、独立面板、每部署一仓、去假语义、schema 修复、去单部署
  （`16d0a97`/`25b8e29`/`315b17f`/`31c105e`/`6dde246`/`1ba0587`）
- `#42`–`#47` 一仓一部署 stage 1–3 + Rust 第二、三步（`4a24e4f`…`e32b0e6`）
- `#31`–`#41` Rust 核心、去 persona、压缩策略、自动合并、重启恢复（`54013f0`…`82b0d3d`）
- `#21`–`#30` 数据根、冷安装、重启链、hooks 三阶段、面板（多 sha，见 git）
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
5. **Rust 面板对齐原版**：外壳层已合并（`#94`）。第二单做列表与卡片（日期分组、Filters 行、chip、
   `+N −M K files`、可折叠描述、行内两个决定按钮），第三单再谈页面内部细节。
   **写侧接线契约**（`#92`）：Rust 面板只写权威数据 + 幂等凭据 `records/review-notices/<id>-<index>-<kind>.json`，
   dsh 侧 `drainReviewNotices()` 投递后 rename 进 `consumed/`；`issue` 与 `approve` **都必须落凭据**，只落 `issue`
   会让「通过」静默丢掉插口与跨部署转发。
