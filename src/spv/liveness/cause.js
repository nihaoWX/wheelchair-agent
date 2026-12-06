/**
 * Failure-cause classification for the liveness patrol and the retry ladder.
 *
 * The three provider classes are the ones an operator can act on without opening a log, and each
 * one gets one sentence that names the action (`COMMANDCODE_API_KEY_2`/`_3`, top up, retry). The
 * classifier is deliberately a pure text scan: it reads a failed report's summary, an ended reason,
 * or a session-log tail and never calls the provider itself.
 */
import { safeSummary } from '../inbox/failures.js'

/**
 * The closed classification vocabulary. `provider-credit`/`provider-rate`/`provider-network` are the
 * retryable provider families; `auth` is the 100%-fail class (a dead key cannot heal by waiting).
 */
export const CAUSES = ['provider-credit', 'provider-rate', 'provider-network', 'interrupt', 'auth', 'other']

/** Causes that enter the retry ladder (the three provider families plus a host interrupt). */
export const RETRYABLE_CAUSES = new Set(['provider-credit', 'provider-rate', 'provider-network', 'interrupt'])

/** The session-log pattern existing failures already used for "the host went away under the worker". */
export const INTERRUPTED = /restart|interrupt|shutdown|crash|host|killed|abort/i

const RULES = [
  {
    // A dead key / no permission is a configuration error: retrying it just burns the ladder forever,
    // so it is checked before the credit words (a 401 body often says "insufficient credits" too).
    cause: 'auth',
    re: /\b401\b|\b403\b|invalid api key|invalid (?:credential|token)|unauthori[sz]ed|authentication|forbidden/i,
  },
  {
    cause: 'provider-credit',
    re: /insufficient credit|credit balance|out of credit|credits? (?:are|is)? ?(?:exhausted|exceeded|used up)|exceeded (?:its|the|your)? ?(?:credit|quota)|quota exceeded|payment required|billing|402/i,
  },
  {
    cause: 'provider-rate',
    re: /rate.?limit|too many requests|429|slow down|throttl/i,
  },
  {
    cause: 'provider-network',
    re: /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network (?:is|was)? ?unreachable|connection (?:refused|reset|timed out)|timed? ?out/i,
  },
  {
    cause: 'interrupt',
    re: INTERRUPTED,
  },
]

/** One actionable sentence per cause; every provider class names the key switch or top-up and the retry command. */
export const CAUSE_ACTIONS = Object.freeze({
  'provider-credit': '切换 COMMANDCODE_API_KEY_2 / COMMANDCODE_API_KEY_3（或充值）后运行 wheelchair-agent retry <ticket>。',
  'provider-rate': '等 provider 限流窗口过去，或切到 COMMANDCODE_API_KEY_2 / _3，再运行 wheelchair-agent retry <ticket>。',
  'provider-network': '检查到 provider 的网络后运行 wheelchair-agent retry <ticket>。',
  interrupt: '主机重启/更新打断的 worker 不会自己回来：运行 wheelchair-agent retry <ticket> 重派。',
  auth: '密钥无效或没有权限：换 COMMANDCODE_API_KEY_2 / _3（或重新登录 commandcode）后重新派单；不会自动重试。',
  other: '查看任务摘要与日志，必要时运行 wheelchair-agent retry <ticket>。',
})

/** A one-line human label for a cause, used in titles and CLI status. */
export const CAUSE_LABELS = Object.freeze({
  'provider-credit': 'provider 额度不足',
  'provider-rate': 'provider 限流',
  'provider-network': 'provider 网络不通',
  interrupt: '主机中断',
  auth: '密钥无效',
  other: '其他原因',
})

/** Classify free text; `other` is the honest answer when nothing matches. */
export function classifyCause(text) {
  const body = String(text ?? '')
  if (body.trim() === '') return 'other'
  for (const rule of RULES) if (rule.re.test(body)) return rule.cause
  return 'other'
}

/** Whether this cause should enter the retry ladder. */
export function retryableCause(cause) {
  return RETRYABLE_CAUSES.has(cause)
}

/**
 * The cause of one ended assignment: its failed report first, then the ended reason. A missing
 * report with an interrupt-style reason is `interrupt` (the host walked away), never `other`.
 */
export function causeOfAssignment(assignment) {
  const report = assignment?.report
  const reportText = typeof report?.summary === 'string' ? report.summary : ''
  const endedReason = typeof assignment?.endedReason === 'string' ? assignment.endedReason : ''
  if (stateOf(report) === 'failed') {
    const cause = classifyCause(reportText)
    if (cause !== 'other') return cause
    return endedReason === '' ? 'other' : classifyCause(endedReason)
  }
  if (report === undefined || report === null) {
    if (INTERRUPTED.test(endedReason)) return 'interrupt'
    return classifyCause(endedReason)
  }
  return classifyCause([reportText, endedReason].filter(text => text !== '').join('\n'))
}

/** Cause of a stale (still `running`) assignment: a provider hint in the log wins, otherwise the host went away. */
export function causeOfStale({ logText = '' } = {}) {
  const cause = classifyCause(logText)
  return cause === 'provider-credit' || cause === 'provider-rate' || cause === 'provider-network' ? cause : 'interrupt'
}

/** The anomaly title: the classification name plus the raw-but-safe summary. */
export function causeTitle(cause, summary) {
  const safe = safeSummary(summary)
  return `${cause}：${safe === '' ? '(无摘要)' : safe}`
}

/** The actionable sentence for a cause, with `<ticket>` replaced by a real id when known. */
export function causeAction(cause, ticketId) {
  const action = CAUSE_ACTIONS[cause] ?? CAUSE_ACTIONS.other
  if (ticketId === undefined || ticketId === null || ticketId === '') return action
  return action.split('<ticket>').join(String(ticketId))
}

function stateOf(report) {
  return typeof report?.state === 'string' ? report.state : ''
}
