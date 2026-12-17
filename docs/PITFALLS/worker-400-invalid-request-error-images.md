# worker 400 invalid_request_error：`read_image` 的截图进了 `tool_result`，上游 /messages 拒绝

来源：`tools/wheelchair-agent`，2026-12-17，工单 `4b8ab13ae3080ee48599c5f52ca2c787`（thread
`panel-dispatch-ledger`，worker `0d2fa8b0`）。worker 把活干完了（84+1 测试通过、改好了 `crates/wca-panel`），
在 step 105 用 `read_image` 看了四张 1440×1000 的对比截图后，之后每次续跑都被上游拒：

```
LlmError: Command Code 请求失败（HTTP 400）（错误类型：invalid_request_error）：服务端拒绝了本次请求，
请检查模型、套餐和请求设置。   (PROVIDER_HTTP_ERROR, status 400)
```

## 现象

- 报错文案只说「检查模型、套餐和请求设置」，跟图、模型、套餐**都无关**。
- 干活的 turn 一直是 200；请求体从 470KiB / 271 条消息涨到 **1.3MiB / 279 条**之后才开始 400。
- 后续每次 turn（包括只发一条短消息）仍 400——因为历史里的四张图一直在请求里。
- 同一个 worker 会话里，bili 日志（`~/.local/state/billion-context/bili.log`）forward 出去的那条请求
  是 1.24MB，上游回的是：

  ```json
  {"type":"error","error":{"type":"invalid_request_error","message":"The provider rejected this request (type: invalid_request_error)."}}
  ```

## 根因（两层）

1. **上游 `/provider/v1/messages` 拒「`tool_result` 里的图」**。同日用 `~/.dsh/.credentials.yaml` 的
   `COMMANDCODE_API_KEY` 直打 `https://api.commandcode.ai` 实测：
   - `/provider/v1/messages` + 普通用户消息里的图（1×1 PNG、144KB 截图）→ **200**
   - `/provider/v1/messages` + 纯文本 → **200**
   - `/provider/v1/chat/completions` + 图 → **200**
   - `/provider/v1/messages` + 图放在 **`tool_result`** 里（就是 `read_image` 的返回）→ **400**
     （同一条 invalid_request_error）

   所以不是「图太大」也不是「Context 超限」（当时只有 14%，124526/868928），是那条 lane 只修了用户贴图。
2. **本地 provider 旧，不会绕**。本机 `@mars-sea/dsh-commandcode-provider` 是 `0.17.6`：
   - 0.19.9 才有 `protocol` 配置项（`auto` 下 400 可改走 `/chat/completions`）；
   - 0.21.1 才有「`/messages` 收到 400 自动 fallback 到 `/chat/completions`」；
   - 0.21.1 的 `engines.dsh` 是 `>=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-alpha.1 <0.3.1-0`，本机全局 dsh 是
     `0.2.1-rc.3`，`dsh plugin add` 直接拒绝升级。

## 修复过程（踩过的坑）

1. **往会话文件追加 `image/offload` 事件**（把最早四张图解绑，`targets: [896,897,898,899]`、
   `imageIndexes: [0]`）。但这**不够**：
   - 部署进程（3082）内存里持有该会话（停在 seq 915），**不会重读磁盘**；它还自己写了一条 seq 916
     的 `agent/inbox/spliced`，导致重复 seq。必须随后 `wheelchair-agent service restart`。
   - zstd 会话文件必须 **第一帧只含 header 行**（`assertIndependentHeaderFrame`），事件在后面的帧里；
     整文件重压成单帧会让 resume 报 `corrupt Zstandard session log: header frame failed validation`。
     用 `zstd --check` 分帧重写（header 帧 + 事件帧）。
   - 会话投影缓存 `~/.dsh/storages/session_projcache/sessions/<id>.json` 是按 seq 的，追加后对齐。
2. **重试票**：`POST /orchestrator/api/tickets/<ticketId>/retry`（须带 `x-orchestrator-request: 1`；
   路由 `src/app/http.ts:193` → `src/core/tickets.ts:171`，前置 `src/core/stage.ts:24 canRetry`）。
   票停在 `stage=person, action=delivery` 且带 `deliveryError` 时才可重试；重试后 `retried:true`、
   `deliveryError` 清空、worker 从 turn 6 接着干。
3. **不要试图用文字消息让它「别读图」**：历史里的图不会消失，`/messages` 照样 400。
   同理不要以为换模型就能解：`deepseek/deepseek-v4.1-flash-fast` 走 `/chat/completions` 是备选，
   但实际上不需要。

## 规则

1. **给 worker 的任务里如果要它看截图，先确认 provider 版本 ≥0.21.1（或 `protocol: auto` 可 fallback）**；
   否则不要让 worker `read_image`——直接把截图路径/描述写进任务，让它在报告里说「请人看」。
2. 出现 `invalid_request_error` 的 400 时，先看**这一轮请求里有没有带图**（bili 日志里的请求体大小
   从几百 KiB 跳到 1 MiB+ 就是信号），再看图是「用户消息里的」还是「`tool_result` 里的」。
3. 修会话文件后**必须** `wheelchair-agent service restart`（或在 `service restart` 之后再 retry）；
   只改磁盘不重启无效。
4. 会话文件是 zstd 分帧 JSONL：**header 帧单独一帧**，事件帧在后；改动前备份（`/tmp/session-*.bak.zst`）。

## 检测签名

- worker 报告 `LlmError: … HTTP 400 … invalid_request_error`，且报错前最后几步有 `read_image`。
- bili 日志里同一会话的 forward 请求体突然到 1 MiB 以上。
- 账号/模型/套餐都没问题、同账号 `curl …/chat/completions` 带图 200，而 `…/messages` 带 `tool_result` 图 400。
- `wheelchair-agent service status` 显示 runtime ready，但 retry 后仍立刻 400 → 先查图有没有被 offload、
  服务有没有重启。

## 相关

- 上游 issue：`@mars-sea/dsh-commandcode-provider` #158（评论里说 0.21.0/0.21.1 修了带图请求）。
- `docs/PITFALLS/` 里其余几篇是旧账；本次是 v13 之后仍按用户要求留档的现场记录。
