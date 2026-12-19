# dsh-superagent：入库与 installer 接管

`dsh-superagent` 是本仓的工具插件（orchestrator，见 `ARCHITECTURE/spv-source.md`）。它现在**入库**在
`dsh-superagent/`，由 `install.sh` 构建并链接进 profile；不再依赖仓库外的 `~/opt/dsh-plugins/dsh-superagent`。

## 1. 基线

| 项 | 值 |
|---|---|
| 上游仓库 | `deepseek-ai/dsh-superagent-prototype` |
| 上游基线 | `8c32a9d`（feat: add the dsh-superagent research prototype） |
| 入库提交 | `92540d0` = 基线 + 下面 1–7 号本地补丁 |
| 本仓位置 | `dsh-superagent/` |
| 官方文档 | `dsh-superagent/docs/**`（只读；升级时不要改它来“适配”本仓） |

入库时逐字保留源码、`docs/**`、`README.md`、`SETUP.md`、`LICENSE`、`tests/`、`pnpm-lock.yaml`。只排除
`.git`、`node_modules`、`lib`（构建产物）和 `.github/`（嵌在子目录里的 workflow 不会被 GitHub 执行）。
`node_modules` 与 `lib` 由根 `.gitignore` 忽略，installer 在 checkout 里生成。

## 2. 本地补丁（相对上游基线）

| # | 提交 | 内容 |
|---|---|---|
| 1 | `43f146b` | compactor：worker Session 在下一个 Assignment 前压缩；主 Session 按 context pressure 压缩；每次尝试记日志，压缩设置进面板 |
| 2 | `94e6a77` | 两条原生压缩路径默认关闭（`executor.compactOnReactivate=false`、`eval.compactRatio=0`）；preset 的 compaction 行 `auto: false`，压缩交给 billion-context |
| 3 | `c79f104` | 两个 agent Session 的 `tools.restrict` 允许表按注册表实际工具构建，放行 billion-context 的六个工具 |
| 4 | `afaace9` | prompt 配置支持按 role 的 `append` 文本，作为独立 section 追加在最后 |
| 5 | `87bbbd3` | 已 settled 的 report（ready/blocked/failed/dropped）不会被 turn 结束的自动 `waiting` 覆盖；result 回复在有人类未答问题时不再放行 |
| 6 | `125f2d9` | `ticket-command` Source：把 `<stateDir>/spv/ticket-command/<id>.json` 的 stop 变成 “人” 的 stop 请求 |
| 7 | `92540d0` | ticket-command 的 Trigger 以 `actor.source='spv'`（`id` 取 spv queue 实例的 actor，缺省 operator）冒充 operator，使 stop 通过 explicit 准入 |
| 8 | `4fd49be`（本仓 `#162`） | ticket-command 消费前先查一次 Ticket：票已不存在就归档到 `read/` 并写 `missing-ticket` 标记，而不是每轮跳过；查询本身失败则保持排队、同一失败只 warn 一次 |
| 9 | `58c6530`、`f04c302f`（本仓 `#170`） | 票/派工状态变化时向 `$WCA_EVENT_LOG` 追加一行 JSON（只有 jsonl 写入延后到事务提交后，其它监听器仍同步且抛错仍回滚；仅 adopted report 才记；未设/空白或相对路径不写；短写与失败分别 warn，成功后重置；失败不影响主流程）；只输出事件、不改行为、不加运行时依赖；当前覆盖的 kind 与边界见 `ARCHITECTURE/runtime-events.md` |

补丁 1–7 是 vendoring 之前在 `~/opt` 克隆上做的提交，编号仍可追溯；**vendoring 之后（`#160` 起）补丁直接落在本仓**，
不再有独立 fork 提交，第 8 条就是这样记的——所以这张表要随每次改动 vendored 源码的 PR 一起更新，
`install.sh --check` 只能发现"源码变了没重建"，发现不了"表格没跟"。

| 10 | 本仓本轮（`message_worker` 四尾巴 PR） | `message_worker` 的 Trigger 带 `liveOnly: true`（`spv` Source 对 `kind: 'message'` 任务标记）：`intake` 只把它投给线程上活着的 Ticket，绝不 resume 已结束的 Ticket；没有活 Ticket 接收时不进 Eval（不凭空造新票）；`queueForEval` 也拒绝这样的 Trigger |

补丁 6/7/8/9/10 与本仓 `src/spv` 的队列布局/事件消费耦合，升级时要一起核对。

## 3. installer 接管构建

