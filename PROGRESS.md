# Current State

PR #129（冷安装自检两处）已开、CI 绿，等人工合并。本工单删除两个遗留 `DSH_SUPERAGENT_SPV_*` 变量，
项目身份改由部署携带，改动已实现并通过测试，等待合并。

# Completed

- **测试不再等固定时长**：`tests/lib/wait.mjs` 的 `waitFor`/`waitForFile` 轮询条件并在超时报出最后观察到的值；
  injector 与 hooks 的事件等待改成条件等待；`tests/test-guards.mjs` 的 G6 让 `tests/` 里 >500 ms 的裸
  `sleep`/`setTimeout` 变红，确需等待的写 `// intentional delay`（本工单 PR）。
- 删除 `DSH_SUPERAGENT_SPV_THREAD`/`DSH_SUPERAGENT_SPV_PROJECT`：spv Source 不再注入任何变量；部署的
  prepare 值带 `--project <项目>`，`deployment setup` 修空值/旧命令；prepare 按 `--project` > 部署注册表
  （stateDir）> 旧变量（带 deprecation note）解析（本工单 PR）
- 冷安装自检两处：`wheelchair-agent spv` 导出 `WHEELCHAIR_SPV_DEPLOYMENT` 并从 checkout 兜底识别本实例
  （不再每条 `queue_wca_status` 带 problem）；`doctor` 先定依据根（cwd/祖先的 `INSTRUCTIONS.md` 或
  `--basis-root`），找不到即 usage 错误 exit 2，不再在 /tmp 报 "43 stale bases"（`f5a24fd`/`9ed005a`；PR #129）
- `wca-spv-web` 始终安装，doctor 硬校验四份 profile、两份 overlay
- waiting 不许静默：running + waiting + 空摘要/`No response requested.` + 无产出 → `wca-box` anomaly + 回信派单方；`records/silent-notices.json` 双道幂等（`src/spv/inbox/silent.js`）
- `#113`/`#116` 结束不许静默：轮询多扫「已结束但 worker 没回信」的工单；`records/end-notices.json`
  游标 + 定 id 双道幂等；spv 派走 outbox，subspv 写 `subspv/inbox/`
- `#123` `deployment prompts` 写 dsh-superagent `append`（幂等、手改保护）、doctor `prompts.append`、启动前置校验
- `#118`/`#120`–`#122` 工具改名与三处收口：`dispatch_*`/`message_*`/`runtime_status`/`wca_box_*`，旧名再出现即红（`3640ff8`）；doctor 钉死
  spv 7 / subspv 6 工具常量（`f360748`）；spv/subspv 系统提示词按 preset 注入一次（`6732184`）；
  `subspv status` 按事实报状态；`stop` 清记录（`8a249b6`）
- `#109`/`#110` 测试卫生：子进程/临时目录入台账，末尾收尸且**收过尸仍判红**、
- 中断可见性 + 永不放弃重试：`ARCHITECTURE/liveness.md`（四平面、preflight/held、梯子）。
  裸 `spawn` 与漏登记的测试文件都红；CI 改为一条 `node tests/run-suite.mjs`（`7562048`）
- `#107`/`#108` 失败不许静默 + prepare worktree：失败 report/中断结束先写 `wca-box` anomaly 再投递，
  双道幂等；worktree 模式只对 `research/*`，拒绝歧义、`mkdir` 原子占位（`38a140f`/`cbcb358`）
- 自动合并下线：删 effect、`builtin:autoMerge`、`merge.autoMerge`；旧文件兼容，合并由 spv/subspv 审核后手动。
- `#117` prepare 不再管 `AGENTS.md`：模板选择、`skip-worktree`、`SPV_PREPARE_TEMPLATES` 全删，只在 dry-run 里
  报告旧标记且永不新增（`e3a4577`）
- `#99`–`#105` subspv 四批：改名（`dc45246`）→ 队列与协议（`<stateDir>/subspv/*` 走 Rust `queue-op`、
  每 spv 项目 2 槽、四个工具；`136dd60`/`d068d7a`）→ 宿主 profile `wca-subspv` + `subspv-watch` +
  `subspv start|stop|status`（端口 3100–3199；`34b4692`/`d5436d8`）→ 3b 消费循环（`pending/` → claim →
  `ask` → 关闭 → 提升，失败留证据仍提升、无 `report` 写"没回话"；`10cbd76`）；`wca-box` 第一批（`box.jsonl`
  + id 游标：`reopen` 再提醒、`unresolvedAnomalies` 数全箱；双端注册 + CLI；`893e2e1`）
- `#97` 收件箱列表/卡片对齐原版：按天分组 + 日期栏、四段计数、**服务端**过滤、`+N −M K files`、
  描述折叠并渲染 Markdown（零依赖、转义、只放行 http(s)）（`b8081b4`）
- `#96` `profiles` 把手工装的插件当"用户的东西"：`check` 只在模板行缺失/乱序时报 problem、多出的报 note，
  `sync` 写回模板行 + extras 并保留用户加的字段（`7aa92ad`）
