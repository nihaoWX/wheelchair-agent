# 系统提示词：spv / subspv 的追加加载

## 结论（先读这一段）

- **扩展点是 dsh 的 `systemPrompt` 服务**，不是用户消息、不是 `AGENTS.md`、不是 session 级 `context()`。
  插件在 `apply()` 里调用 `ctx.systemPrompt.section({ name, order, text, interpolate: false })`。
- **它是追加，不是替换**：dsh 先把原生段落（`harness:identity`、工具、`deployment:persona-suffix` 等）
  按 `order` 排序，最后用 `\n\n` 拼起来。我们的段落 `order` 取 `DEPLOYMENT_PERSONA_SUFFIX`（数值 10200，
  最后一个原生段），因此文件正文稳定落在原生提示词之后。**不要**用 `complete: true`（那会替换整份提示词）。
- **一次会话只注入一次**：注册发生在插件 `apply()`，dsh 的 section registry 对同一 scope 的同名 section
  直接抛 `prompt section "<name>" is already registered`，`system-prompt/change` 只在注册/注销时发。
  因此重连、重启、重复 mount 都不会把正文追加第二遍；重复 mount 是响亮的加载错误。
- **`interpolate: false`**：提示词是给模型看的字面文本，文件里的 `{{...}}` 不能被 dsh 当变量解析。
- **失败必须响亮**：文件缺失、为空、不是绝对路径、首行不是 `# ` 标题，插件都抛错并点名路径和修法
  （`rerun install.sh` / 从 `docs/sys_prompts/` 恢复），绝不静默退化成“只用 dsh 原生提示词”。
- **启动前还要自行校验**：dsh 只把少量必要 boot entry 的失败当致命，其他插件行失败只在 artifact log
  里留 warning。dsh 的输出被服务管理器重定向后，这等于“启动成功、只用原生提示词”。因此
  `src/cli/spv.js`、`src/cli/service.js`（`start --all` 的浏览器 SPV）、`src/cli/subspv.js` 在启动
  前都调用同一个 `loadPromptFile()`，`preset/spv-launcher.sh` 的受监督分支也检查文件存在且首行是
  `# `；任何一处不通过都以非零状态退出并打印路径和修法。

依据：`@deepseek-ai/dsh-system-prompt`（dsh 0.2.1-rc.3）的 `lib/index.js` 与 `lib/types/index.d.ts`。
`section()` 用 `layers.effect` 登记 NamedEntries，`assemble()` 合并 global + scope 链、按
`order - order || compareNames(name)` 排序后 join；`SECTION_ORDERS` 里 `HARNESS_IDENTITY=-1000`、
`TOOL_*=1000..3000`、`HARNESS_SOURCE=10000`、`WEB_SURFACE=10100`、`DEPLOYMENT_PERSONA_SUFFIX=10200`。
同目录下 `dsh-tool-goal`、`dsh-plan-mode` 是官方用法样例（`inject: ['systemPrompt']` + 唯一 section name）。

## 为什么不能用 dsh 的 `context()`

`ctx.systemPrompt.context()` 是“运行期上下文”，会变成持久的 **user-role snapshot**；它解决的是“本轮告诉模型
某个事实”，不是“这份会话的角色提示词”。用它冒充系统提示词，既违反用户“追加到系统提示词”的定义，也会让
上下文压缩/回放重复看到它。本实现只用 `section()`。

## 本仓库的接线

| 角色 | 段落来源 | 谁把文件放进去 |
|---|---|---|
| spv | `<preset>/sys-prompts/spv-sys-prompts.md` | `install.sh render_into()` 从 `docs/sys_prompts/` 复制 |
| subspv（`tools/<name>`） | `<preset>/sys-prompts/proj-dev-subspv-sys-prompts.md` | 同上 |
| subspv（`research/<name>`） | `<preset>/sys-prompts/research-task-subspv-sys-prompts.md` | 同上 |

- 插件：`src/spv/sys-prompt.js`，包导出 `wheelchair-agent/sys-prompt`，section name 固定
  `wheelchair-agent:sys-prompt`。它只 import Node 内置模块——preset 目录里的模块不能解析 dsh 包
  （同 `src/spv/tools.js` 头的 MODULE_NOT_FOUND 说明）。
- spv preset：`preset/agent.cordis.yml` 的 `spv-sys-prompt` 行，`name` 由 `build/render-preset.mjs`
  把 `@SPV_SYS_PROMPT_PLUGIN@` 换成 `file://<安装目录>/src/spv/sys-prompt.js`；浏览器 SPV 的
  `preset/profiles/wca-spv-web.patch.yml` 有一行同样的镜像（模板测试按 name 逐字比对）。
- spv 的文件路径：安装器渲染进 `preset/spv-launcher.sh`（`WHEELCHAIR_SPV_SYS_PROMPT`），
  `src/cli/spv.js` 对 web / TUI 两个入口也导出同一个变量，`service start --all` 启动浏览器 SPV 时由
  `src/cli/service.js` 补同一个变量，所以绕过 launcher 的自定义启动器仍能加载。
- tmux 服务管理器只把自己环境里**已有**的变量重新导出给 dsh：`WHEELCHAIR_SPV_SYS_PROMPT` 与
  `WHEELCHAIR_SUBSPV_SYS_PROMPT` 都在 `commands/superagent-service.py` 的转发白名单里。少了这一步，
  `!!js process.env.*` 在 dsh 里是 `undefined`，行会在 audit 里只留 warning，表现为“启动成功但只有原生提示词”。
