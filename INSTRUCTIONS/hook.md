# 插口

## 概念

插口是我对wheelchair-agent的一个设计点，它提供dsh/dsh-superagent/wheelchair-agent的各类事件hook，用户可以基于这些事件根据自身的工作内容配置自己的东西。允许接入sh脚本，当这些事件发生时将会直接运行配置的sh脚本。不只是限制sh脚本，还有其他接入方式，看情况而定即可。
- wheelchair-agent部分特殊功能基于hook但不可配置：意思就是某些功能需要在代码里体现这个功能就插在这个hook上，为什么这么搞，只是因为这样看起来很合理，很干净。不可配置的原因是因为这个是核心功能，改了就坏了。

## 插口事件
- `spv.dispatch`spv派遣worker：在orchestrator接到`dispatch_worker`信息之前，spv调用了工具`dispatch_worker`后触发。
- `spv.dispatchsubspv`spv派遣subspv：在subspv接到信息之前，spv调用了工具`dispatch_subspv`后触发。
- `subspv.dispatch`subspv派遣worker：在orchestrator接到`dispatch_worker`信息之前，subspv调用了工具`dispatch_worker`后触发。
- `ticket.started`worker启动: prepare成功后，worker这个会话准备启动之前触发
- `ticket.acknowledged`worker接单：worker收下这份活、或你的追问已经排进队列时触发（SPV 队列里出现一条 acknowledgement 消息）；它证明活被接住了，不证明有结果，每条回执各算一次
- `ticket.delivered`worker报告: worker成功完成一次工单，准备将完成信息注入给spv的前触发
- `ticket.attention`worker需要人：worker停下来了、某个决定被质疑、或PR 到了终态等你处置时触发（SPV 队列里出现一条 notice 消息）；这是"要你看一眼"的信号，不是失败
- `inbox.approved`收件箱通过：用户评论了通过后触发
- `inbox.issue`收件箱有问题：用户评论了有问题后触发
- `inbox.merged`收件箱观察器观察到某个PR已经合并：收件箱观察起观察到某个PR合并后触发
- `cron.spv_cron`斜杠命令/spv-cron的轮询：当/spv-cron轮询时间到达的时候触发

## 固定不可改hook

- worker工作结束后的消息注入：消息注入内容可改但消息注入这个行为不可取消。
- `ticket.started`的prepare，这个prepare是dsh-superagent的原生功能，`ticket.started`只是我们自定义了一个事件而已。prepare的基本行为不可改但细节可改，prepare会：1. 从仓库源clone(或建worktree)，2. 检查git状态，保证工作区干净，但不会提交已追踪。
- 收件箱用户审查结果是有问题，将会把信息注入给spv：注入行为不可改，注入内容可改。
- /spv-cron到时间后消息注入：消息注入行为不可改，注入信息可改。

## 可改hook

暂无

## 本机用户的hook配置

这个意思就是它是我的个人配置，是不上最终wheelchair-agent的仓库的，因为wheelchair-agent是大众的

- wheelchair-agent这个仓库在`inbox.merged`后冷安装，即自动更新，但是因为限制原因它不可以热安装，但是这里的hook配置还是会自动运行`install.sh`，只不过如果wheelchair-agent正在运行的话会失败。
