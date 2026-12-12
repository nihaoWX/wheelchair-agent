/**
 * 后台结果注入器：已删除的阻塞式结果工具的非阻塞替代品。
 *
 * 为什么不是工具：阻塞式工具把「等 worker」变成模型的一次工具调用，于是它必须选一个超时、在超时后猜是
 * 「没跑完」还是「失败了」，而 worker 的耗时本来就没有上限。改成注入后没有超时、没有轮询、也没有需要模型
 * 主动调用的读取动作：结果到了就作为一条新消息推进对话，没到就不占回合。
 *
 * 数据来源：superagent 的 `spv` Channel 把回信一条一个 `.json` 写在 `<queue>/outbox/`。「一仓一部署」之后
 * 会话可能同时要收多份部署的回信，所以 `queuesOf()` 每轮返回**所有**要监听的队列（注册表里每份部署的
 * `queueDir`，外加旧规则那个 `<stateDir>/spv`；见 `src/spv/paths.js` 的 `resolveRoots`）。本文件只做五件事：
 *   1. 挂载时取基线：每个根里此刻已在 outbox 的消息属于更早的会话，永远跳过；其中结果类消息（`reply` /
 *      `notice` / `review` / `question` / `report`）移入 `outbox/read/superseded/` 并留下标记，不再算作
 *      “待投递”。否则新会话一开就会重放一堆积压结果，而它们又会永久冒充未投递；基线按根分开记，一个根读失败只影响它自己；
 *      唯一的例外是 `synthetic: true` 的兜底 report——它是“这一轮没回话”的唯一证据，按基线跳过会在宿主重启
 *      跨过那次延迟 tick 时永久丢掉，所以基线里的 synthetic 仍走延迟注入；
 *   2. 每个 tick 读每个根的 outbox，只认 `reply` / `notice`；`acknowledgement` 只是「接单了」，不是结果；
 *   3. 先用 `consumeMessage` 把消息 rename 进那个根的 `outbox/read/`，**再**注入。消费标记就是那次原子
 *      rename：只有真正搬走文件的那次调用拿到 id，被别的读者抢先的调用拿到 undefined 并跳过；同一个 id 被
 *      重发时 `outbox/read/` 里已有上次投递的副本，消费掉但不再注入，所以同一条结果不可能被注入两次，跨进程也成立；
 *      注入抛错（句柄已死/会话刚好关闭）时把文件从 `read/` 搬回 outbox，下一轮重试，绝不静默吞消息；
 *   4. 去重身份是「队列根 + 消息文件名 + thread」，不是目录、也不是单独的 thread：两个部署里同名的消息文件
 *      （甚至同名 thread）各自都是独立结果，谁也不能压掉谁；同一个根里重发的同名文件仍由上面的 read/ 检查拦住；
 *   5. 正文超过 `MAX_BODY_CHARS` 时截断，并在注入文本末尾给出 `outbox/read/` 里那条消息的完整文件路径。
 *
 * 某个根暂时不存在（那份部署还没启动）时 `unreadMessages` 读成空列表，于是直接跳过、不报错、不刷日志；
 * 每轮重新解析 `queuesOf()`，所以会话运行期间新 `deployment add` 的部署也会被接上——它第一次出现时取自己的
 * 基线，之前积压的消息不会被重放。
 *
 * 没有超时：插件挂着就一直等，只有插件卸载（会话关闭）才停。定时器归插件 fiber 所有——`apply` 用
 * `ctx.effect` 拿到这里返回的 stop 函数，卸载时清掉 interval；`unref()` 让一个还在等的注入器不阻止进程退出。
 *
 * stop() 之后不再开始新的消费；已经消费掉的那条仍会投递（否则结果就无处可寻）。
 *
 * 一条消息消费失败只记一条 warn 并继续下一条；注入失败同样只记 warn；读某个根的 outbox 失败也只记 warn 并
 * 继续别的根，下一轮重试。注册表坏掉时 `queuesOf()` 会抛错：这里保留上一轮已知的队列并只 warn 一次，绝不
 * 因为一次坏读就把所有部署的结果静默丢掉。
 */
