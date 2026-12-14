# dsh，superagent如何与wca连接

## spv/subspv工具走dsh的js薄注册+调用二进制

js注册薄代码，里面只写调用我们做好的二进制，也就是说真实业务都在二进制里，这样我们自己的东西可以不用绑死js。这样的话我推荐我们的工具用rust写。

# "spv/subspv派活"的事件设计

## `dispatch`

概念：`dispatch`是一个聚合，它包含派了->接单->在跑->结束，有生命周期。目前有3种"派"：spv派worker，subspv派worker，spv派subspv。spv/subspv派worker这里相当于将wca我们自己自定义的spv/subspv流程拼接到superagent的规则上。
同。
实现：
- rust写，就写在`wca-tools`里。2026-12-14此时的wca rust端还只是napi被js用，所以我们目前一点点迁移为rust的话就先做在一个独立的`wca-tools`先，后续再处理怎么合并。
- 同时数据库这里也是分开的，各存各的尽量不和原生的混一起。

两种`dispatch`:
- 对于spv/subspv派worker：wca往superagent的source里投递派worker的信息，后面就是走原生的superagent流程trigger, eval...（这一套东西对应superagent仓库的`docs/001-domain.md`里提到的） 。
- 对于spv派subspv：这个不需要接superagent，可以做我们自己的设计。但是这里会有一层嵌套`dispatch`，因为subspv自己也会派worker，那么这里我推荐靠数据库的`parent_id`串起来`dispatch`之间的联系。

数据回传给wca，superagent的ts端微微修改，让它输出运行时信息为jsonl：
- 我们这里对源码的修改必须小心，仅仅是将中间信息输出而已，不对源码做多余修改。
- 输出为jsonl然后wca这边读就能拿到`dispatch`的下游结果（也就是superagent那一套trigger, eval...）。

