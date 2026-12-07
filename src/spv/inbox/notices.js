
// 本文件由纯机械拆分得到：函数体与文案逐字来自拆分前的 src/spv/inbox.js。

import { createHash } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { checkThread } from '../dispatch.js'
import { ownDeployment, ownSpvProject, projectForRepo } from '../ownership.js'
import { resolveRoot } from '../paths.js'
import { resolveData } from '../../shared/home.js'
import { runHooksFor } from '../../shared/hooks.js'
import { dirsOf, writeMessage } from '../../shared/queue.js'
import { defaultSettings, renderTemplate, resolveSettings } from '../../shared/settings.js'
import {
  REPO_PATTERN,
  REVIEW_LIMIT,
  checkItemId,
  defaultProjectsRoot,
  inconsistent,
  invalid,
  kindOf,
  messageOf,
  notFound,
  readItem,
  withItemLock,
  writeItem,
} from './items.js'

/** Review messages forwarded to another deployment use this kind; the injector treats it as a result. */
const FORWARD_REVIEW_KIND = 'review'

/**
 * The deployment that owns an item's repo, when that is a different deployment than this one.
 *
 * `null` means "keep the old path": no registry, this process cannot identify its own queue, the repo is
 * not under any registered project, or the repo is this deployment's own. The local checkout decides the
 * project; the repo-name leaf is the documented fallback for a project whose checkout is absent.
 */
function forwardTarget(item) {
  if (kindOf(item) !== 'pr' || typeof item.repo !== 'string') return null
  // An spv session forwards to the deployment of the subspv project that owns the repo; a repo outside its
  // subspv projects stays local. A deployment session keeps forwarding outside itself.
  const spv = ownSpvProject()
  if (spv.root !== null) {
    const deployments = spv.deploymentRegistry.deployments
    const project = projectForRepo(item.repo, { projectsRoot: defaultProjectsRoot(), deployments })
    if (project === null || !spv.workers.includes(project)) return null
    return {
      project,
      from: spv.root,
      fromKind: 'spv project',
      queueDir: deployments.find(d => d.project === project)?.queueDir,
    }
  }
  const own = ownDeployment()
  if (own.entry === null || own.registry === null) return null
  const project = projectForRepo(item.repo, {
    projectsRoot: defaultProjectsRoot(),
    deployments: own.registry.deployments,
  })
  if (project === null || project === own.entry.project) return null
  return {
    project,
    from: own.entry.project,
    fromKind: 'deployment',
    queueDir: own.registry.deployments.find(d => d.project === project)?.queueDir,
  }
}

/** The body the owning deployment's injector shows when a review was forwarded from another deployment. */
function forwardedReviewText({ from, fromKind = 'deployment', project, item, verdict, comment, reviewedAt }) {
  return [
    `This review result was forwarded from another deployment (这是另一份部署转来的审查结论).`,
    `kind: review`,
    `from ${fromKind}: ${from}`,
    `deployment: ${project}`,
    `repo: ${item.repo}`,
    `PR: #${item.pr} ${item.url ?? ''}`.trimEnd(),
    `verdict: ${verdict}`,
    `reviewedAt: ${reviewedAt}`,
    '',
    `comment:`,
    comment === '' ? '(no comment)' : comment,
  ].join('\n')
}

/** Stable id: a retry of the same verdict and comment overwrites one queue file, never stacks two. */
function forwardedReviewId(item, verdict, comment) {
  const digest = createHash('sha256').update(`${item.id}\u0000${verdict}\u0000${comment}`).digest('hex').slice(0, 16)
  return `review-${item.id}-${digest}`
}

/** Write the review into the owning deployment's pending queue; returns the message id. */
async function forwardReview({ target, item, verdict, comment, reviewedAt }) {
  const id = forwardedReviewId(item, verdict, comment)
  // `$SPV_QUEUE_DIR` is this instance's runtime override, not the target's queue: when it is set,
  // resolveRoot({ project }) would still return it. Read the target's registered queue instead.
  const queue = String(process.env.SPV_QUEUE_DIR ?? '').trim() === ''
    ? resolveRoot({}, { project: target.project })
    : target.queueDir
  const pending = join(queue, 'pending')
  await mkdir(pending, { recursive: true })
  const file = join(pending, `${id}.json`)
  const temporary = `${file}.tmp.${process.pid}`
  await writeFile(temporary, `${JSON.stringify({
    id,
    source: 'spv',
    thread: checkThread(`inbox-${item.pr}`),
    kind: FORWARD_REVIEW_KIND,
    text: forwardedReviewText({ ...target, item, verdict, comment, reviewedAt }),
    at: reviewedAt,
    project: target.project,
    actor: 'operator',
    repo: item.repo,
    number: item.pr,
    url: item.url ?? '',
    verdict,
    comment,
    reviewedAt,
  }, null, 2)}\n`, { mode: 0o644 })
  await rename(temporary, file)
  return id
}

