# Current State

main 在 `7cc067a`：`#134`–`#140` 七单已落 —— `check` 不再误判服务、SPV 身份从"部署"改成"spv 项目"、
doctor 检查出处改为纯标注、注册表写入有锁、subspv 收尾兜底改投 SPV 的 outbox、subspv 不再拿四组 dsh 原生工具。
**已装副本与 checkout 已漂移**（差预设 17 个文件、webui 7 个文件），等操作者退出会话后冷装一次。
`#139` 遗留的"复刻表保真闸门"工单在跑（表被改坏时 doctor 必须红）。subspv 宿主未跑（`port 3147 free`、
`session: (none yet)`），队列已清空，等冷装后派第一单试点。

# Completed

- `#134` `wheelchair-agent check` 不再把运行中的服务判成没跑：`src/spv/check.js` 复用
  `deploymentServiceArgs`（`src/spv/service-instance.js:30`），不是裸跑 `superagent-service.py status`
- `#135` SPV 会话身份 = **spv 项目**（`<data root>/spv-projects.json` 的 `root`）：`src/spv/spv-identity.js`
  四路判定（命中根 / 在根下 / subspv checkout / 新建登记），拒绝 `/`、`$HOME` 及其上一层与 `/usr` `/var`
  `/etc` `/opt` `/proc` `/sys` `/tmp` `/root` 等系统目录、已登记根的祖先，且首次登记要求 git 仓库；
  解析出的绝对根写进 `WHEELCHAIR_SPV_PROJECT`。`ownSpvProject()`（`src/spv/ownership.js:231`）只认 spv 宿主：
  带 `SPV_QUEUE_DIR` 的部署实例与带 `WHEELCHAIR_PANEL_INSTANCE` 的面板都不认领，收件箱四轮通知不再被吞。
  注册表写入持 `src/shared/registry-lock.js` 的 `O_EXCL` 锁（8 进程并发首启不丢条目，`kill -9` 遗留锁 3 ms 接管）；
  `#137` 把陈旧锁接管串行化（`.lock.takeover` 声明 + dev/ino 比对，FIFO 定窗口测并发不重叠）
- `#136` doctor 出处不再运行时匹配：`basis{…anchor}` → `source{file,quote}`，`stale` 概念删除，不读 INSTRUCTIONS；
  新增测试要求每条 `source.quote` 是所引文件子串（伪造必红）；`deploy.github-repository` 改标 `INSTRUCTIONS/audit.md:30`
- `INSTRUCTIONS/4_agent.md` 按实际收敛：工具名统一为 `dispatch_*`/`message_*`/`wca_box_*`、删 `subspv_notify`
  与 `/spv-cron` 旧描述、四节遗留段移入 `INSTRUCTIONS/audit.md`（`c3f3daf`）
- **测试不再等固定时长**：`tests/lib/wait.mjs` 的 `waitFor`/`waitForFile` 轮询条件并在超时报出最后观察到的值；
  injector 与 hooks 的事件等待改成条件等待；`tests/test-guards.mjs` 的 G6 让 `tests/` 里 >500 ms 的裸
  `sleep`/`setTimeout` 变红，确需等待的写 `// intentional delay`（本工单 PR）。
- 删除 `DSH_SUPERAGENT_SPV_THREAD`/`DSH_SUPERAGENT_SPV_PROJECT`：spv Source 不再注入任何变量；部署的
  prepare 值带 `--project <项目>`，`deployment setup` 修空值/旧命令；prepare 按 `--project` > 部署注册表
  （stateDir）> 旧变量（带 deprecation note）解析（本工单 PR）
- 冷安装自检两处：`wheelchair-agent spv` 导出 `WHEELCHAIR_SPV_DEPLOYMENT` 并从 checkout 兜底识别本实例
  （不再每条 `queue_wca_status` 带 problem）；`doctor` 先定依据根（cwd/祖先的 `INSTRUCTIONS.md` 或
  `--basis-root`），找不到即 usage 错误 exit 2，不再在 /tmp 报 "43 stale bases"（`f5a24fd`/`9ed005a`；PR #129）
- `wca-spv-web` 始终安装，doctor 硬校验四份 profile、两份 overlay（`#129`–`#133`）
- waiting 不许静默：running + waiting + 空摘要/`No response requested.` + 无产出 → `wca-box` anomaly + 回信派单方；`records/silent-notices.json` 双道幂等（`src/spv/inbox/silent.js`）
- `#113`/`#116` 结束不许静默：轮询多扫「已结束但 worker 没回信」的工单；`records/end-notices.json`
  游标 + 定 id 双道幂等；spv 派走 outbox，subspv 写 `subspv/inbox/`
- `#123` `deployment prompts` 写 dsh-superagent `append`（幂等、手改保护）、doctor `prompts.append`、启动前置校验
- `#118`–`#122` 工具改名与收口：`dispatch_*`/`message_*`/`runtime_status`/`wca_box_*`，旧名再出现即红；doctor 钉死 spv 7 / subspv 6 工具常量；系统提示词按 preset 注入一次
- `#109`/`#110` 测试卫生：子进程/临时目录入台账，收过尸仍判红
- 中断可见性 + 永不放弃重试：`ARCHITECTURE/liveness.md`（四平面、preflight/held、梯子）。
  裸 `spawn` 与漏登记的测试文件都红；CI 改为一条 `node tests/run-suite.mjs`（`7562048`）
