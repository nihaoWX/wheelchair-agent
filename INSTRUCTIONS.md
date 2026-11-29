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

# wheelchair-agent的3种agent

## 概念

3种agent是：supervisor（spv），orchestrator，worker
- spv：假设未来wheelchair-agent设计出色，用户只需要与spv对话（现在暂时做不到单会话可以稳定且出色得完成多个大项目），也就是只有一个会话。spv通常负责与用户讨论，管理多个项目，并且位于多个小仓的上游目录，例如本目录是`bioagentforge/`下有`tools/<a tool>`和`research/<a task>/`，`bioagentforge`就是spv项目。
- orchestrator：superagent的原生agent，它负责长期盯一个仓库，协调worker等。它盯的这个仓库就叫`orchestrator项目`，在本目录里`tools/<a tool>`和`research/<a task>`就是orchestrator项目。
- worker：superagent的原生agent，是真的在做事的一线agent，它被orchestrator启动并且直接完成上游布置的任务.

## 3种agent如何协作

理想状态下spv可以代替用户同时全自动跟进多个orchestrator项目，orchestrator是单个orchestrator项目的管理者，worker是一线员工。
- 例子A：假设用户同时需要推进几个研究项目，几个项目开发任务，并且项目之间有联系：这个联系我称之为`基于实践的工具开发的loop`(仅我个人的开发习惯，不是wheelchair-agent的正式内容)。具体是在研究项目（research task）的过程中需要用到一些工具，这些工具其实正在本地开发（project-development task），工具的改进需要通过真实使用获得反馈，所以就会有：研究项目A的worker使用了开发项目A的工具，发现不满意/有bug等，然后报一个issue，这个issue会激活开发项目A的orchestrator，然后开始修。
- 例子B：用户想要与spv讨论某个研究项目，某个开发项目的事，那么spv就要与用户充分讨论。
上面的例子中，3种agent各自负责的点我感觉是这样的：
- 1. spv最懂用户需求，尽量只注入必要信息：例子A的`基于实践的工具开发loop`工作规则spv会在spv加载的`AGENTS.md`或记忆等地方知道这种项目间协作流程，总之spv肯定是最先知道且长期遵守这套工作规则的agent。例子B的讨论，这种类型的对话强要求spv尽量不被打断/分心，直到`PR#72`，这个要求还不能达到，因为此前spv会被各类会话信息注入，而用户的讨论需要尽量不被这些东西打断，当然是尽量，spv不可能不注入任何信息，spv必然知道派了什么worker，worker干了什么，什么结果这些东西，总之这个只是尽量减少而不是完全不注入。
- 2. spv唤醒orchestrator完成部分任务但orchestrator仍无bash工具：spv将没必要的任务外派，可以尽量减少噪声进而做到我上面说的例子B。spv必然知道派了什么worker，这些worker干了什么，worker完成了没，这是必须的上下文，即spv知晓全局信息，但是检查PR等等这类任务可以不用spv来完成，可以由orchestrator派worker完成（因为superagent没有给orchestrator开放bash工具，也就是说它只读，deepseek官方这么设计可能有一定道理，我直接遵守）。
- 3. orchestrator有它对应项目的总览上下文并且比spv详细，但不等于orchestrator决策上一定比spv更对：比如orchestrator会知道这个项目历史有什么变化（举个例子就是具体到某个分析或者某个函数），知道这个项目最细节的构建方向（`ARCHITECTURE`）。但是既然这样的话，spv也可以通过当场阅读HARNESS做到，为什么我一定要分一个orchestrator出来呢，我认为spv的上下文和注意力是有限的（虽然在压缩策略2中使用了billion context，但是太多项目的上下文涌入可能会有损伤注意力的嫌疑），毕竟spv不止管理一个项目，要是全部都读一遍HARNESS可能会不太好（当然必要情况下spv是可以读的，会损伤注意力也只是我的猜测，可能平时低频读读还是没什么大问题），所以这样想的话，这个职责只能落到orchestrator上。orchestrator虽然有更细节的上下文，但是不意味着决策层面比spv更对，理论上我感觉是无法区分的，但是为了agent协作更干净，我还是默认spv的决策最优先。
- 4. orchestrator在spv调用`spv_dispatch`后才能调worker，orchestrator不能发消息给spv，只能spv -> orchestrator：orchestrator不能在spv未经允许情况下自发决策去派worker，因为orchestrator自发决策的话会造成spv没有这个orchestrator项目的最新上下文，即有错位。但是矛盾点就来了，orchestrator在前面的假设里可能会比spv更了解项目，是否可能存在一种情况是spv错了但orchestrator对了，所以要给orchestrator发信息给spv的工具吗？我认为不给，正如前面所说的实际上谁对都有可能，但是我需要agent协作更干净，给这个工具给orchestrator风险就是orchestrator小事就发消息，违反上述尽量减少注入给spv信息的原则。

