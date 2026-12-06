#!/usr/bin/env node
/**
 * `deployment github`：把每份部署的 `source:github` 指向它自己的项目仓库。
 *
 * 断言（对应 INSTRUCTIONS/4_agent.md 的「worker在哪个subspv项目就是哪个仓」）：
 *   1. 已对齐：0 次 PUT，只打印 `note:`（幂等）；
 *   2. 漂移：只改 `config.repository`，cli / pollSeconds / failuresBeforeError / observe* 原样带回；
 *   3. `enabled: false` 的 source 不碰、不打开，只打一行 note；
 *   4. `--check` 只读：漂移 exit 1，且逐条给出「github repository is X, this deployment is Y」的修法；
 *   5. 409 时重读 revision 再试一次；连续 409 失败并提示重跑；
 *   6. `deployment setup` 复用同一段对齐逻辑（一次 PUT，其余字段保留）；
 *   7. doctor 的 `deploy.github-repository` 用同一判定：对齐 PASS、漂移 FAIL、源关闭/没有源跳过、
 *      面板不可达 WARN、依据原句不在时 WARN 提示「依据已变更」。
 *
 * 这个文件同时是「只写 repository、保留其它字段」的反向证明：把写回时的 `{...config}` 去掉，
 * 「preserves every other field」用例就会变红。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listDeployments, upsertDeployment } from '../src/shared/deployments.js'
import { setupDeployment } from '../src/spv/deployment-setup.js'
import {
  auditDeploymentGithub,
  ensureGithubRepository,
  runDeploymentGithub,
} from '../src/spv/deployment-github.js'
import { CHECKS } from '../src/shared/doctor/checks/instructions.js'
import { execFileTracked } from './lib/hygiene.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const CLI = join(ROOT, 'bin', 'wheelchair-agent.mjs')
const GITHUB_RULE_ANCHOR = 'worker在哪个subspv项目就是哪个仓'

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

/** 一个沙箱：独立的数据根、dsh home 和注册表。 */
function makeBox() {
  const home = mkdtempSync(join(tmpdir(), 'wheelchair-agent-github-'))
  const data = join(home, 'data')
  const dsh = join(home, 'dsh')
  mkdirSync(data, { recursive: true })
  const env = { ...process.env, WHEELCHAIR_AGENT_HOME: data, DSH_HOME: dsh }
  return { home, data, dsh, env, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

/** 注册一份部署；`repository` 是注册表记录的目标。 */
function register(box, { project = 'tools/alpha', port, repository = 'nihaoWX/alpha' }) {
  const slug = project.split('/').pop()
  const stateDir = join(box.data, 'state', slug)
  upsertDeployment({ project, stateDir, queueDir: join(stateDir, 'spv'), port, profile: 'wca', repository }, { env: box.env })
}

function collector() {
  let text = ''
  return { out: { write: chunk => (text += String(chunk)) }, text: () => text }
}

function baseValue(overrides = {}) {
  return {
    enabled: true,
    config: {
      repository: 'nihaoWX/bioagentforge',
      cli: '/bin/sh',
      pollSeconds: 45,
      failuresBeforeError: 4,
      observe: { user: true, document: true },
      ...overrides,
    },
  }
}

/**
 * 一个只实现 settings 路由的假面板；`conflict` 复现面板的 revision 冲突。
 * 返回的 `state` 让用例断言 PUT 次数与写回的 body，`calls` 记下每个请求。
 */
async function fakePanel({ value = baseValue(), conflict = 'never', withSource = true } = {}) {
  const state = { revision: 4, value: structuredClone(value), puts: [], calls: [], conflicts: 0 }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length === 0 ? null : JSON.parse(Buffer.concat(chunks).toString('utf8'))
    state.calls.push({ method: request.method, url: request.url, headers: request.headers })
    const json = (status, payload) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(payload))
    }
    if (request.headers['x-orchestrator-request'] !== '1') {
      json(403, { error: 'cross-origin request' })
      return
    }
    if (request.method === 'GET' && request.url === '/orchestrator/api/settings') {
      json(200, {
        blocks: {},
        sources: withSource ? [{
          id: 'github',
          kind: 'source',
          revision: state.revision,
          value: state.value,
          read: 'settings/source:github',
        }] : [],
      })
      return
    }
    if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/source:github') {
      state.puts.push(body)
      const conflicting = conflict === 'always' || (conflict === 'once' && state.conflicts === 0)
      if (conflicting) {
        state.conflicts += 1
        state.revision += 1
        json(409, { error: `GitHub source changed to ${state.revision}` })
        return
      }
      if (body?.revision !== state.revision) {
        json(409, { error: `GitHub source changed to ${state.revision}` })
        return
      }
      state.value = structuredClone(body.value)
      state.revision += 1
      json(200, { saved: true, revision: state.revision })
      return
    }
    json(404, { error: 'not found' })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    port: server.address().port,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