- subspv 是**整进程 profile** `wca-subspv`，一个 profile 服务所有项目，所以提示词按项目选：CLI 在
  `subspv start` 时用 `src/spv/subspv-host.js` 的 `subspvSysPromptFile()` 选文件，写进
  `WHEELCHAIR_SUBSPV_SYS_PROMPT`。插件行本身在 `preset/profiles/wca-subspv.patch.yml` 的 `insert:` 块里：
  overlay 的非 insert 行只能覆盖已存在的 id，不能新增；每个项目的文件差异由环境变量携带。
  `tools/*` 与 `research/*` 之外的 project 在 start 阶段直接失败，没有默认值。
- doctor：`spv.sys-prompt`（basis `INSTRUCTIONS/4_agent.md:105`，anchor `spv由前到后加载`）检查
  preset/镜像各恰好一行、插件恰好注册一个 section、三个文件存在，以及四条启动路径确实调用了
  `loadPromptFile` / launcher 的前置检查；如果本机已安装 preset，还检查安装目录里的那一行和三个
  `sys-prompts/*.md`，避免“源码改了但没重装”静默通过。

## worker / orchestrator：dsh-superagent 的 `append`

`INSTRUCTIONS/4_agent.md:107-108` 要求两者在原生提示词之后加载各自那份文件。dsh-superagent（`afaace9`，
PR #4）的 prompt 配置支持 `append: {orchestrator, worker}`：该角色的提示词末尾多一个 `runtime/append/<role>`
段，未配置时输出逐字节不变。

- `wheelchair-agent deployment prompts [--project <p>] [--check] [--force]`（`src/spv/deployment-prompts.js`）
  对每份注册部署 `GET/PUT /orchestrator/api/prompts`（loopback，`x-orchestrator-request: 1`，带 `revision`
  乐观并发，409 重读一次再试一次），把 `<preset>/sys-prompts/<kind>-<role>-sys-prompts.md` 全文写进
  `append.orchestrator` / `append.worker`。`tools/*` 用 `proj-dev-*`，`research/*` 用 `research-task-*`，
  其它 project 报错。
- 空/缺失 → 写；与文件相同 → 幂等跳过并打 `note:`；与记录 `records/prompts-append.json` 的 sha256 相同
  （我们上次写的，但重装后文件变了）→ 重写；两边都不同 → 判定手改，保留并提示 `--force`。`--check`
  只读，漂移 exit 1。
- 启动前置：`src/cli/service.js` 的 start/restart 与 `dispatch` 的按需启动先经
  `preflightDeploymentPrompts()` 校验该项目的两份文件存在，安装不全就失败，绝不带着旧 append 启动。
- doctor `prompts.append.orchestrator` / `.worker`（basis `INSTRUCTIONS/4_agent.md:107-108`）经面板 API
  比对每份部署的两个 append 与安装文件；部署未运行只 warn，不把“没启动”当失败。
- `install.sh` 的拷贝/`check_preset` 白名单与 `src/spv/check.js` 的 `PRESET_FILES` 都包含
  `src/spv/deployment-prompts.js`、`src/shared/doctor/checks/prompts.js` 与四份
  `*-{orchestrator,worker}-sys-prompts.md`。
- 验证：`tests/test-deployment-prompts.mjs`（假面板：缺失→写、幂等、手改保护、`--force`、409 重试、
  `--check` 退出码、tools/research 选文件、doctor PASS/FAIL；手改用例断言没有 PUT，所以“改回覆盖”会让它变红）。

## 与 `INSTRUCTIONS/4_agent.md:28` 的关系

`:28` 说的是“spv 的系统提示词**除了**追加文件外，不要另写关于 wheelchair-agent/spv 的角色提示词”，
`:105` 说的是“spv = dsh 原生 + `spv-sys-prompts.md`”。两者不冲突：本实现没有新增 persona 段落，只追加
`docs/sys_prompts/` 里那份文件。旧的 doctor 检查 `spv.no-extra-prompt`（扫到任何 `systemPrompt` 就失败）
是把 `:28` 读成了“禁止一切追加”，已由 `spv.sys-prompt` 取代；旧检查会与 `:105` 直接互斥。

## 验证

- `tests/test-sys-prompt.mjs`：假 registry 复刻 dsh 的“同名重复报错 + 按 order/name join”契约，断言注入
  正文与文件逐字节相等、恰好一次、第二次 apply 报重复；五种坏文件都报错并点名路径；subspv 按项目类型选
  文件、未知类型失败；`render-preset.mjs` 渲染后占位符消失且 `file://` 指向安装目录。
- `tests/test-preset.mjs` / `tests/test-profiles.mjs` / `tests/test-subspv-host.mjs`：preset 无 persona、
  镜像行逐字一致、subspv overlay 的每个 `process.env.*` 都在 manager 环境里有值。
- `install.sh --check` 的 preset 白名单同时校验新增的 `src/spv/sys-prompt.js` 与三个 `sys-prompts/*.md`；
  `tests/test-sys-prompt.mjs` 还会用假的 `tmux`/`dsh` 真正运行一次 service manager，断言它拼出的 tmux
  命令里带着两个 `WHEELCHAIR_*_SYS_PROMPT`；doctor 的 mutation 测试会删掉白名单里的名字并确认
  `spv.sys-prompt` 变红。
