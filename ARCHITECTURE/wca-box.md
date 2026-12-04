# wca-box：spv/subspv 的信箱

## 定义

- **谁用**：spv 与 subspv，共用一个信箱；worker、orchestrator、面板都不进这个信箱。
- **存什么**：待办与运行期异常。`kind` 是**开放字符串**，`anomaly` 只是第一个约定值（`todo` 等以后再加），
  任何一层都不许把它枚举死。
- **状态只有两个**：`open`（未解决）/ `resolved`（已解决）。没有"处理中"。
- **分工**：数据面全在 Rust（`crates/wca-core/src/mailbox.rs`，子命令 `wca-box`）。JS 只做参数整形与展示，
  **从不直接读写**这两个文件。

## 落盘

`<data root>/wca-box/`（与收件箱、`work` 记录同源，所以备份/迁移跟数据根走）：

| 文件 | 内容 |
|---|---|
| `box.jsonl` | 一行一条 JSON：`id`/`kind`/`status`/`title`，可选 `detail`/`project`/`thread`/`ticket`/`assignment`/`source`，`createdAt`；解决时加 `resolvedAt`/`resolvedBy`/`resolution` |
| `cursor.json` | 提醒游标 `{version, updatedAt, ids}`，`ids` 是"已提醒过的条目 id → 提醒时间" |
| `box.lock` | `O_EXCL` 跨进程锁，30 s 未动视为崩溃遗留、10 s 等不到以 `busy` 失败 |

写一律在锁内 read-modify-write：临时文件 + `rename`（0644），所以读者看不到半行，两个并发 `add` 都不会丢。

## 提醒语义（游标是 id 表，不是时间戳）

只要有新的未解决 `anomaly`，下一次 spv/subspv 调用 `wca_box` 就先拿到提醒——这是信箱存在的理由。

- `remind` 返回游标里没有的 open 条目，随即把它们记进游标：**每条只报一次**。
- 已报过再 `reopen`：不重复报（"报过"约等于"已处理"，别唠叨）。
- 首次报之前就 resolve、之后 `reopen`：报一次。
- `cursor.json` 损坏或版本不符：重放一次，而不是丢掉提醒。
- `detail` 截断到 1 KB 并注明 `…[truncated N bytes of M]`，一条异常不能撑爆提醒。

## 表面

| 层 | 位置 | 说明 |
|---|---|---|
| Rust | `crates/wca-core/src/mailbox.rs` + `main.rs` 的 `wca-box` | op：`add`/`list`/`search`/`get`/`resolve`/`reopen`/`remind`/`stats` |
| 壳 | `src/shared/box.js` | `resolveBoxRoot`（`migrate:false`，只解析路径）、`addEntry`/`listEntries`/`remind`/`reminderText` 等 |
| 工具 | `src/shared/box-tools.js` | `wca_box`（先 `remind` 再查询，可 `add`）、`wca_box_resolve`；两宿主共用一份定义 |
| 注册 | `src/spv/tools.js`（spv 表第 8 个工具族）、`src/spv/subspv-watch.js`（`ctx.tools.register`，fake ctx 有守卫） | |
| CLI | `src/cli/box.js` | `wheelchair-agent wca-box add\|list\|search\|get\|resolve\|reopen\|remind\|stats`，`--json` 打核心信封 |
| 跨界 | `src/shared/queue.js` 的 `coreOp()` → `mailboxOp()` | 保持 `runCore([…])` 只有 5 个调用点（`tests/test-guards.mjs`） |

## 不做什么

- **不从 worker 失败自动入库**：那是 `error-injection` 那张单；接线时在失败路径调
  `addEntry(root, { kind: 'anomaly', … })`，并按"谁派的注给谁"投递。
- **不做部署隔离**：信箱在数据根下，一个数据根一个信箱。

证据：`crates/wca-core/tests/mailbox.rs`（并发、截断、游标边界）与 `tests/test-box.mjs`（CLI 八子命令、
用法错误、两个工具在 spv 表上）。
