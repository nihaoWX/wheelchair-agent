# Current State

main 在 `d520e78`（2026-12-11）。本轮八单全部落地：`#144` box 四态、`#145` 面板 Box 页（含乐观锁）、`#146`
doctor 出处只展示、`#147` `message_worker`、`#148` doctor-truth、`#149` worker 等触发时通知派单者、
`#150` `stop_ticket`、`#151` 逐单状态视图；`dsh-superagent` 侧 `#5`（静默回合上报）与 `#6`
（`ticket-command` Source）已合并且 `pnpm build` 过。

本机 checkout：`node tests/run-suite.mjs` 53 条全绿（末条 `test-hygiene`，`SUITE_EXIT=0`）、
`doctor` `46 checks: 0 failed`、`tests/test-guards.mjs` 9 passed。
**已装副本落后 checkout**（`install.sh --check` 7 项 FAIL：预设 27 个文件、webui 15 个文件、core 与 panel
二进制、安装戳），等操作者退出会话后冷装一次。

# Completed

- `#151` 逐单状态：`queue_wca_status` 与 subspv 的 `runtime_status` 回答"哪些工单在跑、状态是什么"。
  七桶 `working` / `waiting-for-trigger` / `ready-for-review` / `needs-person` / `failed` / `queued` /
  `ended`（`includeEnded` 才给 24h 内）。sqlite 缺失、schema 漂移、WAL、没有 `node:sqlite` 四种情况
  一律 `unknown` 而不是 0；读 WAL 库先拷进临时目录（不在部署目录留下 `-wal`/`-shm`，0555 目录也能读）；
  `node:sqlite` 惰性 import。`unread` 带 `age` 并按年龄排序，`ack` 只推游标不删文件且回显条数。
- `#150` `stop_ticket(ticket, reason)`：只写 `<spv 队列根>/ticket-command/<id>.json`（与 `pending/` 同级），
  `reason` 必填（人的权力），去重键 = ticket + 理由摘要，返回 `queued: true`；绝不直接停单。
- `#149` worker 等触发通知：`src/spv/inbox/idle.js` 轮询工单，`report=waiting` 且
  `deliveredAt < reportAt` 才报，去抖 180s、一 episode 一次，首扫只播种不通知。
- `#148`/`#146` doctor 出处：`source{file, quote}` 只展示不回读、`source.file` 必须真实存在、47 条出处
  全落在 `INSTRUCTIONS/` 白名单内。
- `#147` `message_worker`：预检活票、同 `attemptKey` 幂等、广播列出收到的票、5 秒未消费回报"仍在 pending"。
- `#145` 面板 Box 页：三分区；stale 只读；`BoxOp::Set` 要求 `expected`，锁内对磁盘当前条目重算内容
  revision，缺失 422 / 不匹配 409，两者都不写盘。
- `dsh-superagent#5`：ready 之后的静默回合也上报（不再把"无回复"吞掉）、`blocked`/`failed` 仅在人消息送达后
  可被自动 `waiting` 覆盖、relay 去重、relay 的 state 用 kept。
- `dsh-superagent#6`：`ticket-command` Source（kind 不与 `spv` 撞名）读队列记录并**直接** `engine.decide`
  停单；崩溃窗口两阶段（`dispatched` → `stopped`）可在重放时续跑或从工单状态补答；notice 按 ticket 兜底。
- 更早：`#134`–`#143`（`check` 不误判、SPV 身份 = spv 项目、注册表持锁、subspv 收尾兜底、原生工具禁用、
  复刻表保真闸门、注入句柄、doctor 出处改造）细节见各 PR 描述。

# In Progress

- 无（下一次动作是冷装，见 Next Steps 1）。

# Known Issues

- **box 的 `resolve`/`reopen` 仍无条件覆盖**（`crates/wca-core/src/mailbox.rs:418-449`，只有 `Some(expected)`
  才比 revision）：面板走 `Set` 已防，`wca_box_resolve` 与 CLI 未防。
- **`ticket-command` 的"工单被删"路径不给 notice**：`consume()` 先 `ctx.tickets.get()` 再 `receive()`，
  记录会被反复跳过（生产 Store 无 delete API，暂不可达）。
- **`run-suite` 遇首个失败即 break**，末尾仍打印"N passed, 0 failed"——"没跑到"与"通过"分不出来。
- **core artifact 过期会让 5 条测试各报各的红**：`bash build/build-core.sh` 重建即绿；建议把 stamp 检查
  前置到 `run-suite`/`test-hygiene`。
- **wca-box 三处**：写入侧不记 actor；结算扫描无游标；同工单多条异常未合并。
- **`message_worker` 四个小尾巴**：`src/spv/dispatch.js:164` 陈旧注释；消息 `human:true` 会 resume 已结束票；
  提示词与闸门口径不一致；崩溃遗留空锁文件。
- **部署没跑时 inbox 轮询与冷装提醒不触发**（钩子在部署宿主里，不是 bug）。
- **`dsh-superagent` 没有 HARNESS**：`docs/007-architecture.md`（71KB）在充当 ARCHITECTURE。
- **裸 `spv` 薄壳没有身份**：绕过四路判定，拿不到 `WHEELCHAIR_SPV_PROJECT`。
- **subspv 三处待硬化**：宿主存活只看 pid + HTTP；`subspv stop` 不释放 `running` 槽位；`pending` 无超时告警。

# Next Steps

1. **冷装（操作者执行，顺序不能换）**：
   1. `cd /home/nihao/opt/dsh-plugins/dsh-superagent && git pull --ff-only && pnpm install --frozen-lockfile && pnpm build`
   2. `cd /home/nihao/bioagentforge/tools/wheelchair-agent && bash build/build-core.sh`
   3. `wheelchair-agent service stop`
   4. 在本会话按 Ctrl-D 退出（`install.sh` 会因活会话持着 preset 而拒绝）
   5. `bash install.sh --project tools/wheelchair-agent`
   6. `wheelchair-agent service start`
   7. `wheelchair-agent spv`（新会话接手，读本文件）
   装后核：`install.sh --check` 全绿；`wheelchair-agent doctor` 0 failed；`queue_wca_status` 显示
   `scope: spv project …` 且逐单状态；写一条 `ticket-command` 记录确认能真停单。
2. **`run-suite` 加固**：前置 core stamp 检查（不一致直接给修复命令并退出）；默认跑完全部再汇总，
   `--fail-fast` 保留现行为。
3. **box 写契约补全**：`resolve`/`reopen` 可选 `expected`；写入侧记 actor；结算扫描加游标。
4. **`ticket-command` 预检前移**：把 `consume()` 的工单存在性判断挪进 `receive()`，保证任何情况都有 notice。
5. **subspv 三处硬化** + 派一单真实试点观察宿主自动拉起。
6. **建 `dsh-superagent` 的 HARNESS**，拆 `007` 并 repoint `tests/docs.spec.ts:17-38`。
