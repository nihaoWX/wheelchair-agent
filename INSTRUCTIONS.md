# 本文件如何读

- 我没提到的不一定现状不对，可以保持
- 我提到的并且与现状不符合的，直接修改

# wheelchair-agent概念/形态

## 概念
一个正在开发的准备面向大众的agent，它预设一整套工作流程，工作流程由dsh-superagent提供骨架，再额外增添内容补全，最终的得到一个简单易用的开箱级agent。

- 因为面向大众，所以不要根据本机的路径或特点去硬编码，而是面向通用场景。
- agent无需自己判断做得开不开箱，我自有打算。

## 形态
cli + 插件，插件是为了与dsh/dsh-superagent接入，通常是薄入口，真正的业务逻辑在cli，并且wheelchair-agent的现有设计部分功能需要脱离dsh运行（jobctl，各类轮询），所以说cli很符合这个要求。

- 通过`install.sh`一键安装
- 数据根在：Linux是`~/.wheelchair-agent/`，主要存放一些wheelchair-agent自身的独有设计内容

## 目录/仓库/git管理

- spv项目和subspv项目：spv位于一个管理所有仓库的顶层路径（spv项目），这里是`bioagentforge/`（面向大众的产品不要硬编码，应该是可供其他用户配置的）。各个subspv管理对应的仓库（subspv项目），例如`research/<a task>/`, `tools/<a tool>/`。

### 普通开发项目(`tools/<a tool>`)用clone，研究项目（`research/<a task>`）用worktree

注意worker才是clone或者worktree，spv和subspv都是直接位于源目录的。
clone和worktree实际上可能差不多，superagent官方似乎推荐worktree，开发项目我们用clone实际上历史遗留，不过我感觉不什么大问题，因此研究项目可以用worktree试试，这样更符合superagent官方的意思。
- 在一个开发项目里，真实工单开始时是将仓库clone到`<stateDir>/work/<ticket>/`，然后worker在clone里工作。
- 在一个研究项目里，clone和worktree实际上差不多，因为研究项目和开发项目最大的不同就是研究项目的数据量很庞大，在我目前的设计里，这些数据全部都不进`.git`，所以无论是clone还是worktree，worker都需要回源目录拿数据，既然superagent官方推荐worktree，那就worktree好了。

### subspv项目分别部署superagent

- 各subspv项目分别部署superagent，spv根仓不部署：superagent的原设计似乎是每个仓库各自部署，分别部署的特征就是每个仓都各自含它们的orchestrator。我们的旧设计（截止到PR#41之前）都还是单部署，就是只挂`bioagentforge`进去，其余的仓都是拐一个弯去实现功能的。我思考了一下发现完全没必要单部署，遵循superagent的各自部署更加符合原生设计并且完全和我的设计理念不冲突，因此就采用小仓分别部署，`bioagentforge`不部署。`bioagentforge`这个spv根仓属于是我们自己的设计，也没啥比较关联到superagent，因为不关联该实现的功能还可以实现。

### spv项目和subspv项目的管理

我建议在wheelchair-agent的数据根`.wheelchair-agent/spv-projects.json`下记录：spv项目+subspv绑定关系。

假设我在`~/bioagentforge`开了个spv（spv的工作目录就是它）管理这个目录下诸多小仓，那么这个`~/bioagentforge`就是一个spv项目。
而`~/bioagentforge`下的子目录可以被注册为subspv项目。
但是`~/biaogentforge`下的子目录不可以被当成spv项目，已注册为subspv的项目也不可以同时注册为spv项目。

目的是解决随意在spv项目下再开spv项目，比如说`bioagentforge`与`bioagentforge/wheelchair-agent`绑定，那么`wheelchair-agent`就不能做spv项目，它只能是小仓即subspv项目，但是至于subspv项目能不能跟2个及2个以上的spv项目绑定呢这个待定。

所以落到实际的启动命令`wheelchair-agent spv`, 它应该检测这条命令启动的目录位置是不是spv项目，如果刚好等于`spv-projects.json`的其中一个`root`字段，那就成功，如果是某个已经注册spv项目的目录下或者直接等于某个subspv项目，那不行，如果都不符合那就说明是新建spv项目。

### git以及clone

- `<stateDir>/work/<ticket>/`的clone和worker的会话管理：clone在`ticket.delivered`后经过检查（无进程占用+树干净+已提交到远程）就删除，因为它可以由源头`tools/<a tool>` + commit id恢复，所以删了省磁盘空间；worker的会话在`ticket.delivered`后归档，理由是webui如果不归档这些积压的会话会很乱，归档也是可以取消的，如果这个worker未来再次被拉起，可以取消归档。

### profile，实例与spv和worker

superagent在多部署的语境下，不同subspv项目会共享一个我们自定义的`wca`profile（含web和dsh-superagent），但是跑起来是各自有一个实例（`.wheelchair-agent/deployments.json`）。spv的profile就是隔离的，不属于superagent的profile，换言之就是一个单独profile，但是因为spv要在tui或者web端交互(可以选择)，所以需要和dsh-tui绑定，即`wca-spv-tui`或者`wca-spv-web`。
所以会是这样的，假设用户想spv在web交互，那就启动`wca`+`wca-spv-web`，如果是tui，那就`wca`+`wca-spv-tui`。
以下是3个profile含有的东西：
- `wca`: base + web + superagent + wca-webui + spv Source(`insert: {id:
  wheelchair-spv, name: 'wheelchair-agent/spv-watch'`}) + dsh-commandcode-provider + billion-context + dsh-context
- `wca-spv-tui`: base + dsh-tui + dsh-commandcode-provider + billion-context + spv 那套工具和斜杠命令
- `wca-spv-web`: base + web + dsh-commandcode-provider + billion-context + spv 那套工具和斜杠命令

# 其他核心信息索引

- `INSTRUCTIONS/4_agent.md`: 4种agent的具体定义和配置
- `INSTRUCTIONS/reliability.md`: wheelchair-agent的一些可靠性，让它更稳定
- `INSTRUCTIONS/hook.md`: wheelchair-agent的一些可配置的hook
- `INSTRUCTIONS/webui.md`: webui怎么做
- `INSTRUCTIONS/architecture.md`: 具体写了一些wca的架构设计
- `INSTRUCTIONS/audit.md`: 记录一些我的检查内容，有未办和待办，但是我会更新不及时，所以agent看到未办不一定是真的没办