/** Forward, or turn a queue failure into the same actionable error for both verdicts. */
async function forwardOrFail({ target, item, verdict, comment, reviewedAt }) {
  try {
    return await forwardReview({ target, item, verdict, comment, reviewedAt })
  } catch (error) {
    const failure = new Error(
      `the review was saved on "${item.id}", but could not be forwarded to the deployment that owns ` +
        `${item.repo}: ${messageOf(error)}. fix: check that the queue at ` +
        `${target.queueDir} exists and retry; the saved review is not lost.`,
    )
    failure.code = 'INBOX_DISPATCH'
    failure.item = item
    throw failure
  }
}

/**
 * 一条「有问题」评论变成发给 SPV 的 notice 正文：repo、PR 号、标题、URL、kind、评论原文。
 *
 * 正文把事实全带上，SPV 不需要回读收件箱；最后一句要求 SPV 先结合上下文处理，不再声称派给 worker。
 * 文本来自面板设置的 `prIssue` 模板；未传 `settings` 时用内置默认。
 * 「通过」（approve）不发通知，因此不经过这个函数。
 */
function prIssueText(item, comment, settings) {
  const snapshot = settings ?? defaultSettings()
  return renderTemplate('prIssue', snapshot.templates.prIssue.text, {
    repo: item.repo,
    pr: item.pr,
    title: item.title ?? '',
    url: item.url ?? '',
    comment,
  })
}

/**
 * 一条对 SPV 决策信的质疑：写进 outbox 的 `notice` 正文。
 *
 * 它必须让 SPV 知道被质疑的是**哪一封**信（标题 + id + thread），并原样保留操作者的评论；
 * 最后一句只说清楚要它回顾这次决定。这里不派任务，所以没有 `project`。文本来自 `spvObjection` 模板，
 * 未传 `settings` 时与改造前逐字节一致。
 */
function noticeText(item, comment, settings) {
  const snapshot = settings ?? defaultSettings()
  return renderTemplate('spvObjection', snapshot.templates.spvObjection.text, {
    title: item.title ?? '',
    id: item.id,
    thread: item.thread || 'main',
    comment,
  })
}

/**
 * 读一次面板设置。`resolveSettings` 按设计不因坏文件抛错，这里的 catch 只防「读盘本身出了意外」
 * （权限、路径已不是目录等）：评审仍然要能落盘，不能因为一个坏设置文件把收件箱拖死。
 */
function readPanelSettings() {
  try {
    return resolveSettings()
  } catch {
    return defaultSettings()
  }
}

/**
 * hook 引擎的数据根（settings / records / cursor）。与收件箱共用同一份设置；解析失败时交给引擎自己
 * 按默认根再解析一次（此时它在 clone 里会拒绝，但 core path 不受影响）。
 */
function hookHome() {
  try {
    return resolveData({ migrate: false }).root
  } catch {
    return undefined
  }
}

/**
 * 跑一个 hook 事件：**fire-and-forget**。
 *
 * 调用点都在 core path 完成之后（review 已写、notice 已发、pull 已跑、冷安装提醒已排队），这里绝不
 * await、绝不把失败抛回去；脚本失败/超时/输出洪水只进记录。`eventId` 显式给出，保证 HTTP 重试与
 * 重复的 issue 评论按同一个 occurrence 去重。
 */
function fireHook(event, payload, eventId) {
  const home = hookHome()
  // Snapshot the environment: the core path may return and a caller may restore process.env before the
  // async engine reads it. The snapshot keeps the hook pinned to the data root/settings of this call.
  const env = { ...process.env }
  try {
    void runHooksFor(event, payload, {
      ...(home === undefined ? {} : { home }),
      env,
      eventId,
    }).catch(() => {})
  } catch {
    // runHooksFor 的契约是永不 reject；再兜一层，core path 绝不会因为 hook 而失败。
  }
}

/** Validate the public review input once; returns the normalized fields. */
function reviewInput({ id, kind, text } = {}) {
  const itemId = checkItemId(id)
  const reviewKind = String(kind ?? '').trim()
  if (reviewKind !== 'approve' && reviewKind !== 'issue') {
    throw invalid(`kind must be "approve" or "issue", got ${JSON.stringify(kind)}.`)
  }
  const approve = reviewKind === 'approve'
  const comment = String(text ?? '').trim()
  if (!approve && comment === '') throw invalid('text must contain the comment to send; it cannot be empty.')
  if (comment.length > REVIEW_LIMIT) {
    throw invalid(`text is ${comment.length} characters, over the ${REVIEW_LIMIT} limit.`)
  }
  return { itemId, reviewKind, approve, comment }
}

