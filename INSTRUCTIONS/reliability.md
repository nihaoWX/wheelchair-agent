# 可靠性

## wheelchair-agent与dsh-superagent

dsh-superagent能不改就不改，尽量顺着源码，可以最大程度保证superagent不被我们自己改坏，保证可靠性。

## 为什么wca-box和可靠性相关

我在实际的使用过程中（PR#104之前），发现如下问题
- worker中断：worker因上游commandcode provider中断但是spv不知道，也就是工单停了却没任何信息。
- spv遗忘：用户在spv会话里跟spv一次性交代太多事务spv有概率忽略一些东西
- spv以为有worker在跑：spv以为前面派了worker然后停下来等待，但实际上没有，造成结果就是需要用户检查然后手动触发spv。

## spv/subspv偶然情况保护

正如我上面在'为什么wca-box和可靠性相关'说的一些问题，我在下面写一些保护措施

- `/spv-corn`的提示词里提示spv使用`wca-box`检查当前`anomaly`，可以在一定程度防worker中断问题，
- `/spv-corn`的提示词里再提示spv使用`spv_status`检查当前subspv和worker，如果没有在跑的，并且前面有未解决事项，那刚好可以防住上面说的'spv遗忘'和'spv以为有worker在跑'

## 4 agent中断保护

在2026-12-3的15：50左右，有3个worker因为上游的command code provider问题全部中断了。
现在的重试req已经改成了永不放弃，时间间隔是1m, 5m, 15m, 15m, 15m...直到成功。
除非是密钥无效，上下文超长，请求体畸形等100%会失败的这种才不会无限重试，像网络/额度不行/上游负担太重的话基本上等一下就会成功的就会无限重试。
只要是发生了中断，包含上述说的100%会失败的那种情况的真的中断，和永不放弃的中断情况的正在重试或者重试成功，这些都算作一个中断事件入`anomaly`。

### worker中断第2层保护
worker失败后这个信息先入`wca-box`的`anomaly`，然后马上注入给spv或者subspv，谁派的就注入给谁。
不过可能出现连spv和subspv都挂了，那这个只能等下次`wca-box`被调用了。

## 实例-subspv项目保护机制

wheelchair-agent的数据根会记录spv-worker的绑定关系，我这里再增加一个机制：
实例-subspv项目绑定，意思就是这个路径的subspv项目不能在别的实例下跑，比如`tools/pitfalls-manager`这个subspv项目现在绑定了`pitfalls-manager`，那么如果想要在别的实例下跑修改`pitfalls-manager`的worker是不行的。
