# 自托管 Hindsight：只给 worker 与 spv 挂记忆

把 [Hindsight](https://github.com/vectorize-io/hindsight)（本地记忆后端，docker 自托管）接到本机 dsh 上。
目标很窄：**worker 和 spv 有记忆，orchestrator 与面板没有**。

- 安装日期：2026-12-01
- 镜像：`ghcr.io/vectorize-io/hindsight:1.3.0`（latest release；digest `sha256:469ca4b4…c9ff5`）
- 插件：`@vectorize-io/hindsight-coding-agents@0.9.0`（dsh 原生 Cordis 插件）
- LLM：Command Code provider，模型 **`deepseek/deepseek-v4.1-flash`**（必须带 `deepseek/` 前缀，裸模型名会被 400 `unsupported_model`）

## 1. 组件与位置

| 组件 | 位置 | 说明 |
|---|---|---|
| compose 文件 | `~/.hindsight/docker-compose.yml` | 端口只绑 `127.0.0.1`；`stop_grace_period: 75s` |
| 环境变量 | `~/.hindsight/.env`（600） | LLM key / base url / 模型；key 取自 `~/.dsh/.credentials.yaml` 的 `COMMANDCODE_API_KEY_3` |
| 数据卷 | `hindsight-pg0`（pg0 数据库） | 容器内 `/home/hindsight/.pg0` |
| 缓存卷 | `hindsight-hf-cache` | 容器内 `/home/hindsight/.cache/huggingface`，首次 recall 会下 embedding/reranker |
| API | `http://127.0.0.1:8888` | `/health`、`/v1/default/banks/...` |
| 维护 UI | `http://127.0.0.1:9999` | Control Plane |
| 插件 | profile `wca`、`wca-spv-tui` | `dsh plugin --profile <p> add @vectorize-io/hindsight-coding-agents@0.9.0` |
| opt-in 配置 | `~/.hindsight/coding-agent.json`（600） | 只有列进去的 workspace 才 recall/retain |
| 安装脚本 | `scripts/install-hindsight.sh` | 幂等；`--check` 只读核对 |

## 2. 为什么“只有 worker 与 spv”

插件按**会话 workspace 的路径前缀**判断是否 opt-in（`optInOnly: true`，未命中就 fail closed）。各会话的 workspace：

| 会话 | workspace | 是否 opt-in |
|---|---|---|
| orchestrator（每个部署） | 部署的 `stateDir`（如 `~/.dsh/state/superagent`） | **否** |
| worker（所有项目） | `<stateDir>/work/<ticket>` | 是 |
| spv | `~/bioagentforge`（`~/.wheelchair-agent/spv-projects.json` 的 root） | 是 |
| 面板 | `~/.wheelchair-agent/panel` | **否** |

依据：orchestrator 的会话建在 `stateDir`（`src/app/runtime.ts:218` `sessions.ensure(masterId, machine.stateDir)`）；
worker 会话建在 `ticket.execution.directory` = `<stateDir>/work/<ticket>`（`src/executor/dsh.ts:354`、`:482`）。
`coding-agent.json` 里 5 条 opt-in 路径对应 5 个 bank：

| opt-in 路径 | bank |
|---|---|
| `~/.dsh/state/superagent/work` | `wca::wheelchair-agent` |
| `~/.dsh/state/superagent/manuscripts_skills/work` | `wca::manuscripts_skills` |
| `~/.dsh/state/superagent/pitfalls-manager/work` | `wca::pitfalls-manager` |
| `~/.dsh/state/superagent/svg_grid/work` | `wca::svg_grid` |
| `~/bioagentforge` | `wca::spv` |

脚本按 `~/.wheelchair-agent/deployments.json` 的 `stateDir` 和 `spv-projects.json` 的 root **推导**这份配置，
不硬编码路径，并在写入前拒绝“opt-in 前缀把 orchestrator workspace 或面板目录包进去”的组合。

## 3. 安装 / 核对

```bash
cd ~/bioagentforge            # 或安装后的仓库目录
bash scripts/install-hindsight.sh          # 全量：.env + compose + 起容器 + 两 profile 装插件 + 写 coding-agent.json
bash scripts/install-hindsight.sh --check  # 只读核对，不改文件、不重启
bash scripts/install-hindsight.sh --env    # 换 key 后只重建 .env
bash scripts/install-hindsight.sh --plugin # install.sh / profiles sync 之后补回插件
```

`--check` 核对：镜像 digest、容器运行状态、两个卷挂载点、`/health`、端口只绑回环、`.env` 权限与 key 是否为
`COMMANDCODE_API_KEY_3`、两个 profile 的 `--dump-config` 是否含插件行、`coding-agent.json` 的 opt-in/bank 映射是否齐全且没覆盖 orchestrator/面板。

## 4. 让它生效（需要人操作，脚本不重启任何服务）

插件在 dsh 进程启动时加载，所以：

- **worker**：spv 下次 fork worker 时自然是新进程，自动带上插件，不需要动正在跑的 worker。
- **spv**：SPV 启动器直接
  `dsh --profile wca-spv-tui --patch ~/.dsh/.agent-presets/spv/preset-default.patch.yml`
  （`wca-spv-tui` 尚未安装时回退到 `dsh-tui`），所以新建的 spv 会话会加载装进 `wca-spv-tui` 的插件。
  已经跑着的 spv 仍是旧进程，要带上插件需要重启一次（`/restart-wheelchair-agent`，或重新 `wheelchair-agent spv`）；
  本脚本不重启任何服务，也不会把插件装进 `dsh-tui`。
- **orchestrator / 面板**：不装、不重启。面板跑 `wca` profile，但它工作目录在 `~/.wheelchair-agent/panel`，不在 opt-in 列表里。

## 5. profile 漂移（重要）

**`#96` 起不再是问题**：`profiles sync` 会保留你手工加进 `dsh.profile.bundles` 的行（写在模板行之后），
`profiles check` 把它们当 `note` 而不是 drift（`note: profile "wca" keeps 1 extra bundle(s) added by hand: …`），
`dependencies` 与 `package.json` 里你自己加的字段也一并保留。所以 `install.sh` / `profiles sync` 之后不需要
再补 `--plugin`；只有你手动删掉那行、或换了 profile，才重跑 `bash scripts/install-hindsight.sh --plugin`。

`wca-spv-tui` 是 linked profile（`node_modules` 里是符号链接 + `profile-links.json`），没有 pnpm-lock，
`pnpm add` 会因 registry 上缺某个 `@deepseek-ai/*` 版本而失败。脚本对它的做法是：把插件包从 `wca` 借过来
（符号链接 `node_modules/@vectorize-io`），再补 package.json 的 dependency + bundle。`profiles.js` 只回收
自己记录过的链接，所以这个符号链接不会被同步清掉。

## 6. 运维

```bash
cd ~/.hindsight
docker compose ps                          # 容器状态
docker compose logs -f hindsight           # 日志
curl -fsS http://127.0.0.1:8888/health     # 健康（database: connected）
docker stats --no-stream hindsight         # 内存
```

**备份**（整库 zip，容器内生成后拷出来）：

```bash
mkdir -p ~/.hindsight/backups
docker compose exec hindsight /app/api/.venv/bin/hindsight-admin backup /tmp/hindsight-backup.zip
docker cp hindsight:/tmp/hindsight-backup.zip ~/.hindsight/backups/hindsight-$(date +%F).zip
```

只备份/迁移某一个 bank：`hindsight-admin export-bank --bank wca::spv --output /tmp/bank.zip`，
导入用 `hindsight-admin import-bank --archive /tmp/bank.zip`（目标 bank 不能已存在；可在新机器的容器里执行）。

**升级**：把 compose 里 `image:` 的 tag 改成新 release（同时更新注释里的 digest）→

```bash
cd ~/.hindsight && docker compose pull && docker compose up -d
```

升级前先按上面备份。`stop_grace_period` 必须保持 75s，低会在写库中途硬杀、损坏 pg0。

**拉不动 ghcr 时本地构建**：compose 里有一段注释掉的 `local-build` service（`context` 是官方仓库对应 tag，
`HTTP_PROXY/HTTPS_PROXY` 填宿主机代理），取消注释后 `docker compose --profile local-build build` 再
`docker compose --profile local-build up -d`。构建镜像的耗时远大于拉镜像，正常不要开。

**不要清理**：`~/.hindsight/`、docker 卷 `hindsight-pg0` / `hindsight-hf-cache` 是持久状态，不属于任何 workspace；
`work-gc` 之类的清理逻辑不应把它们纳入。

## 7. 已知边界

- 插件注册的 `hindsight_*` 工具是**进程级**的：只要 profile 里有一个配置目录 opt-in，工具就出现在该 profile
  所有会话里，包括 orchestrator。但每个会话是否真的读写记忆由 workspace 前缀决定，未 opt-in 的会话调用会被拒。
  （实测结果见本单 PR。）
- bank 之间不共享：不同 worker 各自一个 bank，spv 一个 bank。
- 换 key 或换模型：改 `~/.hindsight/.env` 后 `docker compose up -d`（会重建容器，数据在卷里不丢）。

## 8. 排障

| 现象 | 处理 |
|---|---|
| `/health` 一直不 200 | `docker compose logs hindsight`；首次启动要跑迁移，给到 2 分钟 |
| retain 报 401/403 | `.env` 里 key 不对或过期；`--env` 重建 |
| 400 `unsupported_model` | 模型名必须 `deepseek/deepseek-v4.1-flash` |
| retain 抽取失败 / 很慢 | LLM 慢（2.8–31s），operation 是异步轮询；彻底失败时 `HINDSIGHT_API_RETAIN_EXTRACTION_MODE=chunks` 降级（不调 LLM，只分段存储） |
| 首次 recall 很慢 | 正在下 embedding/reranker 到 `hindsight-hf-cache` 卷，只有第一次 |
| 拉镜像失败 | `docker info \| grep -i proxy` 看 daemon 代理；或走 `--profile local-build` |
| 8888/9999 被占 | `ss -ltnp \| grep -E ':(8888\|9999)'`，先让出端口再 `docker compose up -d` |
