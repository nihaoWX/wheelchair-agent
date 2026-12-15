# wheelchair-agent的4种agent

## 概念

4种agent是：supervisor（spv），sub-supervisor(subspv), orchestrator，worker
- spv：假设未来wheelchair-agent设计出色，用户只需要与spv对话（现在暂时做不到单会话可以稳定且出色得完成多个大项目），也就是只有一个会话。spv通常负责与用户讨论，管理多个项目，并且位于多个小仓的上游目录，例如本目录是`bioagentforge/`下有`tools/<a tool>`和`research/<a task>/`，`bioagentforge`就是spv项目。
- subspv: 它负责长期盯一个仓库，就是一个会话，拥有spv的部分工具，可以分担spv的一部分思考和规划，它跟spv的不同点仅是我们自定义工具不同，拥有读写能力，完全权限。它无法直接与用户交互（理论上用户可以在web交互到，但是没必要，意思就是理想设计上可以不用跟subspv交互，但是用户想交互可以交互）。设计这个subspv的原因其实是妥协，superagent的原生orchestrator其实很符合这个生态位（直接自己修改orchestrator的系统提示词和工具可以达到，但是我不想破坏），但是superagent官方的原生设计不是这么干的，只是类似与传话筒，工单分配这些简单的任务。我认为还是不动原设计了，我们另外自定义一个subspv。它盯的这个仓库就叫`subspv项目`，在本目录里`tools/<a tool>`和`research/<a task>`就是subspv项目。
- orchestrator：superagent的原生agent，它主要协调worker等，功能较薄。
- worker：superagent的原生agent，是真的在做事的一线agent，它被orchestrator启动并且直接完成上游布置的任务.

## 4种agent如何协作

理想状态下spv可以代替用户同时全自动跟进多个subspv项目，subspv是单个subspv项目的主要管理者，orchestrator负责一些简单的工单协调工作，worker是一线员工。
- 例子A：假设用户同时需要推进几个研究项目，几个项目开发任务，并且项目之间有联系：这个联系我称之为`基于实践的工具开发的loop`(仅我个人的开发习惯，不是wheelchair-agent的正式内容)。具体是在研究项目（research task）的过程中需要用到一些工具，这些工具其实正在本地开发（project-development task），工具的改进需要通过真实使用获得反馈，所以就会有：研究项目A的worker使用了开发项目A的工具，发现不满意/有bug等，然后报一个issue，这个issue会激活开发项目A的subspv，然后开始修。
- 例子B：用户想要与spv讨论某个研究项目，某个开发项目的事，那么spv就要与用户充分讨论。
上面的例子中，4种agent各自负责的点我感觉是这样的：
- 1. spv最懂用户需求，尽量只注入必要信息：例子A的`基于实践的工具开发loop`工作规则spv会在spv加载的`AGENTS.md`或记忆等地方知道这种项目间协作流程，总之spv肯定是最先知道且长期遵守这套工作规则的agent。例子B的讨论，这种类型的对话强要求spv尽量不被打断/分心，直到`PR#72`，这个要求还不能达到，因为此前spv会被各类会话信息注入，而用户的讨论需要尽量不被这些东西打断，当然是尽量，spv不可能不注入任何信息，spv必然知道派了什么worker，worker干了什么，什么结果这些东西，总之这个只是尽量减少而不是完全不注入。
- 2. spv唤醒subspv完成部分任务：spv将没必要的任务外派给subspv，可以尽量减少噪声进而做到我上面说的例子B。spv必然知道派了什么worker，这些worker干了什么，worker完成了没，这是必须的上下文，即spv知晓全局信息，但是检查PR等等这类任务可以不用spv来完成，可以由subspv自己完成。
- 3. subspv有它对应项目的总览上下文并且比spv详细，但不等于subspv决策上一定比spv更对：比如subspv会知道这个项目历史有什么变化（举个例子就是具体到某个分析或者某个函数），知道这个项目最细节的构建方向（`ARCHITECTURE`）。但是既然这样的话，spv也可以通过当场阅读HARNESS做到，为什么我一定要分一个subspv出来呢，我认为spv的上下文和注意力是有限的（虽然在压缩策略2中使用了billion context，但是太多项目的上下文涌入可能会有损伤注意力的嫌疑），毕竟spv不止管理一个项目，要是全部都读一遍HARNESS可能会不太好（当然必要情况下spv是可以读的，会损伤注意力也只是我的猜测，可能平时低频读读还是没什么大问题），所以这样想的话，这个职责只能落到subspv上。subspv虽然有更细节的上下文，但是不意味着决策层面比spv更对，理论上我感觉是无法区分的，但是为了agent协作更干净，我还是默认spv的决策最优先。
- 4. subspv可以在适当范围内调用`dispatch_worker`派worker：比如spv吩咐subspv一个项目的小目标，那么subspv可以自行在这个范围内派worker。
- 5. subspv和spv之间可以互发消息，但是subspv尽量少发消息给spv：subspv少发消息打扰spv，符合上述的原则。
- 6. 做一个`仿superagent派单系统后端`给spv派subspv这个过程：spv派subspv可以抄superagent的工作机制(但是不要抄orchestrator)。给spv弄一个`dispatch_subspv`，然后仿照superagent的模式搞一个那种工单机制，就只是模仿这个superagent的信息流转机制而已，不要模仿orchestrator那边，不然派一个subspv还要再中转一个subspv的orchestrator，没必要。感觉这样会清晰点，当然这个是我们自己的设计，跟superagent的原生工作规则没有任何交集。