import { access, rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { dirsOf } from '../shared/queue.js'
import { KEY_SPECS, defaultSettings, renderTemplate, resolveSettings } from '../shared/settings.js'
import { NON_DELIVERABLE_KINDS, RESULT_KINDS, archiveNonDeliverable, archiveSuperseded, consumeMessage, threadOf, unreadMessages } from './outbox.js'
import { recordReply, seedReplies } from './replies.js'

/**
 * 轮询间隔（毫秒）。outbox 是本地目录，1s 足够；结果不是实时数据，再快也没有收益。
 * 默认值来自 `src/shared/settings.js` 的 `KEY_SPECS`，面板默认值与消费者不再各写一份。
 */
export const INJECT_INTERVAL_MS = KEY_SPECS['injection.intervalMs'].default

/** 注入正文的上限：再长的答复会挤占会话上下文，完整内容留在 outbox/read/ 的文件里（来源同上）。 */
export const MAX_BODY_CHARS = KEY_SPECS['injection.maxBodyChars'].default

/** 面板设置里 `injection.intervalMs` 的下限（`setTimeout` 再快只会空转）。 */
const MIN_INTERVAL_MS = 50

/**
 * 延迟中的 synthetic 报告 key 的上限。
 *
 * key 是 `根\0taskId`，只会在这条消息被再次看到时删除；被别的读者消费掉、或整个队列根消失时没人回来删，
 * 于是它永久占着一个位置。512 很宽松：所有被监听的部署里同时待处理的 synthetic 一条一个 key；淘汰一个陈旧
 * key 的代价只是那次兜底注入再多等一个 tick，永远不是丢消息。
 */
export const DEFERRED_REPORT_KEYS_MAX = 512

/**
 * 记住一个延迟中的 synthetic key，并淘汰最旧的，直到不超过 `max`。
 *
 * `Set` 按插入顺序迭代，所以第一个元素就是最旧的 key。已经存在的 key 不动（不刷新顺序，也不改大小）。
 */
export function rememberDeferredKey(keys, key, max = DEFERRED_REPORT_KEYS_MAX) {
  if (keys.has(key)) return keys
  keys.add(key)
  while (keys.size > max) {
    const oldest = keys.values().next().value
    keys.delete(oldest)
  }
  return keys
}

/** 设置快照里的注入间隔；坏值退回今天的 1s，绝不把轮询停掉。 */
function intervalOf(settings, fallback = INJECT_INTERVAL_MS) {
  const value = Number(settings?.effective?.['injection.intervalMs'])
  return Number.isFinite(value) && value >= MIN_INTERVAL_MS ? value : fallback
}

/** 设置快照里的正文上限；坏值退回今天的 12000。 */
function bodyLimitOf(settings) {
  const value = Number(settings?.effective?.['injection.maxBodyChars'])
  return Number.isInteger(value) && value >= 1 ? value : MAX_BODY_CHARS
}

/**
 * 一条结果在会话里的样子：线程、种类、正文，有工单号时带上它。
 *
 * 文本由面板设置里的 `injection` 模板渲染；不传 `settings` 时用内置默认，所以老调用点（与老测试）的输出
 * 逐字节不变。`reply` 与 `notice` 的正文都跟在下一行。`notice` 现在也承载操作者对 SPV 决策的质疑，所以
 * 头部只报种类与线程，不再断言原因（那会对一半的消息说错）。正文为空时明写 `(empty message)`，否则一条
 * 空消息看起来像注入器自己出了故障。正文超过 `injection.maxBodyChars` 时截断，`options.read` 是已消费
 * 消息的文件路径，截断标记会指向它（完整内容就在那里）。
 */
export function formatResult(message, { read, settings } = {}) {
  const snapshot = settings ?? defaultSettings()
  const limit = bodyLimitOf(snapshot)
  const thread = threadOf(message)
  const ticket = message.ticketId ? ` (ticket ${message.ticketId})` : ''
  let body = String(message.text ?? message.body ?? '').trim()
  // 按 Unicode 码点计数再截断：`slice` 按 UTF-16 码元切，正好落在 emoji 的代理对中间会留下孤立代理项。
  const chars = Array.from(body)
  if (chars.length > limit) {
    const where = read === undefined ? '' : `; full message: ${read}`
    body = `${chars.slice(0, limit).join('')}\n[truncated after ${limit} characters${where}]`
  }
  let shown = body === '' ? '(empty message)' : body
  // A subspv question is not just text: it carries the 1h deadline after which subspv decides by itself.
  if (message.kind === 'question' && message.deadlineAt !== undefined) {
    shown += `\n[question deadline: ${String(message.deadlineAt)}]`
  }
  // 兜底占位不是 subspv 的答复：让 SPV 一眼看出这是宿主代写的 synthetic，而不是正文首句的暗示。
  if (message.synthetic === true) shown += '\n[synthetic: true]'
  const template = snapshot?.templates?.injection?.text ?? defaultSettings().templates.injection.text
  return renderTemplate('injection', template, {
    kind: String(message.kind),
    thread,
    ticket,
    body: shown,
  })
}

/** 消息文件的 basename：基线按文件名记，`id` 只作兜底（真实消息两者都有）。 */
function nameOf(message) {
  return basename(String(message?.file ?? message?.id ?? ''))
}

/**
 * 一条消息的去重身份：队列根 + 文件名 + thread。
 *
 * 必须带根：两个部署里各有一条 `outbox/same.json`（甚至同一个 thread 名）是两条独立结果，只按目录或只按
 * thread 去重会让后一条永远收不到。同一个根里的重复投递仍由 `outbox/read/` 的同名副本拦住。
 */
function identityOf(queue, message) {
  return [queue.root || queue.dirs.outbox, nameOf(message), threadOf(message)].join('\u0000')
}

/** 这条消息这一轮会不会被注入：不在基线里、且是结果类消息；基线里的 synthetic 是兜底例外。 */
function isDeliverable(queue, message, skip) {
  if (NON_DELIVERABLE_KINDS.has(String(message.kind))) return false
  if (!RESULT_KINDS.has(String(message.kind))) return false
  return !skip?.has(identityOf(queue, message)) || message.synthetic === true
}

/** `outbox/read/` 里已有这个文件吗？`access` 失败（通常是 ENOENT）一律当不存在。 */
async function fileExists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

/**
 * 注入失败时把已消费的文件从 `read/` 搬回 outbox，下一轮重试；返回是否真的搬回。
 *
 * 不搬回就是静默丢消息：`read/` 是「已消费」标记，注入却没发生。如果 outbox 里已经有一份同名副本
 * （对方重发过），保留那份、把 read 副本当重复即可，绝不覆盖。
 */
async function requeueConsumed(message, consumedFile) {
  if (await fileExists(message.file)) return false
  try {
    await rename(consumedFile, message.file)
    return true
  } catch {
    return false
  }
}

/**
 * 启动注入器，返回 stop 函数（由插件 fiber 持有）。
 *
 * `queues` / `dirs` 是固定监听目标；`queuesOf()` 则每轮重新解析（生产用法），这样会话运行期间新增的部署也会
 * 被接上。依赖全部可注入（`unread` / `consume` / `inject` / `logger`），所以测试不需要真队列。
 * `getAgent()` 返回 undefined 时**不消费**任何消息：会话还没接受过任务，此时消费等于把结果丢在没有读者的地方。
 * 这种状态只 warn 一次（`本会话还没有会话句柄，结果暂不投递`），不再静默；任一工具调用记下 `exec.agent` 后，
 * 下一轮就恢复投递。
 *
 * 每次 tick 都重读面板设置（`home` / `stateDir` 可指定；`settingsOf` 是测试缝），所以改 `injection.intervalMs`、
 * 模板或正文上限都**不需要重启会话**。调度用自排的 `setTimeout` 而不是固定 `setInterval`：间隔是每轮重新
 * 取的，改小改大下一轮就生效。坏设置文件由 `resolveSettings` 自己退回默认，这里只记一条 warn。
 */
export function startResultInjector({
  dirs,
  queues,
  queuesOf,
  getAgent,
  inject,
  logger = console,
  intervalMs = INJECT_INTERVAL_MS,
  settingsOf,
  home,
  stateDir,
  dataRoot,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) },
  unread = unreadMessages,
  consume = consumeMessage,
  archive = archiveSuperseded,
}) {
  if (typeof getAgent !== 'function') throw new Error('the spv result injector needs getAgent()')
  if (typeof inject !== 'function') throw new Error('the spv result injector needs inject(agent, text, message)')

  /** 一个监听目标：`root` 参与去重身份，`dirs` 是那根队列的固定布局。 */
  function targetOf(item) {
    if (item?.dirs !== undefined) {
      return {
        project: item.project ?? null,
        root: String(item.root ?? item.dirs.root ?? item.dirs.outbox ?? ''),
        dirs: item.dirs,
      }
    }
    const root = String(item?.root ?? '')
    if (root === '') throw new Error('the spv result injector needs { root } or { dirs } for every queue')
    return { project: item.project ?? null, root, dirs: dirsOf(root) }
  }

  const fixed =
    queues !== undefined
      ? queues.map(targetOf)
      : dirs !== undefined
        ? [targetOf({ dirs })]
        : undefined
  if (fixed === undefined && typeof queuesOf !== 'function') {
    throw new Error('the spv result injector needs dirs, queues or queuesOf()')
  }

  let known = fixed ?? []
  let refreshWarning

  /** 每轮重新问一次要监听哪些根；注册表坏掉时保留上一轮，只 warn 一次同一条原因。 */
  function refreshQueues() {
    if (fixed !== undefined) return fixed
    try {
      known = queuesOf().map(targetOf)
    } catch (error) {
      const message = `[spv] the result injector could not resolve deployment queues: ${error?.message ?? error}`
      if (message !== refreshWarning) {
        refreshWarning = message
        logger?.warn?.(message)
      }
    }
    return known
  }

  // 每个根各自的基线：`Map<root, { skip, reading }>`。分开记，一个根的新消息不会因为另一个根读过而被跳过。
  const baselines = new Map()
  // 单独一条 synthetic 先压一轮：真 report 可能就在下一轮落盘，先等它，别让“没回话”抢在真答复前面。
  // 下一轮还没有真 report 就照常注入，兜底只晚一个 tick，不会丢。
  // 基线里的 synthetic 也走这条延迟路径（挂载时被跳过就不是基线，而是等下一轮注入），见文件头第 1 条。
  // key 是 `根\0taskId`；消息被别人消费/队列根消失后不会有人回来删它，所以按 FIFO 设上限，见 `rememberDeferredKey`。
  const deferredReportKeys = new Set()

  function baselineNames(queue) {
    const key = queue.root || queue.dirs.outbox
    let slot = baselines.get(key)
    if (slot === undefined) {
      slot = { skip: undefined, reading: undefined }
      baselines.set(key, slot)
    }
    if (slot.skip !== undefined) return Promise.resolve(slot.skip)
    slot.reading ??= unread(queue.dirs)
      .then(messages => {
        slot.skip = new Set(messages.map(message => identityOf(queue, message)))
        return slot.skip
      })
      .finally(() => { slot.reading = undefined })
    return slot.reading
  }

  // 挂载即取基线。失败由第一个 tick 报告并重试，这里只避免留下一个未处理的 rejection。
  for (const queue of known) baselineNames(queue).catch(() => {})

  // 回信记录（`<数据根>/records/spv-replies.json`）：结束扫描靠它判断「这次 assignment 有没有拿到回信」，
  // 见 `src/spv/replies.js`。`dataRoot` 可以是字符串或一个惰性解析函数（数据根在部署上下文没准备好时解析
  // 会抛错，那不是注入器该失败的理由，注入照常进行）；不给 `dataRoot` 就不记账，旧测试因此不受影响。
  let resolvedRoot
  function recordRootOf() {
    if (resolvedRoot !== undefined) return resolvedRoot
    try {
      const value = typeof dataRoot === 'function' ? dataRoot() : dataRoot
      if (typeof value !== 'string' || value === '') return undefined
      resolvedRoot = value
      return resolvedRoot
    } catch {
      return undefined
    }
  }
  const recordRoot = recordRootOf()
  let seedStarted = false
  let seedPromise
  function seed() {
    if (seedStarted || recordRoot === undefined) return
    seedStarted = true
    // 只播种一次（记录里没有 `seededAt` 时）：历史 `outbox/read/` 里已经投递过的回信带着真实时间进来，
    // 升级后的第一轮结束扫描因此不会把「以前回过信」当成「从未回过」。播种失败只影响这一轮判定，下一轮重试。
    seedPromise = seedReplies(recordRoot, refreshQueues(), { log: message => logger?.warn?.(`[spv] ${message}`) })
    seedPromise = seedPromise.catch(error => {
      logger?.warn?.(`[spv] the reply record could not be seeded: ${error?.message ?? error}`)
    })
  }
  seed()

  let busy = false
  let stopped = false
  let timer
  let lastWarning
  // 没有会话句柄时只 warn 一次：这正是「结果永远送不到」的静默失败，但不能每 2 秒刷一行。
  let missingAgentWarning = false

  /** 本轮要用的设置快照：坏文件/坏注入器失败都退回内置默认，且只 warn 一次同一条原因。 */
  function currentSettings() {
    try {
      const snapshot =
        typeof settingsOf === 'function' ? settingsOf() : resolveSettings({ home, stateDir })
      if (snapshot?.warning !== undefined && snapshot.warning !== lastWarning) {
        lastWarning = snapshot.warning
        logger?.warn?.(`[spv] panel settings ignored: ${snapshot.warning}`)
      }
      return snapshot
    } catch (error) {
      const message = `[spv] panel settings could not be read: ${error?.message ?? error}`
      if (message !== lastWarning) {
        lastWarning = message
        logger?.warn?.(message)
      }
      return defaultSettings()
    }
  }

  /** 读一个根的 outbox；失败只影响这个根，别的部署的回信照常处理。 */
  async function readQueue(queue) {
    try {
      return await unread(queue.dirs)
    } catch (error) {
      logger?.warn?.(
        `[spv] the result injector could not read the outbox at ${queue.root}: ${error?.message ?? error}`,
      )
      return undefined
    }
  }

  async function tick() {
    // 上一轮还没读完就不叠一轮：两个 tick 同时 rename 同一个文件只会互相添乱。
    if (busy) return
    busy = true
    try {
      const queues = refreshQueues()
      // 同一 `taskId` 可能同时有一条 synthetic 占位和一条真 report（收尾的检查与写入之间 report
      // 落了盘）：这一轮只注入最旧的那条。消费掉后面那条，免得 SPV 同一件事收到两遍。
      const injectedReports = new Set()
      // 明确不注入的 kind（`acknowledgement`）先搬出待消费区：它们永远「未读」只会把状态工具的噪音越积
      // 越多。归档不看有没有 agent，会话还没挂上也要做；失败只影响这个根，结果消息留给下面的循环。
      await Promise.all(
        queues.map(async queue => {
          if (stopped) return
          try {
            const archived = await archiveNonDeliverable(queue.dirs, { logger })
            if (archived > 0) {
              logger?.warn?.(`[spv] archived ${archived} non-deliverable message(s) from ${queue.root}`)
            }
          } catch (error) {
            logger?.warn?.(
              `[spv] the result injector could not archive the outbox at ${queue.root}: ${error?.message ?? error}`,
            )
          }
        }),
      )
      // 先把每个根的基线填上：新出现的部署从它第一次被看到的那一刻开始算新消息，不重放积压结果。
      const skipByQueue = new Map()
      await Promise.all(
        queues.map(async queue => {
          try {
            skipByQueue.set(queue, await baselineNames(queue))
          } catch (error) {
            logger?.warn?.(
              `[spv] the result injector could not read the outbox at ${queue.root}: ${error?.message ?? error}`,
            )
          }
        }),
      )
      // 卸载发生在基线读取期间：不再开始任何消费。
      if (stopped) return
      // 先把每个根的待消费消息读出来。没有句柄时也要读：只有这样才知道「确实有待投递的消息」，
      // 空 outbox 不该触发那条「结果暂不投递」的 warn。读失败只影响那个根（readQueue 已记 warn）。
      const messagesByQueue = new Map()
      await Promise.all(
        queues.map(async queue => {
          if (!skipByQueue.has(queue)) return
          messagesByQueue.set(queue, await readQueue(queue))
        }),
      )
      if (stopped) return
      // 基线里的结果本会话永远不会回放：把它们移出 outbox，否则 `undelivered` 会永久把“投不出去的文件”
      // 当成“待投递”。synthetic 例外仍在基线里等延迟注入，不能归档。归档失败只 warn，下一轮重试。
      for (const queue of queues) {
        const skip = skipByQueue.get(queue)
        if (skip === undefined) continue
        const stranded = (messagesByQueue.get(queue) ?? []).filter(
          message =>
            message.synthetic !== true &&
            RESULT_KINDS.has(String(message.kind)) &&
            skip.has(identityOf(queue, message)),
        )
        if (stranded.length === 0) continue
        try {
          await archive(queue.dirs, stranded, {
            by: 'spv injector',
            reason: 'result belonged to the baseline when the injector took it; this session never replays it',
            logger,
          })
        } catch (error) {
          logger?.warn?.(
            `[spv] the result injector could not archive baseline results at ${queue.root}: ${error?.message ?? error}`,
          )
        }
      }
      // 每轮都读：模板/截断上限来自这一份快照，同一轮里所有消息用同一版本，改设置下一轮生效。
      const settings = currentSettings()
      const agent = getAgent()
      if (agent === undefined || agent === null) {
        // 没有句柄就不消费（消费等于把结果丢在没有读者的地方）。只在确实有待投递消息时 warn，
        // 并且只说一次；下一次工具调用一旦拿到 exec.agent，下一轮就会补投。
        const deliverable = queues.some(queue =>
          (messagesByQueue.get(queue) ?? []).some(message => isDeliverable(queue, message, skipByQueue.get(queue))),
        )
        if (deliverable && !missingAgentWarning) {
          missingAgentWarning = true
          logger?.warn?.('[spv] 本会话还没有会话句柄，结果暂不投递')
        }
        return
      }
      for (const queue of queues) {
        if (stopped) return
        const skip = skipByQueue.get(queue)
        // 这个根的基线没读到（权限错误等）：本轮跳过它，下一轮重试，别的根继续。
        if (skip === undefined) continue
        const messages = messagesByQueue.get(queue)
        if (messages === undefined) continue
        // 这一批里已经有真答复的 taskId：同一批的 synthetic 占位只消费、不注入。基线里的旧真 report
        // 不算：它永远不会被注入，不能让它把后来真正到达的 synthetic 永久压掉。
        const realReportKeys = new Set(
          messages
            .filter(
              message =>
                !skip.has(identityOf(queue, message)) &&
                String(message.kind) === 'report' &&
                message.synthetic !== true &&
                message.taskId !== undefined &&
                String(message.taskId).trim() !== '',
            )
            .map(message => `${queue.root}\u0000${String(message.taskId).trim()}`),
        )
        for (const message of messages) {
          if (stopped) return
          // A `synthetic: true` close is the only evidence that the round ended without an answer. Skipping it as
          // baseline would lose that evidence across a restart (the deferral tick is exactly the restart window);
          // the cost of not skipping is at most one duplicate placeholder after a restart.
          const inBaseline = skip.has(identityOf(queue, message))
          if (inBaseline && message.synthetic !== true) continue
          if (NON_DELIVERABLE_KINDS.has(String(message.kind))) continue
          if (!RESULT_KINDS.has(String(message.kind))) continue
          const reportKey =
            String(message.kind) === 'report' && message.taskId !== undefined && String(message.taskId).trim() !== ''
              ? `${queue.root}\u0000${String(message.taskId).trim()}`
              : undefined
          // 单独一条 synthetic：先压一轮等真 report；下一轮它还在就注入，兜底只晚一个 tick。
          // 必须赶在消费之前：消费掉再压，下一轮文件已经不在了，这条就真的丢了。
          if (reportKey !== undefined && message.synthetic === true) {
            if (realReportKeys.has(reportKey)) {
              deferredReportKeys.delete(reportKey)
            } else if (!deferredReportKeys.has(reportKey)) {
              rememberDeferredKey(deferredReportKeys, reportKey)
              continue
            } else {
              deferredReportKeys.delete(reportKey)
            }
          }
          // 同一个 id 可能被重发：outbox/ 里又出现同名文件时，`outbox/read/` 里已经有上次投递的副本。
          // 在消费之前探一下（`access` 只读，不是消费），消费后据它决定要不要再注入。
          const target = join(queue.dirs.read, basename(String(message.file ?? '')))
          const deliveredBefore = await fileExists(target)
          let consumed
          try {
            // 先消费再注入，让消费标记与注入共用同一次原子 rename；注入失败时再把文件搬回 outbox。
            consumed = await consume(queue.dirs, message)
          } catch (error) {
            // 一个坏文件不能饿死后面的结果：记一条 warn，继续处理下一条。
            logger?.warn?.(`[spv] could not consume ${nameOf(message)}: ${error?.message ?? error}`)
            continue
          }
          // 另一个读者先搬走了它：这不是本次消费，绝不能再注入第二次。
          if (consumed === undefined) continue
          // 同名副本已经投递过（同一个 id 的重发）：消费掉，但不再注入。
          if (deliveredBefore) continue
          // 同一 taskId 的双份 report（synthetic 占位 + 真 report 同时待消费）：占位只是“没回话”的
          // 记录。只要真 report 也在这批待消费消息里，就消费掉占位但不注入，让 SPV 只看到真答复；
          // 随后同 key 的真 report 仍按最旧一条注入。
          if (reportKey !== undefined) {
            if (message.synthetic === true && realReportKeys.has(reportKey)) continue
            if (injectedReports.has(reportKey)) continue
            injectedReports.add(reportKey)
          }
          try {
            inject(agent, formatResult(message, { read: target, settings }), message)
            // 只有真的交给了会话才算「回信到过」；注入抛错不记，否则一次结束会被误判成已通知。
          } catch (error) {
            // 死句柄/会话刚关闭时注入会抛错；文件已进 read/，不搬回就等于静默吞掉这条结果。
            const requeued = await requeueConsumed(message, target)
            logger?.warn?.(
              `[spv] the result injector could not hand over ${nameOf(message)}: ${error?.message ?? error}` +
                (requeued ? '; requeued for the next tick' : '; kept the consumed copy'),
            )
            continue
          }
          const recordRootNow = recordRootOf()
          if (recordRootNow !== undefined) {
            // 记录本身不阻塞后续消息：写不进去只意味着下一轮可能多发一条结束通知，注入已经发生了。
            await recordReply(recordRootNow, message, { log: message => logger?.warn?.(`[spv] ${message}`) })
          }
        }
      }
    } catch (error) {
      logger?.warn?.(`[spv] the result injector could not read the outbox: ${error?.message ?? error}`)
    } finally {
      busy = false
    }
  }

  // 自排定时器：每一轮结束后重新取间隔，所以面板改 injection.intervalMs 无需重启。
  //
  // 显式传入非默认的 `intervalMs` 是旧调用点的测试缝（老测试用它把间隔压到 20ms），优先级最高；生产调用
  // 不传，间隔就完全由设置快照决定。
  const explicit = Number(intervalMs)
  const legacyInterval =
    Number.isFinite(explicit) && explicit >= 1 && explicit !== INJECT_INTERVAL_MS ? explicit : undefined
  const schedule = () => {
    if (stopped) return
    const delay = legacyInterval ?? intervalOf(currentSettings())
    timer = timers.setTimeout(() => {
      void tick().finally(schedule)
    }, delay)
    timer?.unref?.()
  }
  schedule()

  return () => {
    stopped = true
    if (timer !== undefined) timers.clearTimeout(timer)
  }
}
