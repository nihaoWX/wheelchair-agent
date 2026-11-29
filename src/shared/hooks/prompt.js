/**
 * 生成给操作者的「新增 hook」中文提示词；文本只从事件表与内建行生成，面板不另抄一份。
 */
import { builtinRowsFor } from '../hook-events.js'
import { HOOK_TIMEOUT_CAP, HOOK_TIMEOUT_DEFAULT } from '../settings.js'
import { KILL_GRACE_MS, OUTPUT_LIMIT } from './exec.js'
import { requireEvent, samplePayload } from './payload.js'
import { readHooks } from './records.js'

// -------------------------------------------------------------------- prompt

const PROMPT_ADD_SHAPE = id => `wheelchair-agent hook add --event ${id} --name "<名字>" --script '<shell 脚本>' [--timeout <毫秒>]`

/**
 * 给操作者一段**可复制给 agent 的中文提示词**：新增一个 hook。
 *
 * 只从 `EVENTS`（+ `hook-events.js` 的内建行）生成，stage 3 的面板直接显示这段文字，**不许再抄一份**。
 * 提示词的用途：操作者不写 shell、也不手改 `settings.json`；他把这段话交给 agent，由 agent 用 CLI 加上。
 */
function buildHookPrompt(eventId, opts = {}) {
  const { cwd } = opts
  const entry = requireEvent(eventId)
  const sample = samplePayload(entry.id)
  const rows = builtinRowsFor(entry.id)
  const executable = readHooks(opts).items.filter(item => item.event === entry.id)
  const lines = [
    `请给 wheelchair-agent 增加一个插口（hook）：事件 \`${entry.id}\`（${entry.title}）发生时自动运行一段 shell 脚本。`,
    '',
    '## 这个事件是什么',
    entry.explanation,
    '',
    '## 什么时候触发',
    entry.when,
    '',
    '## 能触发几次',
    `${entry.repeatable ? '可以多次。' : '每个对象只会触发一次。'}${entry.repeatNote}`,
    '',
    '## 脚本收到什么',
    '- stdin：一行 JSON。示例值（真实调用时是这次事件的真实数据，字段名不变）：',
    '```json',
    JSON.stringify(sample, null, 2),
    '```',
    ...entry.payload.map(field => `- \`${field.name}\`：${field.description}`),
    '- 环境变量：`WCA_EVENT`（事件 id）、`WCA_EVENT_ID`（本次 occurrence 的稳定 id，用它做幂等）、',
    '  `WCA_EVENT_AT`、`WCA_HOME`（数据根）、`WCA_TICKET`（有工单时）、`WCA_CWD`（脚本的 cwd）。',
    '  其余环境只有白名单（`PATH`、`HOME`、`LANG`、`LC_*`、`TZ`、`TMPDIR` 等）；凭证类变量一律不传。',
    `- cwd：${
      entry.id === 'ticket.started'
        ? '工单的 workspace（`payload.workspace`，prepare 写入）'
        : entry.id.startsWith('ticket.')
          ? '队列事件没有 workspace；service runner 用 service 进程的 cwd，CLI 用当前目录'
          : 'CLI 用当前目录；service runner 用 service 进程的 cwd'
    }。`,
    `- 超时：默认 ${HOOK_TIMEOUT_DEFAULT} ms，行内 \`timeoutMs\` 优先，硬上限 ${HOOK_TIMEOUT_CAP} ms；超时先 SIGTERM，${KILL_GRACE_MS} ms 后 SIGKILL。`,
    `- 输出：stdout / stderr 各只保留最后 ${OUTPUT_LIMIT / 1024} KiB，写进 \`<数据根>/records/hooks.jsonl\`。失败或超时只记录，**不影响 core path**。`,
    '',
    '## 内建行（core path，不可取消，不要试图替代它们）',
    ...(rows.length === 0
      ? ['（这个事件没有内建行，全部是操作者自己的脚本。）']
      : rows.map(row => {
          const edit = row.template === undefined ? '' : `，正文用已有模板 \`${row.template}\``
          const pointer = row.pointer === undefined ? '' : `，真正的实现在 \`${row.pointer}\`（别处，只做指针）`
          return `- \`${row.id}\`（${row.defaultLabel}）${edit}${pointer}`
        })),
    '',
    '## 怎么加（必须走 CLI，不要手改 settings.json）',
    '```sh',
    PROMPT_ADD_SHAPE(entry.id),
    '```',
    '',
    '加完之后这样验证：',
    '```sh',
    'wheelchair-agent hook list',
    `wheelchair-agent hook test <新 id> --event ${entry.id}`,
    `wheelchair-agent hook log --event ${entry.id}`,
    '```',
    '',
    '## 约束',
    '- 设置文件只能通过 CLI / 设置存储写（有 revision 乐观并发，过期写入是 409，什么都写不进去）；不要编辑器手改。',
    '- hook 是额外的副作用：不要用它实现或修改 review 落盘、notice 发送、`git pull --ff-only` 这些 core path。',
    '- 脚本应当用 `WCA_EVENT_ID` 做幂等：同一个 occurrence 在崩溃重放时可能再跑一次。',
    `- 这个事件当前已有 ${executable.length} 个自定义行；id 由 \`hook add\` 生成（\`hook-…\`），不要自己编。`,
  ]
  if (cwd !== undefined) lines.push('', `（生成这段文字时的 checkout：${cwd}）`)
  return lines.join('\n')
}

export { buildHookPrompt }