## spv

在普通dsh会话的工具列表之上增加spv工具，skill和其他新增具均与普通dsh一样正常加载

### spv工具

- `dispatch_worker`: spv直接派遣worker，派遣信息发送给orchestrator，orchestrator真正派遣worker。可以选择preset，preset指的是dsh的preset，内置有普通模式，创造模式等。
- `message_worker`: spv发消息给worker，同理还是先中转orchestrator。
- `stop_ticket`: 给orchestrator发消息说停掉某个工单。如果在刚派出去就想马上终止的话此时orchestrator还没真的派出去，所以理论上这个单还没真的在运行，此时工具应该返回类似的意思告知spv/subspv，但是不要报错，不然spv/subspv会以为出问题了。
- `message_subspv`: spv发消息给subspv。
- `dispatch_subspv`: spv派遣subspv。
- `queue_wca_status`: 获取worker，subspv状态。worker状态例如哪些工单在跑，状态是什么，是`ended`还是`wating`。
- `wca_box_list`：spv和subspv都可以用，列出`wca-box`的信件等。
- `wca_box_add`: spv和subspv都可以用，增加信息。
- `wca_box_resolve`: spv和subspv都可以用，标记已解决。
（`spv_notify`是历史遗留，现在已经被`wca_box`系列工具代替了）

### `dispatch_worker`

- 不同项目应派worker给：相同的superagent profile但是不同的实例

### spv会话允许的斜杠命令

以下斜杠命令仅在spv会话内（通过`wheelchair-agent spv`启动）出现，非spv会话不出现
- `/spv-cron`: 定时轮询，然后返回信息给spv
- `/restart-wheelchair-agent`: 将wheelchair-agent和superagent，dsh-tui全部停止，然后运行wheelchair-agent的install.sh，然后全部重启，运行后自动resume回原来的spv会话

## subspv

### 为什么一定要subspv