/** 一个已经关掉的端口：连接会被立刻拒绝，用来模拟「部署没在运行」。 */
async function closedPort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

function doctorCheck() {
  return CHECKS.find(check => check.id === 'deploy.github-repository')
}

/** doctor 检查直连时用的 ctx；`withBasis: true` 模拟操作者那行依据已经提交。 */
function doctorContext(box, { withBasis = true } = {}) {
  return {
    env: box.env,
    read: relative => {
      if (relative !== 'INSTRUCTIONS/4_agent.md') return readFileSync(join(ROOT, relative), 'utf8')
      return withBasis ? `${GITHUB_RULE_ANCHOR}\n` : 'no basis here\n'
    },
  }
}

await test('an aligned source is idempotent and sends no PUT', async () => {
  const box = makeBox()
  const panel = await fakePanel({ value: baseValue({ repository: 'nihaoWX/alpha' }) })
  register(box, { port: panel.port })
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, out }), 0)
    assert.equal(panel.state.puts.length, 0, 'aligned: no write')
    assert.match(text(), /note: tools\/alpha: github source already points at nihaoWX\/alpha/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('drift writes only repository and preserves every other field', async () => {
  const box = makeBox()
  const original = baseValue()
  const panel = await fakePanel({ value: original })
  register(box, { port: panel.port })
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, out }), 0)
    assert.equal(panel.state.puts.length, 1, 'one write')
    const body = panel.state.puts[0]
    assert.equal(body.revision, 4, 'writes against the revision it read')
    assert.deepEqual(body.value, {
      enabled: true,
      config: { ...original.config, repository: 'nihaoWX/alpha' },
    })
    // 去掉写回时的 `...config`（整块覆盖）会让这条断言变红，也正是这条用例存在的理由。
    assert.equal(panel.state.value.config.pollSeconds, 45)
    assert.equal(panel.state.value.config.failuresBeforeError, 4)
    assert.deepEqual(panel.state.value.config.observe, { user: true, document: true })
    assert.match(text(), /tools\/alpha: github source now points at nihaoWX\/alpha/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('a disabled source is left untouched and never enabled', async () => {
  const box = makeBox()
  const panel = await fakePanel({ value: { enabled: false, config: { repository: 'nihaoWX/bioagentforge', cli: '/bin/sh' } } })
  register(box, { port: panel.port })
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, out }), 0)
    assert.equal(panel.state.puts.length, 0, 'disabled: no write')
    assert.equal(panel.state.value.enabled, false, 'the source stays off')
    assert.equal(panel.state.value.config.repository, 'nihaoWX/bioagentforge', 'the repository is untouched')
    assert.match(text(), /note: tools\/alpha: github source is disabled; left it off/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('--check reports drift with the fix, exits 1, and never writes', async () => {
  const box = makeBox()
  const panel = await fakePanel()
  register(box, { port: panel.port })
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, check: true, out }), 1)
    assert.equal(panel.state.puts.length, 0, '--check is read-only')
    assert.match(
      text(),
      /FAIL: tools\/alpha: github repository is nihaoWX\/bioagentforge, this deployment is nihaoWX\/alpha; run "wheelchair-agent deployment github"/,
    )
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('--check on an aligned source exits 0', async () => {
  const box = makeBox()
  const panel = await fakePanel({ value: baseValue({ repository: 'nihaoWX/alpha' }) })
  register(box, { port: panel.port })
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, check: true, out }), 0)
    assert.match(text(), /note: tools\/alpha: github source already points at nihaoWX\/alpha/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('a 409 is re-read and retried once', async () => {
  const box = makeBox()
  const panel = await fakePanel({ conflict: 'once' })
  register(box, { port: panel.port })
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, out }), 0)
    assert.equal(panel.state.puts.length, 2, 'one rejected attempt and one accepted retry')
    assert.equal(panel.state.puts[0].revision, 4)
    assert.equal(panel.state.puts[1].revision, 5, 'the retry uses the revision it just re-read')
    assert.equal(panel.state.value.config.repository, 'nihaoWX/alpha')
    assert.match(text(), /now points at nihaoWX\/alpha/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('two consecutive 409s fail with a rerun hint', async () => {
  const box = makeBox()
  const panel = await fakePanel({ conflict: 'always' })
  register(box, { port: panel.port })
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, out }), 1)
    assert.equal(panel.state.puts.length, 2, 'never loops forever')
    assert.match(text(), /changed twice while it was being pointed at nihaoWX\/alpha/)
    assert.match(text(), /rerun "wheelchair-agent deployment github --project <project>"/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('--project only visits that deployment', async () => {
  const box = makeBox()
  const alpha = await fakePanel()
  const beta = await fakePanel({ value: baseValue({ repository: 'nihaoWX/bioagentforge' }) })
  register(box, { project: 'tools/alpha', port: alpha.port })
  register(box, { project: 'tools/beta', port: beta.port, repository: 'nihaoWX/beta' })
  try {
    const { out } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, project: 'tools/alpha', out }), 0)
    assert.equal(alpha.state.puts.length, 1)
    assert.equal(beta.state.puts.length, 0, 'the other deployment was not touched')
  } finally {
    alpha.close()
    beta.close()
    box.cleanup()
  }
})

