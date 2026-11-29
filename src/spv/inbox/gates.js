
// 本文件由纯机械拆分得到：函数体与文案逐字来自拆分前的 src/spv/inbox.js。

/**
 * 合并闸门：watcher 每一轮拿到 gh 的 PR JSON 后，用这组纯函数决定是否处理“刚合并”。
 *
 * 每个闸门只读入参、写回 `{ ok, reason }`，不做 I/O；行为与拆分前 pollOnce 内联的条件一一对应。
 */

/** GitHub 把 state 写成大写；比较前统一，兼容测试里的手工对象。 */
function stateOf(value) {
  return String(value?.state ?? '').toUpperCase()
}

/** 闸门 1：本轮之前见过这个 item 吗？没见过就只创建，不处理合并。 */
export function gateKnownItem({ existing } = {}) {
  return existing === undefined
    ? { ok: false, reason: 'no-item' }
    : { ok: true, reason: 'known-item' }
}

/** 闸门 2：这个 item 的合并是否已经处理完？处理过就不再 pull、不再发通知。 */
export function gateNotHandled({ existing } = {}) {
  if (existing === undefined) return { ok: false, reason: 'no-item' }
  return existing.mergeHandledAt
    ? { ok: false, reason: 'already-handled' }
    : { ok: true, reason: 'not-handled' }
}

/**
 * 闸门 3：本轮是否看到了 MERGED 的“新鲜”状态？
 *
 * 只认 watcher 自己观察到的迁移，或者“观察过但上次处理失败”的重试。功能上线前就已经 MERGED 的
 * 历史 PR 不算新鲜合并，否则升级后第一轮会把每个历史 PR 都 pull 一遍并排队通知。
 */
export function gateMergeTransition({ pull, existing } = {}) {
  if (existing === undefined) return { ok: false, reason: 'no-item' }
  if (stateOf(pull) !== 'MERGED') return { ok: false, reason: 'not-merged' }
  if (stateOf(existing) !== 'MERGED') return { ok: true, reason: 'observed-transition' }
  if (existing.mergeObservedAt) return { ok: true, reason: 'retry' }
  return { ok: false, reason: 'already-merged-before-observation' }
}

/** 闸门 4：上一次 pull 成功且只是通知失败时，重试只补通知，不再移动 clone。 */
export function gatePullReusable({ existing } = {}) {
  const ok = Boolean(existing?.pulledSha && !existing?.pullError && existing?.mergeObservedAt)
  return { ok, reason: ok ? 'pull-reused' : 'pull-required' }
}

/** 闸门 5：这个仓库是 install.sh 的安装源，且还没排过冷安装通知吗？ */
export function gateInstallNoticeNeeded({ existing, installTarget } = {}) {
  if (!installTarget) return { ok: false, reason: 'not-install-repo' }
  if (existing?.noticeAt) return { ok: false, reason: 'notice-already-queued' }
  return { ok: true, reason: 'notice-needed' }
}

/**
 * 合并判定：前三道闸门依次判断，第一个不通过的原因就是决定。
 * `handle` 时才调用 handleMergedPull()。
 */
export function mergeDecision({ pull, existing } = {}) {
  for (const gate of [gateKnownItem, gateNotHandled, gateMergeTransition]) {
    const result = gate({ pull, existing })
    if (!result.ok) return { verdict: 'skip', reason: result.reason }
  }
  return { verdict: 'handle', reason: gateMergeTransition({ pull, existing }).reason }
}
