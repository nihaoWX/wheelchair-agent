/**
 * 一次任务要喂给 subspv 的文本。
 *
 * 这段文字是 subspv 醒来后能看到的全部上下文：它会新开会话/复用旧会话，手里只有我们喂进去的这段
 * 提示词。所以任务目标、验收、thread/project 必须全部写进去，并且明确要求它干完用
 * `message_spv` 发一次 `report`——宿主靠这条 report 判断这单有没有回话。
 *
 * 纯函数、零 I/O：测试可以直接断言文本内容，宿主只负责把返回值交给 `ask()`。
 */
/** 任务超时的默认值，与 `schema.js` 的 task 默认一致（24 小时）。 */
export const DEFAULT_TASK_TIMEOUT_MS = 24 * 60 * 60 * 1000

/** 给 subspv 的 report 要求：一次任务恰好一条，结论 + 证据 + 未完成的部分。 */
export const REPORT_RULE =
  '干完必须用 `message_spv` 发一条 `report`（kind="report"、taskId 填上面的任务 id）：' +
  '写清做了什么、怎么验的、还有什么没做。一次任务只发一条 report，不要多发。'

/** 只有在 claiming 之后、且任务确实是被"重喂"时才用这句，避免 subspv 以为自己接了个新任务。 */
export const REOPEN_NOTE = '这是一个之前被领取过、但超时没有回话的任务，现在重新交给你：先看已有进展，别从头再来。'

function linesOf(value) {
  if (Array.isArray(value)) return value.map(item => String(item ?? '').trim()).filter(item => item !== '')
  const text = String(value ?? '').trim()
  return text === '' ? [] : [text]
}

/**
 * 把一条 task 渲染成 subspv 醒来后读到的提示词。
 *
 * `reopen` 为 true 时额外说明这是重喂；`now` 只用于覆盖默认超时文案（测试可注入固定时间）。
 */
export function renderTaskPrompt(task, { reopen = false } = {}) {
  if (task === null || typeof task !== 'object') throw new Error('renderTaskPrompt needs a task')
  const id = String(task.id ?? '').trim()
  if (id === '') throw new Error('renderTaskPrompt needs a task id')
  const project = String(task.project ?? '').trim()
  if (project === '') throw new Error('renderTaskPrompt needs a task project')
  const thread = String(task.thread ?? '').trim() || 'main'
  const goal = linesOf(task.goal)
  if (goal.length === 0) throw new Error('renderTaskPrompt needs a task goal')
  const acceptance = linesOf(task.acceptance)
  const timeoutMs = Number.isFinite(task.timeoutMs) && task.timeoutMs > 0 ? task.timeoutMs : DEFAULT_TASK_TIMEOUT_MS
  const parts = []
  if (reopen) parts.push(REOPEN_NOTE, '')
  parts.push(`你被派了一个任务（id \`${id}\`），项目 \`${project}\`，thread \`${thread}\`。`)
  parts.push('', '## 目标', ...goal.map(line => `- ${line}`))
  if (acceptance.length > 0) parts.push('', '## 验收', ...acceptance.map(line => `- ${line}`))
  parts.push('', '## 结束时要做的')
  parts.push(`- ${REPORT_RULE}`)
  parts.push(`- 这单的时限是 ${Math.round(timeoutMs / 60000)} 分钟；遇到必须先问 spv 的问题，用 kind="question" 发，` +
    '超时（1 小时）没回复就自己决策，并用 `wca_box_add` 把决定记下来。')
  parts.push('- 不要把这单再交回队列：干完就是干完，剩下的用 report 说清楚。')
  return parts.join('\n')
}

/** `question` 到期后的催办文本：让 subspv 自己决策并留痕，而不是继续等。 */
export function renderQuestionPrompt(question, { now = new Date().toISOString() } = {}) {
  if (question === null || typeof question !== 'object') throw new Error('renderQuestionPrompt needs a question')
  const id = String(question.id ?? '').trim()
  if (id === '') throw new Error('renderQuestionPrompt needs a question id')
  const askedAt = String(question.askedAt ?? '').trim() || '未知时间'
  const deadlineAt = String(question.deadlineAt ?? '').trim() || '未知时间'
  return [
    `你之前问的问题（id \`${id}\`，${askedAt} 发出，${deadlineAt} 到期）超时了，spv 没有在时限内回复。`,
    '',
    '按规矩现在由你自己决策：',
    '- 选一个最合理的方案继续做，不要卡在这条问题上。',
    `- 决策和理由用 \`wca_box_add\` 记下来（thread 用原问题的 thread）。`,
    `- 如果这单还没结束，仍然要在最后用 \`message_spv\` 发一条 \`report\`（taskId 用原任务 id）。`,
    `- 检查时间是 ${now}。`,
  ].join('\n')
}

/**
 * A synthetic report is written into the outbox when a turn ends without `message_spv`. Keep only the
 * tail of the last assistant text: the newest words are what SPV needs, and `subspvMessageSpv` caps a
 * body at 20k characters anyway.
 */
export const SYNTHETIC_TAIL_CHARS = 2000

/** 「这一轮没回话」写进 outbox 的正文；`timedOut` 让 SPV 一眼看出不是正常收尾。 */
export function renderSyntheticReportNotice({ lastText = '', timedOut = false } = {}) {
  const head = timedOut
    ? 'spv: 这一轮超时了，没有收到 report。'
    : 'spv: 这一轮结束了，没有收到 report。'
  const text = String(lastText ?? '').trim()
  if (text === '') return head
  const chars = Array.from(text)
  const tail = chars.length <= SYNTHETIC_TAIL_CHARS ? text : `…${chars.slice(-SYNTHETIC_TAIL_CHARS).join('')}`
  return `${head}最后一句话：${tail}`
}

/** 任务失败时给 SPV 留痕的措辞。`error` 只取 message，不把栈写进收件箱。 */
export function renderTaskFailureNotice(task, error) {
  if (task === null || typeof task !== 'object') throw new Error('renderTaskFailureNotice needs a task')
  const id = String(task.id ?? '').trim()
  if (id === '') throw new Error('renderTaskFailureNotice needs a task id')
  const project = String(task.project ?? '').trim() || '未知项目'
  const message = error instanceof Error ? error.message : String(error ?? '未知错误')
  return [
    `任务 \`${id}\`（项目 \`${project}\`）执行失败：${message}`,
    '',
    '任务文件留在 `done/` 里作为证据，下一单已经继续提升；宿主进程没有退出。',
    `排查：\`wheelchair-agent subspv status --project ${project}\`（它会打印这个项目的日志路径），或直接看日志。`,
  ].join('\n')
}