`install.sh` 在写入任何安装目标前运行 `ensure_superagent_build`：

1. 用 `src/shared/install-stamp.js component superagent dsh-superagent` 计算指纹；
2. 与 `$WHEELCHAIR_AGENT_HOME/installed.json` 的 `components.superagent.digest` 比较；
3. 指纹不同、`lib/` 缺失或没有安装戳时：仅在 `node_modules` 不存在时跑一次
   `pnpm install --frozen-lockfile`，然后 `pnpm build`；
4. 构建失败即 `FAIL` + 退出 1（profile 是 `link:` 到这个目录的，不能让 installer 声称成功却留着旧 `lib/`）。

指纹覆盖构建输入和产物：`package.json`、`pnpm-lock.yaml`、`tsconfig.json`、`tsdown.config.ts`、`src/**`、`lib/**`。
`docs/**`、`tests/**`、`node_modules/**`、`.artifacts/**` 不参与，避免改文档/测试就要求重新构建。

`install.sh --check` 的 `check_superagent_build` 检查目录和 `lib/index.js` 是否在；`check_install_stamp` 把该组件与
安装戳比较，不一致时 FAIL 并给出 `bash install.sh`（内部跑 pnpm）的修复命令。所以改 `dsh-superagent/src/`
任意一行后，`--check` 会红，直到 install 重新构建并写戳。

测试用的内部 seam（正常调用不设置）：`SPV_INSTALL_SUPERAGENT_DIR` 指向 fixture 目录，
`SPV_INSTALL_SUPERAGENT_PNPM` 指向假 pnpm，`tests/test-install.sh` 因此不需要网络或真实依赖树。

## 4. profile 链接与迁移

`src/spv/profiles/superagent-source.js#superagentSource` 的优先级：

1. profile 里已有且目标存在的非历史 `link:`（用户手工配置，保留）；
2. `DSH_SUPERAGENT_PLUGIN_DIR`；
3. 默认：本 checkout 的 `dsh-superagent/`。

旧默认 `~/opt/dsh-plugins/dsh-superagent` 只用于识别和迁移：`migrate.js` 会把仍指向它的 `wca` /
`wca-spv-web` 依赖重渲染到 vendored 路径，`links.js` 会在没有 `profile-links.json` 记录时也替换该旧软链。
悬空链接不会赢过 vendored 默认。doctor 的 `profiles.dsh-superagent` 检查确认这两个 profile 的 link 目标就是本
checkout 的 `dsh-superagent/`，指到别处会 FAIL。

## 5. CI

`.github/workflows/ci.yml` 的 `dsh-superagent` job 在子目录跑：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm exec vitest run --testNamePattern '^(?!.*takes in the event lines).*'
```

`tests/sources.spec.ts` 的 feishu consumer 用例依赖 mock 往 stderr 写 `ready` 与 stdout 写事件行的顺序；两条管道的实际顺序相反，所以其中的 malformed-line 断言在上游 `8c32a9d` 就确定性失败（该文件与我们 10 个补丁无关）。CI 只按名字排除这一个用例，其余 1258 个仍然作为 vendored 树的回归门；上游修好后删掉这个过滤。

主 `ci` job 不装 pnpm：`tests/test-install.sh` 用上面的假 pnpm seam 覆盖 installer 的构建分支。

`tests/test-message-live-only.mjs`（经 `node --experimental-transform-types` 导入 `src/core/index.ts`）钉住：`liveOnly` 的 Trigger 不 resume 已结束票、不进 Eval、不新建票，但会投给活着的 Ticket（含等待人的 blocked/failed）；普通人类 Trigger 的 resume 行为不变。

## 6. 升级上游

1. 取上游纯快照：`~/bioagentforge/docs/repositories/dsh-superagent-prototype`（只读参考件）；
2. 以 `8c32a9d` 为基线，把新提交与我们 10 个补丁**逐个人工 diff**（不要直接覆盖 `dsh-superagent/`，也不要改
   `dsh-superagent/docs/**` 来消除冲突）；
3. 更新 `dsh-superagent/` 源码，同步更新本文件 §1/§2 的提交表；
4. `bash install.sh`（重建 `lib/`）→ `bash install.sh --check` → 子目录 `pnpm test` → 根 `node tests/run-suite.mjs`。

官方文档 `dsh-superagent/docs/**` 是上游的说明，不是本仓的适配层；本仓特有的行为只写在本文件和
`ARCHITECTURE/spv-source.md`。
