#!/usr/bin/env node
/**
 * `deployment prompts`：把每份部署的 dsh-superagent `append.orchestrator` / `append.worker` 指向它自己那份
 * 安装好的角色提示词。
 *
 * 断言（与 INSTRUCTIONS/4_agent.md:107-108 的加载表对应）：
 *   1. 缺失时两份都写入，且与 `<preset>/sys-prompts/` 的文件逐字节相同；
 *   2. 第二次运行幂等：不发 PUT，只打印 `note:`；
 *   3. 手改过、又不是我们上次写的，就保留手改并打印 `hand-edited`；`--force` 才覆盖；
 *   4. 409 时重读一次再试一次；连续 409 就失败并提示重跑；
 *   5. `--check` 只读：缺失/过期/手改 → exit 1；一致 → exit 0；
 *   6. tools/* 与 research/* 选各自的文件；两个角色互不牵连；
 *   7. 记录文件 `records/prompts-append.json` 记下写入的 sha256；
 *   8. doctor 的 `prompts.append` 用同一判定：一致 PASS，不一致 FAIL 并给出修法。
 *
 * 这个测试同时是「手改保护」的反向证明：`hand-edited` 用例断言服务器没有收到 PUT，
 * 所以把 `planAppend` 改回「直接覆盖」会让本文件变红。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  APPEND_RECORD_FILE,
  planAppend,
  projectKindOf,
  promptFileName,
  readAppendRecord,
  runDeploymentPrompts,
} from '../src/spv/deployment-prompts.js'
import { execFileTracked } from './lib/hygiene.mjs'
import { CHECKS } from '../src/shared/doctor/checks/prompts.js'
import { upsertDeployment } from '../src/shared/deployments.js'

const ROOT = new URL('..', import.meta.url).pathname
const exec = execFileTracked
const KINDS = ['proj-dev', 'research-task']
const ROLES = ['orchestrator', 'worker']

let failures = 0
let checks = 0
async function test(name, fn) {
  checks += 1
  try {
    await fn()
    process.stdout.write(`PASS ${name}\n`)
  } catch (error) {
    failures += 1
    process.stdout.write(`FAIL ${name}\n  ${error?.stack ?? error}\n`)
  }
}

function promptText(kind, role) {
  // The trailing spaces and the literal `{{…}}`/`$(pwd)` prove the copy is byte-identical and never interpolated.
  return `# ${kind} ${role}\n\nAppended after the native prompt.  \nKeep {{not-a-variable}} and $(pwd) literal.\n`
}

/** 一个沙箱：安装好的 preset、数据根和一份（或两份）注册部署。 */
function makeBox(projects = ['tools/demo']) {
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-prompts-'))
  const data = join(home, 'data')
  const dsh = join(home, 'dsh')
  // The CLI resolves prompts from the installed preset (`$DSH_HOME/.agent-presets/spv`), so the sandbox
  // uses that layout instead of a scratch directory.
  const preset = join(dsh, '.agent-presets', 'spv')
  const dir = join(preset, 'sys-prompts')
  mkdirSync(dir, { recursive: true })
  mkdirSync(data, { recursive: true })
  for (const kind of KINDS) for (const role of ROLES) writeFileSync(join(dir, promptFileName(kind, role)), promptText(kind, role))
  const env = { ...process.env, WHEELCHAIR_AGENT_HOME: data, DSH_HOME: dsh }
  return { home, data, dsh, preset, dir, env, projects, entries: [], cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

function register(box, port) {
  for (const project of box.projects) {
    const slug = project.split('/').pop()
    const stateDir = join(box.data, 'state', slug)
    const entry = { project, stateDir, queueDir: join(stateDir, 'spv'), port, profile: 'wca' }
    upsertDeployment(entry, { env: box.env })
    box.entries.push(entry)
  }
}

/** 只实现 `deployment prompts` 用到的两个方法；`conflict` 用来复现面板的 revision 冲突。 */
async function fakeDeployment({ config, conflict = 'never', port }) {
  const state = { revision: 0, config, puts: 0, conflicted: false, port }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    if (request.url !== '/orchestrator/api/prompts') {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'not found' }))
      return
    }
    if (request.headers['x-orchestrator-request'] !== '1') {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'cross-origin request' }))
      return
    }
    if (request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ current: { revision: state.revision, config: state.config } }))
      return
    }
    if (request.method !== 'PUT') {
      response.writeHead(405, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'method not allowed' }))
      return
    }
    state.puts += 1
    const conflicting = conflict === 'always' || (conflict === 'once' && !state.conflicted)
    if (conflicting) {
      state.conflicted = true
      state.revision += 1
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: `Prompt version changed to ${state.revision}` }))
      return
    }
    if (body?.baseRevision !== state.revision) {
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: `Prompt version changed to ${state.revision}` }))
      return
    }
    state.config = body.config
    state.revision += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ revision: state.revision }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  state.port = server.address().port
  return {
    state,
    port: state.port,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function collector() {
  let text = ''
  return { out: { write: chunk => (text += String(chunk)) }, text: () => text }
}

function baseConfig() {
  return { communication: 'native communication', scope: 'native scope', delivery: 'native delivery', skills: {} }
}

await test('projectKindOf maps tools/ and research/ and refuses anything else', () => {
  assert.equal(projectKindOf('tools/wheelchair-agent'), 'proj-dev')
  assert.equal(projectKindOf('research/demo/'), 'research-task')
  assert.throws(() => projectKindOf('vendor/demo'), /cannot choose an appended system prompt for project "vendor\/demo"/)
  assert.throws(() => projectKindOf(''), /expected a project under tools\/ \(project development\) or research\/ \(research task\)/)
})

await test('planAppend distinguishes absent, current, stale and hand-edited', () => {
  assert.deepEqual(planAppend({ append: '', fileText: 'text\n' }), { action: 'write', state: 'absent' })
  assert.deepEqual(planAppend({ append: 'text\n', fileText: 'text\n' }), { action: 'skip', state: 'current' })
  assert.deepEqual(planAppend({ append: 'old\n', fileText: 'new\n', recorded: 'x' }), { action: 'skip', state: 'hand-edited' })
  assert.deepEqual(planAppend({ append: 'old\n', fileText: 'new\n', force: true }), { action: 'write', state: 'hand-edited' })
})

await test('writes both role files byte-identically and records their sha256', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out, presetRoot: box.preset }), 0)
    for (const role of ROLES) {
      const expected = readFileSync(join(box.dir, promptFileName('proj-dev', role)), 'utf8')
      assert.equal(audit.state.config.append[role], expected, `${role} append is the file verbatim`)
    }
    assert.match(text(), /wrote orchestrator append/)
    assert.match(text(), /wrote worker append/)
    const record = readAppendRecord({ env: box.env })
    assert.equal(record.file, join(box.data, 'records', APPEND_RECORD_FILE))
    assert.deepEqual(Object.keys(record.entries['tools/demo']).sort(), ROLES)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('a second run is idempotent and sends no PUT', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    await runDeploymentPrompts({ env: box.env, out: collector().out, presetRoot: box.preset })
    const puts = audit.state.puts
    const { out, text } = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out, presetRoot: box.preset }), 0)
    assert.equal(audit.state.puts, puts, 'no second write')
    assert.match(text(), /note: tools\/demo: orchestrator append is already current/)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('a hand-edited append is kept and never overwritten', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: { ...baseConfig(), append: { orchestrator: '# my own words\n' } }, port: 0 })
  register(box, audit.port)
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out, presetRoot: box.preset }), 0)
    assert.equal(audit.state.config.append.orchestrator, '# my own words\n', 'the hand edit survived')
    assert.equal(audit.state.puts, 1, 'only the worker was written')
    assert.match(text(), /hand-edited orchestrator append/)
    assert.match(text(), /--force to overwrite/)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('--force overwrites a hand edit and refreshes the record', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: { ...baseConfig(), append: { orchestrator: '# my own words\n' } }, port: 0 })
  register(box, audit.port)
  try {
    assert.equal(await runDeploymentPrompts({ env: box.env, out: collector().out, force: true, presetRoot: box.preset }), 0)
    const file = readFileSync(join(box.dir, promptFileName('proj-dev', 'orchestrator')), 'utf8')
    assert.equal(audit.state.config.append.orchestrator, file)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('a 409 is re-read and retried once', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), conflict: 'once', port: 0 })
  register(box, audit.port)
  try {
    assert.equal(await runDeploymentPrompts({ env: box.env, out: collector().out, presetRoot: box.preset }), 0)
    assert.equal(audit.state.puts, 2, 'one rejected attempt and one accepted retry')
    assert.equal(audit.state.config.append.worker, readFileSync(join(box.dir, promptFileName('proj-dev', 'worker')), 'utf8'))
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('two 409s fail with the rerun hint', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), conflict: 'always', port: 0 })
  register(box, audit.port)
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out, presetRoot: box.preset }), 1)
    assert.match(text(), /FAIL: tools\/demo: .*kept changing its prompt settings; rerun "wheelchair-agent deployment prompts"/)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('--check reports absent, current and stale and never writes', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    const absent = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out: absent.out, check: true, presetRoot: box.preset }), 1)
    assert.match(absent.text(), /tools\/demo: orchestrator append is absent; run "wheelchair-agent deployment prompts"/)
    assert.equal(audit.state.puts, 0, '--check never writes')

    await runDeploymentPrompts({ env: box.env, out: collector().out, presetRoot: box.preset })
    const current = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out: current.out, check: true, presetRoot: box.preset }), 0)
    assert.match(current.text(), /note: tools\/demo: orchestrator append is current/)

    // The installed file moves on (a reinstall): the append is ours but stale.
    writeFileSync(join(box.dir, promptFileName('proj-dev', 'orchestrator')), '# reinstall changed me\n')
    const stale = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out: stale.out, check: true, presetRoot: box.preset }), 1)
    assert.match(stale.text(), /tools\/demo: orchestrator append is stale/)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('research/* gets the research-task files and tools/* the proj-dev ones', async () => {
  const box = makeBox(['research/demo'])
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    assert.equal(await runDeploymentPrompts({ env: box.env, out: collector().out, presetRoot: box.preset }), 0)
    assert.equal(
      audit.state.config.append.orchestrator,
      readFileSync(join(box.dir, promptFileName('research-task', 'orchestrator')), 'utf8'),
    )
    assert.ok(audit.state.config.append.worker.includes('research-task worker'))
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('a missing installed prompt file fails with the install hint', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    rmSync(join(box.dir, promptFileName('proj-dev', 'worker')))
    const { out, text } = collector()
    assert.equal(await runDeploymentPrompts({ env: box.env, out, presetRoot: box.preset }), 1)
    assert.match(text(), /FAIL: tools\/demo: the installed prompt file .*proj-dev-worker-sys-prompts\.md is missing; run "bash install\.sh --project tools\/demo"/)
    assert.equal(audit.state.puts, 0)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('the two doctor checks pass when aligned and fail independently on drift', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    const orchestrator = CHECKS.find(item => item.id === 'prompts.append.orchestrator')
    const worker = CHECKS.find(item => item.id === 'prompts.append.worker')
    assert.ok(orchestrator && worker, 'both role checks are registered')
    assert.equal(orchestrator.source.file, 'INSTRUCTIONS/4_agent.md')
    assert.match(orchestrator.source.quote, /orchestrator根据不同任务类型由前到后加载/)
    assert.equal(worker.source.file, 'INSTRUCTIONS/4_agent.md')
    assert.match(worker.source.quote, /worker根据不同任务类型由前到后加载/)
    await runDeploymentPrompts({ env: box.env, out: collector().out, presetRoot: box.preset })
    assert.equal((await orchestrator.run({ env: box.env, presetRoot: box.preset })).status, 'pass')
    assert.equal((await worker.run({ env: box.env, presetRoot: box.preset })).status, 'pass')
    audit.state.config = { ...audit.state.config, append: { ...audit.state.config.append, worker: '# drift\n' } }
    const drifted = await worker.run({ env: box.env, presetRoot: box.preset })
    assert.equal(drifted.status, 'fail')
    assert.match(drifted.finding, /tools\/demo: worker append is hand-edited/)
    assert.match(drifted.finding, /run "wheelchair-agent deployment prompts"/)
    assert.equal(
      (await orchestrator.run({ env: box.env, presetRoot: box.preset })).status,
      'pass',
      'an orchestrator check does not fail because the worker append drifted',
    )
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('the doctor check fails when the installed preset predates the role prompt files', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    const check = CHECKS.find(item => item.id === 'prompts.append.worker')
    rmSync(join(box.dir, promptFileName('proj-dev', 'worker')))
    const stale = await check.run({ env: box.env, presetRoot: box.preset })
    assert.equal(stale.status, 'fail')
    assert.match(stale.finding, /the installed preset is missing a role prompt file/)
    assert.match(stale.finding, /rerun install\.sh --project <project>/)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

await test('the CLI exposes the prompts verb and --check exit codes', async () => {
  const box = makeBox()
  const audit = await fakeDeployment({ config: baseConfig(), port: 0 })
  register(box, audit.port)
  try {
    const help = await exec(process.execPath, [join(ROOT, 'bin', 'wheelchair-agent.mjs'), 'deployment', '--help'], { env: box.env })
    assert.match(help.stdout, /prompts \[--project <p>\] \[--check\] \[--force\]/)

    const runCli = () =>
      exec(process.execPath, [join(ROOT, 'bin', 'wheelchair-agent.mjs'), 'deployment', 'prompts', '--check'], { env: box.env })
    await assert.rejects(runCli(), error => error.code === 1 && /append is absent/.test(error.stdout))
    await exec(process.execPath, [join(ROOT, 'bin', 'wheelchair-agent.mjs'), 'deployment', 'prompts'], { env: box.env })
    const ok = await runCli()
    assert.match(ok.stdout, /append is current/)
  } finally {
    await audit.close()
    box.cleanup()
  }
})

process.stdout.write(`\n${checks - failures} passed, ${failures} failed\n`)
if (failures > 0) process.exitCode = 1
