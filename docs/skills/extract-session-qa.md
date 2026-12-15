# Skill：从 dsh 会话记录里提取"纯问答"

## 什么时候用
想把一段真实讨论留成可读记录（`docs/design-cases/*.md`）时——不要再让下一个 agent 去啃 5 MB 的会话文件。
产出是**忠实摘录**：用户逐字，助手留实质，工具调用全删。不是总结。

## 1. 找到是哪个会话
```bash
ls -lt ~/.dsh/sessions/*/*/session.v4.jsonl.zstd | head
```
路径规则：`~/.dsh/sessions/<cwd 转义>/<session-id>/session.v4.jsonl.zstd`。
cwd 里的 `/` 变 `-`，首尾再各加一个 `-`：`/home/nihao/bioagentforge` → `--home-nihao-bioagentforge--`。
mtime 和体积只能缩小范围，确认要靠内容：
```bash
zstd -dc <path> 2>/dev/null | head -1   # {"type":"session","cwd":..,"agentPreset":"spv"}
zstd -dc <path> 2>/dev/null | grep -c '某句用户原话'   # 命中才算对的那一场
```

## 2. 先 cp，再解压
活文件是**追加写**的（本例 4522 个独立 zstd frame），边写边压；直接读会读到半截或读到一半的帧。
```bash
SID=~/.dsh/sessions/--home-nihao-bioagentforge--/60de5144-c14c-4640-8672-8d2877f8a436/session.v4.jsonl.zstd
cp "$SID" /tmp/x.zstd && zstd -dc /tmp/x.zstd > /tmp/x.jsonl && wc -l /tmp/x.jsonl
```

## 3. 记录形状（v4）
每行一条：`{"type":T,"seq":N,"time":<epoch ms>,"data":{...}}`。实际出现的 type（本例 8629 行）：

| type | 是不是"话" | 内容在哪 |
|---|---|---|
| `user/message` | 是 | `data.content[]` 里 `type=="text"` 的块；身份看 `data.source.kind` |
| `assistant/message` | 是 | `data.message.content[]`，块有三种：`reasoning` / `text` / `tool-call` |
| `agent/inbox/spliced` | 否（副本） | `data.inserted[].id` 等于某条 `user/message` 的 `data.id`，**去重靠它** |
| `turn/start` `turn/end` | 否 | `data.turn`；`step/start` `step/end` 还带 `data.step` |
| `tool/call` `tool/result` | 否 | 工具名/参数/输出，全部丢弃 |
| `session` `permission/preset` `sandbox/mode` `approval/policy` | 否 | 元数据，忽略 |
| `system/message` `developer/message` `request/header` `session/title` | 否 | 提示词与请求元数据 |
| `subagent/catalog` `llm/retry` `session/end-seed` | 否 | 忽略 |

关键事实（都会踩到）：
- **谁说的**：`data.source.kind` 取值 `user` / `agent-message` / `subagent-settled` / `plugin:hindsight` / `agent-instructions` / `runtime-context` / `skill-catalog`。
- 2026-12-15 之前，`[spv] reply on thread …` / `[spv] notice …` 这类编排器通知被记成 `source.kind=="user"`，只能靠文本前缀 `[spv]` 区分；现在 wca 注入统一记成 `source.kind=="wca"`、`form=="notice"`，并带 `channel`（`worker-result` / `subspv-*` / `cron-brief`），见 `ARCHITECTURE/local-source.md`。
- 一个 turn 有多条 `assistant/message`（每个 step 一条），中间夹着工具调用：按 `data.turn` 归组后，把 `text` 块按出现顺序拼接，丢掉 `reasoning` 与 `tool-call`。
- `turn/start` 可能在你选的锚点行**之前**：从锚点行往前多看 3–5 行再开始扫，否则第一轮会整轮丢掉。
- 顺序按**行号/`seq`**，不要按 `time`：本例时钟从 19:16 跳回 18:01，跨了两天。

## 4. 提取规则
1. 用户消息**逐字全文**（含代码块、路径、引号里的原话），不改写、不摘要、不补标点；多条 `text` 块用空行连接。
2. 助手只留实质：结论、理由、对比表、清单、明确认错改口处；删掉 `⏵` 状态行、工具调用、过程寒暄（"我先查一下""已派出"）。
3. 表格/代码块原样保留；同轮多段合并成一条，顺序不变。
4. 删节过的助手条，末尾加一行 `（此处省略：工具调用与过程说明）`。
5. 只有内部通知（无用户发言）的那些 turn 整体跳过，并在文件头写明"省略了 N 轮流程通知"。
6. 不许编造：记录里没有的不写；不确定的宁可不写。

## 5. 验证
```bash
# 计数：从锚点行起数 user/message，再减去 [spv] 通知与 agent 回报
awk 'NR>=7768' /tmp/x.jsonl | grep -c '"type":"user/message"'
awk 'NR>=7768' /tmp/x.jsonl | grep '"type":"user/message"' | grep -c '\[spv\]'        # 编排器通知=8
awk 'NR>=7768' /tmp/x.jsonl | grep '"type":"user/message"' | grep -cE '"kind":"(agent-message|subagent-settled)"'  # 子 agent 回报=6
# 59 - 8 - 6 = 45 = 真正的人话（与产出文件的 ## 用户 条数相等）
```
```python
# 逐条比对：每条都必须在原文里逐字命中（比"抽查 3 条"更硬）
import json
raw = open('/tmp/x.jsonl', encoding='utf-8').read()
for i, u in enumerate(users, 1):
    assert json.dumps(u, ensure_ascii=False)[1:-1] in raw, i   # 用户消息
for i, line in enumerate(assistant_lines, 1):
    assert json.dumps(line, ensure_ascii=False)[1:-1] in raw, i  # 助手每一行
```
另外数一遍：`grep -c '^## 用户'`、`grep -c '^## 助手'`、`grep -c '^```'`（偶数）、`grep -c '^|'`（表格行数），与原文对得上。

## 6. 坑
- **直接读活文件**：会读到不完整的帧。永远先 `cp`。
- **`zstd -dc` 只解到最后一个完整帧**：不完整的尾帧可能被静默截断，`wc -l` 偏少时先怀疑这个。
- **`Broken pipe` 是正常的**：`zstd -dc file | head -1` 会把 `Write error: cannot write block : Broken pipe` 打到 stderr，加 `2>/dev/null` 即可，别以为解压失败。
- **超长行**：本例最长一行 120 KB（`system/message`），`awk`/`sort` 按行处理没问题，但别用"读前 N 字节"的办法。
- **`grep` 计数会偏多**：同一句用户原话会被 `agent/inbox/spliced` 复制一次，还可能被下一条用户消息引用、被工具参数再抄一次（本例那句锚点出现 9 次，真实用户消息只有 1 条）。
- **中文引号 / 稀疏 JSON**：原文是紧凑 JSON（`"type":"user/message"`，无空格），照着 `"type": "user/message"` 写 grep 会 0 命中；中文本身没被转义，可以直接 grep。
- **`assistant` 多段合并**：漏了 `tool-call` 判断会把参数 JSON 当成助手正文贴进文档。
- **`reasoning` 块**：那是模型的内心独白，不属于"对用户说的话"，必须丢。
- **权限/上下文重复记录**：`permission/preset`、`request/context`、`agent/inbox/spliced` 都是一次动作记多处，按 `user/message` 去重，别按行数算条数。