await test('no registry: --check notes it, a write asks for deployment add', async () => {
  const box = makeBox()
  try {
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, check: true, out }), 0)
    assert.match(text(), /no deployment registry at .*deployments\.json yet; nothing to check/)
    await assert.rejects(
      runDeploymentGithub({ env: box.env, out: collector().out }),
      /run "wheelchair-agent deployment add <project>" first/,
    )
  } finally {
    box.cleanup()
  }
})

/** setup 用的假面板：policy 与 executor 已就绪，所以只会有一次 source PUT。 */
async function setupPanel({ value = baseValue(), state = { setup: { accounts: { repository: 'nihaoWX/alpha' } } } } = {}) {
  const panel = { revision: 4, value: structuredClone(value), puts: [], calls: [] }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length === 0 ? null : JSON.parse(Buffer.concat(chunks).toString('utf8'))
    panel.calls.push({ method: request.method, url: request.url })
    const json = payload => {
      response.statusCode = 200
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(payload))
    }
    if (request.method === 'GET' && request.url === '/orchestrator/api/settings') {
      json({
        blocks: {
          policy: {
            revision: 0,
            value: {
              rules: [{ id: 'keep-this-rule' }],
              sources: {
                github: { allowed: [{ id: 'nihaoWX', name: 'repository owner' }] },
                spv: { allowed: [{ id: 'operator', name: 'local operator' }] },
              },
            },
          },
          executor: { revision: 0, value: { prepare: 'wheelchair-agent prepare --project tools/alpha' } },
        },
        sources: [{ id: 'github', revision: panel.revision, value: panel.value }],
      })
      return
    }
    if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/source:github') {
      panel.puts.push(body)
      panel.value = structuredClone(body.value)
      panel.revision += 1
      json({ saved: true })
      return
    }
    if (request.method === 'GET' && request.url === '/orchestrator/api/state') {
      json(state)
      return
    }
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    panel,
    port: server.address().port,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const FAST_SETUP_ENV = { WHEELCHAIR_AGENT_SETUP_TIMEOUT_MS: '300', WHEELCHAIR_AGENT_SETUP_INTERVAL_MS: '50' }

await test('deployment setup reuses the same alignment and preserves other fields', async () => {
  const box = makeBox()
  const fake = await setupPanel()
  register(box, { port: fake.port })
  try {
    const { out, text } = collector()
    const env = { ...box.env, ...FAST_SETUP_ENV }
    assert.equal(await setupDeployment('tools/alpha', { env, out }), 0)
    assert.equal(fake.panel.puts.length, 1, 'setup writes the github source once')
    assert.deepEqual(fake.panel.puts[0].value, {
      enabled: true,
      config: { ...baseValue().config, repository: 'nihaoWX/alpha', cli: '/bin/sh' },
    })
    assert.equal(fake.panel.value.config.pollSeconds, 45, 'setup did not reset the source config')
    assert.match(text(), /configured: tools\/alpha now targets nihaoWX\/alpha/)
  } finally {
    fake.close()
    box.cleanup()
  }
})

await test('deployment setup leaves a disabled source alone', async () => {
  const box = makeBox()
  const fake = await setupPanel({ value: { enabled: false, config: { repository: 'nihaoWX/bioagentforge', cli: '/bin/sh' } } })
  register(box, { port: fake.port })
  try {
    const { out, text } = collector()
    assert.equal(await setupDeployment('tools/alpha', { env: { ...box.env, ...FAST_SETUP_ENV }, out }), 0)
    assert.equal(fake.panel.puts.length, 0, 'setup does not enable or rewrite a disabled source')
    assert.match(text(), /note: tools\/alpha: github source is disabled/)
  } finally {
    fake.close()
    box.cleanup()
  }
})