## 目录/仓库/git管理

- spv项目和orchestrator项目：spv位于一个管理所有仓库的顶层路径（spv项目），这里是`bioagentforge/`（面向大众的产品不要硬编码，应该是可供其他用户配置的）。各个orchestrator管理对应的仓库（orchestrator项目），例如`research/<a task>/`, `tools/<a tool>/`。
- worker怎么工作：真实工单开始时是将仓库clone到`<stateDir>/work/<ticket>/`，然后worker在clone里工作。
- 各orchestrator项目分别部署superagent，spv根仓不部署：superagent的原设计似乎是每个仓库各自部署，分别部署的特征就是每个仓都各自含它们的orchestrator。我们的旧设计（截止到PR#41之前）都还是单部署，就是只挂`bioagentforge`进去，其余的仓都是拐一个弯去实现功能的。我思考了一下发现完全没必要单部署，遵循superagent的各自部署更加符合原生设计并且完全和我的设计理念不冲突，因此就采用小仓分别部署，`bioagentforge`不部署。`bioagentforge`这个spv根仓属于是我们自己的设计，也没啥比较关联到superagent，因为不关联该实现的功能还可以实现。

### spv项目和orchestrator项目的管理

我建议在wheelchair-agent的数据根下记录：

这里记录wheelchair-agent的spv的项目，意思就是，假设我在`~/bioagentforge`开了个spv（spv的工作目录就是它）管理这个目录下诸多小仓，那么这个`bioagentforge`就是一个spv项目。但是`~/biaogentforge`下的小仓不可以被当成spv项目

目的是解决随意在spv项目下再开spv项目，比如说`bioagentforge`与`bioagentforge/wheelchair-agent`绑定，那么`wheelchair-agent`就不能做spv项目，它只能是小仓即orchestrator项目，但是至于orchestrator项目能不能跟2个及2个以上的spv项目绑定呢这个待定。

### git以及clone

- `<stateDir>/work/<ticket>/`的clone和worker的会话管理：clone在`ticket.delivered`后经过检查（无进程占用+树干净+已提交到远程）就删除，因为它可以由源头`tools/<a tool>` + commit id恢复，所以删了省磁盘空间；worker的会话在`ticket.delivered`后归档，理由是webui如果不归档这些积压的会话会很乱，归档也是可以取消的，如果这个worker未来再次被拉起，可以取消归档。

### profile，实例与spv和worker

superagent在多部署的语境下，不同orchestrator项目会共享一个我们自定义的`wca`profile（含web和dsh-superagent），但是跑起来是各自有一个实例（`.wheelchair-agent/deployments.json`）。spv的profile就是隔离的，不属于superagent的profile，换言之就是一个单独profile，但是因为spv要在tui或者web端交互(可以选择)，所以需要和dsh-tui绑定，即`wca-spv-tui`或者`wca-spv-web`。
所以会是这样的，假设用户想spv在web交互，那就启动`wca`+`wca-spv-web`，如果是tui，那就`wca`+`wca-spv-tui`。
以下是3个profile含有的东西：
- `wca`: base + web + superagent + wca-webui + spv Source(`insert: {id:
  wheelchair-spv, name: 'wheelchair-agent/spv-watch'`}) + dsh-commandcode-provider + billion-context + dsh-context
