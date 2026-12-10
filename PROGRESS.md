# Current State

main 在 `1f1c5e8`：`#134`–`#147` 已落 —— `check` 不再误判服务、SPV 身份从"部署"改成"spv 项目"、
注册表写入持锁、subspv 收尾兜底改投 SPV 的 outbox、subspv 不再拿四组 dsh 原生工具、复刻表与已装 upstream
逐个 id 比对、SPV 会话首次派 subspv 也保住注入句柄、doctor 出处改成"文件 + 原句"标注（运行时不再回读那句）、
`message_worker` 上线（spv/subspv 都能给活着的 worker 工单追加消息，经 orchestrator 中转）。

本机 doctor 在 checkout 上是 `46 checks: 0 failed`；`tests/test-guards.mjs` 8 passed。
**已装副本与 checkout 已漂移**（预设 10 个文件、webui 1 个文件），等操作者退出会话后冷装一次。

# Completed

- `#147` `message_worker`：预检活票（一张都没有就拒绝且不落盘）、同 `attemptKey` 幂等（per-attempt 文件锁 +
  `link` 独占写入）、广播时明确告知收到的是哪几张票、5 秒内没人消费就回报"仍在 pending"。
  `src/spv/dispatch.js` 的构造期判空挪进 `resolveTargets`，subspv 无 project 时整张工具表照常挂上。
- `#146` doctor 的引用改成"只展示、不回读"：`source.quote` 不再逐字匹配文件，改措辞不会让检查变红；
  引擎新增守卫——`source.file` 必须真实存在（不是 `INSTRUCTIONS/` 顶层 `*.md` 就 FAIL），47 条检查的出处
  全部落在白名单内。`ARCHITECTURE/cli.md:51` 与 `doctor -h` 同步成"那句 quote 不回读、工具名/事件集合仍比对"。
- `#145`（待合）面板新增 Box 页：三分区 `user-inbox`/`anomaly`/`todo`，`user-inbox` 的"通过/有问题"原样复用，
  `anomaly` 可标已读/解决/重开、写不出 `auto`（面板白名单 + core 双层），`todo` 只能解决/重开并显示是谁记的。
- `#144`（待合）wca-box 状态模型：`anomaly` 四态 `open`/`read`/`resolved`/`auto`、`todo` 两态；
  只有 `open` 提醒；`auto` 只由系统产生（7 天惰性清扫 + 同 ticket 后续成功自动结算）。
- `#143` SPV 会话首次派 subspv 时也记注入句柄：`src/spv/tools.js` 在 `dispatch_subspv` 里同样落 `state.agent`，
  注入器不再整会话静默空转；注入失败把消息搬回 outbox 重试。
- `#142` subspv 收尾三条：合成回执不再跳过基线判断、`runtime_status` 渲染延后键、`deferredReportKeys` 有上限。
- `#141` 复刻表保真闸门：与已装 upstream 的 `standard.patch.yml` 逐 id/顺序比对，掉一行就红；读不到 dsh 时响亮失败。
- `#140` subspv 静默收尾走 SPV outbox（不再只写用户收件箱），`realReportKeys` 先于基线跳过判断。
- `#139` subspv 会话不再拿 `tool-schedule`/`tool-goal`/`tool-ask-user`/plan-mode（复刻整表 + `disabled: true`）。
- `#135`/`#137` SPV 会话身份 = **spv 项目**：四路判定、拒绝系统目录与已登记根的祖先、首次登记要求 git 仓库；
  注册表写入走 `src/shared/registry-lock.js` 的 `O_EXCL` 锁（8 进程并发不丢条目、`kill -9` 遗留锁可接管）。
- `#136`/`#134` doctor 出处 `basis{anchor}` → `source{file,quote}`；`wheelchair-agent check` 复用
  `deploymentServiceArgs`，不再把运行中的服务判成没跑。
- 更早：`#99`–`#133` 的 subspv 四批、自托管 Hindsight、Rust 面板五页、收件箱形态、`deployment prompts`、
  中断可见性与重试梯子、自动合并下线 —— 细节见各 PR 描述。

