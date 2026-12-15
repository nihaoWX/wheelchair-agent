# wca的架构怎么设计

- 1. 从业务逻辑思考架构：我们应该从wca的业务流程本身出发，思考每个流程是什么，归纳里面的分类和关系（包含/平行）。然后给每个东西定一个名字，就像dsh-superagent的`docs/001-domain.md`一样。
- 2. 不重复造轮子：在代价很小的情况下，别的项目有的东西我们就少改甚至不改。顺着别人的好项目拼装我们自己的东西。

# dsh，superagent如何与wca连接

## spv/subspv工具走dsh的js薄注册+调用二进制

js注册薄代码，里面只写调用我们做好的二进制，也就是说真实业务都在二进制里，这样我们自己的东西可以不用绑死js。这样的话我推荐我们的工具用rust写在`wca-tools`里，2026-12-14此时的wca rust端还未占主导，所以我们目前一点点迁移为rust的话就先做在一个独立的`wca-tools`先，后续再处理怎么合并`wca-tools`和`wca-core`。

## wca给dsh信息注入

- dsh注入方法：注入只能走js，dsh官方定了几种方法`followup(msg)`（排一个新回合注入）, `steer(msg)`（打断）, `inject(msg)`（塞上下文但不触发）, `send(msg, target, wakeup)`（具体定制，上面3种就是它的特例）。
- `ctx.effect`：dsh依赖cordis的fiber api，但是只需要知道这里也只能js不能转rust就行了。
- 信息注入的`source.kind`和`source.form`: `kind`代表dsh定义的不同信息类别，`form`代表注入后的呈现方式。`kind`有很多这里就不列出来了，想看可以去@deepseek-ai/dsh-llm 的 MessageSourceMap。`form`也挺多，想看可以去`dsh-client-ui-chat/lib/client.js`，我们这里暂定为`notice`。同时我们自己也可以定制`kind`。
- 注入时模型看不到`kind`/`form`，只能看到`role` + `content`。`role`帮助模型分清话是谁说的，有几种，其中比较重要的是`user`，指的是人，注入，RPC等等，也就是说虽然叫user但是不一定真的直接来自于人。

所以落到wca的设计，我推荐：
- `kind`: 自定义`wca`，wca全局都只用这一种。
- `form`: `notice`。
- `role`: `user`。
- `wca-core`和js侧写什么: 仅写薄壳，即必要的`followup(msg)`和`ctx.effect`，其他剩下的rust。

# "spv/subspv派活"的事件设计

## `dispatch`

概念：`dispatch`是一个聚合，它包含dispatched/accepted/running/done/failed，有生命周期。目前有3种"派"：spv派worker，subspv派worker，spv派subspv。spv/subspv派worker这里相当于将wca我们自己自定义的spv/subspv流程拼接到superagent的规则上。

两种`dispatch`:
- 对于spv/subspv派worker：wca往superagent的source里投递派worker的信息，后面就是走原生的superagent流程trigger, eval...（这一套东西对应superagent仓库的`docs/001-domain.md`里提到的） 。
- 对于spv派subspv：这个不需要接superagent，可以做我们自己的设计。但是这里会有一层嵌套`dispatch`，因为subspv自己也会派worker，那么这里我推荐靠数据库的`parent_id`串起来`dispatch`之间的联系。

### 实现

主要用rust，薄js：主要涉及3个rust crate`wca-core`/`wca-tools`/`wca-panel`。
- `wca-core`有信息注入的主要部分（即除了注入动作是js其他都rust），和需要用到5种数据的`wca system`（对应下面的"谁需要用到dispatch信息"这个章节）的巡检和超时等等的兜底策略。
- `wca-tools`就是svp/subspv的工具。
- `wca-panel`含读取下面说的5种数据。

### superagent运行时数据怎么传给wca

superagent的ts端微微修改，让它输出运行时信息为jsonl：
- 我们这里对源码的修改必须小心，仅仅是将中间信息输出而已，不对源码做多余修改。
- 输出为jsonl然后wca这边读就能拿到`dispatch`的下游结果（也就是superagent那一套trigger, eval...）。

### `dispatch.db`和`orchestrator.sqlite`和`outbox/*.json`和`subspv/state.json`和我们自己修改ts源码出运行时jsonl这5种数据怎么配合

数据库这里为了少影响原生的superagent，那就有5块了：`dispatch.db`（我们自己的, `~/.wheelchair-agent/dispatch.db`），`orchestrator.sqlite`（superagent的，记录票/派工/执行到哪...），`outbox/*.json`（superagent的，对方说的话/回信正文...），`subspv/state.json`，ts出jsonl（就是我们上面微改源码搞的，为了获取最新鲜并且带变化的运行时信息）。
- `dispatch.db`兼顾wca数据记录和索引：`dispatch.db`实际上有一个总览的功能，它可以看到全局，因此我推荐它作为wca其他功能的入口。所以说wca其他功能实际上就是首先读`dispatch.db`，然后顺藤摸瓜去看`orchestrator.sqlite`/`outbox/*.json`/`subspv/state.json`/jsonl，至于这4种什么时候看取决于具体功能。

### 谁需要dispatch的信息

定了这个就知道代码哪里应该读取`dispatch`。以下列举的对象读`dispatch`都遵循上述的"`dispatch.db`兼顾wca数据记录和索引"这个原则。
- `spv/subspv`: spv/subspv工具本身（`wca-tools`），工单结束信息注入（`wca-core`）。
- `user`即用户：webui对应`wca-panel`。
- `wca system`：系统巡检例如超时这些东西，相当于兜底，写在`wca-core`里。