- `wca-spv-tui`: base + dsh-tui + dsh-commandcode-provider + billion-context + spv 那套工具和斜杠命令
- `wca-spv-web`: base + web + dsh-commandcode-provider + billion-context + spv 那套工具和斜杠命令

实例-orchestrator项目保护机制：
上面说到wheelchair-agent的数据根会记录spv-worker的绑定关系，我这里再增加一个机制：
实例-orchestrator项目绑定，意思就是这个路径的orchestrator项目不能在别的实例下跑，比如`tools/pitfalls-manager`这个orchestrator项目现在绑定了`pitfalls-manager`，那么如果想要在别的实例下跑修改`pitfalls-manager`的worker是不行的。

# wheelchair-agent与dsh-superagent

- dsh-superagent能不改就不改，尽量顺着源码

# worker和orchestrator的管理

- worker只能提交PR不能通过PR，spv可以审核/通过PR。但是本wheelchair-agent我建议可以直接自动合并，自动合并是通过在wheelchair-agent的这个插口上挂一个脚本`ticket.delivered`，这个事件的意思相当于一次worker的成功工作完成结束（它有可能被再次拉起，所以名字不叫工单结束）。
- 压缩上下文策略1：目前worker在上一单正常结束，下一单来之前（`ticket.started`）会压缩上下文，因为我在实际观察中发现那些worker再次拉起后执行的任务有时候不是旧任务，也就是说旧任务大部分时候是完成并且没太大问题，同时如果不压缩，上下文窗口将会持续增长到很大，成本极高，因此我上面说的这个时间点压缩是最优的。orchestrator则是在上下文窗口20%左右的时候压缩，orchestrator的上下文也是会缓慢持续增长，如果不管只会在窗口极大时自动压缩，成本很高。
- 压缩上下文策略2：依靠billion-context，这个项目会自动压缩，目前我感觉可以尝试它，暂时放弃压缩策略1（注意这个项目会禁原生压缩，所以记得把压缩策略1给关闭了免得冲突）。这个东西给worker，orchestrator，spv全部都挂上。
- orchestrator的功能：在wheelchair-agent的协作模式里，spv的`spv_dispatch`实际是先经过它然后由它真派worker，看起来有点冗余，但是我思考之下还是决定保留这个机制，orchestrator拥有一些和spv不一样的工具，同时职责和spv存在非重合的地方，有时候可以充当一个检查功能，所以我决定留下。

# 插口

## 概念

插口是我对wheelchair-agent的一个设计点，它提供dsh/dsh-superagent/wheelchair-agent的各类事件hook，用户可以基于这些事件根据自身的工作内容配置自己的东西。允许接入sh脚本，当这些事件发生时将会直接运行配置的sh脚本。不只是限制sh脚本，还有其他接入方式，看情况而定即可。
- wheelchair-agent部分特殊功能基于hook但不可配置：意思就是某些功能需要在代码里体现这个功能就插在这个hook上，为什么这么搞，只是因为这样看起来很合理，很干净。不可配置的原因是因为这个是核心功能，改了就坏了。

## 插口事件
- `spv.dispatch`spv派遣worker：在orchestrator接到`spv_dispatch`信息之前，spv调用了工具`spv_dispatch`后触发。
- `ticket.started`worker启动: prepare成功后，worker这个会话准备启动之前触发
- `ticket.delivered`worker报告: worker成功完成一次工单，准备将完成信息注入给spv的前触发
- `inbox.approved`收件箱通过：用户评论了通过后触发
- `inbox.issue`收件箱有问题：用户评论了有问题后触发
- `inbox.merged`收件箱观察器观察到某个PR已经合并：收件箱观察起观察到某个PR合并后触发
- `cron.spv_cron`斜杠命令/spv-cron的轮询：当/spv-cron轮询时间到达的时候触发

## 固定不可改hook