/** The index and write decision for a review against the item's current review array. */
function reviewPosition(review, approve, comment) {
  const last = review[review.length - 1]
  const lastKind = String(last?.kind ?? '').trim().toLowerCase()
  const repeated = !approve && last !== undefined && lastKind !== 'approve' && String(last?.text ?? '') === comment
  return { repeated, reviewIndex: repeated ? review.length - 1 : review.length }
}

/** Validate and render the notification before anything is written (the old ordering). */
function prepareIssue(item, itemId, comment, settings) {
  if (kindOf(item) === 'spv_message') {
    let thread
    try {
      thread = checkThread(item.thread)
    } catch (error) {
      throw invalid(
        `inbox item ${JSON.stringify(itemId)} has no valid thread (thread: ${JSON.stringify(item.thread)}). ` +
          `Cannot notify SPV: ${messageOf(error)} Nothing was saved.`,
      )
    }
    const notice = noticeText(item, comment, settings)
    if (String(notice).trim() === '') {
      throw invalid(`inbox item ${JSON.stringify(itemId)} rendered an empty notice; nothing was saved.`)
    }
    return { thread, notice }
  }
  if (!Number.isInteger(item.pr) || item.pr <= 0) {
    throw invalid(
      `inbox item ${JSON.stringify(itemId)} has no valid PR number (pr: ${JSON.stringify(item.pr)}). ` +
        'Nothing was saved; delete the item so the watcher recreates it, then retry.',
    )
  }
  if (typeof item.repo !== 'string' || !REPO_PATTERN.test(item.repo)) {
    throw invalid(
      `inbox item ${JSON.stringify(itemId)} has no valid repo (repo: ${JSON.stringify(item.repo)}). ` +
        'Nothing was saved; delete the item so the watcher recreates it, then retry.',
    )
  }
  let thread
  try {
    thread = checkThread(`inbox-${item.pr}`)
  } catch (error) {
    throw invalid(`inbox item ${JSON.stringify(itemId)} cannot notify SPV: ${messageOf(error)} Nothing was saved.`)
  }
  const notice = prIssueText(item, comment, settings)
  if (String(notice).trim() === '') {
    throw invalid(`inbox item ${JSON.stringify(itemId)} rendered an empty notice; nothing was saved.`)
  }
  return { thread, notice }
}

async function deliverApprove({ item, comment, reviewIndex, at }) {
  const target = forwardTarget(item)
  if (target !== null) await forwardOrFail({ target, item, verdict: 'approve', comment, reviewedAt: at })
  fireHook(
    'inbox.approved',
    {
      itemId: item.id,
      kind: kindOf(item),
      ...(Number.isInteger(item.pr) ? { pr: item.pr } : {}),
      ...(typeof item.repo === 'string' ? { repo: item.repo } : {}),
      reviewIndex,
      comment,
      at,
    },
    `inbox.approved:${item.id}:${reviewIndex}`,
  )
}

async function deliverIssue({ item, comment, reviewIndex, settings }) {
  const target = forwardTarget(item)
  if (target !== null) {
    const reviewedAt = new Date().toISOString()
    const messageId = await forwardOrFail({ target, item, verdict: 'issue', comment, reviewedAt })
    fireHook(
      'inbox.issue',
      {
        itemId: item.id,
        kind: kindOf(item),
        pr: item.pr,
        repo: item.repo,
        reviewIndex,
        comment,
        messageId,
        thread: checkThread(`inbox-${item.pr}`),
        at: reviewedAt,
      },
      `inbox.issue:${item.id}:${reviewIndex}`,
    )
    return
  }

  const { thread, notice } = prepareIssue(item, item.id, comment, settings)
  const noticeAt = new Date().toISOString()
  const messageId = `inbox-${item.id}-review-${reviewIndex}`
  try {
    await writeMessage(dirsOf(resolveRoot()), {
      id: messageId,
      source: 'spv',
      thread,
      kind: 'notice',
      text: notice,
      at: noticeAt,
    })
  } catch (error) {
    const failure = new Error(
      `the review was saved on "${item.id}", but could not be sent to the spv outbox: ${messageOf(error)}. ` +
        `fix: check that the queue at ${resolveRoot()} exists (the superagent spv Source creates it) and retry; ` +
        'the saved comment is not lost.',
    )
    failure.code = 'INBOX_DISPATCH'
    failure.item = item
    throw failure
  }
  fireHook(
    'inbox.issue',
    {
      itemId: item.id,
      kind: kindOf(item),
      ...(Number.isInteger(item.pr) ? { pr: item.pr } : {}),
      ...(typeof item.repo === 'string' ? { repo: item.repo } : {}),
      reviewIndex,
      comment,
      messageId,
      thread,
      at: noticeAt,
    },
    `inbox.issue:${item.id}:${reviewIndex}`,
  )
}