- `#95` 自托管 Hindsight：`install-hindsight.sh` + `docs/setup/hindsight.md`——镜像钉 `1.3.0`、
  `.env` 600、插件只进 `wca`/`wca-spv-tui`、`coding-agent.json` 由部署注册表推导并带反向闸（`b271534`）
- `#93`/`#94` Rust 面板入装：panel 与 core 同目录、`core-stamp.json` 管两个二进制；`webui/src/` 与生成链
  全删；外壳 `head → nav`、iframe 补 `allow-popups`、文案进 `copy.rs` + `?lang=`（`44d1cf3`/`51c7670`）
- `#90`–`#92` Rust 面板三步：骨架（token/cookie + CSRF + gzip）→ 四页与两件写操作（`wca-core` specs/revision、
  409、只写差值）→ 接进 dsh（iframe、审阅决定经 `records/review-notices/` 幂等交回、`panel ui`）
  （`87efdcd`/`61e1077`/`b644b19`）
- `#83`–`#89` 可维护性批次：`webui/src/` 18 模块 + 生成器、P4 四条守卫 + 21 条预算
  （`66c078f`）、决策册拆六册 + `PROGRESS.md` 压快照 + G5（`a5074d9`）、restart 五步 golden（`08dc4fd`）、
  产物 233,863 → 184,179 B（`660b667`）、`service detach` 与重启链末步 `service open`（`444e98f`）
- `#79`–`#82` 机械拆分：五个膨胀文件、`test-panel` 按 `wca` 找宿主包 + `check` 遍历（`837fdad`）、
  restart 拆七册 + 23 导出显式门面（`d6a099a`）、删退休键 `panel.profileFrom`（`11c3b5a`）
- `#73`–`#78` 术语与 profile：orchestrator 项目改名、profile 拆两种交互形状、`wca-spv-tui`、
  浏览器形态 SPV + `spv.surface`（`d9e465c`）
- `#42`–`#66` 一仓一部署、路径唯一归属、派单前 admission、面板改独立 dsh 实例、核心产物戳、暂停部署拒绝派单
- `#21`–`#41` Rust 核心三步、压缩策略、自动合并、重启恢复、数据根、冷安装、hooks 三阶段、面板
- 更早：技能安装、pitfalls v13 首轮、HARNESS 第一/二批（见 git）

# In Progress

- **subspv 批次 3c**：让 subspv 自己审查合并 PR（审核后手动合并）。

# Known Issues

- **部署没跑时 inbox 轮询、冷安装提醒不触发**：钩子在部署宿主里，不是 bug。
- **宿主 systemd 在 WSL2 时钟跳变时 SIGABRT**（logind 一崩就销毁 session scope）；`wsl --update` 仍是待试项。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE；拆分前先改
  `tests/docs.spec.ts` 里硬编码的路径。
- **发布前多一步前置**：需要 `bash build/build-core.sh`（cargo + crates.io）；`CORE_BINARY`/`CORE_ARTIFACT_REL`
  仍写死 `linux-x64`，发布前要按平台预编译并拼名。
- **直接敲 `spv`（薄壳）仍没有部署身份**：它绕过 `wheelchair-agent spv`，所以拿不到后者导出的
  `WHEELCHAIR_SPV_DEPLOYMENT`；"薄壳"与"唯一部署兜底"二选一（待定夺）。
- **HARNESS 仍有约 55 处规则重述**：单一出处清单与第一批清理记录在 `#55`/`#56` 的 PR 描述里。
- **prepare 的 padded 变体按字节数还原**：exclude 原本无结尾换行时我们用 `(padded)` 标注；若用户之后又往
  exclude 追加内容，cleanup 会多吃一个末尾换行（内容不变、git 仍能解析，低危）。
- **`tests/test-inbox-refresh.mjs` 偶发 `.git/index.lock` 残留**：沙箱仓 git 没退干净，重跑即过，不是产品缺陷。

# Next Steps

1. **冷安装**（`#94`–`#122` 一次装上：面板外壳/卡片、Hindsight、subspv 队列与宿主、四份 profile）：
   `wheelchair-agent service stop --all` → 退出 SPV → `bash install.sh --project tools/wheelchair-agent` →
   `service start --all` → `wheelchair-agent spv`。装后核 `install.sh --check`、`profiles check`（应出现
   `wca-subspv`）、`panel status`（`drift: none`）、`panel ui status`（3086）、`deployment list`，并在 `/tmp`
   跑一次 `wheelchair-agent --help` 与 `wheelchair-agent subspv --help`。
2. 建 `dsh-superagent` HARNESS，拆 `007` 并 repoint `tests/docs.spec.ts:17-38`；冷安装后在 worker 工具表里
   验证 bili 六个工具可见。
3. 按清单继续清 HARNESS 重述。
4. 发布前：核心按平台预编译、`CORE_BINARY`/`CORE_ARTIFACT_REL` 按 `process.platform`/`arch` 拼名。