- worker工作结束后的消息注入：消息注入内容可改但消息注入这个行为不可取消。
- `ticket.started`的prepare，这个prepare是dsh-superagent的原生功能，`ticket.started`只是我们自定义了一个事件而已。prepare的基本行为不可改但细节可改，prepare会：1. 从仓库源clone，2. 检查clone内的AGENTS.md是不是最新的，不是则替换，3. 检查git状态，如果有变动没commit将会自动commit，这样是为了干净。
- 收件箱用户审查结果是有问题，将会把信息注入给spv：注入行为不可改，注入内容可改。
- /spv-cron到时间后消息注入：消息注入行为不可改，注入信息可改。

## 可改hook

- worker的`ticket.delivered`上下文压缩：如果采用压缩策略一不建议改，采用压缩策略2（billion-context）的话可以改（但是改了也不会生效就是了，billion已经全线接管了压缩，原生压缩会被禁，被禁是合理行为，保持即可，这是防呆设计）.

## 本机用户的hook配置
这个意思就是它是我的个人配置，是不上最终wheelchair-agent的仓库的，因为wheelchair-agent是大众的

- wheelchair-agent这个仓库在`inbox.merged`后冷安装，即自动更新，但是因为限制原因它不可以热安装，但是这里的hook配置还是会自动运行`install.sh`，只不过如果wheelchair-agent正在运行的话会失败。

# webui

- 分别部署superagent会有很多个端口（截止到PR#41之前语境都是webui端口绑定superagent），我平时是需要用到webui的，但是我几乎不用各个端口下的superagent webui，换言之，我想要看的东西基本上不取决于superagent，所以我在想我们的wheelchair-agent service open的含义应该就仅仅开一个面板，这个面板的端口不属于任何一个superagent进程，它是独立的。
- 下面webui的视觉效果我很难描述，仅说我满意的commit id；但是webui的功能我将在下面描述

## 项目

这里展示多个spv项目
视觉效果跟收件箱差不多，一个个卡片代表一个项目，可以查看本spv项目管理什么orchestrator项目，orchestrator项目的一些基本信息。

### 可以查看的信息

- spv项目的路径
- spv项目绑定了什么orchestrator项目
- spv项目下正在跑什么worker或者说工单（类似于superagent的webui的'概览'）

## 收件箱

### 机制
用户的收件箱，包含所有正在管理仓库的PR（如有），与SPV临时决策的信息，这些信件都由用户评审，可以选择通过或者有问题。收件箱的价值在于让用户确认每个修改是显而易见的，同时让用户知晓项目进度

- 通过允许用户写通过理由，有问题可以直接说问题，有问题的信件评论后会将信息注入spv。

### 收件箱webui
有点难以描述，参考`Commit 35be1f5`，我感觉现在就挺好

## 设置
设置的配置文件在`.wheelchair-agent/settings.json`，默认的配置也要写在里面不要不写。

设置允许调整：
- 外观：目前有流体和简洁，感觉都不错，参考`Commit 35be1f5`（仅参考外观部分，不要参考设置的排版，文字等）。
- 插口：允许调整插口的配置。可以看到现在此插口是什么意思，目前配置了什么（含不可改的），并且每个配置有命名，方便用户查看。

# spv配置
在普通dsh会话的工具列表之上增加spv工具，skill和其他新增工具均与普通dsh一样正常加载

- 系统提示词与普通dsh一致，不要额外写任何的关于wheelchair-agent或spv的提示词注入给spv，因为关于spv的概念用户已经在`AGENTS.md`交代了，无需多余内容

## spv工具
- `spv_dispatch`: 派遣worker，派遣信息发送给orchestrator，orchestrator真正派遣worker。可以选择preset，preset指的是dsh的preset，内置有普通模式，创造模式等。
- `spv_status`: 获取状态
- `spv_notify`: 给收件箱发送信息，信息类型是`spv_message`

### `spv_dispatch`

- 不同项目应派worker给：相同的superagent profile但是不同的实例

## spv会话允许的斜杠命令
以下斜杠命令仅在spv会话内（通过`wheelchair-agent spv`启动）出现，非spv会话不出现
- `/spv-cron`: 定时轮询，轮询会检查仓库状态然后返回信息给spv
- `restart-wheelchair-agent`: 将wheelchair-agent和superagent，dsh-tui全部停止，然后运行wheelchair-agent的install.sh，然后全部重启，运行后自动resume回原来的spv会话