/**
 * 追加一条审查决定，返回 `{ item, task }`；`task` 恒为 `null`（保留字段以兼容旧调用方）。
 * 写入与投递共用同一把锁；`writeReviewEntry` 只写条目，`deliverReviewEntry` 只投递。
 */
async function reviewEntry(root, input, deliver) {
  const { itemId, reviewKind, approve, comment } = reviewInput(input)
  const settings = readPanelSettings()

  return withItemLock(root, itemId, async () => {
    const item = await readItem(root, itemId)
    if (item === undefined) throw notFound(itemId, root)
    if (item.id !== itemId) throw inconsistent(root, itemId, item)

    const review = Array.isArray(item.review) ? item.review : []
    const { repeated, reviewIndex } = reviewPosition(review, approve, comment)
    const prepared = approve ? null : prepareIssue(item, itemId, comment, settings)
    const at = new Date().toISOString()

    if (approve) {
      if (!deliver) {
        item.review = [...review, { at, kind: 'approve', text: comment }]
        await writeItem(root, item)
        return { item, task: null }
      }
      item.review = [...review, { at, kind: 'approve', text: comment }]
      await writeItem(root, item)
      await deliverApprove({ item, comment, reviewIndex, at })
      return { item, task: null }
    }

    if (!repeated) {
      item.review = [...review, { at, kind: 'issue', text: comment }]
      await writeItem(root, item)
    }
    if (deliver) {
      if (prepared !== null) {
        // prepareIssue already rendered and validated this exact item/comment; reuse the text.
        const target = forwardTarget(item)
        if (target !== null) {
          const reviewedAt = new Date().toISOString()
          const messageId = await forwardOrFail({ target, item, verdict: 'issue', comment, reviewedAt })
          fireHook(
            'inbox.issue',
            {
              itemId: item.id,
              kind: kindOf(item),
              pr: item.pr,
              repo: item.repo,
              reviewIndex,
              comment,
              messageId,
              thread: checkThread(`inbox-${item.pr}`),
              at: reviewedAt,
            },
            `inbox.issue:${item.id}:${reviewIndex}`,
          )
        } else {
          const { thread, notice } = prepared
          const noticeAt = new Date().toISOString()
          const messageId = `inbox-${item.id}-review-${reviewIndex}`
          try {
            await writeMessage(dirsOf(resolveRoot()), {
              id: messageId,
              source: 'spv',
              thread,
              kind: 'notice',
              text: notice,
              at: noticeAt,
            })
          } catch (error) {
            const failure = new Error(
              `the review was saved on "${item.id}", but could not be sent to the spv outbox: ${messageOf(error)}. ` +
                `fix: check that the queue at ${resolveRoot()} exists (the superagent spv Source creates it) and retry; ` +
                'the saved comment is not lost.',
            )
            failure.code = 'INBOX_DISPATCH'
            failure.item = item
            throw failure
          }
          fireHook(
            'inbox.issue',
            {
              itemId: item.id,
              kind: kindOf(item),
              ...(Number.isInteger(item.pr) ? { pr: item.pr } : {}),
              ...(typeof item.repo === 'string' ? { repo: item.repo } : {}),
              reviewIndex,
              comment,
              messageId,
              thread,
              at: noticeAt,
            },
            `inbox.issue:${item.id}:${reviewIndex}`,
          )
        }
      }
    }
    return { item, task: null }
  })
}

/** Write the review entry only; delivery is left to `deliverReviewEntry` (the Rust-credential path). */
async function writeReviewEntry(root, input) {
  return reviewEntry(root, input, false)
}

/** Deliver an already-written review entry without appending another one. */
async function deliverReviewEntry(root, { id, kind, text, index } = {}) {
  const { itemId, reviewKind, approve, comment } = reviewInput({ id, kind, text })
  const settings = readPanelSettings()
  return withItemLock(root, itemId, async () => {
    const item = await readItem(root, itemId)
    if (item === undefined) throw notFound(itemId, root)
    if (item.id !== itemId) throw inconsistent(root, itemId, item)
    const review = Array.isArray(item.review) ? item.review : []
    const at = Number.isInteger(index) ? index : review.length - 1
    const entry = review[at]
    if (entry === undefined || String(entry.kind ?? '').trim().toLowerCase() !== reviewKind || String(entry.text ?? '') !== comment) {
      throw invalid(`review entry ${at} on inbox item ${JSON.stringify(itemId)} does not match the delivery request.`)
    }
    if (approve) {
      await deliverApprove({ item, comment, reviewIndex: at, at: String(entry.at ?? '') })
    } else {
      await deliverIssue({ item, comment, reviewIndex: at, settings })
    }
    return { item, task: null }
  })
}

async function appendReview(root, input) {
  return reviewEntry(root, input, true)
}

export { appendReview, deliverReviewEntry, fireHook, readPanelSettings, writeReviewEntry }
