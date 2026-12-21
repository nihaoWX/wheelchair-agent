#!/usr/bin/env node
/**
 * tests/test-subspv-host.mjs — batch 3a: the SUBSPV host (one session per project, woken by hand).
 *
 * Three things are covered here, each without booting dsh:
 *
 *   1. the `wca-subspv` profile template: it renders, it bundles what the session controller needs, its
 *      patch carries the `subspv-watch` row and none of the deployment-only plugins;
 *   2. `src/spv/subspv-watch.js`: find-or-create adopts ONLY the recorded session id (when it still names
 *      a session of this checkout), otherwise creates exactly one (once, even under concurrent prompts);
 *      a session held by another process's write handle is replaced by a fresh one; one prompt becomes
 *      one `sessionController.prompt` call in queue mode;
 *   3. `src/spv/subspv-host.js` and `src/cli/subspv.js`: the per-project paths, the stable port, the
 *      three status states, the service argv and the argument parser.
 *
 * 用法：node tests/test-subspv-host.mjs（任一断言失败则 exit 1）
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as render from '../src/spv/profiles/render.js'
import * as writch from '../src/spv/subspv-watch.js'
import * as host from '../src/spv/subspv-host.js'
import { pollOnce, queueRootOf as consumerQueueRoot } from '../src/spv/subspv-consumer.js'
import { subspvRootOf } from '../src/shared/subspv/state.js'
import { claimSubspvTask, dispatchSubspvTask, readPendingTasks } from '../src/shared/subspv/tasks.js'
import { subspvMessageSpv } from '../src/shared/subspv/messages.js'
import { dirsOf } from '../src/shared/queue.js'
import { HEARTBEAT_STALE_MS, readHeartbeat, writeHeartbeat } from '../src/shared/subspv/heartbeat.js'
import { releaseStoppedProjectTasks } from '../src/shared/subspv/release.js'
import { overlayPort, parseSubspvArgv, processStartTime, recordSubspvHost, subspvLifecycle } from '../src/cli/subspv.js'
import { spawnTracked } from './lib/hygiene.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(ROOT, 'bin', 'wheelchair-agent.mjs')
const TEMPLATE_DIR = join(ROOT, 'preset', 'profiles')
const SANDBOXES = []
/** `pollOnce` logs through a console-shaped object; the tests keep the output free of expected warnings. */
const quietLogger = { warn() {}, error() {}, info() {}, log() {}, debug() {} }

let PASS = 0
let FAIL = 0

function check(name, condition, detail = '') {
  if (condition) {
    PASS += 1
    process.stdout.write(`ok ${name}\n`)
  } else {
    FAIL += 1
    process.stdout.write(`not ok ${name}${detail === '' ? '' : `: ${detail}`}\n`)
  }
}

async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), 'wheelchair-agent-subspv-host-'))
  SANDBOXES.push(base)
  const box = {
    base,
    home: join(base, 'home'),
    dsh: join(base, 'dsh'),
    data: join(base, 'data'),
    project: join(base, 'tools', 'alpha'),
  }
  const prompts = join(box.dsh, '.agent-presets', 'spv', 'sys-prompts')
  for (const dir of [box.home, box.dsh, box.data, box.project, prompts]) await mkdir(dir, { recursive: true })
  // Each case gets its own dispatch ledger; several cases deliberately reuse task-0001.
  process.env.WCA_DISPATCH_DB = join(box.data, 'dispatch.db')
  for (const name of ['spv', 'proj-dev-subspv', 'research-task-subspv']) {
    await writeFile(join(prompts, `${name}-sys-prompts.md`), `# ${name}\n\nfixture prompt\n`)
  }
  return box
}

function envFor(box) {
  const env = { ...process.env }
  for (const key of ['WHEELCHAIR_SUBSPV_PROJECT', 'WHEELCHAIR_SUBSPV_STATE_DIR', 'WHEELCHAIR_SUBSPV_PORT']) delete env[key]
  return { ...env, HOME: box.home, DSH_HOME: box.dsh, WHEELCHAIR_AGENT_HOME: box.data }
}

/** The registry a subspv host checks before it starts: one deployment, this project. */
async function registryOf(box, project = 'tools/alpha') {
  const file = join(box.data, 'deployments.json')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(
    file,
    `${JSON.stringify(
      {
        version: 1,
        deployments: [
          {
            project,
            profile: 'wca',
            stateDir: join(box.data, 'state', 'superagent'),
            queueDir: join(box.data, 'state', 'superagent', 'spv'),
            port: 3082,
            installedSha: null,
            repository: 'nihaoWX/alpha',
          },
        ],
      },
      null,
      2,
    )}\n`,
  )
  return file
}

/* ---------------------------------------------------------------- profile template */

async function testProfileTemplate() {
  const templates = render.readProfileTemplates({ templateDir: TEMPLATE_DIR })
  const template = templates.profiles[render.WCA_SUBSPV_PROFILE_ID]
  check('the wca-subspv template is read', template !== undefined && template.id === 'wca-subspv')
  check(
    'the wca-subspv profile is the fourth PROFILE_IDS entry',
    render.PROFILE_IDS.includes('wca-subspv') && render.SUBSPV_PROFILE_IDS.join() === 'wca-subspv',
    JSON.stringify(render.PROFILE_IDS),
  )
  check(
    'the subspv profile bundles web-app and no deployment plugin',
    template.bundles.includes('@deepseek-ai/dsh-web-app') &&
      !template.bundles.includes('dsh-superagent') &&
      !template.bundles.includes('wheelchair-agent-webui'),
    JSON.stringify(template.bundles),
  )
  const dependencies = render.templateDependencies(template, { env: envFor({ home: '/tmp/h' }) })
  check(
    'the subspv profile links wheelchair-agent through the placeholder',
    /^link:/.test(dependencies['wheelchair-agent'] ?? ''),
    JSON.stringify(dependencies),
  )

  const patch = render.renderPatch(template.patch, { stateDir: '/tmp/state/superagent', port: 3082 })
  check('the subspv patch renders the port', /port:\s*3082/.test(patch), patch.slice(0, 200))
  check('the subspv patch leaves no @PLACEHOLDER@ behind', !/@[A-Z_]+@/.test(patch), patch.match(/@[A-Z_]+@/g)?.join(' '))
  check('the subspv patch mounts the subspv-watch row', /-\s*id:\s*subspv-watch/.test(patch), patch.slice(-400))
  check(
    'the subspv patch names the plugin the package exports',
    /name:\s*["']?wheelchair-agent\/subspv-watch["']?/.test(patch),
    patch.slice(-400),
  )
  check(
    'the subspv patch reads the project from the host environment',
    /project:\s*!!js process\.env\.WHEELCHAIR_SUBSPV_PROJECT/.test(patch),
    patch.slice(-400),
  )
  check(
    'the subspv patch reads the state dir from the host environment',
    /stateDir:\s*!!js process\.env\.WHEELCHAIR_SUBSPV_STATE_DIR/.test(patch),
    patch.slice(-400),
  )
  check('the subspv patch has the webserver row', /-\s*id:\s*webserver/.test(patch), patch.slice(0, 400))
  check('the subspv patch has the commandcode row', /-\s*id:\s*llm-commandcode/.test(patch), patch.slice(0, 400))
  check(
    'the subspv patch carries no deployment-only plugin row',
    !/-\s*id:\s*dsh-superagent\s*$/m.test(patch) && !/-\s*id:\s*wheelchair-spv\b/.test(patch),
    patch,
  )
  check('the subspv patch grants full permission', /defaultPreset:\s*danger-full-access/.test(patch), patch.slice(0, 800))
  check('the subspv patch has no machine-specific path', !patch.includes('/home/'), patch)
}

/* ---------------------------------------------------------------- subspv-watch */

/** A fake `sessionController` that records what the plugin asked of it. */
function fakeController({ items = [], created = 'session-new', failCreate = false } = {}) {
  const calls = { list: 0, create: 0, prompt: [], follow: 0 }
  let next = 0
  const controller = {
    async list() {
      calls.list += 1
      return { items }
    },
    async create(request) {
      calls.create += 1
      if (failCreate) throw new Error('create refused')
      calls.createRequest = request
      next += 1
      return { sessionId: next === 1 ? created : `${created}-${next}` }
    },
    async prompt(request) {
      calls.prompt.push(request)
      return { accepted: true }
    },
    async *follow(request) {
      calls.follow += 1
      calls.followRequest = request
      yield { type: 'snapshot', header: {}, cursor: 0, records: [], hasMore: false, projections: {} }
      yield { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } } }
    },
  }
  return { controller, calls }
}

/** The minimum `ctx` the plugin touches; `provide` records the entry 3b will call. */
function fakeCtx(controller) {
  const provided = {}
  const effects = []
  const warnings = []
  return {
    ctx: {
      sessionController: controller,
      effect(fn, name) {
        effects.push(name)
        fn()
      },
      provide(name, value) {
        provided[name] = value
      },
      logger: { warn: text => warnings.push(String(text)) },
    },
    provided,
    effects,
    warnings,
  }
}

async function testResolveSession() {
  const items = [
    { sessionId: 'a', cwd: 'tools/alpha', updatedAt: 10 },
    { sessionId: 'b', cwd: 'tools/alpha', updatedAt: 30 },
    { sessionId: 'c', cwd: 'tools/beta', updatedAt: 99 },
    { sessionId: 'd', cwd: 'tools/alpha', updatedAt: 50, origin: 'subagent' },
  ]
  check('a recorded id that still exists wins', writch.resolveSession(items, { project: 'tools/alpha', recordedId: 'a' }) === 'a')
  check(
    'a recorded id from another checkout (copied ledger) is not adopted',
    writch.recordedSession(items, 'c', 'tools/alpha') === null,
  )
  check(
    'a recorded id that is gone is NOT replaced by some other session of this workspace',
    writch.resolveSession(items, { project: 'tools/alpha', recordedId: 'stale' }) === null,
    String(writch.resolveSession(items, { project: 'tools/alpha', recordedId: 'stale' })),
  )
  check(
    'an unrecorded workspace session is never guessed by cwd (the deployment runs here too)',
    writch.resolveSession(items, { project: 'tools/alpha', recordedId: null }) === null,
  )
  check('another workspace is never adopted', writch.resolveSession(items, { project: 'tools/gamma', recordedId: null }) === null)
  check('no sessions at all resolves to null', writch.resolveSession([], { project: 'tools/alpha', recordedId: null }) === null)
  check(
    'a listed session without a matching cwd is not adopted',
    writch.resolveSession([{ sessionId: 'x' }], { project: 'tools/alpha', recordedId: 'x' }) === null,
  )
  check(
    'the cwd guess helper is gone',
    typeof writch.newestSessionOf === 'undefined',
    String(typeof writch.newestSessionOf),
  )
  check('a writer-held message is recognised', writch.isWriterHeld(new Error('session "s" is already owned by an active write handle')))
  check(
    'the SessionAlreadyOwnedError name is recognised',
    writch.isWriterHeld(Object.assign(new Error('nope'), { name: 'SessionAlreadyOwnedError' })),
  )
  check(
    'the session/writer-held RemoteError code is recognised',
    writch.isWriterHeld(Object.assign(new Error('nope'), { code: 'session/writer-held' })),
  )
  check('an ordinary error is not writer-held', writch.isWriterHeld(new Error('create refused')) === false)
  check('null is not writer-held', writch.isWriterHeld(null) === false)
}

async function testPromptRequest() {
  const request = writch.promptRequest({ sessionId: 's1', text: 'hello', requestId: 'r1' })
  check('one prompt is one queue-mode request', request.mode === 'queue' && request.sessionId === 's1' && request.requestId === 'r1')
  check(
    'the content is one text part',
    request.content.length === 1 && request.content[0].type === 'text' && request.content[0].text === 'hello',
    JSON.stringify(request.content),
  )
  check('a generated request id is unique', writch.promptRequest({ sessionId: 's', text: 'x' }).requestId !== writch.promptRequest({ sessionId: 's', text: 'x' }).requestId)
}

async function testAssistantTexts() {
  const frames = [
    { type: 'snapshot', records: [] },
    { type: 'assistant-stream', frame: { chunk: 'o' } },
    { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ' ok ' }] } } } },
    { type: 'event', event: { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'no' }] } } } },
    { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'second' }] } } } },
    null,
  ]
  check('only assistant message text is collected', JSON.stringify(writch.assistantTexts(frames)) === JSON.stringify(['ok', 'second']))
  check('nothing collected reads as an empty list', JSON.stringify(writch.assistantTexts(undefined)) === '[]')
}

