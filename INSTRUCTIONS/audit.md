# 此文件的作用

存放人类用户检查的记录，含待办和已办，用户检查的东西都是重要内容，agent可以重点核实检查看看改干净没。可能会不及时更新，但是问题不大。

# 待办

## superagent的`awaiting review`状态工单没有任何spv/subspv注入提示与错误归档

1. 2026-12-20我在superagent的webui观测到（这3账单应该是12-19派出去的）有3张工单处于这种状态但是spv没有信息注入。
2. 2026-12-20的`PR#179`和`PR#178`两单，前面这两单也就是第一点我说的，awaiting review只是单纯挂起没注入提示，但是后面不知道为什么两个会话自动被归档了。

## subspv僵尸进程

2026-12-19我记起来这件事: `wheelchair-agent stop --all`居然不会把subspv停了，导致僵尸进程一直挂着。

## superagent报的系统问题没有报`anomaly`

2026-12-19日我看到部署在wheelchair-agent的superagent的webui挂了这个`AggregateError: Stopping the background work of worker-e4ce0e7e88de26addc20ab9ec62347d2 failed`，然后我检查了box的`anomaly`，发现没有任何提示。

## worker中断问题和相关失败保护没有解决

1. 截止到`PR#174`, `Command Code returned no answer text or tool call and reported a token-limit...`这个中断仍然会发生。其实这个中断常发生在command code上游压力大才断的，重试多几次就行了。

2. 截止到`PR#174`, 我在web端看到已重试模型请求(1/1000)，但是满了3次就还会中断，错误信息是`Command Code 请求在 3 次自动重试后仍失败，已停止重试（SERVER）。请稍后重新发送；若反复出现，请检查服务状态或请求耗时诊断。 原因：Command Code stream error: The model server returned an error.`。同时中断消息没有入`anomaly`，也没有提醒spv/subspv，整个worker就是直接静默挂了，还是我手动打一个继续才好了。

## worker意外中断但没有返回提醒给spv/subspv 

截止到`PR#174`，也就是2026-12-17，worker因这个原因`LlmError: Command Code 请求失败（HTTP 400）（错误类型：invalid_request_error）：服务端拒绝了本次请求，请检查模型、套餐和请求设置。`中断，中断后没有任何触发spv/subspv的机制。这个失败跟普通的速率限制不一样，这种不能无限重试，因为它必定失败。
原因是图片，我让spv写了问题出现原因和解决方法在`docs/PITFALLS/worker-400-invalid-request-error-images.md`

## stop_ticket在dispatch_worker后马上调用会报错

问题根源应该就是worker本身需要等orchestrator真的派出去，所以说要是马上stop_ticket就会找不到这个工单。在2026-12-15的这个版本，stop_ticket因为检测不到工单所以报错，我认为这个不应该是报错（不然模型以为出了什么问题又耗几次req一顿分析）而是应该告知模型前面的dispatch_worker成功了但是stop_ticket距离刚派出的时间太短了，此时orchestrator工单没真的派出去，所以说本停止消息直接送达orchestrator。

## `<stateDir>/work`残留clone太多了

`83c346c`这个版本我仍看到`<stateDir>/worker`残留了很多clone，按照设计原则，这些clone应该在ticket ended后自动删除才对。

## worker的等待新触发这个状态似乎没有注入信息给spv/subspv

我在superagent的webui上看到两个等待新触发状态的worker，一个是`PR#145`对应的worker
另一个是2026-12-06的修改系统提示词注入变量的worker，应该就是本文件的"## worker注入变量的历史遗留（`537991f`已改）"，但是我看了目前的worker系统提示词（对应`PR#145`这个时候的版本），确实这个错误变量已经去除，所以说可能是其他问题。

## wca-box的user-inbox不用放anomaly的信息

截至到`PR#143`之前，用户的收件箱会记录失败信息，可以取消了。

# 已办

## subspv做完事情后report spv没有收到和subspv没有挂hindsight

`PR#142`（`cb66b9e`）是由subspv完成的，它声称调用了report，但是我在spv会话里没看到信息注入。我看了hindsight的上下文，发现它没挂hindsight。

解决方式：2026-12-13，我决定撤掉hindsight，因此这条问题也不复存在。

## doctor引用`INSTRUCTIONS/4_agent.md`，如果源`4_agent.md`稍微修改，doctor会失败

我建议不要再硬引用和匹配字符串了，仅换成这个检查条目源自哪个文件，然后附上用户的原句。也就是说这个附带的原句只是普通的返回，运行时不再去 INSTRUCTIONS 里找那句话，也不再因为找不到就报错。

## worker工作结束后自动合并应删

在一开始还没有subspv这个概念的时候我曾规定脚本自动合并：自动合并是通过在wheelchair-agent的这个插口上挂一个脚本`ticket.delivered`。
这个自动合并应该去掉了。

## prepare的历史遗留（已改）

之前的规划是commands/prepare.sh 每张工单准备 clone 时，会按项目类型把docs/agentsmd-examples/{proj-dev,research-task}-agentsmd.md 拷进 clone当AGENTS.md。
这个规划现在应废弃了（现在是2026-12-05）。因为和我上面的新规划打架了，我最新规划不再要求AGENTS.md强制刷新了。

## AGENTS.md的遗留

以前会有类似`WHEN AGENT READ THIS, YOU ARE XXX`，现在这个没必要了，因为我们换成了系统提示词，开头会说身份的。

已办原因：我看到系统提示词符合要求了

## worker注入变量的历史遗留（`537991f`已改）

截至到`PR#125`，我看了一下目前的worker的系统提示词，会注入这些变量:
- DSH_SUPERAGENT_GITHUB_REPOSITORY=`nihaowx/bioagentforge`: 这个历史遗留还没改，它应该就是一开始的时候单部署superagent留下的，正确做法就是worker在哪个subspv项目就是哪个仓，比如在wheelchair-agent，那么应该等于`nihaoWX/wheelchair-agent`。
- DSH_SUPERAGENT_SPV_THREAD：历史遗留，已经没用了
- DSH_SUPERAGENT_SPV_PROJECT：这个就是之前单部署的时候兼容留下的东西，现在应该没用了，为什么它会出现，因为一开始单部署superagent在整个spv项目，worker需要在各个小仓推PR，然而因为是superagent单部署，`DSH_SUPERAGENT_GITHUB_REPOSITORY`只能等于spv项目，所以如果不加这个变量worker就会错误推到spv项目，但是现在早已换成了多部署superagent，`DSH_SUPERAGENT_GITHUB_REPOSITORY`可以直接等于subspv项目，旧问题不复存在，这个变量应该删掉。

已办原因：我看到系统提示词没了这些变量