- `#107`/`#108` 失败不许静默 + prepare worktree：失败 report/中断结束先写 `wca-box` anomaly 再投递，
  双道幂等；worktree 模式只对 `research/*`，拒绝歧义、`mkdir` 原子占位（`38a140f`/`cbcb358`）
- 自动合并下线：删 effect、`builtin:autoMerge`、`merge.autoMerge`；旧文件兼容，合并由 spv/subspv 审核后手动。
- `#117` prepare 不再管 `AGENTS.md`：模板选择、`skip-worktree`、`SPV_PREPARE_TEMPLATES` 全删，只在 dry-run 里
  报告旧标记且永不新增（`e3a4577`）
- `#99`–`#105` subspv 四批：改名 → 队列与协议（`<stateDir>/subspv/*`、每 spv 项目 2 槽、四个工具）→ 宿主
  `wca-subspv` + `subspv-watch` + `subspv start|stop|status`（端口 3100–3199）→ 3b 消费循环（`pending/` → claim
  → `ask` → 关闭 → 提升；`10cbd76`）；`wca-box` 第一批（`box.jsonl` + id 游标；`893e2e1`）
- `#97` 收件箱列表/卡片对齐原版：按天分组、四段计数、服务端过滤、描述渲染（`b8081b4`）
- `#96` `profiles` 把手工装的插件当用户的东西：`check` 只报模板行缺失/乱序，`sync` 保留用户加的字段（`7aa92ad`）
- `#95` 自托管 Hindsight：`install-hindsight.sh` + `docs/setup/hindsight.md`，镜像钉 `1.3.0`、插件只进 `wca`/`wca-spv-tui`（`b271534`）
- `#93`/`#94` Rust 面板入装：panel 与 core 同目录、`core-stamp.json` 管两个二进制，`webui/src/` 与生成链全删（`44d1cf3`/`51c7670`）
- `#90`–`#92` Rust 面板：token/CSRF/gzip 骨架 → 四页与两件写操作 → 接进 dsh（iframe、审阅决定经 `records/review-notices/` 幂等交回）（`87efdcd`/`61e1077`/`b644b19`）

# In Progress

- **subspv 试点**：等冷装后由 spv 派第一单给 subspv（`dispatch_subspv` 会自己拉起宿主；宿主第一轮就消费
  `pending/` 全部任务）。批次 3c（subspv 自己审查合并 PR）仍待做。

# Known Issues

- **部署没跑时 inbox 轮询、冷安装提醒不触发**：钩子在部署宿主里，不是 bug。
- **宿主 systemd 在 WSL2 时钟跳变时 SIGABRT**（logind 一崩就销毁 session scope）；`wsl --update` 仍是待试项。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE；拆分前先改
  `tests/docs.spec.ts` 里硬编码的路径。
- **发布前多一步前置**：需要 `bash build/build-core.sh`（cargo + crates.io）；`CORE_BINARY`/`CORE_ARTIFACT_REL`
  仍写死 `linux-x64`，发布前要按平台预编译并拼名。
- **裸 `spv`（薄壳）没有身份**：它绕过 `wheelchair-agent spv` 的四路判定，拿不到 `WHEELCHAIR_SPV_PROJECT`，
  收件箱轮询与 `service status|start` 的反查都不工作。
- **subspv 三处待硬化**：宿主存活判定只看 pid + HTTP（`src/shared/subspv/lifecycle.js:76-79`），插件挂载失败
  也算"running"（12-05 的一条任务因此躺了两天，`#113` 后才修）；`subspv stop` 不释放 `running` 槽位，
  两次未 report 即 `MAX_RUNNING=2` 占死；`pending` 无超时、无告警。
- **HARNESS 仍有约 55 处规则重述**：单一出处清单与第一批清理记录在 `#55`/`#56` 的 PR 描述里。
- **prepare 的 padded 变体按字节数还原**：exclude 原本无结尾换行时我们用 `(padded)` 标注；若用户之后又往
  exclude 追加内容，cleanup 会多吃一个末尾换行（内容不变、git 仍能解析，低危）。
- **`tests/test-inbox-refresh.mjs` 偶发 `.git/index.lock` 残留**：沙箱仓 git 没退干净，重跑即过，不是产品缺陷。

# Next Steps

1. **冷安装**（`#134`–`#140` 一次装上）：`cd tools/wheelchair-agent && wheelchair-agent service stop` → 退出 SPV
   会话（Ctrl-D，它持着 preset）→ `bash install.sh --project tools/wheelchair-agent` → `service start` →
   `wheelchair-agent spv`。装后核：`install.sh --check` 全绿、`wheelchair-agent doctor` 的 `45 checks: 0 failed`、
   `queue_wca_status` 不打 ownership problem、`deployment list` 仍六份、subspv 会话里 `create_goal`/`ask_user_question`/
   `exit_plan_mode` 不存在。
2. **subspv 试点**：`wheelchair-agent subspv status` 应显示 `stopped`；派一单小任务给 `subspv: tools/wheelchair-agent`，
   观察宿主是否被自动拉起（`wca-subspv-wheelchair-agent` tmux + 3100–3199 端口）并消费 `pending/`。
3. 建 `dsh-superagent` HARNESS，拆 `007` 并 repoint `tests/docs.spec.ts:17-38`；冷安装后在 worker 工具表里
   验证 bili 六个工具可见。
4. 按清单继续清 HARNESS 重述。
5. 发布前：核心按平台预编译、`CORE_BINARY`/`CORE_ARTIFACT_REL` 按 `process.platform`/`arch` 拼名。
