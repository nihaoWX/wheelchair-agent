# dsh 0.2.2 升级（#174）后 `spv` 起不来、TUI 侧 billion-context 门闩落空：回滚到 rc.5 基线与现场记录

来源：`tools/wheelchair-agent`，2026-12-17。在本仓库里管大盘的 agent 自己把自己的 dsh
会话搞挂之后，换另一个 agent（本篇作者）接手收拾；仓库里留着一个常驻 agent 在管，
它管到一半改坏了相邻代码又没收尾。下面分两段记：第一段是 `wheelchair-agent spv`
启动失败的根因和修复（项目代码缺陷）；第二段是按运营方要求把整组版本回滚到
「三方同时可用」的最高交集、以及回滚过程中踩到的每一处约束。

## 现象（spv 启动失败）

```console
$ wheelchair-agent spv
note: backends start on demand: ...
dsh: warning: 1 entry did not activate
llm-retry-always (wheelchair-agent/llm-retry-always): failed to import:
  Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'wheelchair-agent'
  imported from /home/nihao/.dsh/profiles/wca-spv-tui/
dsh-tui startup failed: ... tool-subagent-list-agents ...: never started
```

## 根因（项目代码缺陷，与 dsh 版本无关）

`#174`（`99ecb1c`，当晚 20:16）给 `wca-spv-tui` 模板新增了
`"wheelchair-agent": "link:@WHEELCHAIR_AGENT@"` 一行，并同步给 `links.js` 加了
对应 desired-link 逻辑。但机器上现有的 profile 是几天前建的，`package.json` 里没有
这一行，而 `syncOneProfile` 对已有 profile 是「dependencies 原样保留、只对
`dsh-superagent` 做纠正」（`src/spv/profiles/migrate.js`），模板新增行永远不会被
补进来；`compareProfile` 又拿现有依赖去推导期望链接（`check.js`），于是在
sync 和 check 两边都看不见这个缺口，手动 `profiles sync` 也补不回。旧版 dsh
因为解析宽容还能蒙混过去，0.2.2-rc.5 的 ESM 解析只认 profile 目录本身，于是
直接报 `ERR_MODULE_NOT_FOUND`，连带子代理工具 never started。

### 修复（已落地，未提交）

- `src/spv/profiles/migrate.js`：同步时把模板声明但 profile 缺失的 `link:`
  依赖补齐（已有链接的选择不变，`dsh-superagent` 的纠正逻辑不动）；
- `src/spv/profiles/check.js`：检查改用「同步会恢复的期望依赖」判定，
  并把 `env` 传进 `compareProfile`；
- `tests/test-profiles.mjs`：新增 `testMissingTemplateLinkDependency` 回归测试。

验证：`test-profiles.mjs` 198 passed、`test-guards.mjs` 9 passed、
完整 `run-suite.mjs` 60 suites 全过；真实机器 `profiles sync` 后
`profiles check` 全绿，从 profile 目录 import `wheelchair-agent/llm-retry-always` 正常。

## 运营方后续要求：整组回滚到「三方同时可用」的最高交集

运营方追加要求：`dsh`（版本控制在两个插件都能用的最新）+ `billion-context`
（TUI 可用）+ `dsh-commandcode-provider` 三者同时可用，且 wheelchair-agent 正常运行。
我按这个目标把版本矩阵算清后执行回滚（`0.2.2-rc.5 + tui 0.20.2 + provider 0.21.1`
→ `0.2.1-rc.5 + tui 0.21.3 + provider 0.18.4 + billion 0.1.219`）：

- provider：`0.19.11` 起 `engines.dsh` 收窄到 `>=0.2.2-rc.1`，rc.5 上装不进来；
  `0.18.4` 是最后一个同时覆盖 `0.2.1-rc.*` 与 `0.2.2-rc.*` 的版本，
  所以 rc.5 引擎上 provider 最高只能到 `0.18.4`（`npm view` 实测），不是我选的、是上限。
- dsh-tui：`0.21.3` 是最新且 peers 覆盖 rc.5；`0.19.0` 同样覆盖 rc.5，
  选 `0.21.3` 是取满足交集的最新版。
