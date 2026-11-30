# Current State

- **一个入口**：`bin/wheelchair-agent.mjs`（仅路径解析 + 子命令表）→ `src/cli/` 按命令族分册；`src/shared`、
  `src/spv` 是纯函数库，Rust 核心独立进程（`build/artifacts/…-linux-x64`），没有 JS 兜底。
- **一仓一部署**：`deployment`/`spv-project` 命令 + 注册表；派单前必须先写对 `policy.sources.spv.allowed`
  与 `executor.prepare`（`#64`），项目路径唯一归属、判等用 `realpath`（`#66`）。
- **三份自建 dsh profile**：`wca` / `wca-spv-tui` / `wca-spv-web`；`profiles sync|check` 渲染与校验，
  数据根按 `--home` 隔离（默认 `~/.wheelchair-agent`）。
- **面板** `webui` 是独立插件包，浏览器只加载**一个** `webui/lib/client.js`；真源已拆到 `webui/src/`（18 模块），
  由 `build/build-webui.mjs` 生成、自证（`GENERATED` 头 + 逐源 sha256 + `--check`）并在生成时压缩到 184 KB
  （`build/minify-webui.mjs`，模板字面量逐字节保留）。
- **流程**：SPV preset 纯增量（普通 dsh 会话 + `spv_*`）；hooks 三个事件 + 两个 `ticket.delivered` 内建效果
  （归档、自动合并）；inbox 轮询部署上的 PR；重启链固定五步（guard → 停服务 → 停 SPV 链 → install → 起服务）。
- **HARNESS**：`ARCHITECTURE.md` 只留定义与分册索引，细节在 `ARCHITECTURE/*.md` 与 `decisions/<主题>.md`；
  `tests/test-guards.mjs` 把模块体量、单一真源、生成物、安装拷贝表与文档体量变成 CI 守卫。

# Completed

- `#93` Rust 面板入装 + 旧前端退休：`wheelchair-agent-panel` 与 core 同目录、一份 `core-stamp.json` 管两个二进制、`install-stamp` 五项（旧四项戳只报 panel 变化）、`--check` 按内容比对；`webui/src/`、生成链、`css_drift`、G3/G4 全删，只剩 103 行手写 `client.js` + 265 行 `index.js`（+322/−15,392）（`44d1cf3`）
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

- **下一次冷安装**：已装副本停在 `2d9946e`，`#89` 的压缩产物还没进去（步骤见 Next Steps）。
- **面板迁移**：三步走全部合并（`#90` 骨架、`#91` 三页与写操作、`#92` iframe + 投递凭据 + `panel ui`、`#93` 入装 + 删旧前端）。**只等一次冷安装**让 `#89`–`#93` 生效。

# Known Issues

- **没有部署在跑时 `merge.autoMerge`、inbox 轮询、冷安装提醒都不触发**：钩子住在部署宿主里，不是 bug，
  但和“自动合并”的承诺放在一起像坏了。
- **宿主 systemd 在 WSL2 时钟跳变时 SIGABRT**（logind/resolved/timesyncd 开机约 191 秒），logind 一崩就
  销毁 session scope；`wsl --update` / 避免宿主睡眠仍是待试项。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE；拆分前先改
  `tests/docs.spec.ts` 里硬编码的路径。
- **冷安装多一步前置**：需要 `bash build/build-core.sh`（cargo + crates.io）；`src/shared/queue.js` 与
  `install.sh` 仍写死 `linux-x64`，发布前要按平台预编译并拼名。
- **直接敲 `spv` 没有部署身份**：启动器无法反查会话属于哪份部署，只能提示 `wheelchair-agent spv --project <p>`；
  “薄壳”与“唯一部署兜底”二选一（后者与 `#48` 冲突，需操作者定夺）。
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
5. **Rust 面板三步走**：①`crates/wca-panel` 骨架 + 收件箱 SSR（token/cookie、CSRF 头、gzip、CSS 原样抽出） ②其余三页 + 写操作 ③dsh 侧换 `<iframe>` 薄适配。
   **写侧接线（`#92` 已落地）**：Rust 面板只写权威数据（条目 JSON）+ 一份幂等凭据 `records/review-notices/<id>-<index>-<kind>.json`，dsh 侧 `drainReviewNotices()` 读到就 `deliverReviewEntry()` 并把文件 rename 进 `consumed/`（失败保留重试）。`issue` 发恰好一条 notice、`approve` 只 fire 插口与跨部署转发——两种决定都要落凭据，只落 `issue` 会让「通过」静默丢掉 hook 与转发（`#92` 审出来的缺口）。
   第 3 步必须**一并清掉旧前端**，否则会留两套：删 `webui/src/`（18 模块）与生成的 `webui/lib/client.js`、
   `build/build-webui.mjs` 与 `build/minify-webui.mjs`、`tests/test-webui-build.mjs`、守卫 G3（生成物自证）与
   G4（拷贝表 vs 真实依赖）、`install.sh` 的 `render_webui_into` pair 表与相关 `--check` 项、`tests/budgets.json`
   里的 `webui/src/**` 条目、`package.json` 的 `build:webui`、CSS 防漂移测试；保留并瘦身 `webui/lib/index.js`
   （iframe URL 路由 + section）。HARNESS 侧同步改 `ARCHITECTURE/layout.md`、`webui/index.md`、`webui/screenshots.md`（我写）。
