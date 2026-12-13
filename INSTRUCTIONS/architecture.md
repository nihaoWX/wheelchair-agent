# "spv/subspv派活"的事件设计

把spv派worker，subspv派worker翻译为superagent接受的trigger/source，然后superagent原本的trigger, eval...这一系列东西都不变（对应superagent仓库的`docs/001-domain.md`里提到的） 。
相当于将wca我们自己自定义的spv/subspv流程拼接到superagent的规则上。
同时数据库这里也是分开的，各存各的尽量不和原生的混一起。