/**
 * Read a ledger the host should have written. A missing file is a test failure, not a crashed run:
 * returning `{}` lets the next check say which ledger expectation broke.
 */
async function readLedger(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return {}
  }
}

async function testWatchCreatesOnce() {
  const box = await sandbox()
  try {
    // The host passes the deployment's SPV stateDir; the ledger lives under `<stateDir>/subspv`.
    const stateDir = join(box.dsh, 'state', 'superagent')
    const ledgerFile = join(stateDir, 'subspv', 'state.json')
    const { controller, calls } = fakeController({ items: [], created: 'session-1' })
    const { ctx, provided, effects } = fakeCtx(controller)
    // `apply` also kicks off resolution through `ctx.effect`; the fake runs it synchronously, so the
    // promise settles on the next microtask.
    writch.apply(ctx, { project: box.project, stateDir })
    const id = await provided.subspvWatch.prompt('first')
    check('a fresh host creates one session', calls.create === 1, JSON.stringify(calls))
    check('the created session is bound in the working dir', calls.createRequest?.cwd === box.project, JSON.stringify(calls.createRequest))
    check('the prompt goes to the created session', calls.prompt.length === 1 && calls.prompt[0].sessionId === id, JSON.stringify(calls.prompt))
    check('the session id is exposed to the host', provided.subspvWatch.sessionId() === id)
    await provided.subspvWatch.prompt('second')
    check('a second prompt reuses the session', calls.create === 1 && calls.prompt.length === 2, JSON.stringify(calls))
    const ledger = await readLedger(ledgerFile)
    check('the ledger records the session id', ledger.session?.id === id, JSON.stringify(ledger))
    // The session warm-up is a plain promise, not an effect: `ctx.effect` on a fiber that is still
    // loading fails with "cannot create effect on inactive context". `apply` therefore registers no
    // effect at all, and every later action reuses the resolved session.
    check('mounting registers no effect', effects.length === 0, JSON.stringify(effects))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testWatchAdoptsRecorded() {
  const box = await sandbox()
  try {
    const stateDir = join(box.dsh, 'state', 'superagent')
    const ledgerFile = join(stateDir, 'subspv', 'state.json')
    await mkdir(dirname(ledgerFile), { recursive: true })
    await writeFile(ledgerFile, `${JSON.stringify({ spvProject: 'tools/alpha', running: ['old'], session: { id: 'adopted' } }, null, 2)}\n`)
    const { controller, calls } = fakeController({
      items: [{ sessionId: 'adopted', cwd: box.project, updatedAt: 5 }],
    })
    const { ctx, provided } = fakeCtx(controller)
    writch.apply(ctx, { project: box.project, stateDir })
    const id = await provided.subspvWatch.prompt('ping')
    check('the recorded session is adopted, not recreated', calls.create === 0 && id === 'adopted', JSON.stringify(calls))
    check('the adopted session keeps its prompt', calls.prompt[0]?.sessionId === 'adopted')
    const ledger = await readLedger(ledgerFile)
    check('the rest of the ledger survives adoption', ledger.running?.join() === 'old' && ledger.session?.id === 'adopted', JSON.stringify(ledger))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * A recorded id that no longer names this checkout's session is replaced by a NEW session — never by
 * another session from the same cwd. The real-machine bug was exactly this adoption: the deployment's
 * own session shares the checkout and holds a write lease, so claiming it killed the first dispatch.
 */
async function testWatchAdoptsNewest() {
  const box = await sandbox()
  try {
    const stateDir = join(box.dsh, 'state', 'superagent')
    const ledgerFile = join(stateDir, 'subspv', 'state.json')
    await mkdir(dirname(ledgerFile), { recursive: true })
    await writeFile(ledgerFile, `${JSON.stringify({ spvProject: 'tools/alpha', running: ['old'], session: { id: 'deleted' } }, null, 2)}\n`)
    const { controller, calls } = fakeController({
      created: 'session-fresh',
      items: [
        { sessionId: 'deleted', cwd: '/nowhere/other', updatedAt: 1 },
        { sessionId: 'newest', cwd: box.project, updatedAt: 40 },
      ],
    })
    const { ctx, provided } = fakeCtx(controller)
    writch.apply(ctx, { project: box.project, stateDir })
    const id = await provided.subspvWatch.prompt('hello')
    check('a recorded id of another workspace creates a fresh session instead of guessing by cwd', id === 'session-fresh' && calls.create === 1, `${id} ${JSON.stringify(calls)}`)
    check('the newest same-cwd session is never adopted', calls.prompt[0]?.sessionId === 'session-fresh' && calls.prompt.every(call => call.sessionId !== 'newest'), JSON.stringify(calls.prompt))
    const ledger = await readLedger(ledgerFile)
    check('the fresh session id is persisted and the rest of the ledger survives', ledger.session?.id === 'session-fresh' && ledger.running?.join() === 'old', JSON.stringify(ledger))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/** A controller whose recorded session is held by another process: the bind retries on a fresh one. */
async function testWatchRetriesWriterHeldOnBind() {
  const box = await sandbox()
  try {
    const stateDir = join(box.dsh, 'state', 'superagent')
    const ledgerFile = join(stateDir, 'subspv', 'state.json')
    await mkdir(dirname(ledgerFile), { recursive: true })
    await writeFile(ledgerFile, `${JSON.stringify({ session: { id: 'held' } })}\n`)
    const { controller, calls } = fakeController({ items: [], created: 'session-retry' })
    // Adopting 'held' is fine on the list; the write lease only surfaces when the session is used.
    controller.list = async () => {
      calls.list += 1
      return { items: [{ sessionId: 'held', cwd: box.project, updatedAt: 3 }] }
    }
    const originalPrompt = controller.prompt
    controller.prompt = async request => {
      if (request.sessionId === 'held') {
        calls.prompt.push(request)
        const error = Object.assign(new Error(`session "held" is already owned by an active write handle`), { name: 'SessionAlreadyOwnedError' })
        throw error
      }
      return originalPrompt(request)
    }
    const { ctx, provided } = fakeCtx(controller)
    writch.apply(ctx, { project: box.project, stateDir })
    const id = await provided.subspvWatch.prompt('wake up')
    check('a writer-held session is not fatal: a fresh session is created and prompted', id === 'session-retry' && calls.create === 1, `${id} ${JSON.stringify(calls)}`)
    check('the fresh session is persisted over the held id', (await readLedger(ledgerFile)).session?.id === 'session-retry', JSON.stringify(await readLedger(ledgerFile)))
    check('the dead session was only tried once', calls.prompt.filter(request => request.sessionId === 'held').length === 1, JSON.stringify(calls.prompt))
    // A second prompt uses the fresh session without creating another.
    await provided.subspvWatch.prompt('again')
    check('the recovered session is reused', calls.create === 1 && calls.prompt.at(-1)?.sessionId === 'session-retry', JSON.stringify(calls))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/** A controller whose fresh session is ALSO writer-held: the ask fails, so the consumer marks the task failed. */
async function testWatchWriterHeldTwiceThrows() {
  const box = await sandbox()
  try {
    const stateDir = join(box.dsh, 'state', 'superagent')
    const { controller, calls } = fakeController({ created: 'session-x' })
    controller.prompt = async request => {
      calls.prompt.push(request)
      throw Object.assign(new Error(`session "${request.sessionId}" is already owned by an active write handle`), { code: 'session/writer-held' })
    }
    const { ctx, provided } = fakeCtx(controller)
    writch.apply(ctx, { project: box.project, stateDir })
    let message = ''
    try {
      await provided.subspvWatch.prompt('boom')
    } catch (error) {
      message = String(error?.message ?? error)
    }
    check('a writer-held failure on the fresh session propagates', /already owned by an active write handle/.test(message), message)
    check('the retry created exactly one fresh session', calls.create === 2, JSON.stringify(calls))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testWatchNeedsProject() {
  const { ctx } = fakeCtx(fakeController().controller)
  let message = ''
  try {
    writch.apply(ctx, {})
  } catch (error) {
    message = String(error?.message ?? error)
  }
  check('a host without a project refuses to mount', /needs a project/.test(message), message)
}

async function testWatchAsk() {
  const box = await sandbox()
  try {
    const stateDir = join(box.dsh, 'state', 'superagent')
    const { controller, calls } = fakeController({ items: [], created: 'session-ask' })
    const { ctx, provided } = fakeCtx(controller)
    writch.apply(ctx, { project: box.project, stateDir })
    check('no task is current before a turn starts', provided.subspvWatch.currentTaskId() === '')
    const follow = controller.follow
    controller.follow = async function* (request, signal) {
      check('the running task id is visible while its turn runs', provided.subspvWatch.currentTaskId() === 'task-parent')
      yield* follow.call(controller, request, signal)
    }
    const answer = await provided.subspvWatch.ask('say ok', { taskId: 'task-parent' })
    check('the running task id is cleared after its turn ends', provided.subspvWatch.currentTaskId() === '')
    check('ask returns the assistant text', answer.texts.join() === 'ok' && answer.sessionId === 'session-ask', JSON.stringify(answer.texts))
    check('ask carries the last assistant text for the synthetic report', answer.lastText === 'ok', JSON.stringify(answer))
    check('a completed ask is ok and not timed out', answer.ok === true && answer.timedOut === false, JSON.stringify(answer))
    check('ask follows the addressed session with the assistant stream', calls.follow === 1 && calls.followRequest?.address?.sessionId === 'session-ask' && calls.followRequest?.assistantStream === true)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testWatchAskTimeout() {
  const box = await sandbox()
  try {
    const stateDir = join(box.dsh, 'state', 'superagent')
    const { controller } = fakeController({ items: [], created: 'session-timeout' })
    // Stream one assistant message, then hang until the ask's abort signal fires. The ref'd timer keeps
    // the process alive while the unref'd ask timer is the one that aborts.
    controller.follow = async function* (_request, signal) {
      yield { type: 'snapshot', records: [] }
      yield { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '还在改最后一行' }] } } } }
      await new Promise((resolve, reject) => {
        const keepAlive = setTimeout(resolve, 200)
        signal?.addEventListener('abort', () => {
          clearTimeout(keepAlive)
          reject(new Error('aborted'))
        }, { once: true })
      })
    }
    const { ctx, provided } = fakeCtx(controller)
    writch.apply(ctx, { project: box.project, stateDir })
    const answer = await provided.subspvWatch.ask('hang', { timeoutMs: 40 })
    check('a timed-out ask reports timedOut', answer.timedOut === true && answer.ok === false, JSON.stringify(answer))
    check('a timed-out ask keeps the last text seen before the timeout', answer.lastText === '还在改最后一行', JSON.stringify(answer))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/* ---------------------------------------------------------------- subspv-host */

async function testPaths() {
  const box = await sandbox()
  try {
    const env = envFor(box)
    const paths = host.subspvPaths('tools/alpha', { env, dshHome: box.dsh })
    check(
      'the ledger is batch 2\'s SPV-wide subspv dir',
      paths.statePath === join(box.dsh, 'state', 'superagent', 'subspv', 'state.json'),
      paths.statePath,
    )
    check('the overlay lives beside the other deployment overlays', paths.overlay === join(box.data, 'deployments', 'subspv-alpha.yml'), paths.overlay)
    check('the tmux session carries the slug', paths.session === 'wca-subspv-alpha', paths.session)
    check('the log lives in the dsh artifacts dir', paths.log === join(box.dsh, '.artifacts', 'wca-subspv-alpha.log'), paths.log)
    check('the session name is derived from the slug', host.subspvSessionName('research/beta-one') === 'wca-subspv-beta-one')
    assert.throws(() => host.subspvSessionName(''), /cannot derive a subspv host name/)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testPort() {
  const box = await sandbox()
  try {
    const preferred = host.subspvPort('tools/alpha')
    check('the preferred port is inside the reserved block', preferred >= 3100 && preferred <= 3199, String(preferred))
    check('the preferred port is stable across calls', host.subspvPort('tools/alpha') === preferred)
    const taken = new Set([preferred])
    const next = host.subspvPort('tools/alpha', { inUse: port => taken.has(port) })
    check('an occupied preferred port is skipped', next !== preferred && next >= 3100 && next <= 3199, String(next))
    const all = new Set()
    for (let port = 3100; port <= 3199; port += 1) all.add(port)
    assert.throws(() => host.subspvPort('tools/alpha', { inUse: port => all.has(port) }), /no free port/)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testOverlay() {
  const box = await sandbox()
  try {
    const file = host.writeSubspvOverlay('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    check('the overlay is written where the paths say', file === join(box.data, 'deployments', 'subspv-alpha.yml'))
    const text = await readFile(file, 'utf8')
    check('the overlay names the project in a comment', text.includes('tools/alpha'), text.slice(0, 200))
    check(
      'an overlay with no chosen port renders the port from the host environment',
      /port:\s*!!js Number\(process\.env\.WHEELCHAIR_SUBSPV_PORT \?\? \d+\)/.test(text),
      text,
    )
    check('the overlay reads the project and state dir from the environment', /project:\s*!!js process\.env\.WHEELCHAIR_SUBSPV_PROJECT/.test(text) && /stateDir:\s*!!js process\.env\.WHEELCHAIR_SUBSPV_STATE_DIR/.test(text), text)
    check('the overlay names the subspv-watch row', /-\s*id:\s*subspv-watch/.test(text), text)

    const chosen = host.writeSubspvOverlay('tools/alpha', { env: envFor(box), dshHome: box.dsh, port: 3117 })
    const literal = await readFile(chosen, 'utf8')
    check('a chosen port is recorded literally in the overlay', /\n\s*port: 3117\n/.test(literal), literal)
    check('a chosen port drops the environment fallback', !literal.includes('!!js Number(process.env'), literal)
    check('the recorded port is read back', overlayPort(chosen) === 3117, String(overlayPort(chosen)))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testResolveProject() {
  const box = await sandbox()
  try {
    const env = envFor(box)
    assert.throws(() => host.resolveSubspvProject('tools/alpha', { env }), /cannot locate the deployment registry|no registered deployment/)
    await registryOf(box)
    const entry = host.resolveSubspvProject('tools/alpha', { env })
    check('a registered deployment resolves', entry.project === 'tools/alpha', JSON.stringify(entry))
    assert.throws(() => host.resolveSubspvProject('tools/beta', { env }), /no registered deployment "tools\/beta"/)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testServiceArgs() {
  const args = host.subspvServiceArgs({
    action: 'start',
    overlay: '/data/deployments/subspv-alpha.yml',
    port: 3123,
    stateDir: '/data/state/superagent',
    log: '/dsh/.artifacts/wca-subspv-alpha.log',
    project: 'tools/alpha',
  })
  check('the service action comes first', args[0] === 'start', args.join(' '))
  check('the host runs the spv manager mode', args[args.indexOf('--mode') + 1] === 'spv', args.join(' '))
  check('the host runs the wca-subspv profile', args[args.indexOf('--profile') + 1] === 'wca-subspv', args.join(' '))
  check('the overlay identifies the instance', args[args.indexOf('--patch') + 1] === '/data/deployments/subspv-alpha.yml', args.join(' '))
  check('the tmux session carries the slug', args[args.indexOf('--session') + 1] === 'wca-subspv-alpha', args.join(' '))
  check('the port and url agree', args[args.indexOf('--port') + 1] === '3123' && args[args.indexOf('--url') + 1] === 'http://127.0.0.1:3123/', args.join(' '))
  check('the log and state dir are passed', args[args.indexOf('--log') + 1] === '/dsh/.artifacts/wca-subspv-alpha.log' && args[args.indexOf('--state-dir') + 1] === '/data/state/superagent', args.join(' '))
}

async function testHostState() {
  const box = await sandbox()
  try {
    const paths = host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    await mkdir(dirname(paths.log), { recursive: true })
    const free = await host.subspvHostState({ project: 'tools/alpha', paths, port: 3123 })
    check('nothing on the port and no token reads as free', free.state === 'free', JSON.stringify(free))

    const token = 'http://127.0.0.1:3123/?token=abc123'
    await writeFile(paths.log, `note: starting\nready: ${token}\n`)
    const running = await host.subspvHostState({
      project: 'tools/alpha',
      paths,
      port: 3123,
      probe: () => 200,
      listenerPid: () => 4242,
      cmdline: () => `node /usr/bin/dsh --profile wca-subspv --patch ${paths.overlay}`,
      sessionId: 'session-1',
    })
    check('our token plus our command line reads as running', running.state === 'running', JSON.stringify(running))
    check('the token URL and the check result are reported', running.url === token && running.check === 200, JSON.stringify(running))
    check('the recorded session id is reported', running.sessionId === 'session-1')

    const foreignCmdline = 'node /usr/bin/dsh --profile wca --patch /other/overlay.yml'
    const foreign = await host.subspvHostState({
      project: 'tools/alpha',
      paths,
      port: 3123,
      probe: () => 200,
      listenerPid: () => 4242,
      cmdline: () => foreignCmdline,
    })
    check('a foreign process on the port reads as occupied', foreign.state === 'occupied', JSON.stringify(foreign))
    check('the occupied state reports the pid', foreign.pid === 4242)
    check(
      'the occupied state reports the holder pid and command line',
      foreign.configured === true && foreign.free === false && foreign.holder?.pid === 4242 && foreign.holder?.cmdline === foreignCmdline,
      JSON.stringify(foreign),
    )

    const unreadable = await host.subspvHostState({
      project: 'tools/alpha',
      paths,
      port: 3123,
      probe: () => 200,
      listenerPid: () => 4242,
      cmdline: () => [],
    })
    check(
      'an unreadable holder command line is null, never a guess',
      unreadable.state === 'occupied' && unreadable.holder?.pid === 4242 && unreadable.holder?.cmdline === null,
      JSON.stringify(unreadable),
    )

    const unconfigured = await host.subspvHostState({
      project: 'tools/alpha',
      paths,
      port: 0,
      probe: () => { throw new Error('port 0 must never be probed') },
      listenerPid: () => { throw new Error('port 0 must never be probed') },
    })
    check(
      'port 0 is unconfigured, never free and never occupied',
      unconfigured.state === 'unconfigured' && unconfigured.configured === false && unconfigured.free === false && unconfigured.holder === null,
      JSON.stringify(unconfigured),
    )

    // The startup token proves a host once ran, not that it runs: with no listener pid and an answer from
    // somebody, the port belongs to an unverifiable process, and the token must not turn that into "running".
    const oursWithoutPid = await host.subspvHostState({ project: 'tools/alpha', paths, port: 3123, probe: () => 200 })
    check(
      'a token with no listener pid is never running',
      oursWithoutPid.state === 'occupied' && oursWithoutPid.mine === false && oursWithoutPid.holder === null,
      JSON.stringify(oursWithoutPid),
    )

    // `configured` is decided by the caller: a port that comes from the host record is probed, not "chosen".
    const fromRecord = await host.subspvHostState({ project: 'tools/alpha', paths, port: 3123, configured: false, probe: () => null, listenerPid: () => null })
    check('a probed record port stays unconfigured', fromRecord.configured === false && fromRecord.state === 'free', JSON.stringify(fromRecord))

    // The lifecycle is honest about what it cannot see. These call it directly, with no process at all.
    // Every "running" now also needs the consumer's heartbeat: alive + answering was exactly the 12-05 lie.
    const runningFacts = { state: 'running', configured: true, port: 3123, pid: 4242, url: 'http://127.0.0.1:3123/?token=t', check: 200, mine: true, holder: null }
    const fresh = { kind: 'ok', record: { pid: 4242, project: 'tools/alpha', stateDir: '/state', at: new Date().toISOString() }, ageMs: 800, reason: null }
    check(
      'a live pid and an answer are running',
      subspvLifecycle({ project: 'tools/alpha', portState: runningFacts, record: { kind: 'record', record: { pid: 4242, port: 3123, startedAt: null } }, alive: () => true, heartbeat: fresh }).state === 'running',
    )
    check(
      'a dead recorded pid is stale, never running',
      subspvLifecycle({ project: 'tools/alpha', portState: { ...runningFacts, state: 'stale', check: null }, record: { kind: 'record', record: { pid: 4242, port: 3123, startedAt: null } }, alive: () => false }).state === 'stale',
    )
    check(
      'a foreign holder with a dead record is stale, not occupied-running',
      subspvLifecycle({ project: 'tools/alpha', portState: { ...runningFacts, state: 'occupied', pid: 777, mine: false, check: 200 }, record: { kind: 'record', record: { pid: 4242, port: 3123, startedAt: null } }, alive: () => true }).reason.includes('pid 777 holds port 3123'),
    )
    check(
      'an unreadable ledger is unknown, never stopped',
      subspvLifecycle({ project: 'tools/alpha', portState: runningFacts, record: { kind: 'unknown', record: null, reason: 'corrupt' } }).state === 'unknown',
    )
    check(
      'a live pid that answers nothing is stale',
      subspvLifecycle({ project: 'tools/alpha', portState: { ...runningFacts, state: 'free', pid: null, url: null, check: null, mine: false }, record: { kind: 'record', record: { pid: 4242, port: 3123, startedAt: null } }, alive: () => true }).state === 'stale',
    )
    check(
      'a record for another port is stale',
      subspvLifecycle({ project: 'tools/alpha', portState: { ...runningFacts, port: 3131 }, record: { kind: 'record', record: { pid: 4242, port: 3123, startedAt: null } }, alive: () => true }).reason.includes('port 3123'),
    )
    check(
      'a pid-less record with an answer is running',
      subspvLifecycle({ project: 'tools/alpha', portState: { ...runningFacts, pid: null, mine: false }, record: { kind: 'record', record: { pid: null, port: 3123, startedAt: null } }, alive: () => true, heartbeat: fresh }).state === 'running',
    )
    check(
      'a pid-less record that answers nothing is stale, never unknown',
      subspvLifecycle({ project: 'tools/alpha', portState: { ...runningFacts, state: 'free', pid: null, url: null, check: null, mine: false }, record: { kind: 'record', record: { pid: null, port: 3123, startedAt: null } }, alive: () => true }).state === 'stale',
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * Item 1a: a pid is not identity. The kernel reuses numbers, so the record carries the pid's start time
 * and `subspvLifecycle` compares it with the live process before saying `running`. 1b: the heartbeat is
 * the only evidence that the host's own plugins mounted — the other facts were all green on 12-05.
 */
async function testPidReuseAndHeartbeat() {
  const box = await sandbox()
  try {
    // A fixture /proc, so no real process is needed: field 22 is the only field the parser reads.
    // Fields 3..22 are 20 tokens after `comm`; the 19th of those is field 22 (the start time in ticks).
    const rest = ticks => `S ${Array.from({ length: 18 }, (_, i) => i + 1).join(' ')} ${ticks} 23 24\n`
    const statOf = (pid, ticks) => `${pid} (dsh --profile wca-subspv) ${rest(ticks)}`
    const procRoot = join(box.base, 'proc')
    await mkdir(join(procRoot, '4242'), { recursive: true })
    await writeFile(join(procRoot, '4242', 'stat'), statOf(4242, 777001))
    check('processStartTime reads field 22 of /proc/<pid>/stat', processStartTime(4242, { procRoot }) === 777001, String(processStartTime(4242, { procRoot })))
    check('an unreadable pid has no start time', processStartTime(9999, { procRoot }) === null, String(processStartTime(9999, { procRoot })))
    await writeFile(join(procRoot, '4242', 'stat'), `4242 (weird ) name (x)) ${rest(777002)}`)
    check('a comm containing spaces and a paren does not shift field 22', processStartTime(4242, { procRoot }) === 777002, String(processStartTime(4242, { procRoot })))

    const portFacts = { state: 'running', configured: true, port: 3123, pid: 4242, url: 'http://127.0.0.1:3123/?token=t', check: 200, mine: true, holder: null }
    const fresh = { kind: 'ok', record: { pid: 4242, project: 'tools/alpha', stateDir: '/state', at: new Date().toISOString() }, ageMs: 500, reason: null }
    const recordWith = pidStart => ({ kind: 'record', record: { pid: 4242, port: 3123, pidStart, startedAt: null } })
    const reused = subspvLifecycle({
      project: 'tools/alpha',
      portState: portFacts,
      record: recordWith(700000),
      alive: () => true,
      startTime: () => 777001,
      heartbeat: fresh,
    })
    check(
      'the same pid with a different kernel start time is stale, never running',
      reused.state === 'stale',
      JSON.stringify(reused),
    )
    check(
      'the reused-pid reason names both start times',
      /pid 4242 was reused/.test(reused.reason) && /700000/.test(reused.reason) && /777001/.test(reused.reason),
      String(reused.reason),
    )
    check(
      'a matching start time stays running',
      subspvLifecycle({ project: 'tools/alpha', portState: portFacts, record: recordWith(777001), alive: () => true, startTime: () => 777001, heartbeat: fresh }).state === 'running',
    )
    check(
      'an unreadable live start time does not invent a reuse',
      subspvLifecycle({ project: 'tools/alpha', portState: portFacts, record: recordWith(777001), alive: () => true, startTime: () => null, heartbeat: fresh }).state === 'running',
    )

    // The record must carry the live pid's start time, or the reuse check has nothing to compare.
    const pathsForRecord = pathsOf(box)
    await recordSubspvHost(pathsForRecord, { pid: process.pid, port: 3123 })
    const written = await hostRecordOf(pathsForRecord)
    check(
      'recordSubspvHost stores the pid start time',
      written.pidStart === processStartTime(process.pid) && written.pidStart !== null,
      JSON.stringify(written),
    )

    // The heartbeat reader's own five answers, against a real directory.
    const root = join(box.base, 'beat')
    const at = new Date('2026-12-05T00:00:00.000Z')
    const absent = await readHeartbeat(root, { now: at })
    check('no file at all is absent', absent.kind === 'absent' && /no heartbeat at /.test(absent.reason), JSON.stringify(absent))
    await writeHeartbeat(root, { pid: 4242, project: 'tools/alpha', stateDir: '/state', now: at })
    const ok = await readHeartbeat(root, { now: at.getTime() + 1_000, pid: 4242, project: 'tools/alpha', stateDir: '/state' })
    check('a fresh matching heartbeat is ok', ok.kind === 'ok' && ok.ageMs === 1_000, JSON.stringify(ok))
    const stale = await readHeartbeat(root, { now: at.getTime() + 60_000 })
    check('a heartbeat older than the 15s fuse is stale', stale.kind === 'stale' && /last heartbeat was 1m 00s ago/.test(stale.reason), JSON.stringify(stale))
    check('the fuse is 15 seconds', HEARTBEAT_STALE_MS === 15_000, String(HEARTBEAT_STALE_MS))
    const otherPid = await readHeartbeat(root, { now: at.getTime() + 1_000, pid: 9999 })
    check('a heartbeat from another pid is foreign', otherPid.kind === 'foreign' && /pid 4242, not the recorded pid 9999/.test(otherPid.reason), JSON.stringify(otherPid))
    const otherProject = await readHeartbeat(root, { now: at.getTime() + 1_000, project: 'tools/beta' })
    check('a heartbeat from another project is foreign', otherProject.kind === 'foreign' && /not tools\/beta/.test(otherProject.reason), JSON.stringify(otherProject))
    const otherStateDir = await readHeartbeat(root, { now: at.getTime() + 1_000, stateDir: '/elsewhere' })
    check('a heartbeat from another stateDir is foreign', otherStateDir.kind === 'foreign' && /not \/elsewhere/.test(otherStateDir.reason), JSON.stringify(otherStateDir))
    await writeFile(join(root, 'heartbeat.json'), 'not json')
    const corrupt = await readHeartbeat(root, { now: at })
    check('an unreadable heartbeat is corrupt, never ok', corrupt.kind === 'corrupt', JSON.stringify(corrupt))

    const b = (kind, reason) => ({ kind, record: null, ageMs: null, reason })
    check(
      'no heartbeat turns a would-be running host stale with the never-mounted reason',
      subspvLifecycle({ project: 'tools/alpha', portState: portFacts, record: recordWith(777001), alive: () => true, startTime: () => 777001, heartbeat: b('absent', 'no heartbeat at /x/heartbeat.json') }).reason ===
        'the host answers but its subspv plugins never mounted (no heartbeat at /x/heartbeat.json)',
    )
    check(
      'the heartbeat never downgrades an already-stale verdict for another reason',
      subspvLifecycle({ project: 'tools/alpha', portState: { ...portFacts, check: null }, record: recordWith(777001), alive: () => true, startTime: () => 777001, heartbeat: fresh }).reason.includes('nothing answers'),
    )
    check(
      'the heartbeat never downgrades an unknown verdict',
      subspvLifecycle({ project: 'tools/alpha', portState: portFacts, record: { kind: 'unknown', record: null, reason: 'corrupt' }, heartbeat: b('absent', 'no heartbeat') }).state === 'unknown',
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testSessionIdOf() {
  const box = await sandbox()
  try {
    const paths = host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    check('a missing ledger has no session id', host.subspvSessionIdOf(paths) === null)
    await mkdir(dirname(paths.statePath), { recursive: true })
    await writeFile(paths.statePath, '{"session":{"id":"session-9"}}\n')
    check('the ledger session id is read', host.subspvSessionIdOf(paths) === 'session-9')
    await writeFile(paths.statePath, 'not json')
    check('a corrupt ledger reads as no session id', host.subspvSessionIdOf(paths) === null)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/* ---------------------------------------------------------------- CLI parsing */

function testParseArgv() {
  const plain = parseSubspvArgv([])
  check('the default action is start', plain.action === 'start' && plain.project === undefined && plain.port === undefined)
  const status = parseSubspvArgv(['status', '--project', 'tools/alpha'])
  check('status takes a project', status.action === 'status' && status.project === 'tools/alpha')
  const inline = parseSubspvArgv(['start', '--project=tools/alpha', '--port=3123', '--foreground'])
  check('inline values and --foreground parse', inline.project === 'tools/alpha' && inline.port === 3123 && inline.foreground === true)
  check('help wins without an action', parseSubspvArgv(['start', '--help']).help === true)
  assert.throws(() => parseSubspvArgv(['start', 'extra']), /one of start\|stop\|status/)
  assert.throws(() => parseSubspvArgv(['bogus']), /unknown subspv command/)
  assert.throws(() => parseSubspvArgv(['start', '--port', 'abc']), /invalid --port/)
  assert.throws(() => parseSubspvArgv(['start', '--port', '0']), /invalid --port/)
  assert.throws(() => parseSubspvArgv(['start', '--nope']), /unknown subspv option/)
  assert.throws(() => parseSubspvArgv(['start', '--project']), /--project needs a value/)
}

async function testOverlayPort() {
  const box = await sandbox()
  try {
    const file = join(box.base, 'overlay.yml')
    check('a missing overlay has no port', overlayPort(file) === null)
    await writeFile(file, '- id: webserver\n  config:\n    port: !!js Number(process.env.WHEELCHAIR_SUBSPV_PORT ?? 3142)\n')
    check('an env-driven overlay port is read', overlayPort(file) === 3142, String(overlayPort(file)))
    await writeFile(file, '- id: webserver\n  config:\n    port: 3150\n')
    check('a literal overlay port is read', overlayPort(file) === 3150)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/** Run the real `subspv status` command in the sandbox; no process is started. */
function statusCli(box, extra = {}, words = []) {
  return spawnSync(process.execPath, [CLI, 'subspv', 'status', '--project', 'tools/alpha', ...words], {
    cwd: box.base,
    env: { ...envFor(box), ...extra },
    encoding: 'utf8',
  })
}

/** The one JSON object `subspv status --json` prints; a throw when the command failed oddly. */
function statusJsonOf(result) {
  if (result.error !== undefined && result.error !== null) throw result.error
  const text = String(result.stdout ?? '').trim()
  if (!text.startsWith('{')) throw new Error(`status printed no JSON object: ${text}${result.stderr ?? ''}`)
  return JSON.parse(text)
}

function stopCli(box, extra = {}, words = []) {
  return spawnSync(process.execPath, [CLI, 'subspv', 'stop', '--project', 'tools/alpha', ...words], {
    cwd: box.base,
    env: { ...envFor(box), ...extra },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function pathsOf(box) {
  return host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
}

/** The deployment's own stateDir (what the registry names), which roots the subspv queue and heartbeat. */
function deploymentStateDirOf(box) {
  return join(box.data, 'state', 'superagent')
}

/** Write the consumer's heartbeat exactly where the CLI looks for it: the deployment queue root. */
function writeFreshHeartbeat(box, { pid, project = 'tools/alpha', at = new Date().toISOString() } = {}) {
  return writeHeartbeat(subspvRootOf({ stateDir: deploymentStateDirOf(box) }), {
    pid,
    project,
    stateDir: deploymentStateDirOf(box),
    now: new Date(at),
  })
}

/** The ledger as the CLI writes it: the watcher's keys, or whatever a crashed host left behind. */
async function writeLedger(paths, value) {
  await mkdir(dirname(paths.statePath), { recursive: true })
  await writeFile(paths.statePath, `${JSON.stringify(value)}\n`)
}

async function ledgerOf(paths) {
  return JSON.parse(await readFile(paths.statePath, 'utf8'))
}

/** The lifecycle record lives beside the ledger, in its own file (the ledger drops unknown keys). */
async function writeHost(paths, record) {
  await mkdir(dirname(paths.hostPath), { recursive: true })
  await writeFile(paths.hostPath, `${JSON.stringify(record)}\n`)
}

async function hostRecordOf(paths) {
  return JSON.parse(await readFile(paths.hostPath, 'utf8'))
}

/**
 * Spawn a real listener whose `/proc` command line names the subspv profile and this project's overlay,
 * so `listenerPid` + `cmdlineOfProcess` recognize it as ours. Options after the script path are script
 * arguments (node stops parsing its own options there), which is exactly how a real host's pid looks.
 */
async function startHolder(box, port, overlay) {
  const file = join(box.base, 'holder.mjs')
  await writeFile(
    file,
    [
      "import http from 'node:http'",
      'const port = Number(process.argv[2])',
      "const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok') })",
      "server.listen(port, '127.0.0.1')",
      'setTimeout(() => process.exit(0), 120000) // intentional delay: holder lifetime',
      '',
    ].join('\n'),
  )
  const child = spawnTracked(process.execPath, [file, String(port), '--profile', 'wca-subspv', '--patch', overlay], { stdio: 'ignore' }, 'subspv test holder')
  await new Promise((done, fail) => {
    child.once('spawn', done)
    child.once('error', fail)
  })
  const { probePanelHttp } = await import('../src/spv/panel-instance.js')
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if ((await probePanelHttp(port, { timeoutMs: 200 })) !== null) return child
    await new Promise(done => setTimeout(done, 50))
  }
  child.kill('SIGKILL')
  throw new Error(`the test holder on port ${port} never answered`)
}

async function killAndWait(child) {
  if (child === null || child === undefined || child.exitCode !== null) return
  const exited = new Promise(done => child.once('exit', done))
  child.kill('SIGKILL')
  await exited
}

async function testStatusWithoutPort() {
  const box = await sandbox()
  try {
    // The PID seam makes every `ss`/probe look occupied; a status command with no port must not use it.
    const holder = { SPV_INSTALL_PANEL_HOLDER: '424242' }
    const auto = statusCli(box, holder)
    check('status without a port exits 0', auto.status === 0, auto.stderr)
    check('status without a port says the port is auto', /port \(auto\) unconfigured/.test(auto.stdout), auto.stdout)
    check(
      'status without a port never calls it occupied',
      !/occupied|belongs to another process/.test(`${auto.stdout}${auto.stderr}`),
      auto.stdout,
    )

    const paths = host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    await mkdir(dirname(paths.overlay), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 0\n')
    const autoJson = statusJsonOf(statusCli(box, holder, ['--json']))
    check(
      'unconfigured JSON says port.configured is false',
      autoJson.port?.configured === false && autoJson.state === 'stopped',
      JSON.stringify(autoJson),
    )

    const zero = statusCli(box, holder)
    check('a configured 0 is still an unconfigured port', zero.status === 0 && /port \(auto\) unconfigured/.test(zero.stdout), zero.stdout)
    check('a configured 0 is never occupied', !/occupied|belongs to another process|fix:/.test(zero.stdout), zero.stdout)

    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3123\n')
    const occupied = statusCli(box, holder)
    check(
      'a genuinely occupied configured port is reported with its pid',
      occupied.status === 1 && /port 3123 occupied by another process \(pid 424242\)/.test(occupied.stdout),
      `${occupied.status}: ${occupied.stdout}`,
    )
    check(
      'the occupied port keeps the fix line',
      /fix: stop that process, or pass --port with a free port/.test(occupied.stdout),
      occupied.stdout,
    )
    const occupiedJson = statusJsonOf(statusCli(box, holder, ['--json']))
    check(
      'occupied JSON says configured, not free, and names the holder',
      occupiedJson.port?.configured === true && occupiedJson.port?.free === false &&
        occupiedJson.port?.port === 3123 && occupiedJson.port?.holder?.pid === 424242,
      JSON.stringify(occupiedJson),
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/* ---------------------------------------------------------------- lifecycle: stale records */

/**
 * The operator's bug: a record said running for a pid that was long gone, and status believed it. These
 * run the real CLI against a sandbox ledger; nothing listens on 3131.
 */
async function testStaleRecordLifecycle() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    await mkdir(dirname(paths.overlay), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3131\n')
    const record = { state: 'running', pid: 99999999, port: 3131, startedAt: '2026-12-05T00:00:00.000Z' }
    // `task-1` has no `tasks[]` record (not provably ours: preserved, reported as a note); `task-2` is
    // this project's own stuck assignment (released and marked done, even though the host is already dead);
    // `task-3` belongs to another project and must not be touched.
    const ledger = {
      running: ['task-1', 'task-2', 'task-3'],
      waiting: [],
      tasks: {
        'task-2': { project: 'tools/alpha', file: null, createdAt: '2026-12-05T00:00:00.000Z', state: 'queued-to-subspv' },
        'task-3': { project: 'tools/beta', file: null, createdAt: '2026-12-05T00:00:00.000Z', state: 'queued-to-subspv' },
      },
    }
    await writeLedger(paths, ledger)
    await writeHost(paths, record)

    const dead = statusCli(box)
    check('a dead recorded pid is reported as stale', dead.status === 1 && /port 3131 stale/.test(dead.stdout), `${dead.status}: ${dead.stdout}`)
    check('the stale line names the missing pid', /the recorded pid 99999999 is gone/.test(dead.stdout), dead.stdout)
    check('a stale host is never called running', !/ port 3131 running/.test(dead.stdout), dead.stdout)
    check(
      'the stale fix line names start and stop',
      /fix: "subspv start --project tools\/alpha" restarts it, "subspv stop --project tools\/alpha" clears the stale record/.test(dead.stdout),
      dead.stdout,
    )
    const json = statusJsonOf(statusCli(box, {}, ['--json']))
    check('stale JSON says stale and keeps the record', json.state === 'stale' && json.record?.pid === 99999999, JSON.stringify(json))

    const manager = await fakeManager(box)
    const envPath = { PATH: `${manager.bin}:${process.env.PATH}` }
    const stop = stopCli(box, envPath)
    check('stop clears a stale record', stop.status === 0 && /OK: cleared a stale record \(pid 99999999\)/.test(stop.stdout), `${stop.status}: ${stop.stdout}`)
    check('stop says which assignment it released', /OK: released assignment task-2 \(project tools\/alpha\)/.test(stop.stdout), stop.stdout)
    check('stop never claims the project of another project\'s assignment', !/released assignment task-3/.test(stop.stdout), stop.stdout)
    check('stop names the id it could not attribute', /note: task-1 is in running but has no ledger record naming a project; left alone \(not provably tools\/alpha's\)/.test(stop.stdout), stop.stdout)
    const cleared = await ledgerOf(paths)
    check(
      'only the owned assignment leaves the ledger, and it is marked done without a report time',
      !existsSync(paths.hostPath) &&
        JSON.stringify(cleared.running) === JSON.stringify(['task-1', 'task-3']) &&
        cleared.tasks['task-2']?.state === 'done' &&
        cleared.tasks['task-2']?.reportAt === undefined &&
        cleared.tasks['task-3']?.state === 'queued-to-subspv',
      JSON.stringify(cleared),
    )
    const releasedBytes = await readFile(paths.statePath, 'utf8')
    const again = stopCli(box, envPath)
    check('a repeated stop is a no-op that still exits 0', again.status === 0, `${again.status}: ${again.stdout}`)
    check('a repeated stop leaves the ledger byte-identical', (await readFile(paths.statePath, 'utf8')) === releasedBytes, again.stdout)

    // Start must accept the same stale record (the operator's repair path) and write a fresh one.
    await writeHost(paths, record)
    const started = startCli(box, envPath)
    check('start accepts a stale record and says why', started.status === 0 && /the recorded pid 99999999 is gone/.test(started.stdout), `${started.status}: ${started.stdout}`)
    const fresh = await hostRecordOf(paths)
    check(
      'start writes a fresh host record',
      fresh.state === 'running' && fresh.port === 3131 && fresh.pid === null && fresh.startedAt !== record.startedAt,
      JSON.stringify(fresh),
    )
    // The fake manager starts nothing, so the fresh record is honestly stale again: no listener, no running.
    const after = statusCli(box)
    check('a record without a listener is stale, not running', after.status === 1 && /port 3131 stale/.test(after.stdout), `${after.status}: ${after.stdout}`)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * The slot-release rule, in isolation from the host record: only the assignment the ledger attributes to
 * this project is released; a foreign project's id and an unattributable id both survive untouched.
 */
async function testStopReleasesOwnSlots() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    await mkdir(dirname(paths.overlay), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3132\n')
    const ledger = {
      spvProject: 'tools/alpha',
      running: ['task-0001', 'task-0003', 'orphan-1'],
      waiting: [],
      tasks: {
        'task-0001': { project: 'tools/alpha', file: null, createdAt: '2026-12-05T00:00:00.000Z', state: 'processing' },
        'task-0003': { project: 'tools/beta', file: null, createdAt: '2026-12-05T00:00:20.000Z', state: 'queued-to-subspv' },
      },
    }
    await writeLedger(paths, ledger)
    const manager = await fakeManager(box)
    const stop = stopCli(box, { PATH: `${manager.bin}:${process.env.PATH}` })
    check('a stop without a host record still exits 0', stop.status === 0, `${stop.status}: ${stop.stdout}`)
    check('an owned assignment is released and named', /OK: released assignment task-0001 \(project tools\/alpha\)/.test(stop.stdout), stop.stdout)
    check("another project's assignment is never released", !/released assignment task-0003/.test(stop.stdout), stop.stdout)
    check('the unattributable id is named as a note', /note: orphan-1 is in running but has no ledger record naming a project; left alone \(not provably tools\/alpha's\)/.test(stop.stdout), stop.stdout)
    const after = await ledgerOf(paths)
    check(
      "the foreign project's slot and the unattributable id survive untouched",
      JSON.stringify(after.running) === JSON.stringify(['task-0003', 'orphan-1']) &&
        after.tasks['task-0003'].state === 'queued-to-subspv',
      JSON.stringify(after),
    )
    check(
      'a released assignment is marked done, and the release is not faked as a report',
      after.tasks['task-0001'].state === 'done' && after.tasks['task-0001'].reportAt === undefined,
      JSON.stringify(after),
    )
    check('the freed slot does not promote while the budget is full', !/OK: promoted the waiting task/.test(stop.stdout), stop.stdout)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * The bug the review found: releasing a slot must consume the pending file and must NOT write `reportAt`.
 *
 * A real dispatch writes `pending/<id>.json` and a `running` entry. A host killed before reporting leaves
 * both. `releaseStoppedProjectTasks` must free the slot, move the file into `done/` (the consumed marker,
 * so a restarted consumer cannot feed it again past MAX_RUNNING), and leave the report gate open — the
 * assignment's own report, written afterwards, is still accepted and is the one that stamps `reportAt`.
 */
async function testReleaseKeepsTheReportPath() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    const root = paths.subspvRoot
    const task = id => ({
      id,
      project: 'tools/alpha',
      thread: 'main',
      goal: 'g',
      acceptance: 'a',
      createdAt: '2026-12-05T00:00:00.000Z',
      requestedBy: 'spv',
    })
    const first = await dispatchSubspvTask({ root, spvProject: 'tools/alpha', task: task('task-0001') })
    const second = await dispatchSubspvTask({ root, spvProject: 'tools/alpha', task: task('task-0002') })
    const third = await dispatchSubspvTask({ root, spvProject: 'tools/alpha', task: task('task-0003') })
    const filled = await ledgerOf(paths)
    check(
      'two dispatches hold the slots and the third waits',
      JSON.stringify(filled.running) === JSON.stringify(['task-0001', 'task-0002']) &&
        JSON.stringify(filled.waiting) === JSON.stringify(['task-0003']) &&
        first.slot === 'queued-to-subspv' &&
        second.slot === 'queued-to-subspv' &&
        third.slot === 'waiting-slot',
      JSON.stringify(filled),
    )
    check('three pending files exist before the release', (await readPendingTasks(root)).length === 3, 'pending count')

    const released = await releaseStoppedProjectTasks(root, { project: 'tools/alpha' })
    check(
      'the release names both running slots and promotes the waiting task',
      JSON.stringify(released.released) === JSON.stringify(['task-0001', 'task-0002']) &&
        released.promoted.some(item => item.id === 'task-0003'),
      JSON.stringify(released),
    )
    const remaining = (await readPendingTasks(root)).map(item => item.id)
    check(
      'the running files are consumed but the promoted waiting task still has its pending file',
      !remaining.includes('task-0001') && !remaining.includes('task-0002') && remaining.includes('task-0003'),
      JSON.stringify(remaining),
    )
    const firstDone = JSON.parse(await readFile(join(dirsOf(root).done, 'task-0001.json'), 'utf8'))
    check(
      'the released done file is closed, not left looking like a crash',
      firstDone.state === 'done' && firstDone.releasedBy === 'subspv stop' && typeof firstDone.releasedAt === 'string',
      JSON.stringify(firstDone),
    )
    const doneNames = await readdir(dirsOf(root).done)
    const consumed = doneNames.filter(name => name.endsWith('.json')).map(name => name.replace(/\.json$/, ''))
    check('the consumed files are in done/', consumed.includes('task-0001') && consumed.includes('task-0002'), JSON.stringify(consumed))

    const ledger = await ledgerOf(paths)
    check(
      'the ledger frees the slots without claiming a report',
      JSON.stringify(ledger.running) === JSON.stringify(['task-0003']) &&
        ledger.tasks['task-0001']?.state === 'done' &&
        ledger.tasks['task-0001']?.reportAt === undefined,
      JSON.stringify(ledger),
    )

    // The worker had already finished and now reports: it must be accepted, and it is the one that
    // stamps `reportAt`. This is the assertion the old release code could not pass.
    const report = await subspvMessageSpv(root, { kind: 'report', body: 'done: released, then reported', taskId: 'task-0001', thread: 'main' })
    check('a report after a release is accepted', report.released === true && report.taskId === 'task-0001', JSON.stringify(report))
    const after = await ledgerOf(paths)
    check(
      'the report stamps reportAt and frees the promoted slot',
      typeof after.tasks['task-0001']?.reportAt === 'string' &&
        !after.running.includes('task-0001'),
      JSON.stringify(after),
    )
    let rejected = null
    try {
      await subspvMessageSpv(root, { kind: 'report', body: 'again', taskId: 'task-0001', thread: 'main' })
    } catch (error) {
      rejected = error.message
    }
    check('a second report is still refused', typeof rejected === 'string' && /already reported/.test(rejected), String(rejected))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * The second review's bug: the ledger directory and the queue directory are different paths.
 *
 * A `deployment add`-style registration keeps the queue at `<entry.stateDir>/subspv` while the ledger
 * lives under the legacy SPV state dir. Handing the ledger dir to the release as if it were the queue
 * printed `OK: released …` while consuming nothing, so a restarted consumer re-fed the released tasks
 * past MAX_RUNNING and the operator was told the opposite. `registryOfQueueElsewhere` reproduces that
 * layout; the fix must consume from the record's own file and promote in the ledger it was given.
 */
async function registryOfQueueElsewhere(box, project = 'tools/alpha') {
  const file = join(box.data, 'deployments.json')
  await mkdir(dirname(file), { recursive: true })
  const stateDir = join(box.data, 'state', 'deployments', 'alpha')
  await writeFile(
    file,
    `${JSON.stringify(
      {
        version: 1,
        deployments: [
          {
            project,
            profile: 'wca',
            stateDir,
            queueDir: join(stateDir, 'spv'),
            port: 3083,
            installedSha: null,
            repository: 'nihaoWX/alpha',
          },
        ],
      },
      null,
      2,
    )}\n`,
  )
  return { file, stateDir, queueRoot: join(stateDir, 'subspv') }
}

async function testReleaseUsesTheDeploymentQueueRoot() {
  const box = await sandbox()
  try {
    const { stateDir, queueRoot } = await registryOfQueueElsewhere(box)
    const paths = pathsOf(box)
    check(
      'the deployment-add layout really puts the queue outside the ledger directory',
      queueRoot !== paths.subspvRoot && queueRoot.endsWith(join('deployments', 'alpha', 'subspv')),
      `${queueRoot} vs ${paths.subspvRoot}`,
    )
    const task = id => ({
      id,
      project: 'tools/alpha',
      thread: 'main',
      goal: 'g',
      acceptance: 'a',
      createdAt: '2026-12-05T00:00:00.000Z',
      requestedBy: 'spv',
    })
    // Dispatch as `dispatch_subspv` does: the queue root, with the shared ledger file stamped on it.
    const ledgerFile = paths.statePath
    for (const id of ['task-0001', 'task-0002', 'task-0003']) {
      await dispatchSubspvTask({
        root: queueRoot,
        spvProject: 'tools/alpha',
        task: task(id),
        stateFile: ledgerFile,
      })
    }
    check('three files reach the real queue', (await readdir(join(queueRoot, 'pending'))).length === 3, 'queue count')
    check('the queue is not where the ledger lives', !existsSync(join(paths.subspvRoot, 'pending', 'task-0001.json')), 'stray pending under the ledger')

    const manager = await fakeManager(box)
    const stop = stopCli(box, { PATH: `${manager.bin}:${process.env.PATH}` })
    check('the stop exits 0', stop.status === 0, `${stop.status}: ${stop.stdout}`)
    check('the stop claims both released assignments', /OK: released assignment task-0001/.test(stop.stdout) && /OK: released assignment task-0002/.test(stop.stdout), stop.stdout)
    check('the stop claims the promotion', /OK: promoted the waiting task task-0003/.test(stop.stdout), stop.stdout)

    const pending = (await readdir(join(queueRoot, 'pending'))).filter(name => name.endsWith('.json'))
    check('the released files are gone from the real queue', !pending.includes('task-0001.json') && !pending.includes('task-0002.json'), JSON.stringify(pending))
    check('the promoted waiting task keeps its pending file', pending.includes('task-0003.json'), JSON.stringify(pending))
    const done = (await readdir(join(queueRoot, 'done'))).filter(name => name.endsWith('.json'))
    check('the consumed files landed in the queue done/', done.includes('task-0001.json') && done.includes('task-0002.json'), JSON.stringify(done))

    const ledger = await ledgerOf(paths)
    check(
      'the ledger freed both slots and promoted the third',
      JSON.stringify(ledger.running) === JSON.stringify(['task-0003']) && JSON.stringify(ledger.waiting) === JSON.stringify([]),
      JSON.stringify(ledger),
    )
    check('the release is not faked as a report', ledger.tasks['task-0001']?.state === 'done' && ledger.tasks['task-0001']?.reportAt === undefined, JSON.stringify(ledger.tasks['task-0001']))
    check('no second ledger was written under the queue', !existsSync(join(queueRoot, 'state.json')), 'queue state.json must not exist')
    check('the deployment state dir is not the ledger dir', existsSync(join(stateDir, 'subspv')), 'queue root exists')

    // A restart must feed exactly the promoted task, never the two released ones.
    const refed = (await readPendingTasks(queueRoot)).map(item => item.id)
    check('only the promoted task is left to feed after a restart', JSON.stringify(refed) === JSON.stringify(['task-0003']), JSON.stringify(refed))

    // The worker's report for a released task still lands, against the shared ledger.
    const report = await subspvMessageSpv(queueRoot, { kind: 'report', body: 'done after release', taskId: 'task-0001', thread: 'main' })
    check('a report after the release is accepted', report.released === true && report.taskId === 'task-0001', JSON.stringify(report))
    const after = await ledgerOf(paths)
    check('the report stamps reportAt on the shared ledger', typeof after.tasks['task-0001']?.reportAt === 'string', JSON.stringify(after.tasks['task-0001']))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * Item 2's residual defect: a CLAIMED task is already in `done/` when the operator stops, so the release
 * had no pending file to consume and the done file kept `state: 'processing'` + `claimedAt`. A restarted
 * consumer's crash-recovery path then re-fed it at `claimedAt + timeoutMs` — re-running the very task
 * that was stopped. The release must stamp the done file itself, and `pollOnce` must stay silent after
 * the full timeout has passed.
 */
async function testReleasedClaimIsNeverRefed() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    const root = paths.subspvRoot
    const task = {
      id: 'task-0001',
      project: 'tools/alpha',
      thread: 'main',
      goal: 'g',
      acceptance: 'a',
      createdAt: '2026-12-05T00:00:00.000Z',
      requestedBy: 'spv',
      timeoutMs: 60_000,
    }
    await dispatchSubspvTask({ root, spvProject: 'tools/alpha', task })
    const claimed = await claimSubspvTask(root, task.id, { now: new Date().toISOString() })
    const doneFile = join(dirsOf(root).done, `${task.id}.json`)
    const before = JSON.parse(await readFile(doneFile, 'utf8'))
    check('the fixture really is a claimed task left in processing', before.state === 'processing' && typeof before.claimedAt === 'string', JSON.stringify(before))

    const released = await releaseStoppedProjectTasks(root, { project: 'tools/alpha' })
    check('the claimed task is released by its ledger ownership', JSON.stringify(released.released) === JSON.stringify(['task-0001']), JSON.stringify(released))
    const after = JSON.parse(await readFile(doneFile, 'utf8'))
    check(
      'the released claimed task is closed with the release stamps',
      after.state === 'done' && after.releasedBy === 'subspv stop' && typeof after.releasedAt === 'string',
      JSON.stringify(after),
    )

    // A full timeout past the claim: the crash-recovery path would re-feed a `processing` file here.
    const asked = []
    const watch = {
      ask: async text => { asked.push(text); return { lastText: 'x' } },
      prompt: async () => {},
    }
    const late = Date.parse(before.claimedAt) + 61_000
    const round = await pollOnce({ root, project: 'tools/alpha', watch, logger: quietLogger, now: late })
    check('pollOnce never re-feeds a released task, even past claimedAt + timeoutMs', asked.length === 0 && round.tasks.length === 0, JSON.stringify({ asked: asked.length, tasks: round.tasks }))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * The operator transcript behind item 2: `stop` must leave the deployment able to take work immediately.
 *
 * Seeds the real two-slot budget (two running, one waiting), runs the real `subspv stop` CLI, then calls
 * `dispatchSubspvTask` — the function `dispatch_subspv` uses — and asserts the new task lands in
 * `running` (not `waiting-slot`). The printed before/after ledgers are the PR's transcript.
 */
async function testStopFreesTheSlotForDispatch() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    const task = id => ({
      id,
      project: 'tools/alpha',
      thread: 'main',
      goal: 'g',
      acceptance: 'a',
      createdAt: `2026-12-05T00:00:0${id.slice(-1)}.000Z`,
      requestedBy: 'spv',
    })
    for (const id of ['task-0001', 'task-0002', 'task-0003']) {
      await dispatchSubspvTask({ root: paths.subspvRoot, spvProject: 'tools/alpha', task: task(id) })
    }
    const before = await ledgerOf(paths)
    process.stdout.write(`# stop->dispatch transcript: ledger before = ${JSON.stringify({ running: before.running, waiting: before.waiting })}\n`)
    check(
      'the fixture fills both slots and parks a third task',
      JSON.stringify(before.running) === JSON.stringify(['task-0001', 'task-0002']) && JSON.stringify(before.waiting) === JSON.stringify(['task-0003']),
      JSON.stringify(before),
    )
    const manager = await fakeManager(box)
    const stop = stopCli(box, { PATH: `${manager.bin}:${process.env.PATH}` })
    check('the real stop exits 0', stop.status === 0, `${stop.status}: ${stop.stdout}`)
    const after = await ledgerOf(paths)
    process.stdout.write(`# stop->dispatch transcript: ledger after  = ${JSON.stringify({ running: after.running, waiting: after.waiting })}\n`)
    const dispatched = await dispatchSubspvTask({ root: paths.subspvRoot, spvProject: 'tools/alpha', task: task('task-0004') })
    process.stdout.write(`# stop->dispatch transcript: dispatch = ${JSON.stringify({ id: dispatched.id, slot: dispatched.slot })}\n`)
    const final = await ledgerOf(paths)
    process.stdout.write(`# stop->dispatch transcript: ledger final  = ${JSON.stringify({ running: final.running, waiting: final.waiting })}\n`)
    check('a task dispatched right after stop takes a real slot, never waiting-slot', dispatched.slot === 'queued-to-subspv', JSON.stringify(dispatched))
    check('the freed slot is filled without a promotion wait', final.running.includes('task-0004'), JSON.stringify(final))
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/** Release frees the slot AND promotes the waiting task at once when the global budget has room again. */
/**
 * The third review's promotion count: releasing two slots must promote two tasks, not one.
 *
 * A release of two running tasks frees two slots at once; promoting only once left `waiting` holding a
 * task while `running` was already empty, so the queue had room but the task sat there. The ledger here
 * is the `deployment add` layout (queue under the entry, ledger under the SPV state dir).
 */
async function testStopPromotesEveryFreedSlot() {
  const box = await sandbox()
  try {
    const { queueRoot } = await registryOfQueueElsewhere(box)
    const paths = pathsOf(box)
    const task = id => ({
      id,
      project: 'tools/alpha',
      thread: 'main',
      goal: 'g',
      acceptance: 'a',
      createdAt: `2026-12-05T00:00:0${id.slice(-1)}.000Z`,
      requestedBy: 'spv',
    })
    for (const id of ['task-0001', 'task-0002', 'task-0003', 'task-0004']) {
      await dispatchSubspvTask({ root: queueRoot, spvProject: 'tools/alpha', task: task(id), stateFile: paths.statePath })
    }
    const queued = await ledgerOf(paths)
    check(
      'the fixture really has two running and two waiting',
      JSON.stringify(queued.running) === JSON.stringify(['task-0001', 'task-0002']) && JSON.stringify(queued.waiting) === JSON.stringify(['task-0003', 'task-0004']),
      JSON.stringify(queued),
    )
    const manager = await fakeManager(box)
    const stop = stopCli(box, { PATH: `${manager.bin}:${process.env.PATH}` })
    check('the stop exits 0', stop.status === 0, `${stop.status}: ${stop.stdout}`)
    check(
      'the stop claims both promotions',
      /OK: promoted the waiting task task-0003/.test(stop.stdout) && /OK: promoted the waiting task task-0004/.test(stop.stdout),
      stop.stdout,
    )
    const ledger = await ledgerOf(paths)
    check(
      'both freed slots are filled',
      JSON.stringify(ledger.running) === JSON.stringify(['task-0003', 'task-0004']) && JSON.stringify(ledger.waiting) === JSON.stringify([]),
      JSON.stringify(ledger),
    )
    const pending = (await readdir(join(queueRoot, 'pending'))).filter(name => name.endsWith('.json')).sort()
    check('the two promoted tasks are what is left to feed', JSON.stringify(pending) === JSON.stringify(['task-0003.json', 'task-0004.json']), JSON.stringify(pending))
    check('no second ledger was written under the queue', !existsSync(join(queueRoot, 'state.json')), 'queue state.json must not exist')
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testStopPromotesTheWaitingTask() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    await writeLedger(paths, {
      spvProject: 'tools/alpha',
      running: ['task-0001'],
      waiting: ['task-0002'],
      tasks: {
        'task-0001': { project: 'tools/alpha', file: null, createdAt: '2026-12-05T00:00:00.000Z', state: 'processing' },
        'task-0002': { project: 'tools/alpha', file: null, createdAt: '2026-12-05T00:00:30.000Z', state: 'waiting-slot' },
      },
    })
    const manager = await fakeManager(box)
    const stop = stopCli(box, { PATH: `${manager.bin}:${process.env.PATH}` })
    check('the released slot promotes the waiting task at once', stop.status === 0 && /OK: promoted the waiting task task-0002 into the freed slot/.test(stop.stdout), `${stop.status}: ${stop.stdout}`)
    const after = await ledgerOf(paths)
    check(
      'the promoted task holds the freed slot and the waiting list is empty',
      JSON.stringify(after.running) === JSON.stringify(['task-0002']) &&
        JSON.stringify(after.waiting) === JSON.stringify([]) &&
        after.tasks['task-0002'].state === 'queued-to-subspv',
      JSON.stringify(after),
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * The three degenerate stop paths: no host at all, a corrupt ledger, and a missing ledger. None may throw,
 * none may create `state.json`, and the "nothing to stop" path must still release what it owns.
 */
async function testStopWithoutHostOrLedger() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    const env = envFor(box)
    const manager = await fakeManager(box)
    const envPath = { PATH: `${manager.bin}:${process.env.PATH}` }

    // No overlay and no host record: the early-return path, but the owned assignment is still released.
    await writeLedger(paths, {
      running: ['task-0009'],
      waiting: [],
      tasks: { 'task-0009': { project: 'tools/alpha', file: null, createdAt: '2026-12-05T00:00:00.000Z', state: 'processing' } },
    })
    const bare = stopCli(box, envPath)
    check('a stop with no host says there is nothing to stop', bare.status === 0 && /has no overlay .*; nothing to stop/.test(bare.stdout), `${bare.status}: ${bare.stdout}`)
    check('the nothing-to-stop path still releases the owned assignment', /OK: released assignment task-0009/.test(bare.stdout), bare.stdout)
    const bareLedger = await ledgerOf(paths)
    check('the released assignment is done in the ledger', bareLedger.tasks['task-0009'].state === 'done' && bareLedger.running.length === 0, JSON.stringify(bareLedger))

    // A corrupt ledger: read as empty (with the existing warning) and left byte-for-byte alone, because
    // nothing in it is provably ours. It must not throw and must not rewrite the damaged file.
    await writeFile(paths.statePath, '{not json')
    const corrupt = stopCli(box, envPath)
    check('a corrupt ledger does not stop the command', corrupt.status === 0, `${corrupt.status}: ${corrupt.stdout}${corrupt.stderr}`)
    check('a corrupt ledger is not rewritten destructively', (await readFile(paths.statePath, 'utf8')) === '{not json', corrupt.stdout)

    // A missing ledger: nothing to release, and nothing may be created.
    await rm(paths.statePath, { force: true })
    const empty = stopCli(box, envPath)
    check('a stop with no ledger exits 0', empty.status === 0, `${empty.status}: ${empty.stdout}`)
    check('a stop with no ledger creates no state.json', !existsSync(paths.statePath), empty.stdout)
    assert.equal(env.WHEELCHAIR_AGENT_HOME, box.data)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * The record names a live pid that is not the listener, and the port is genuinely held: status says stale
 * (with both pids), and start moves to another port instead of launching onto the held one.
 */
async function testStartLeavesAHeldStalePort() {
  const box = await sandbox()
  let holder = null
  let bystander = null
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    await mkdir(dirname(paths.overlay), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3131\n')
    holder = await startHolder(box, 3131, paths.overlay)
    bystander = spawnTracked(process.execPath, ['-e', 'setTimeout(()=>{},120000) // intentional delay: bystander lifetime'], { stdio: 'ignore' }, 'subspv stale record bystander')
    await new Promise((done, fail) => {
      bystander.once('spawn', done)
      bystander.once('error', fail)
    })
    await writeLedger(paths, { running: [] })
    await writeHost(paths, { state: 'running', pid: bystander.pid, port: 3131, startedAt: null })

    const stale = statusCli(box)
    check('a live pid that is not the listener is stale', stale.status === 1 && /port 3131 stale/.test(stale.stdout), `${stale.status}: ${stale.stdout}`)
    check(
      'the stale line names both pids',
      new RegExp(`pid ${bystander.pid} is alive, but pid ${holder.pid} holds port 3131`).test(stale.stdout),
      stale.stdout,
    )

    const manager = await fakeManager(box)
    const started = startCli(box, { PATH: `${manager.bin}:${process.env.PATH}` })
    const picked = /picked port (\d+) \(3100-3199\)/.exec(started.stdout)
    check('start leaves a still-held port', started.status === 0 && picked !== null && Number(picked[1]) !== 3131, `${started.status}: ${started.stdout}`)
    const hostRecord = await hostRecordOf(paths)
    check(
      'the record moves to the port start picked',
      picked !== null && hostRecord.port === Number(picked[1]) && overlayPort(paths.overlay) === Number(picked[1]),
      `${JSON.stringify(hostRecord)} overlay=${overlayPort(paths.overlay)}`,
    )
  } finally {
    await killAndWait(holder)
    await killAndWait(bystander)
    await rm(box.base, { recursive: true, force: true })
  }
}

/** A real listener that answers: status says running; after it is killed the same record says stale. */
async function testRunningThenStale() {
  const box = await sandbox()
  let holder = null
  try {
    await registryOf(box)
    const paths = pathsOf(box)
    await mkdir(dirname(paths.log), { recursive: true })
    await mkdir(dirname(paths.overlay), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3137\n')
    holder = await startHolder(box, 3137, paths.overlay)
    await writeFile(paths.log, 'ready: http://127.0.0.1:3137/?token=lifecycle\n')
    await writeLedger(paths, { running: [] })
    await writeHost(paths, { state: 'running', pid: holder.pid, port: 3137, startedAt: null })
    await writeFreshHeartbeat(box, { pid: holder.pid })
    const seam = { SPV_INSTALL_PANEL_HOLDER: String(holder.pid) }

    const running = statusCli(box, seam)
    check('a live recorded pid that answers is running', running.status === 0 && /port 3137 running \(pid \d+\)/.test(running.stdout), `${running.status}: ${running.stdout}`)
    check('the running line reports the real check', /check: http 200/.test(running.stdout), running.stdout)
    const runningJson = statusJsonOf(statusCli(box, seam, ['--json']))
    check('running JSON says running', runningJson.state === 'running' && runningJson.check === 200 && runningJson.record?.pid === holder.pid, JSON.stringify(runningJson))

    // The 12-05 shape: the process lives and the port answers, but the consumer never mounted, so no
    // heartbeat exists. Everything else is still green, which is exactly why this needs its own evidence.
    const beatFile = join(subspvRootOf({ stateDir: deploymentStateDirOf(box) }), 'heartbeat.json')
    await rm(beatFile, { force: true })
    const crippled = statusCli(box, seam)
    check(
      'a live answering host with no heartbeat is stale, never running',
      crippled.status === 1 && /port 3137 stale/.test(crippled.stdout),
      `${crippled.status}: ${crippled.stdout}`,
    )
    check(
      'the crippled note says the plugins never mounted and names the missing file',
      /the host answers but its subspv plugins never mounted \(no heartbeat at .*heartbeat\.json\)/.test(crippled.stdout),
      crippled.stdout,
    )
    check(
      'the crippled fix is stop-then-start, because a second host cannot take the port',
      /fix: "subspv stop --project tools\/alpha" then "subspv start --project tools\/alpha"; a second host cannot take port 3137/.test(crippled.stdout),
      crippled.stdout,
    )
    const crippledJson = statusJsonOf(statusCli(box, seam, ['--json']))
    check(
      'crippled JSON says stale and marks the cause',
      crippledJson.state === 'stale' && crippledJson.crippled === true && /never mounted/.test(crippledJson.reason),
      JSON.stringify(crippledJson),
    )
    // A stale heartbeat is the same verdict, with its age in the reason.
    await writeFreshHeartbeat(box, { pid: holder.pid, at: new Date(Date.now() - 60_000).toISOString() })
    const oldBeat = statusCli(box, seam)
    check(
      'a heartbeat older than 15s is stale and says how old it is',
      oldBeat.status === 1 && /its last heartbeat was 1m 0\ds ago/.test(oldBeat.stdout),
      `${oldBeat.status}: ${oldBeat.stdout}`,
    )
    // A heartbeat from another project is not evidence for this host.
    await writeFreshHeartbeat(box, { pid: holder.pid, project: 'tools/beta' })
    const foreignBeat = statusCli(box, seam)
    check(
      'a heartbeat for another project is stale, not running',
      foreignBeat.status === 1 && /its heartbeat is for project tools\/beta, not tools\/alpha/.test(foreignBeat.stdout),
      `${foreignBeat.status}: ${foreignBeat.stdout}`,
    )
    await writeFreshHeartbeat(box, { pid: holder.pid })

    await killAndWait(holder)
    holder = null
    const stale = statusCli(box, seam)
    check('killing the host turns the same record stale', stale.status === 1 && /port 3137 stale/.test(stale.stdout), `${stale.status}: ${stale.stdout}`)
    check('the stale line says the pid is gone', /the recorded pid \d+ is gone/.test(stale.stdout), stale.stdout)
    const staleJson = statusJsonOf(statusCli(box, seam, ['--json']))
    check('stale JSON never says running', staleJson.state === 'stale', JSON.stringify(staleJson))

    const manager = await fakeManager(box)
    const stop = stopCli(box, { ...seam, PATH: `${manager.bin}:${process.env.PATH}` })
    check('stop after a killed host clears the record', stop.status === 0 && /OK: cleared a stale record/.test(stop.stdout), `${stop.status}: ${stop.stdout}`)
    check('no host record survives the stop', !existsSync(paths.hostPath))
  } finally {
    await killAndWait(holder)
    await rm(box.base, { recursive: true, force: true })
  }
}

/* ---------------------------------------------------------------- start persistence */

/**
 * `subspv start` must record the port it picked, so a later `status` (and a restart) sees a configured
 * port instead of "auto". The manager is replaced with a fake `python3` on PATH: production renders the
 * overlay and then runs `commands/superagent-service.py`, so the fake both proves the overlay was written
 * and keeps this test from booting dsh or binding a real port.
 *
 * The fake also records the SUBSPV host environment into a separate file. The argv log stays exactly
 * `"$*"` per call (byte-compatible with the assertions above); env is a second, independent file, because
 * a host started without it gets `!!js process.env.*` = undefined in its overlay.
 */
async function fakeManager(box) {
  const bin = join(box.base, 'fake-bin')
  await mkdir(bin, { recursive: true })
  const log = join(box.base, 'manager.log')
  const envLog = join(box.base, 'manager.env')
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
    // `>` per call: testStartRecordsItsPort starts the manager three times and only the last call's
    // environment matters. Four names are `host.SUBSPV_ENV`'s contract.
    `printf '%s\\n' "WHEELCHAIR_SUBSPV_PROJECT=\${WHEELCHAIR_SUBSPV_PROJECT-}" > ${JSON.stringify(envLog)}`,
    `printf '%s\\n' "WHEELCHAIR_SUBSPV_STATE_DIR=\${WHEELCHAIR_SUBSPV_STATE_DIR-}" >> ${JSON.stringify(envLog)}`,
    `printf '%s\\n' "WHEELCHAIR_SUBSPV_PORT=\${WHEELCHAIR_SUBSPV_PORT-}" >> ${JSON.stringify(envLog)}`,
    `printf '%s\\n' "WHEELCHAIR_SUBSPV_SYS_PROMPT=\${WHEELCHAIR_SUBSPV_SYS_PROMPT-}" >> ${JSON.stringify(envLog)}`,
    'exit 0',
  ].join('\n')
  await writeFile(join(bin, 'python3'), `${script}\n`, { mode: 0o755 })
  return { bin, log, envLog }
}

/** Parse the `KEY=value` dump a fake child writes; absent names stay absent instead of becoming `undefined`. */
function envValuesOf(text) {
  const values = {}
  for (const line of String(text).split('\n')) {
    const index = line.indexOf('=')
    if (index <= 0) continue
    values[line.slice(0, index)] = line.slice(index + 1)
  }
  return values
}

/** A fake `dsh` for the `--foreground` path: record the two host env values, then exit 0 (never boot dsh). */
async function fakeDsh(box) {
  const file = join(box.base, 'fake-dsh', 'dsh')
  await mkdir(dirname(file), { recursive: true })
  const envLog = join(box.base, 'foreground.env')
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "WHEELCHAIR_SUBSPV_PROJECT=\${WHEELCHAIR_SUBSPV_PROJECT-}" > ${JSON.stringify(envLog)}`,
    `printf '%s\\n' "WHEELCHAIR_SUBSPV_STATE_DIR=\${WHEELCHAIR_SUBSPV_STATE_DIR-}" >> ${JSON.stringify(envLog)}`,
    'exit 0',
  ].join('\n')
  await writeFile(file, `${script}\n`, { mode: 0o755 })
  return { file, envLog }
}

function startCli(box, extra = {}, words = []) {
  return spawnSync(process.execPath, [CLI, 'subspv', 'start', '--project', 'tools/alpha', ...words], {
    cwd: box.base,
    env: { ...envFor(box), ...extra },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

async function testStartRecordsItsPort() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const fake = await fakeManager(box)
    const env = { PATH: `${fake.bin}:${process.env.PATH ?? ''}` }
    const first = startCli(box, env)
    check('start exits 0 through the fake manager', first.status === 0, `${first.status}: ${first.stderr}`)
    check('start says which port it picked in the reserved block', /picked port (3[1-9]\d\d) \(3100-3199\)/.test(first.stdout), first.stdout)
    const picked = Number(/picked port (3[1-9]\d\d) \(3100-3199\)/.exec(first.stdout)?.[1])
    const paths = host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    check('the picked port lands in the overlay', overlayPort(paths.overlay) === picked, String(overlayPort(paths.overlay)))
    const recorded = await readFile(paths.overlay, 'utf8')
    check('the recorded port is literal, not an environment fallback', new RegExp(`port:\\s*${picked}\\b`).test(recorded) && !recorded.includes('!!js Number(process.env'), recorded)
    const managerLog = await readFile(fake.log, 'utf8')
    check('the manager was asked for that exact port', managerLog.includes(`--port ${picked}`), managerLog)

    const second = startCli(box, env)
    check('a second start reuses the recorded port', /reusing the recorded port (3[1-9]\d\d)/.test(second.stdout) && overlayPort(paths.overlay) === picked, second.stdout)
    const again = startCli(box, env, ['--port', '3188'])
    check('an explicit --port overrides and is recorded', /using the port from --port: 3188/.test(again.stdout) && overlayPort(paths.overlay) === 3188, again.stdout)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/* ---------------------------------------------------------------- start passes the host env */

/**
 * The per-project overlay's plugin rows are `!!js process.env.<NAME>`, so the host only has a project when
 * the CLI hands its env to the service manager. This is the regression for the bug where the *normal*
 * start path spawned the manager without `env`: `subspv-watch` mounted with an empty project, both plugins
 * logged errors and the queue was never consumed. The stateDir assertion is also an oracle: the queue the
 * consumer derives from the recorded env must be the queue dispatch writes. No real host runs here; the
 * fake manager only records.
 */
async function testStartPassesHostEnv() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const fake = await fakeManager(box)
    const env = { PATH: `${fake.bin}:${process.env.PATH ?? ''}` }
    const result = startCli(box, env)
    check('start exits 0 through the fake manager', result.status === 0, `${result.status}: ${result.stderr}`)

    const recorded = envValuesOf(await readFile(fake.envLog, 'utf8'))
    const paths = host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    // The env carries the project NAME the registry resolved (`tools/alpha`); the plugin itself turns that
    // name into the checkout with `projectCheckout` (it refuses a bare name only when it is unregistered).
    const resolved = host.resolveSubspvProject('tools/alpha', { env: envFor(box) })
    check(
      'the manager receives the resolved subspv project',
      resolved.project !== '' &&
        recorded.WHEELCHAIR_SUBSPV_PROJECT === resolved.project &&
        writch.projectCheckout(recorded.WHEELCHAIR_SUBSPV_PROJECT, { env: envFor(box) }) ===
          writch.projectCheckout('tools/alpha', { env: envFor(box) }),
      JSON.stringify(recorded),
    )
    // The value is the deployment's SPV stateDir — the parent of the queue, not the queue root itself:
    // `subspv-consumer`/`subspv-tools` join `subspv` onto it and `subspv-watch` appends `subspv` for its
    // ledger, while dispatch writes the queue from the same entry's stateDir.
    const stateDir = recorded.WHEELCHAIR_SUBSPV_STATE_DIR
    check(
      'the manager receives the deployment state dir',
      stateDir === resolved.stateDir && resolved.stateDir !== '',
      JSON.stringify({ recorded, entry: resolved.stateDir }),
    )
    // Oracle: the queue the consumer derives from the recorded env must be exactly the queue dispatch
    // writes for this entry. Passing `paths.subspvRoot` here makes both sides disagree by one `subspv`.
    const dispatchQueue = subspvRootOf({ project: 'tools/alpha', entry: resolved })
    check(
      'the recorded state dir parents the dispatch queue',
      stateDir !== '' && join(stateDir, 'subspv') === dispatchQueue,
      `${JSON.stringify(stateDir)} + subspv vs ${dispatchQueue}`,
    )
    check(
      'the consumer would poll the dispatch queue',
      stateDir !== '' && consumerQueueRoot({ stateDir }) === dispatchQueue,
      `${consumerQueueRoot({ stateDir })} vs ${dispatchQueue}`,
    )

    const overlay = await readFile(paths.overlay, 'utf8')
    check(
      'the overlay still reads the project and state dir from the host environment',
      /project:\s*!!js process\.env\.WHEELCHAIR_SUBSPV_PROJECT/.test(overlay) &&
        /stateDir:\s*!!js process\.env\.WHEELCHAIR_SUBSPV_STATE_DIR/.test(overlay),
      overlay,
    )
    // (c) Every `!!js process.env.<NAME>` the overlay reads must have a non-empty value in the manager
    // environment. An empty one is exactly the state that produced "both plugins log errors".
    const names = [...overlay.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1])
    const missing = [...new Set(names)].filter(name => String(recorded[name] ?? '').trim() === '')
    check(
      'every env name the overlay reads has a value in the manager environment',
      names.length > 0 && missing.length === 0,
      `missing: ${missing.join(', ') || '(none)'} in ${JSON.stringify(recorded)}`,
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * `--foreground` already passed `env` before the fix; keep it pinned so a later edit cannot drop it.
 * `DSH_BIN` is a fake executable: it records the two values and exits 0, so no real dsh session boots.
 */
async function testForegroundPassesHostEnv() {
  const box = await sandbox()
  try {
    await registryOf(box)
    const fake = await fakeDsh(box)
    const result = startCli(box, { DSH_BIN: fake.file }, ['--foreground'])
    check('foreground start exits 0 through the fake dsh', result.status === 0, `${result.status}: ${result.stderr}`)

    const recorded = envValuesOf(await readFile(fake.envLog, 'utf8'))
    const resolved = host.resolveSubspvProject('tools/alpha', { env: envFor(box) })
    check(
      'the foreground host receives the same project and state dir',
      recorded.WHEELCHAIR_SUBSPV_PROJECT === resolved.project &&
        recorded.WHEELCHAIR_SUBSPV_STATE_DIR === resolved.stateDir,
      JSON.stringify(recorded),
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/** A free recorded port must say so, and the probe seam must not be needed to see it. */
async function testStatusFreeWithoutHolder() {
  const box = await sandbox()
  try {
    const paths = host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    await mkdir(dirname(paths.overlay), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3131\n')
    const free = statusCli(box)
    check('a configured port nobody holds is free', free.status === 0 && /port 3131 free/.test(free.stdout), `${free.status}: ${free.stdout}`)
    check('a free port has no fix line and no holder', !/fix:|holder:/.test(free.stdout), free.stdout)
    const freeJson = statusJsonOf(statusCli(box, {}, ['--json']))
    check(
      'free JSON says configured and free',
      freeJson.port?.configured === true && freeJson.port?.free === true && freeJson.port?.port === 3131,
      JSON.stringify(freeJson),
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * `subspv status --json` must print one JSON document and nothing else, even when the stale-pending check
 * has news. Every note of that check goes to stderr in `--json` mode; the old code appended them to stdout
 * and broke `JSON.parse` for any script (position 546 in the review's reproduction).
 */
async function testStatusJsonStaysParseable() {
  const box = await sandbox()
  try {
    const paths = host.subspvPaths('tools/alpha', { env: envFor(box), dshHome: box.dsh })
    await mkdir(dirname(paths.overlay), { recursive: true })
    await writeFile(paths.overlay, '- id: webserver\n  config:\n    port: 3133\n')
    // A task stuck well past the threshold, so the check has a real note to emit.
    const task = {
      id: 'task-0001',
      project: 'tools/alpha',
      thread: 'main',
      goal: 'g',
      acceptance: 'a',
      createdAt: '2026-01-01T00:00:00.000Z',
      requestedBy: 'spv',
    }
    await dispatchSubspvTask({ root: paths.subspvRoot, spvProject: 'tools/alpha', task })
    const result = statusCli(box, {}, ['--json'])
    check('status --json exits 0 for a free port', result.status === 0, `${result.status}: ${result.stdout}${result.stderr}`)
    let parsed = null
    let parseError = null
    try {
      parsed = JSON.parse(String(result.stdout).trim())
    } catch (error) {
      parseError = error.message
    }
    check('status --json prints one parseable JSON document', parseError === null && parsed !== null, `${parseError}: ${result.stdout}`)
    check('the JSON still carries the lifecycle word', parsed?.state !== undefined, String(result.stdout))
    check('the stale note is on stderr, not mixed into the JSON', /pending task task-0001/.test(result.stderr), `stderr=${result.stderr}`)
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

/**
 * The second review's other half: `subspv status` must read the deployment's real queue too.
 *
 * With the queue at `<entry.stateDir>/subspv`, passing the ledger dir made the stale check find
 * nothing, so `status` was silent while the liveness round (which resolves the entry) reported. Both
 * halves must see the same task.
 */
async function testStatusReadsTheDeploymentQueue() {
  const box = await sandbox()
  try {
    const { queueRoot } = await registryOfQueueElsewhere(box)
    const paths = pathsOf(box)
    const task = {
      id: 'task-0001',
      project: 'tools/alpha',
      thread: 'main',
      goal: 'g',
      acceptance: 'a',
      createdAt: '2026-01-01T00:00:00.000Z',
      requestedBy: 'spv',
    }
    await dispatchSubspvTask({ root: queueRoot, spvProject: 'tools/alpha', task, stateFile: paths.statePath })
    const result = statusCli(box, {}, ['--json'])
    check('status --json exits 0 with a task stuck in the real queue', result.status === 0, `${result.status}: ${result.stdout}${result.stderr}`)
    let parsed = null
    try {
      parsed = JSON.parse(String(result.stdout).trim())
    } catch (error) {
      parsed = null
    }
    check('status --json still prints one parseable document', parsed !== null, result.stdout)
    check(
      'the stale note comes from the deployment queue, not silence',
      /pending task task-0001/.test(result.stderr),
      `stderr=${result.stderr}`,
    )
  } finally {
    await rm(box.base, { recursive: true, force: true })
  }
}

async function testTemplateHygiene() {
  for (const name of ['wca-subspv.package.json', 'wca-subspv.patch.yml']) {
    const text = await readFile(join(TEMPLATE_DIR, name), 'utf8')
    check(`template ${name} has no machine-specific path`, !text.includes('/home/'), name)
  }
  const manifest = JSON.parse(await readFile(join(TEMPLATE_DIR, 'wca-subspv.package.json'), 'utf8'))
  check('the subspv profile is a dsh profile', manifest.name === 'dsh-profile-wca-subspv', manifest.name)
  check('the subspv profile pins no account id', !JSON.stringify(manifest).includes('COMMANDCODE_API_KEY_3'))
}

async function main() {
  assert.ok(existsSync(join(TEMPLATE_DIR, 'wca-subspv.package.json')), 'the wca-subspv template is missing')
  await testTemplateHygiene()
  await testProfileTemplate()
  await testResolveSession()
  await testPromptRequest()
  await testAssistantTexts()
  await testWatchCreatesOnce()
  await testWatchAdoptsRecorded()
  await testWatchAdoptsNewest()
  await testWatchRetriesWriterHeldOnBind()
  await testWatchWriterHeldTwiceThrows()
  await testWatchNeedsProject()
  await testWatchAsk()
  await testWatchAskTimeout()
  await testPaths()
  await testPort()
  await testOverlay()
  await testResolveProject()
  await testServiceArgs()
  await testHostState()
  await testPidReuseAndHeartbeat()
  await testSessionIdOf()
  testParseArgv()
  await testOverlayPort()
  await testStatusWithoutPort()
  await testStaleRecordLifecycle()
  await testStopReleasesOwnSlots()
  await testReleaseKeepsTheReportPath()
  await testReleasedClaimIsNeverRefed()
  await testReleaseUsesTheDeploymentQueueRoot()
  await testStopPromotesEveryFreedSlot()
  await testStopPromotesTheWaitingTask()
  await testStopFreesTheSlotForDispatch()
  await testStopWithoutHostOrLedger()
  await testStartLeavesAHeldStalePort()
  await testRunningThenStale()
  await testStatusFreeWithoutHolder()
  await testStatusJsonStaysParseable()
  await testStatusReadsTheDeploymentQueue()
  await testStartRecordsItsPort()
  await testStartPassesHostEnv()
  await testForegroundPassesHostEnv()
  process.stdout.write(`\n${PASS} passed, ${FAIL} failed\n`)
  process.exitCode = FAIL === 0 ? 0 : 1
}

try {
  await main()
} catch (error) {
  process.stderr.write(`not ok: ${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  for (const base of SANDBOXES) await rm(base, { recursive: true, force: true }).catch(() => {})
}
