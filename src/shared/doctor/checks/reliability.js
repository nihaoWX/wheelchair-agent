/**
 * Checks for `INSTRUCTIONS/reliability.md`: the mailbox contract, the anomaly reminder, the failure path and
 * the instance/project binding.
 *
 * These are static checks on purpose. The mailbox itself is served by the Rust core, and a doctor run must not
 * need the core built or the deployment running — it verifies that the mechanism is still wired, not that a
 * live mailbox answers.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

function read(ctx, relative) {
  const value = ctx.read(relative)
  return typeof value === 'string' ? value : ''
}

function fail(finding) {
  return { status: 'fail', finding }
}

function pass(finding) {
  return { status: 'pass', finding }
}

function warn(finding) {
  return { status: 'warn', finding }
}

export const CHECKS = [
  {
    id: 'dsh-superagent.untouched',
    source: {
      file: 'INSTRUCTIONS/reliability.md',
      quote: 'dsh-superagent能不改就不改，尽量顺着源码，可以最大程度保证superagent不被我们自己改坏，保证可靠性。',
    },
    describe: 'the checkout carries dsh-superagent under dsh-superagent/ (patches go upstream as recorded commits, not local edits)',
    run(ctx) {
      const root = ctx.root ?? ''
      if (!ctx.exists(join(root, 'dsh-superagent'))) {
        return fail('the vendored dsh-superagent is missing from this checkout (dsh-superagent/)')
      }
      return pass('dsh-superagent is vendored under dsh-superagent/; install.sh builds it there')
    },
  },
  {
    id: 'profiles.dsh-superagent',
    source: {
      file: 'INSTRUCTIONS/reliability.md',
      quote: 'dsh-superagent能不改就不改，尽量顺着源码，可以最大程度保证superagent不被我们自己改坏，保证可靠性。',
    },
    describe: 'the wca and wca-spv-web profiles link dsh-superagent at this checkout’s vendored dsh-superagent/',
    run(ctx) {
      const root = ctx.root ?? ''
      const vendored = join(root, 'dsh-superagent')
      if (!ctx.exists(join(vendored, 'package.json'))) {
        return fail(`the vendored dsh-superagent is missing at ${vendored}; fix: restore it from git (git checkout -- dsh-superagent)`)
      }
      const profilesRoot = ctx.profileDir ?? join(ctx.dshHome, 'profiles')
      const offenders = []
      for (const id of ['wca', 'wca-spv-web']) {
        const file = join(profilesRoot, id, 'package.json')
        // A missing profile is the other profile checks' finding, not this one's: this check is about where
        // an installed profile points.
        if (!ctx.exists(file)) continue
        let manifest
        try {
          manifest = JSON.parse(readFileSync(file, 'utf8'))
        } catch {
          offenders.push(`${id}/package.json is unreadable`)
          continue
        }
        const spec = manifest?.dependencies?.['dsh-superagent']
        if (typeof spec !== 'string' || !spec.startsWith('link:')) {
          offenders.push(`${id} does not link dsh-superagent`)
          continue
        }
        const target = resolve(spec.slice('link:'.length))
        if (target !== resolve(vendored)) offenders.push(`${id} links ${target} instead of the vendored ${vendored}`)
        else if (!existsSync(target)) offenders.push(`${id} links ${target}, which does not exist`)
      }
      if (offenders.length > 0) {
        return fail(
          `${offenders.join('; ')}; fix: run "bash install.sh" from this checkout (it repoints the profiles at the vendored dsh-superagent)`,
        )
      }
      return pass('wca and wca-spv-web link dsh-superagent at the vendored dsh-superagent/')
    },
  },
  {
    id: 'box.state-model',
    source: {
      file: 'INSTRUCTIONS/wca-box.md',
      quote: '`wca-box`内不同分区的信息状态不同：解决/未解决/已读/auto，解决/未解决，待审/已处理。信息的状态就是任意其一，没有哪个状态属于哪个状态的子项。',
    },
    describe: 'anomaly has open/read/resolved/auto, todo keeps open/resolved, and only open reminds',
    run(ctx) {
      const box = read(ctx, 'src/shared/box.js')
      const tools = read(ctx, 'src/shared/box-tools.js')
      const rust = read(ctx, 'crates/wca-core/src/mailbox.rs')
      const statuses = box.match(/const STATUSES = new Set\(\[([^\]]*)\]\)/)
      if (!statuses) return fail('src/shared/box.js no longer declares the status filter set')
      const values = [...statuses[1].matchAll(/'([^']+)'/g)].map(match => match[1])
      for (const required of ['open', 'read', 'resolved', 'auto']) {
        if (!values.includes(required)) return fail(`the mailbox no longer accepts the ${required} state`)
      }
      const manual = tools.match(/const RESOLVE_ENUM = \[([^\]]*)\]/)
      if (!manual) return fail('src/shared/box-tools.js no longer separates the manual states from auto')
      const writable = [...manual[1].matchAll(/'([^']+)'/g)].map(match => match[1])
      if (writable.includes('auto')) return fail('wca_box_resolve can write auto, which is system-only')
      for (const required of ['open', 'read', 'resolved']) {
        if (!writable.includes(required)) return fail(`wca_box_resolve lost the ${required} state`)
      }
      if (!rust.includes('ANOMALY_STATUSES') || !rust.includes('TWO_STATUSES')) {
        return fail('the Rust mailbox no longer declares per-section state sets')
      }
      if (!rust.includes('AUTO_EXPIRE_MS')) return fail('the seven-day auto-expiry sweep is gone from the Rust mailbox')
      return pass('anomaly has four states, todo two, auto is system-only, and the expiry sweep is wired')
    },
  },
  {
    id: 'box.anomaly-kind',
    source: {
      file: 'INSTRUCTIONS/wca-box.md',
      quote: '`anomaly`专门储存wheelchair-agent运行过程中各种异常。',
    },
    describe: 'anomaly is a mailbox kind and the reminder counts unresolved anomalies',
    run(ctx) {
      const box = read(ctx, 'src/shared/box.js')
      if (!box.includes("KIND_ANOMALY = 'anomaly'")) return fail("KIND_ANOMALY = 'anomaly' is gone from src/shared/box.js")
      if (!box.includes('unresolvedAnomalies')) return fail('the reminder no longer reports unresolvedAnomalies')
      return pass('anomaly is a first-class kind and the reminder counts the unresolved ones')
    },
  },
  {
    id: 'box.reminder-on-next-call',
    source: {
      file: 'INSTRUCTIONS/wca-box.md',
      quote: 'anomaly只要有新的`未解决`状态信息，下一次spv或者subspv调用`wca-box`的时候就会返回提醒。',
    },
    describe: 'wca_box_list asks for the reminder on every call, and the reminder only repeats new anomalies once',
    run(ctx) {
      const box = read(ctx, 'src/shared/box.js')
      const tools = read(ctx, 'src/shared/box-tools.js')
      if (!box.includes("op: 'remind'")) return fail('the mailbox reminder operation is gone')
      if (!/if \(!report \|\| !report\.new\) return ''/.test(box)) {
        return fail('reminderText no longer gates on report.new, so it either never reminds or always repeats')
      }
      if (!/wca_box_anomalies unresolved=/.test(box)) return fail('the reminder header is gone from box.js')
      const tool = tools.slice(tools.indexOf("name: 'wca_box_list'"))
      if (!tool.includes('remind(')) return fail('wca_box_list no longer calls remind before answering, so a call cannot surface anomalies')
      return pass('every wca_box_list call fetches the reminder first; only anomalies new since the cursor are repeated')
    },
  },
  {
    id: 'box.crud',
    source: {
      file: 'INSTRUCTIONS/wca-box.md',
      quote: 'spv或者subspv可以通过`wca-box`系列工具查看/搜索/编辑信息，给消息标记状态。',
    },
    describe: 'the mailbox tools can view, search, edit (resolve/reopen) entries',
    run(ctx) {
      const box = read(ctx, 'src/shared/box.js')
      const missing = ['listEntries', 'searchEntries', 'getEntry', 'resolveEntry', 'reopenEntry']
        .filter(name => !new RegExp(`export (async )?function ${name}\\(`).test(box))
      if (missing.length) return fail(`the mailbox lost: ${missing.join(', ')}`)
      return pass('list/search/read/resolve/reopen are all exported by the mailbox module')
    },
  },
  {
    id: 'failure.anomaly-first',
    source: {
      file: 'INSTRUCTIONS/reliability.md',
      quote: 'worker失败后这个信息先入`wca-box`的`anomaly`，然后马上注入给spv或者subspv，谁派的就注入给谁。',
    },
    describe: 'a failed worker is recorded as an anomaly before it is injected to the dispatcher',
    run(ctx) {
      const failures = read(ctx, 'src/spv/inbox/failures.js')
      if (!failures.includes('KIND_ANOMALY')) return fail('the failure path no longer writes an anomaly entry')
      if (/addEntry\([\s\S]{0,200}kind: KIND_ANOMALY/.test(failures) === false) {
        return fail('the failure path imports KIND_ANOMALY but never calls addEntry with it')
      }
      if (!/先记游标再投递/.test(failures)) {
        return warn('the anomaly is written, but the "record first, then inject" ordering note is gone; verify by hand')
      }
      return pass('the failure scan writes the anomaly to wca-box before handing the notice to the dispatcher')
    },
  },
  {
    id: 'subspv.question-timeout',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: 'subspv通过`message_spv`发送给spv的消息分级（2级）：`question`是要spv或者用户拍板，有timeout（1h），timeout结束subspv自行决策；',
    },
    describe: 'a subspv question carries a one-hour deadline, and an expired question is nudged once to decide itself',
    run(ctx) {
      const messages = read(ctx, 'src/shared/subspv/messages.js')
      const consumer = read(ctx, 'src/spv/subspv-consumer.js')
      const tools = read(ctx, 'src/spv/subspv-tools.js')
      if (!/QUESTION_TIMEOUT_MS = 60 \* 60 \* 1000/.test(messages)) {
        return fail('the one-hour default question timeout (QUESTION_TIMEOUT_MS) is gone from src/shared/subspv/messages.js')
      }
      if (!messages.includes('deadlineAt')) return fail('questions no longer record a deadlineAt')
      if (!consumer.includes('nudgeOverdueQuestions')) {
        return fail('the subspv consumer no longer nudges overdue questions')
      }
      if (!/decide yourself/i.test(tools)) {
        return fail('the subspv tool reply no longer tells the subspv to decide itself after a timeout')
      }
      return pass('a question expires after one hour and the host nudges the subspv once to decide on its own')
    },
  },
  {
    id: 'subspv.report-once',
    source: {
      file: 'INSTRUCTIONS/4_agent.md',
      quote: '`report`就是工作结束后汇报进度，一次`dispatch_subspv`只能对应一次`report`。',
    },
    describe: 'a dispatch accepts exactly one report, including after the first report has been consumed',
    run(ctx) {
      const messages = read(ctx, 'src/shared/subspv/messages.js')
      if (!messages.includes('has already reported; a dispatch has exactly one report')) {
        return fail('the duplicate-report refusal is gone from src/shared/subspv/messages.js')
      }
      if (!/async function hasRealReport\(/.test(messages)) return fail('the consumed-report scan (hasRealReport) is gone')
      if (!messages.includes('markSubspvTaskDone')) return fail('a report no longer closes its dispatch task')
      return pass('one report per dispatch; a second report is refused even after the first was consumed')
    },
  },
  {
    id: 'spv-cron-prompt',
    source: {
      file: 'INSTRUCTIONS/reliability.md',
      quote: '`/spv-corn`的提示词里提示spv使用`wca-box`检查当前`anomaly`，可以在一定程度防worker中断问题，',
    },
    describe: 'the /spv-cron prompt asks spv to check wca_box_list anomalies and queue_wca_status',
    run(ctx) {
      const cron = read(ctx, 'src/spv/cron.js')
      if (cron === '') return fail('src/spv/cron.js is missing, so the /spv-cron prompt cannot be checked')
      const missing = []
      if (!cron.includes('wca_box_list')) missing.push('wca_box_list')
      if (!cron.includes('queue_wca_status')) missing.push('queue_wca_status')
      if (missing.length) {
        return warn(
          `the /spv-cron brief text never mentions ${missing.join(' or ')}; ` +
          'the protection described for /spv-corn is not in the prompt yet',
        )
      }
      return pass('the /spv-cron brief tells spv to check wca_box_list anomalies and queue_wca_status')
    },
  },
  {
    id: 'subspv.instance-binding',
    source: {
      file: 'INSTRUCTIONS/reliability.md',
      quote: '实例-subspv项目绑定，意思就是这个路径的subspv项目不能在别的实例下跑，比如`tools/pitfalls-manager`这个subspv项目现在绑定了`pitfalls-manager`，那么如果想要在别的实例下跑修改`pitfalls-manager`的worker是不行的。',
    },
    describe: 'a subspace project bound to one spv root is refused under another instance',
    run(ctx) {
      const deployment = read(ctx, 'src/spv/deployment.js')
      if (!deployment.includes('resolveSpvRootForWorker')) {
        return fail('resolveSpvRootForWorker is gone, so the instance/project binding is not enforced')
      }
      if (!/after unbinding|unbinding/.test(deployment)) {
        return warn('the binding resolves, but the refusal message no longer tells the operator how to unbind')
      }
      return pass('deployment add/start refuses a project already bound to a different spv root')
    },
  },
  {
    id: 'liveness.interrupted-worker',
    source: {
      file: 'INSTRUCTIONS/reliability.md',
      quote: 'worker中断：worker因上游commandcode provider中断但是spv不知道，也就是工单停了却没任何信息。',
    },
    describe: 'an interrupted or stale worker is detected and reported',
    run(ctx) {
      const watcher = read(ctx, 'src/spv/inbox/watcher.js')
      if (!watcher.includes('livenessRound(')) {
        return fail('src/spv/inbox/watcher.js no longer runs the liveness round, so an interrupted provider stops silently')
      }
      const required = [
        ['src/spv/liveness/patrol.js', 'scanLiveness'],
        ['src/spv/liveness/preflight.js', 'runPreflight'],
        ['src/spv/liveness/retry.js', 'tickRetries'],
        ['src/spv/liveness/service-watch.js', 'startServiceWatch'],
        ['src/spv/llm-retry-always.js', 'apply'],
      ]
      const missing = []
      for (const [file, name] of required) {
        const text = read(ctx, file)
        if (text === '') missing.push(`${file} is missing`)
        else if (!new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${name}\\b`).test(text)) {
          missing.push(`${file} does not export ${name}`)
        }
      }
      if (missing.length) return fail(`the interrupted-worker mechanism is incomplete: ${missing.join('; ')}`)
      return pass('the four-plane patrol, preflight, retry ladder and in-process retry plugin are wired into the inbox round')
    },
  },
]