截至到`PR#98`之前，subspv这个概念还没出现。我发现一个问题就是spv->orchestrator->worker它的模式跟直接派一个能派子子agent的子agent没啥太大区别。问题如下：
- orchestrator有点摆设，它目前也就是一个传话筒，没有发挥一个subspv项目(在subspv概念出现之前这个叫orchestrator项目，现在已经弃用)的"小领导"的感觉，不过这个定位是合理的，因为superagent本来就这么设计，我在上面讲了我不改它而是直接给一个subspv做妥协。
- spv同时推进多任务能力存疑以及用户体验略有中断：spv我目前暂时没真的实测过让它同时帮我管多个项目，比如说帮我推进一个研究项目，同时基于我上面说的`基于实践的开发loop`，同时也要去同步完善一些工具。但是我为什么说存疑呢，因为spv有点太像是派出一个能派子子agent的子agent这种模式，这种模式的特点就是spv承担了subspv项目的规划和思考大头。spv过度（注意是过度噢）承担思考和规划大头必然导致上下文用不过来。比如我举一个例子，这里有一个研究项目要推进，用户跟spv讨论后，spv派单，orchestrator传话，然后工单结束，spv验收结果。这一套下来spv用了很多次req，前面关于某个或者某几个开发项目的信息会被新信息淹没，虽然spv装了billion，可能不会忘记，但是根源上解决还是少新增信息。假设此时用户还想说回前面的关于某个开发项目的话题，用户感觉上会有断续，因为肉眼看到信息被淹没了。
所以我思考后感觉解决的核心就是将spv的思考和规划外包一部分到subspv。

### subspv的配置

会话与权限：
- subspv会话只有一个：因为有billion，不过建议还是定期更换，但是更换不等于普通地换一个会话，我后面再想怎么做，现在（2026-12-04）暂时不考虑.
- subspv可读写和完全权限：跟spv基本一致，部分dsh原生工具和我们自定义的wheelchair-agent工具略有不同。

新增的wheelchair_agent工具：
- `dispatch_worker`：subspv派遣worker，机制和spv的`dispatch_worker`一样.
- `message_worker`: 同spv的，会中转orchestrator。
- `stop_ticket`: 同spv的。
- `runtime_status`: 获取worker状态等，有点类似`queue_wca_status`但不能查询subspv状态只能看worker状态。同理也是可以看到具体工单状态。
- `message_spv`: subspv发消息给spv。
- `wca_box_list`：spv和subspv都可以用，作用同spv。
- `wca_box_add`: spv和subspv都可以用，作用同spv。
- `wca_box_resolve`: spv和subspv都可以用，作用同spv
（`subspv_notify`是历史遗留，现在已经被`wca_box`系列工具代替了）

去掉的工具（dsh原生给的工具需要去掉一些）：
- `tool-goal`插件提供的工具都去掉：包含`creat_goal`和`get_goal`和`update_goal`。因为subspv用不到goal模式，所以直接去掉。
- `tool-schedule`插件提供的工具都去掉：包含4个工具。因为subspv不需要类似定时唤醒的机制，spv有定时唤醒所以说subspv就不用了。
- `tool-ask-user`插件提供的工具都去掉：只有一个工具`ask_user_question`。subspv只能问spv，然而它已经有`message_spv`了。
- `PlanModeController`插件提供的工具去掉：只有一个`exit_plan_mode`。subspv用不到plan模式。

触发方式：
- subspv只能由spv通过`dispatch_subspv`唤醒，工作完后无法自行唤醒。

subspv消息分级：
- subspv通过`message_spv`发送给spv的消息分级（2级）：`question`是要spv或者用户拍板，有timeout（1h），timeout结束subspv自行决策；`report`就是工作结束后汇报进度，一次`dispatch_subspv`只能对应一次`report`。
- subspv通过`wca_box_add`发送给收件消息就是`notice`，对应`question`过了timeout后的自行决策。

subspv的工作流程：
- `dispatch_subspv` -> subspv自行规划工作，每个worker完工后有PR subspv自己审查合并 -> 全部工作完成后`report`给spv
- subspv在单个spv项目的并发和superagent一样仅限2个，后面都排队。
- subspv合并的分支也照常进用户收件箱但是注明由subspv合并

## orchestrator

就是superagent的原生的那个orchestrator，基本不需要改变，只需要给它挂上hindsight的只读和billion-context即可。

## worker

