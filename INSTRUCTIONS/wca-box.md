# wca-box

## 概念
`wca-box`是一个wheelchair-agent的专用信箱，主要给spv/subspv使用。
- `wca-box`有分区，每个分区不一样，spv/subspv可以查看/搜索/管理（具体分区权限不太一样但是基本就这几个动作）.
- spv或者subspv可以通过`wca-box`系列工具查看/搜索/编辑信息，给消息标记状态。

### `wca-box`的信息状态

`wca-box`内不同分区的信息状态不同：解决/未解决/已读/auto，解决/未解决，待审/已处理。信息的状态就是任意其一，没有哪个状态属于哪个状态的子项。
`wca-box`信息状态决定`wca-box`系列工具返回的优先: 一般来说，只有`未解决`状态的信息才优先返回，而其他的状态解决/已读/auto都是不提醒的，它们算作这个信息已经被处理过了。
比如`已读`指的是agent知道了但是不打算处理，`解决`指的是agent已知并处理了，`auto`指的系统自动处理的。而`待审`/`已处理`比较特殊，它们是用户的事，所以跟agent的`wca-box`系列工具的提醒机制无关，换句话来说就是`user-inbox`的信息不管什么状态都不提醒agent。
`wca-box`的信息状态可改（除了`user-inbox`的）: 具体agent在哪个分区可以怎么改，看下面。

### 具体怎么做

- 为什么设计`wca-box`：`wca-box`是一个门面，提供一个统一的接口管理这些信息，在语义和代码可维护性上会比之前更好。
- 信息存储：它底下的分区的存储可以分开存，分开存例如`anomaly`可以单独存一个jsonl或者db或者任何存储格式。
- 权限：分为谁可访问 + 只读/可读写。

### 为什么wca-box和可靠性相关

我在实际的使用过程中（PR#104之前），发现如下问题
- worker中断：worker因上游commandcode provider中断但是spv不知道，也就是工单停了却没任何信息。
- spv遗忘：用户在spv会话里跟spv一次性交代太多事务spv有概率忽略一些东西
- spv以为有worker在跑：spv以为前面派了worker然后停下来等待，但实际上没有，造成结果就是需要用户检查然后手动触发spv。

### wca-box分区：user-inbox

- 信息状态：待审/已处理
- 权限：用户/spv/subspv可以访问。spv/subspv只读不可写，用户可读写。
- agent可改信息状态吗：不能。
其实就是webui的那个用户收件箱
目前这个收件箱仅存放：PR，用户通过的PR或信息（`approve`），spv/subspv发送给用户的信息(`subspv_message`, `question`)。

### wca-box分区：anomaly

`anomaly`专门储存wheelchair-agent运行过程中各种异常。
- 信息状态：解决/未解决/已读/auto，agent只能标解决或已读，`auto`这个状态agent或者用户都不能标。
- 权限：用户/spv/subspv都可以访问，也全部可以读写。
- agent可改信息状态吗：可以，并且允许任意切换（将其他状态改成`auto`不行，但是把`auto`改成其他的是允许的）。
anomaly只要有新的`未解决`状态信息，下一次spv或者subspv调用`wca-box`的时候就会返回提醒。因此anomaly需要保持简洁，小事不要入。

但是目前不要大量添加异常状况，我建议先只添加以下的：
- spv/subspv/orchestrator/worker意外中断或者中断后重试成功或者仍在重试：比如因为网络问题还是上游provider问题中断的。

anomaly的优化点：
- 同一个工单的异常合在一次anomaly信息里

#### anomaly的自动resolve

在实际运行中发现，spv/subspv可能会把已经解决的信息忘记标注已解决，也可能会直接忽略信息。
所以解决办法就是设置信息自动解决，对应的信息状态就是`auto`。
信息被标`auto`后，就算这件事已经被处理，不再提醒。
自动解决具体有：
- 信息自动过期：比如信息出现后算7天agent没操作就自动标`auto`。
- 同一个工单前面失败了后面运行成功了就自动标`auto`，不积压也不麻烦agent标已解决.

### wca-box分区：todo

- 信息状态：解决/未解决
- 权限：用户/spv/subspv可以访问，spv/subspv可以读写，用户可以在webui里修改状态但不能修改todo的具体内容。
- agent可以改信息状态吗：可以，任意切换。
一个允许spv和subspv运行时增减todo信息的分区，其实dsh本身也有，但是我们弄一个自己的可能会更好管理和追溯信息。
一般来说todo这个工具的用法是：agent认为需要前面的工单回来后才能决定怎么做才写todo，如果是不需要等前面的单回来也可以决定怎么做，那就不用写todo而是直接派单。
我建议工具本身应自动标记这些todo信息是谁（spv还是subspv）记录的。
todo要是有未解决状态的消息，也按照规则提醒agent。