await test('doctor PASSes when every enabled source watches its own repository', async () => {
  const box = makeBox()
  const panel = await fakePanel({ value: baseValue({ repository: 'nihaoWX/alpha' }) })
  register(box, { port: panel.port })
  try {
    const result = await doctorCheck().run(doctorContext(box))
    assert.equal(result.status, 'pass', result.finding)
    assert.match(result.finding, /1 deployment\(s\)/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('doctor FAILs on drift and names the fixing command', async () => {
  const box = makeBox()
  const panel = await fakePanel()
  register(box, { port: panel.port })
  try {
    const result = await doctorCheck().run(doctorContext(box))
    assert.equal(result.status, 'fail')
    assert.match(
      result.finding,
      /tools\/alpha: github repository is nihaoWX\/bioagentforge, this deployment is nihaoWX\/alpha; run "wheelchair-agent deployment github"/,
    )
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('doctor skips a disabled source and a deployment without a github source', async () => {
  const box = makeBox()
  const disabled = await fakePanel({ value: { enabled: false, config: { repository: 'nihaoWX/bioagentforge' } } })
  const noSource = await fakePanel({ withSource: false })
  // Disabled wins over "no repository recorded": a source that watches nothing has nothing to align.
  register(box, { project: 'tools/alpha', port: disabled.port, repository: null })
  register(box, { project: 'tools/beta', port: noSource.port, repository: 'nihaoWX/beta' })
  try {
    const audit = await auditDeploymentGithub({ env: box.env })
    assert.deepEqual(audit.rows.map(row => row.status), ['disabled', 'no-source'])
    const { out, text } = collector()
    assert.equal(await runDeploymentGithub({ env: box.env, project: 'tools/alpha', out }), 0)
    assert.match(text(), /note: tools\/alpha: github source is disabled; left it off\n/)
    const result = await doctorCheck().run(doctorContext(box))
    assert.equal(result.status, 'pass', result.finding)
  } finally {
    disabled.close()
    noSource.close()
    box.cleanup()
  }
})

await test('doctor WARNs when a deployment panel is unreachable', async () => {
  const box = makeBox()
  register(box, { port: await closedPort() })
  try {
    const result = await doctorCheck().run(doctorContext(box))
    assert.equal(result.status, 'warn')
    assert.match(result.finding, /tools\/alpha: cannot reach the deployment/)
  } finally {
    box.cleanup()
  }
})

await test('doctor WARNs with 依据已变更 when the rule sentence is not in the checkout', async () => {
  const box = makeBox()
  const panel = await fakePanel({ value: baseValue({ repository: 'nihaoWX/alpha' }) })
  register(box, { port: panel.port })
  try {
    const result = await doctorCheck().run(doctorContext(box, { withBasis: false }))
    assert.equal(result.status, 'warn')
    assert.match(result.finding, /依据已变更/)
    assert.match(result.finding, /worker在哪个subspv项目就是哪个仓/)
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('the CLI routes deployment github --check and exits 1 on drift', async () => {
  const box = makeBox()
  const panel = await fakePanel()
  register(box, { port: panel.port })
  try {
    const run = async argv => {
      try {
        const { stdout, stderr } = await execFileTracked(process.execPath, [CLI, ...argv], {
          env: box.env,
          encoding: 'utf8',
        })
        return { status: 0, stdout, stderr }
      } catch (error) {
        return { status: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
      }
    }
    const help = await run(['deployment', 'github', '--help'])
    assert.equal(help.status, 0)
    assert.match(help.stdout, /github \[--project <p>\] \[--check\]/)
    const check = await run(['deployment', 'github', '--check', '--project', 'tools/alpha'])
    assert.equal(check.status, 1)
    assert.match(check.stdout, /FAIL: tools\/alpha: github repository is nihaoWX\/bioagentforge/)
    assert.equal(panel.state.puts.length, 0, 'the CLI check did not write either')
  } finally {
    panel.close()
    box.cleanup()
  }
})

await test('an unknown --project is refused instead of silently doing nothing', async () => {
  const box = makeBox()
  const panel = await fakePanel()
  register(box, { port: panel.port })
  try {
    await assert.rejects(
      runDeploymentGithub({ env: box.env, project: 'tools/gamma', out: collector().out }),
      /no deployment is registered for project "tools\/gamma"/,
    )
  } finally {
    panel.close()
    box.cleanup()
  }
})

// The registered set is what the command reads; keeping this assertion here catches a registry shape change.
await test('the registry keeps the repository each deployment must watch', async () => {
  const box = makeBox()
  const panel = await fakePanel({ value: baseValue({ repository: 'nihaoWX/alpha' }) })
  register(box, { port: panel.port, repository: 'nihaoWX/alpha' })
  try {
    const registry = listDeployments({ env: box.env })
    assert.equal(registry.deployments[0].repository, 'nihaoWX/alpha')
    const outcome = await ensureGithubRepository({
      entry: registry.deployments[0],
      repository: registry.deployments[0].repository,
    })
    assert.equal(outcome.status, 'aligned')
  } finally {
    panel.close()
    box.cleanup()
  }
})

process.stdout.write(`\n${checks - failures}/${checks} passed\n`)
if (failures > 0) process.exit(1)