worker只能提交PR不能通过PR，spv和subspv可以审核/通过PR。但是不要自动合并，必须由spv或者subspv审核后手动合并。

## spv/subspv的消息注入

### 工单
- 谁派的，消息就注入给谁：比如说这个工单是spv派的，那么工单完成消息应注入给spv而不是这个工单对应subspv项目的subspv，如果是subspv，同理就注入给subspv。
- 工单`ended`或`wating`都消息注入给spv/subspv。

## 4种agent的系统提示词和AGENTS.md

我在`docs/sys_prompts`定义了追加的系统提示词，追加的意思是最终系统提示词是由dsh的原生系统提示词（或superagent的原生系统提示词）后面再追加我们自己定义的系统提示词；在`docs/agentsmd-examples`定义了`AGENTS.md`的示例.
agent在开发wheelchair-agent的时候用户会叫agent帮忙修改一下系统提示词，注意这些系统提示词都是通用的，面向大众的，不要留本地特色的东西在里面。
系统提示词是不建议用户修改的（假设wheelchair-agent未来发布），而`AGENTS.md`就是随意，因此`sys_prompts`是必须加载的，而`agentsmd-examples`只是一个示例，不是强制加载的，主要取决于当前项目的`AGENTS.md`是什么。
以下是4种agent真实加载的系统提示词：
- spv由前到后加载：dsh原生系统提示词 + `spv-sys-prompts.md`
- subspv根据不同任务类型由前到后加载：dsh原生系统提示词 + `proj-dev-subspv-sys-prompts.md`或`research-task-subspv-sys-prompts.md`
- orchestrator根据不同任务类型由前到后加载：superagent原生定义的系统提示词 + `proj-dev-orchestrator-sys-prompts.md`或`research-task-orchestrator-sys-prompts.md`。
- worker根据不同任务类型由前到后加载：superagent原生定义的worker系统提示词 + `proj-dev-worker-sys-prompts.md`或`research-task-worker-sys-prompts.md`

### 系统提示词里的4种agent和Arranger/Executor的重点区分

这里很容易混淆，可能有歧义。
- Arranger和Executor只是代指一种积极派子agent的工作风格。但是需要区分子agent不等于worker/subspv，比如说对于spv，subspv不是子agent，子agent指的是dsh原生插件的那个子agent，subspv同理，worker不是子agent。所以落到真实的执行流程可以怎么理解，即spv/subspv可以在没必要派worker/subspv的时候（因为它们会绑定某个项目），只是想自己查一些资料/扫仓库的时候，可以直接派子agent而不是派一个subspv/工单。
- 3种agent（除了orchestrator）的系统提示词都有Arranger/Executor这个工作风格，orchestrator我感觉它每没必要写进去，免得干扰它。
所以我建议在系统提示词里强调我上面说的

## 4种agent的记忆和上下文管理

记忆：暂无
上下文管理：billion-context
- 4种agent全部挂billion-context

### billion-context配置

billion的作者提议如果感觉压缩太频繁可以`compress.nudgeGrowthTokens=100000`, 我在web端修改的时候改了这个`compress.tierNudgeTokens`也会同步修改，就直接默认算了。
`compress.preserveRecentMessages`作者提议3就行了，也就是默认设置。

### 已放弃的hindsight记忆方案

在`83c346c`之前一段时间用了hindsight，但是这个东西记忆来源主要源自git记录，我们这里git的管理跟hindsight不太契合，同时hindsight依赖工具调用才能召回，实际上spv的工具调用记录几乎是没用过hindsight的，所以权衡之下，我在2026-12-13决定撤掉它。
以下是旧hindsight的配置计划
- spv和subspv给hindsight完全功能，含读写记忆(也就是给hindsight全部工具)。worker和orchestrator只读（只给hindsight的读工具不给写的工具）。4种agent它们派的subagent先不动，它的现状就是我们虽然给spv/subspv/orchestrator/worker挂了hindsight，但是subagent还是是没挂上hindsight的，不过我感觉这个问题不大，没挂就没挂。
-
