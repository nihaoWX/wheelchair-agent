# wca的架构怎么设计

- 1. 从业务逻辑思考架构：我们应该从wca的业务流程本身出发，思考每个流程是什么，归纳里面的分类和关系（包含/平行）。然后给每个东西定一个名字，就像dsh-superagent的`docs/001-domain.md`一样。
- 2. 不重复造轮子：在代价很小的情况下，别的项目有的东西我们就少改甚至不改。顺着别人的好项目拼装我们自己的东西。

# dsh，superagent如何与wca连接

## spv/subspv工具走dsh的js薄注册+调用二进制

js注册薄代码，里面只写调用我们做好的二进制，也就是说真实业务都在二进制里，这样我们自己的东西可以不用绑死js。这样的话我推荐我们的工具用rust写。

# "spv/subspv派活"的事件设计

## `dispatch`

概念：`dispatch`是一个聚合，它包含派了->接单->在跑->结束，有生命周期。目前有3种"派"：spv派worker，subspv派worker，spv派subspv。spv/subspv派worker这里相当于将wca我们自己自定义的spv/subspv流程拼接到superagent的规则上。
实现：
- rust写，就写在`wca-tools`里。2026-12-14此时的wca rust端还只是napi被js用，所以我们目前一点点迁移为rust的话就先做在一个独立的`wca-tools`先，后续再处理怎么合并。
- 同时数据库这里也是分开的，各存各的尽量不和原生的混一起。

两种`dispatch`:
- 对于spv/subspv派worker：wca往superagent的source里投递派worker的信息，后面就是走原生的superagent流程trigger, eval...（这一套东西对应superagent仓库的`docs/001-domain.md`里提到的） 。
- 对于spv派subspv：这个不需要接superagent，可以做我们自己的设计。但是这里会有一层嵌套`dispatch`，因为subspv自己也会派worker，那么这里我推荐靠数据库的`parent_id`串起来`dispatch`之间的联系。

### superagent运行时数据怎么传给wca
superagent的ts端微微修改，让它输出运行时信息为jsonl：
- 我们这里对源码的修改必须小心，仅仅是将中间信息输出而已，不对源码做多余修改。
- 输出为jsonl然后wca这边读就能拿到`dispatch`的下游结果（也就是superagent那一套trigger, eval...）。

### 谁需要dispatch的信息
定了这个就知道代码哪里应该写读`dispatch`
- `spv/subspv`: spv/subspv工具本身，工单结束信息注入
- `user`即用户：webui
- `wca system`：系统巡检例如超时这些东西，相当于兜底