- superagent：`engines.dsh = ^0.2.1-alpha.2`，`dsh-app-boot` 有自有 engines
  时只看这一项并忽略 peerDeps，`includePrerelease` 下 rc.5 满足，不挡。
  但 #174 改的 `preset/agent.cordis.yml`（去掉 `tool-subagent-list-agents` /
  `backgroundMode`、加 `interrupt: false` 等）和 `wca-subspv` 的 standard 复刻
  是 0.2.2 的 preset 形状，退回 rc.5 必须一起退回去，否则 mount 失败。
- billion-context `0.1.219`：无 dsh peer 约束，版本上没问题；问题在门闩（见下）。

回滚动作（顺序不能乱）：

1. 先停掉正在跑的 dsh-tui 会话（替换全局引擎会让它子进程立刻失效，
   报 `subprocess runner received an invalid Linux launch request`；
   会话本身不丢，重启后可 resume — 我当时停掉了 `pts/18` 上 22:18 起的那个）；
2. 备份四个 profile 的 `package.json` / `cordis.patch.yml` 到
   `~/.dsh-backups/rollback-20261217/`；
3. 降全局 `dsh@0.2.1-rc.5` + `dsh-tui@0.21.3`，带 `--allow-scripts`，
   并对 `node-pty` 的 `spawn-helper` 补 `chmod +x`（npm 11 默认拦 install scripts）；
4. 只降两个 donor profile：`dsh plugin --profile wca add provider@0.18.4`、
   `dsh plugin --profile dsh-tui add tui@0.21.3 provider@0.18.4`，
   都带 `--config.minimumReleaseAge=0`（否则被 pnpm 静默解析到旧版）；
   **不要在 linked profile（`wca-spv-tui`/`wca-spv-web`/`wca-subspv`）里跑
   `plugin add`**，它们是符号链接、没有 pnpm-lock，会穿透改写 donor；
5. 仓库里把模板/preset/文档退回与 rc.5 对齐的那版，provider/tui 版本钉到
   最终组合（`0.18.4` / `^0.21.3`），`ui-theme` 从「改已有行」改成
   `- insert:`（TUI bundle 里没有这行，原写法只会报 not found）；
6. `wheelchair-agent profiles sync` 对齐链接与 patch；
   `profiles check` 全绿、`spv` 从项目根冒烟只打 on-demand 提示、无
   `failed to import` / `never started`，完整 `run-suite` 60 suites 全过。

## 仍未修完：TUI 侧 billion-context 门闩落空（非版本问题）

`dsh --profile wca-spv-tui --dump-config` 仍打印四条
`[billion-context] patch: entry "preset-standard/ptc/minimal/cordis" not found`。
我在 rc.3 / rc.5 / 0.2.2 三个引擎 × tui 0.19.0 / 0.20.2 / 0.21.3 三个版本上都复现了，
所以这不是版本问题、回滚引擎也修不好它：dsh-tui 的 preset 是从包里文件加载的
（`dsh-tui-agent-presets`），没有 `preset-standard` 这些行，
bili bundle 的四行门必然落空（上游 issue #3962 已纠正定性：真正的关停靠全局
`internal/config` 结构中间件 #4147，代理压缩在 TUI 侧照常工作，丢的只是排序栅栏；
`wca`/`wca-spv-web`/`wca-subspv`（web-app）四行门正常命中）。
剩下的可做项：给 TUI preset 补 `inject: [biliBasicCompactionPolicy]`
（#3962 已验证可行），或等上游动态发现 / dsh 侧聚合计数落地。
在此之前 TUI 侧压缩不要假设门闩在工作；TUI 会话的真实验证因为
`dsh --profile wca-spv-tui headless` 不是一次性入口（会挂着等），
本次只做了启动冒烟 + bili 日志确认代理存活，未做端到端模型往返。

## 规则

1. **模板新增 `link:` 依赖行时，必须同时改 sync 的补齐逻辑**：已有 profile 的
   dependencies 是保留的，模板加行不会自动落地；check 也必须按「同步会恢复的
   期望」判定，否则缺口在两边都不可见。本次的修复就是这条规则的代码化。
2. **升 dsh 必须三件套一起算**：dsh × dsh-tui peers × provider engines ×
   superagent engines，缺一个都会出现「装得上、挂不上」或「挂得上、跑不起来」。
   provider 的上限尤其容易被忽略（0.19.11 起收窄到 0.2.2 线）。
