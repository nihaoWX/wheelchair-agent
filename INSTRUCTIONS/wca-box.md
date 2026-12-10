# wca-box

## 概念
`wca-box`是一个wheelchair-agent的专用信箱，主要给spv/subspv使用。
`wca-box`有分区，每个分区不一样，spv/subspv都可以查看/搜索/管理：`user-inbox`，`anomaly`。
`wca-box`内每一条信息只有两种状态，解决和未解决。
spv或者subspv可以通过`wca-box`工具查看/搜索/编辑信息，给消息标记解决或者未解决。

### 为什么wca-box和可靠性相关

我在实际的使用过程中（PR#104之前），发现如下问题
- worker中断：worker因上游commandcode provider中断但是spv不知道，也就是工单停了却没任何信息。
- spv遗忘：用户在spv会话里跟spv一次性交代太多事务spv有概率忽略一些东西
- spv以为有worker在跑：spv以为前面派了worker然后停下来等待，但实际上没有，造成结果就是需要用户检查然后手动触发spv。

### wca-box分区：user-inbox

其实就是webui的那个用户收件箱
目前这个收件箱仅存放一些PR信息之类的，spv和subspv不用查也知道

### wca-box分区：anomaly

`wca-box`含`anomaly`，即异常信息是里面的一个分类，专门储存wheelchair-agent运行过程中各种异常。
anomaly只要有新的未解决信息，下一次spv或者subspv调用`wca-box`的时候就会返回提醒。因此anomaly需要保持简洁，小事不要入。

但是目前不要大量添加异常状况，我建议先只添加以下的：
- spv/subspv/orchestrator/worker意外中断或者中断后重试成功或者仍在重试：比如因为网络问题还是上游provider问题中断的。