# In Progress

- **#144 三修**：sweep 只看 `createdAt` → 重开的条目会被下一次读立刻打回 `auto`（`reopenedAt` 全仓没人读）；
  `pending-stale` 与 sweep 互相打架；读路径从无锁变成抢锁。
- **#145 重基**：等 #144 合入后 `rebase --onto`，再按审查交的清单重验（`auto` 两层拦截、kind↔status 矩阵、
  七个时间字段、`BoxError.code`、`box_path`、`all` 过滤、reject 文案）。
- **#148 doctor-truth**：`-h` 文案仍是旧话（"结果纯粹来自代码与本地状态"已被新守卫推翻）；测试与引擎的
  INSTRUCTIONS 白名单口径不一致（测试认任意深度、引擎只认顶层）。

# Known Issues

- **`tests/run-suite.mjs` 遇首个失败即 break**，末尾仍打印"N passed, 0 failed"——"没跑到"和"通过"在输出上
  分不出来（#147 的 worker 因此把"前 46 个绿"写成"全套绿"）。CI 用同一条命令，早期失败会把后面整套藏起来。
- **wca-box 三处待办**：写入侧没记 actor（同项目里分不出 spv 还是 subspv）；结算扫描无游标（每轮对每个
  已结束且成功的工单发一次 `auto-ticket`，`spawnSync` 阻塞）；同工单多条异常未合并。
- **`message_worker` 四个小尾巴**：`src/spv/dispatch.js:164` 陈旧注释仍称正文摘要进 id；消息记 `human:true`，
  上游会 resume 同 thread 上**已结束**的票（"1 活 + N 已结束"仍会复活 N 张，而返回只列活票）；三段提示词
  写"nobody is running"而闸门是"没有 live 票"；崩溃会遗留空锁文件。
- **部署没跑时 inbox 轮询、冷安装提醒不触发**：钩子在部署宿主里，不是 bug。
- **宿主 systemd 在 WSL2 时钟跳变时 SIGABRT**；`wsl --update` 仍是待试项。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE。
- **发布前多一步前置**：`bash build/build-core.sh`；`CORE_BINARY`/`CORE_ARTIFACT_REL` 仍写死 `linux-x64`。
- **裸 `spv`（薄壳）没有身份**：绕过 `wheelchair-agent spv` 的四路判定，拿不到 `WHEELCHAIR_SPV_PROJECT`。
- **subspv 三处待硬化**：宿主存活只看 pid + HTTP；`subspv stop` 不释放 `running` 槽位；`pending` 无超时告警。
- **HARNESS 仍有约 55 处规则重述**：清单与第一批清理记录在 `#55`/`#56` 的 PR 描述里。

# Next Steps

1. **收完这批分支**：#144 三修 → 合；#145 重基 → 重验 → 合；#148 → 合。然后 main 一次冷装：
   `cd tools/wheelchair-agent && wheelchair-agent service stop` → 退出 SPV 会话（Ctrl-D，它持着 preset）→
   `bash install.sh --project tools/wheelchair-agent` → `service start` → `wheelchair-agent spv`。
   装后核：`install.sh --check` 全绿、`doctor` 0 failed、`queue_wca_status` 无 ownership problem、
   subspv 会话里 `create_goal`/`ask_user_question`/`exit_plan_mode` 不存在。
2. **修 run-suite 的早停**：默认跑完全部再汇总失败清单，`--fail-fast` 保留现行为；`break` 时打印"N suites not run"。
3. **subspv 试点**：`wheelchair-agent subspv status` 应显示 `stopped`；派一单小任务，观察宿主被自动拉起
   （`wca-subspv-wheelchair-agent` tmux + 3100–3199 端口）并消费 `pending/`；批次 3c（subspv 自查自合并）待做。
4. **wca-box 收尾**：写入侧记 actor、结算扫描加游标、同工单合并。
5. 建 `dsh-superagent` HARNESS，拆 `007` 并 repoint `tests/docs.spec.ts:17-38`。