3. **linked profile 里不要跑 `dsh plugin add`**：只改两个 donor，再 `profiles sync`
   把借包链接指过去。
4. **回滚前先停正在跑的 dsh-tui 会话**，且降级后要再跑一次带 `--allow-scripts`
   的全局安装并补 `spawn-helper` 执行位。
5. 看到 `entry "...": not found` 先分清是「真缺行」还是「bundle 命名差异」：
   前者补行/改 insert，后者（如 bili 四行门）要查结构中间件有没有兜底，
   不要直接归因于版本。
6. **改模板后必须重跑 `bash install.sh` 刷新已安装 preset 文件**：`preset/agent.cordis.yml`
   是模板，`~/.dsh/.agent-presets/spv/preset-default.patch.yml` 是 install 生成的已安装副本，
   `profiles sync` 只管四个 profile 的 patch/链接，不管 preset 文件。回滚/升级只改模板不重装，
   就会出现「模板已对、已安装还是旧版」的新旧混杂。本次尾声实测：回滚时恢复了 0.2.2 模板形状
   却没重跑 install，已安装 preset 还留着已删除的 `tool-subagent-list-agents` 行，
   `spv` 直接报 `tool-subagent-list-agents ...: never started`。
   `install.sh` 是冷安装：服务在用时会拒绝，必须先 `service stop --all`、重装、再 `service start --all`。

## 检测签名

- `wheelchair-agent spv` 报 `Cannot find package 'wheelchair-agent' imported from .../profiles/wca-spv-tui/` 且 `tool-subagent-list-agents: never started`：
  先 `node ./bin/wheelchair-agent.mjs profiles check`，看 `wca-spv-tui` 有没有报
  `node_modules/wheelchair-agent is missing`；有就是本篇第一段的缺口，`profiles sync` 修。
- `dsh --profile <p> --dump-config` 出现 provider 相关 `entry "llm-commandcode" not found`
  或 billion 的 `preset-* not found`：前者多半是 donor 没装/版本不对齐，后者先查是不是 TUI profile（预期落空、看结构中间件）。
- `npm view @mars-sea/dsh-commandcode-provider@<v> engines` 与当前 `dsh --version` 不满足时，
  `plugin add` 会直接拒绝——先对版本矩阵，再动手。

## 后续（同日晚些时候整组升回 0.2.2 与 muse-ember-1.1）

provider `0.18.4` 的静态表缺 `meta/muse-ember-1.1` 一行，picker 里看不到这个模型
（catalog 本身是实时拉的、缓存里有这条，是本地标注表没跟上版）。运营方决定整组升回
`dsh 0.2.2-rc.5 + dsh-tui 0.21.3 + provider 0.21.2 + billion 0.1.219`：
`0.21.2` 三张静态表都已补齐该行，不用在 profile 里手动维护可见性。
superagent 在新线只需把 preset 形状恢复到 #174 那版；billion 无门禁、包没动。
升完后 `spv` 一度报 `tool-subagent-list-agents: never started`，根因就是规则 6：
只恢复了模板没重跑 install，已安装 preset 文件还是旧版。冷重装后已修复，`spv` 正常、
panel 在新引擎上 `ready`、完整套件 60 suites 全过。

## 相关

- 上游：billion-context #3962（四行门落空定性纠正）、#4147（结构匹配覆盖）。
- 本仓库：`docs/setup/dsh-commandcode.md` 第 2 节（当前基线与约束）、第 11 节（已知事项）；
  `docs/setup/rollback-dsh-tui.sh` 默认目标已更新为当前基线。
- 备份：`~/.dsh-backups/rollback-20261217/`（四 profile 的 package.json / cordis.patch.yml）、
  `~/.dsh-backups/upgrade-0.2.2-20261217/`（升回 0.2.2 前的 rc.5 基线清单）。
- 仓库改动未提交（等运营方 review 后再 commit）：链接修复 + 版本基线（最终回到
  `0.2.2-rc.5 + 0.21.3 + 0.21.2`）+ `ui-theme` 改 insert + 测试版本串同步 + 本记录。
