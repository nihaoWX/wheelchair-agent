/**
 * Stage 3: a session identifies its deployment without the queue override.
 *
 * `wheelchair-agent spv` deletes `SPV_QUEUE_DIR` (a session must not inherit one queue), so the identity is
 * carried by `WHEELCHAIR_SPV_DEPLOYMENT` and, when nothing is set, inferred from the checkout the process
 * runs in. Every case uses temp directories; no real registry, checkout or queue is touched.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ownDeployment } from '../src/spv/ownership.js'
import { defineSpvTools } from '../src/spv/tools.js'
import { spvKind } from '../src/superagent/spv.js'

const PASS = []
function ok(name) {
  PASS.push(name)
  console.log(`PASS ${name}`)
}

const FIX =
  'start it with "wheelchair-agent service start" from the SPV session, or set WHEELCHAIR_SPV_DEPLOYMENT=<project>'

function makeBox() {
  const base = mkdtempSync(join(tmpdir(), 'wca-identity-'))
  return {
    base,
    home: join(base, 'home'),
    dsh: join(base, 'dsh'),
    data: join(base, 'data'),
    state: join(base, 'state'),
    projects: join(base, 'projects'),
    checkout: join(base, 'projects', 'tools', 'alpha'),
    outside: join(base, 'outside'),
    queue: join(base, 'state', 'spv'),
  }
}

function registry(box, entries) {
  mkdirSync(box.data, { recursive: true })
  writeFileSync(join(box.data, 'deployments.json'), `${JSON.stringify({ version: 1, deployments: entries }, null, 2)}\n`)
}

function entry(project, stateDir) {
  return { project, profile: 'superagent', stateDir, queueDir: join(stateDir, 'spv'), port: null, installedSha: null }
}

const ENV_KEYS = [
  'HOME',
  'DSH_HOME',
  'WHEELCHAIR_AGENT_HOME',
  'DSH_SUPERAGENT_STATE_DIR',
  'SPV_PROJECTS_ROOT',
  'SPV_QUEUE_DIR',
  'WHEELCHAIR_SPV_DEPLOYMENT',
]

/**
 * Set the identity-relevant environment, unsetting anything not passed, and restore it in `finally`.
 * The cwd is restored by the caller because it is part of each case's setup, not of the env.
 */
function withEnv(box, extra = {}) {
  const saved = {}
  const values = {
    HOME: box.home,
    DSH_HOME: box.dsh,
    WHEELCHAIR_AGENT_HOME: box.data,
    DSH_SUPERAGENT_STATE_DIR: undefined,
    SPV_PROJECTS_ROOT: box.projects,
    SPV_QUEUE_DIR: undefined,
    WHEELCHAIR_SPV_DEPLOYMENT: undefined,
    ...extra,
  }
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    const value = values[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

function prepare(box) {
  mkdirSync(box.checkout, { recursive: true })
  mkdirSync(box.outside, { recursive: true })
  mkdirSync(box.queue, { recursive: true })
  registry(box, [entry('tools/alpha', box.state)])
}

/** A checkout with a GitHub origin, without a commit: `git remote get-url` only needs the config. */
function gitCheckout(dir, origin) {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin])
}

