# 编排、服务与 Rust 核心

本册收集派单评估层、主 Session 压缩、服务 cgroup 隔离、Rust 核心独立进程与重启恢复目标。

本册由 `ARCHITECTURE/decisions.md` 按主题拆出（2026-11-29）；每条结论与证据保持原文，只修正失效路径。

## orchestrator 保留在派单路径上（2026-11-16）

`dispatch_worker` 的 trigger 会先进主 Session（评估→`orchestrator_route`）再建票。对 explicit 请求它没有判断要做，
只有命名（title / worktree_name）和一句 acknowledgement，但**决定不删这条快路**：它在推断型触发（GitHub/飞书）
上是真正的产品能力，且作为质量门成本很低。若将来要加速，只做"explicit 且 source=spv 时直接 accept"的最小快路，
保持 `leftToWorkers` 语义；**不要**把整个评估层去掉。

## 主 Session 也要按水位线压缩（2026-11-16）

`dsh-compaction-basic` 的默认阈值是 **80%**，主 Session 活整个部署周期，20%→80% 这一段每一轮都在为历史付费。
因此在 dsh-superagent 里加 `eval.compactRatio`（默认 0.2，0 关闭）与 `eval.compactMinIntervalMs`（默认 60s）：
只对主 Session、复用 `sessions.compact()` 的软失败语义、压成功后**必须重新测到一次低于阈值**才允许下一次（防陈旧
样本反复压）。它只**前置**通用策略，不替换。已知缺口：这两个键目前只有 API，面板没有输入项。

## 服务必须离开调用者的 cgroup scope（2026-11-16）

`service start` 用 tmux 起服务时，node 进程继承调用者的 systemd cgroup scope：从 dsh 的工具 shell 起就落在
`dsh-terminal-<pid>-<hash>.scope`，那个 scope 一被拆（会话重置），服务被整组 SIGKILL，且**没有任何日志**。
从操作者终端起则落在 `session-N.scope`，宿主 logind 一崩（本机实测 `systemd-logind/resolved/timesyncd` 会在开机
191 秒时 SIGABRT）同样连坐。所以：起服务必须**离开调用者 scope**（用户级瞬时 unit：
`systemd-run --user --unit=… --property=RemainAfterExit=yes --property=KillMode=none`，PATH 需含
`~/.local/bin` 与 `~/.npm-global/bin`），并在启动后**验证** `/proc/<pid>/cgroup` 与调用者不同，否则不许打印
`OK: running`。

**2026-11-30 落实**：unit 形态不变，但改成**显式 opt-in**——`service detach [--all]` 把一份实例从
当前会话树里搬出来（stop → 记 `detach.json` → 用 `systemd-run --user --unit=wca-detach-<slug>` 起回来），
之后的 `service start`（含重启链里的 `service start --all`）按记录起；`--off` 忘掉。理由是活进程的 cgroup
只能靠重启改变，而默认改掉每个人的启动路径属于产品决定。tmux 必须用自己的 socket（`-L wca-<slug>`）：
已有 server fork 出的窗格继承 server 的旧 cgroup，会把 unit 包壳悄悄破坏掉。验证改用 argv/unit 状态
（`systemctl --user is-active`）+ 假 runner 测试，不再读真实服务的 `/proc`：本机（WSL）瞬时 unit 的实际
落点不稳定，重启链的 e2e 已因“实时探测真服务”被撤过一次。

## Rust 核心：独立进程，不是 Node addon（2026-11-18）

**决定**：把能用类型检查守住的一部分逻辑搬进 Rust，产物是**独立可执行文件**
（`crates/wca-core` → `wheelchair-agent-core`），JS 用 `spawnSync` 走 JSON 契约调用；不用 napi-rs 的 `.node`。

**理由**（按权重）：
1. 目的只是编译器，不是性能。实测 spawn ≈ 0.7–1.0 ms，而轮询节奏 1–60 秒，进程边界不花钱。
2. `.node` 里的一次 panic 会让 dsh 服务或 SPV 会话 abort；二进制里只是一条命令失败。降低爆炸半径是这个决定的主因。
3. 二进制是单文件、不耦合 Node-API/glibc；schema 由 `schemars` 生成、两侧用 `src/shared/schema.js` 校验，
   比 FFI 值转换更容易独立测试。
4. loader 事实上两条都允许（它只约束入口是一次 ESM `import()`），所以这条是**取舍**而不是限制。

**配套的硬规则**：搬过去的模块**只有一份实现**——`src/shared/work.js` 在二进制缺失时抛错并打印
`bash build/build-core.sh`，永不退回 JS。Rust 侧对调用方输入一律 `Result`，`src/` 里不出现
`unwrap`/`expect`/`panic!`。

**已知未了**：冷安装多了一步前置（要有 cargo），与"面向大众一键安装"冲突，发布前必须改为按平台预编译；
`CORE_BINARY` 与 `CORE_ARTIFACT_REL` 目前写死 `linux-x64`。两者都记在 `ARCHITECTURE/core.md`。

## 重启恢复的目标由"发命令的会话"决定，不由 `resume.txt` 决定（2026-11-24）

**决定**：`/restart-wheelchair-agent` 的恢复目标是**发起命令的那个 Session**（命令插件从
`invocation.agent.session.id` 取，CLI 以 `--session` 接收）；`~/.dsh-tui/resume.txt` 降级为**兜底**，并且只
在没有 `--session`、或那个 id 在工作区解析不到时才用。任何 lease holder 只有在**重启链内**才会被发信号。

**理由**：`resume.txt` 是 dsh-tui 的**全局"最后打开"指针**。操作者在 A 终端发命令、B 终端后开时会话，指针
指向 B —— 重启于是"恢复"了 B 的会话，并且 `releaseSession` 把 B 终端持有该会话租约的进程 SIGTERM/SIGKILL
掉。这是实打实的两个 bug 叠加（`#36`/`19e71c4`），不是配置问题。拿"谁发命令"当唯一可信来源，就不再依赖
任何跨终端的全局状态。

**取舍**：真遇到"同一会话被另一个终端占着"时**开新会话并说明被占用**，不抢占。抢的收益是省一次手动 `/resume`，
代价是结束别人的终端；我们选省掉那个代价。显式的 `session release` 行为不变（它不传 chain，仍释放所有
非服务 holder）。

**守住它的测试**：`tests/test-restart.mjs` 的 `testForeignHolderIsNotKilled`（外来 holder → `kill` 一次都没
被调用，dry run 里出现在 `other:` 行而非 kill 集合）与 `--session` 优先于 `resume.txt` 的用例。