function testDeploymentVariable() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box, { WHEELCHAIR_SPV_DEPLOYMENT: 'tools/alpha' })
  try {
    prepare(box)
    process.chdir(box.outside)
    const own = ownDeployment()
    assert.equal(own.entry?.project, 'tools/alpha')
    assert.equal(own.queue, box.queue)
    assert.equal(own.reason, undefined)
    ok('WHEELCHAIR_SPV_DEPLOYMENT identifies the deployment and its queue')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testQueueVariable() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box, { SPV_QUEUE_DIR: join(box.state, 'spv') })
  try {
    prepare(box)
    process.chdir(box.outside)
    const own = ownDeployment()
    assert.equal(own.entry?.project, 'tools/alpha')
    assert.equal(own.queue, box.queue)
    assert.equal(own.reason, undefined)
    ok('SPV_QUEUE_DIR still identifies the deployment by its queue')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testCheckoutCwd() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box)
  try {
    prepare(box)
    const nested = join(box.checkout, 'src', 'deep')
    mkdirSync(nested, { recursive: true })
    process.chdir(nested)
    const own = ownDeployment()
    assert.equal(own.entry?.project, 'tools/alpha')
    assert.equal(own.queue, box.queue)
    assert.equal(own.reason, undefined)
    ok('a cwd inside a registered checkout identifies the deployment')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testCheckoutOrigin() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box)
  try {
    prepare(box)
    const origin = 'https://github.com/acme/alpha.git'
    gitCheckout(box.checkout, origin)
    gitCheckout(box.outside, origin)
    process.chdir(box.outside)
    const own = ownDeployment()
    assert.equal(own.entry?.project, 'tools/alpha')
    assert.equal(own.queue, box.queue)
    assert.equal(own.reason, undefined)
    ok('a same-origin checkout outside the projects root identifies the deployment')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testAmbiguousOrigin() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box)
  try {
    prepare(box)
    const origin = 'https://github.com/acme/alpha.git'
    gitCheckout(box.checkout, origin)
    gitCheckout(box.outside, origin)
    gitCheckout(join(box.projects, 'tools', 'beta'), origin)
    registry(box, [entry('tools/alpha', box.state), entry('tools/beta', join(box.base, 'state-beta'))])
    process.chdir(box.outside)
    const own = ownDeployment()
    assert.equal(own.entry, null, 'two deployments with the same origin cannot be told apart')
    assert.match(own.reason, /no SPV_QUEUE_DIR/)
    process.chdir(box.checkout)
    const atPath = ownDeployment()
    assert.equal(atPath.entry, null, 'a path match plus a shared-origin sibling cannot be told apart')
    assert.match(atPath.reason, /no SPV_QUEUE_DIR/)
    ok('two deployments sharing an origin do not guess which one owns the checkout')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testExplicitUnregistered() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box, { WHEELCHAIR_SPV_DEPLOYMENT: 'tools/typo', SPV_QUEUE_DIR: box.queue })
  try {
    prepare(box)
    const beta = join(box.projects, 'tools', 'beta')
    mkdirSync(beta, { recursive: true })
    registry(box, [entry('tools/alpha', box.state), entry('tools/beta', join(box.base, 'state-beta'))])
    process.chdir(beta)
    const own = ownDeployment()
    assert.equal(own.entry, null, 'an explicit unregistered project must not fall through to the queue or cwd')
    assert.equal(own.queue, null)
    assert.match(own.reason, /no registered deployment serves tools\/typo/)
    assert.match(own.reason, /deployment add tools\/typo/)
    ok('an explicit unregistered project is terminal instead of silently picking another deployment')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testUnknownQueueRemedy() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const stale = join(box.base, 'nowhere', 'spv')
  const restore = withEnv(box, { SPV_QUEUE_DIR: stale })
  try {
    prepare(box)
    process.chdir(box.outside)
    for (const own of [ownDeployment(), ownDeployment({ queue: stale })]) {
      assert.equal(own.entry, null)
      assert.ok(own.reason.includes(`no registered deployment reads ${stale}`))
      assert.match(own.reason, /deployment list/)
    }
    ok('an unknown queue keeps its reason and names deployment list as the remedy')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testUnidentified() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box)
  try {
    prepare(box)
    process.chdir(box.outside)
    const own = ownDeployment()
    assert.equal(own.entry, null)
    assert.match(own.reason, /no SPV_QUEUE_DIR/)
    assert.ok(own.reason.includes(FIX), `the reason names the fix, got ${JSON.stringify(own.reason)}`)
    ok('outside every checkout the reason keeps no SPV_QUEUE_DIR and names the fix')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testStatusHasNoProblem() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box, { WHEELCHAIR_SPV_DEPLOYMENT: 'tools/alpha' })
  try {
    prepare(box)
    process.chdir(box.outside)
    const tools = defineSpvTools(box.state, {}, {})
    const status = tools.find(tool => tool.name === 'queue_wca_status')
    assert.notEqual(status, undefined)
    const value = await status.execute({})
    assert.equal(value.problem, undefined, `an identified instance reports no problem, got ${value.problem}`)
    const text = status.output.render({}, value).map(part => part.text).join('\n')
    assert.doesNotMatch(text, /^problem:/m)
    ok('queue_wca_status prints no problem line for an identified instance')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testSourceInjectsNoIdentity() {
  const kind = spvKind(null)
  assert.deepEqual(kind.environment.variables, [], 'the spv Source must inject no environment variables')
  assert.deepEqual(
    kind.environment.values({
      trigger: { source: 'spv', meta: { project: 'tools/alpha', thread: 't' } },
    }),
    {},
    'the spv Source must not turn a trigger project or thread into environment values',
  )
  ok('the spv Source injects no project or thread environment variables')
}

async function main() {
  testSourceInjectsNoIdentity()
  testDeploymentVariable()
  testQueueVariable()
  testCheckoutCwd()
  testCheckoutOrigin()
  testAmbiguousOrigin()
  testExplicitUnregistered()
  testUnknownQueueRemedy()
  testUnidentified()
  await testStatusHasNoProblem()
  console.log(`ok (${PASS.length} passed)`)
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
