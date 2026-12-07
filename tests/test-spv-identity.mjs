/**
 * An `spv` session's identity is its spv project, not the deployment that owns the checkout it started in.
 *
 * `resolveSpvIdentity` turns the directory `wheelchair-agent spv` was started from into the session identity:
 * a registered spv project root, a new registration for any other directory, or a refusal that names the root
 * to start from. `ownSpvProject` is the read side every consumer uses (`queue_wca_status`, the inbox watcher,
 * review forwarding, `/restart-wheelchair-agent`); it never falls back to a deployment.
 *
 * Every case uses temp directories and a synthetic registry, so no real data root is read or written.
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { ownDeployment, ownSpvProject } from '../src/spv/ownership.js'
import { SPV_PROJECT_ENV, resolveSpvIdentity } from '../src/spv/spv-identity.js'
import { defineSpvTools } from '../src/spv/tools.js'
import { apply as applyRestartCommand } from '../src/spv/restart-command.js'
import { listSpvProjects, writeSpvProjects } from '../src/shared/spv-projects.js'

const PASS = []
function ok(name) {
  PASS.push(name)
  console.log(`PASS ${name}`)
}

function makeBox() {
  const base = mkdtempSync(join(tmpdir(), 'wca-spv-identity-'))
  const spvRoot = join(base, 'bioagentforge')
  return {
    base,
    home: join(base, 'home'),
    dsh: join(base, 'dsh'),
    data: join(base, 'data'),
    state: join(base, 'state'),
    spvRoot,
    projects: spvRoot,
    alpha: join(spvRoot, 'tools', 'alpha'),
    beta: join(spvRoot, 'tools', 'beta'),
    outside: join(base, 'outside'),
  }
}

function deploymentEntry(project, stateDir) {
  return { project, profile: 'superagent', stateDir, queueDir: join(stateDir, 'spv'), port: null, installedSha: null }
}

function registry(box, deployments) {
  mkdirSync(box.data, { recursive: true })
  writeFileSync(join(box.data, 'deployments.json'), `${JSON.stringify({ version: 1, deployments }, null, 2)}\n`)
}

function spvRegistry(box, spvProjects) {
  mkdirSync(box.data, { recursive: true })
  writeSpvProjects(spvProjects, { env: process.env })
}

/** A box with two subspv checkouts, their deployments, and one spv project binding both. */
function prepare(box, { workers = ['tools/alpha', 'tools/beta'] } = {}) {
  mkdirSync(box.alpha, { recursive: true })
  mkdirSync(box.beta, { recursive: true })
  mkdirSync(box.outside, { recursive: true })
  registry(box, [deploymentEntry('tools/alpha', join(box.state, 'alpha')), deploymentEntry('tools/beta', join(box.state, 'beta'))])
  spvRegistry(box, [{ root: box.spvRoot, workers }])
}

const ENV_KEYS = [
  'HOME',
  'DSH_HOME',
  'WHEELCHAIR_AGENT_HOME',
  'DSH_SUPERAGENT_STATE_DIR',
  'SPV_PROJECTS_ROOT',
  'SPV_QUEUE_DIR',
  'WHEELCHAIR_SPV_DEPLOYMENT',
  SPV_PROJECT_ENV,
]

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
    [SPV_PROJECT_ENV]: undefined,
    ...extra,
  }
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    const value = values[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function testResolveIdentity() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    prepare(box)
    const root = realpathSync(box.spvRoot)

    const atRoot = resolveSpvIdentity({ cwd: box.spvRoot })
    assert.equal(atRoot.root, root)
    assert.equal(atRoot.created, false, 'a registered root is not registered again')
    assert.deepEqual(atRoot.entry.workers, ['tools/alpha', 'tools/beta'])

    // The checkout of a subspv project is the wrong identity, and the refusal names the root instead.
    assert.throws(
      () => resolveSpvIdentity({ cwd: box.alpha }),
      error =>
        error.code === 'SPV_IDENTITY' &&
        /is inside subspv project tools\/alpha, not an spv project root/.test(error.message) &&
        error.message.includes(`cd ${root} && wheelchair-agent spv`),
    )

    // Any other directory inside the project is refused too: the root is the identity, not a subdirectory.
    mkdirSync(join(box.spvRoot, 'notes'), { recursive: true })
    assert.throws(
      () => resolveSpvIdentity({ cwd: join(box.spvRoot, 'notes') }),
      error => error.code === 'SPV_IDENTITY' && /is inside spv project /.test(error.message),
    )

    // Any other directory is registered by its first start: that first start is the registration.
    const fresh = join(box.base, 'fresh-spv')
    mkdirSync(fresh, { recursive: true })
    const registered = resolveSpvIdentity({ cwd: fresh })
    assert.equal(registered.created, true)
    assert.equal(registered.root, realpathSync(fresh))
    assert.deepEqual(registered.entry.workers, [], 'the default registration binds no subspv project')
    const recorded = listSpvProjects({ env: process.env }).spvProjects
    assert.ok(recorded.some(entry => entry.root === realpathSync(fresh)), 'the new root is on disk')

    // Only a real path segment counts as "inside": a sibling that merely shares the name prefix is its own
    // project and is registered, not refused as if it were below `fresh`.
    const prefixSibling = `${fresh}-extra`
    mkdirSync(prefixSibling, { recursive: true })
    const sibling = resolveSpvIdentity({ cwd: prefixSibling })
    assert.equal(sibling.created, true, 'a name-prefix sibling is not inside the registered project')
    assert.equal(sibling.root, realpathSync(prefixSibling))
    ok('resolveSpvIdentity returns a registered root, registers a first start, and refuses checkouts and subdirectories')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testRegistrationGuards() {
  const box = makeBox()
  const restore = withEnv(box)
  try {
    prepare(box)
    mkdirSync(box.home, { recursive: true })
    const nested = join(box.base, 'nest')
    const nestedRoot = join(nested, 'bioagentforge')
    mkdirSync(nestedRoot, { recursive: true })
    spvRegistry(box, [
      { root: box.spvRoot, workers: ['tools/alpha', 'tools/beta'] },
      { root: nestedRoot, workers: [] },
    ])
    const before = listSpvProjects({ env: process.env }).spvProjects.map(entry => entry.root)

    assert.throws(
      () => resolveSpvIdentity({ cwd: '/' }),
      error => error.code === 'SPV_IDENTITY' && /is the filesystem root/.test(error.message),
    )
    assert.throws(
      () => resolveSpvIdentity({ cwd: box.home }),
      error => error.code === 'SPV_IDENTITY' && /is your home directory/.test(error.message),
    )
    assert.throws(
      () => resolveSpvIdentity({ cwd: dirname(box.home) }),
      error => error.code === 'SPV_IDENTITY' && /is your home directory/.test(error.message),
      'the directory above HOME is refused with it',
    )
    assert.throws(
      () => resolveSpvIdentity({ cwd: nested }),
      error =>
        error.code === 'SPV_IDENTITY' &&
        /is above the registered spv project /.test(error.message) &&
        error.message.includes(`cd ${realpathSync(nestedRoot)} && wheelchair-agent spv`),
      'registering an ancestor would swallow the project below it',
    )

    const after = listSpvProjects({ env: process.env }).spvProjects.map(entry => entry.root)
    assert.deepEqual(after, before, 'a refused directory is never registered')
    ok('resolveSpvIdentity refuses the filesystem root, the home layer and ancestors of a registered root')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testOwnProject() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box)
  try {
    prepare(box)
    const root = realpathSync(box.spvRoot)

    const fromEnv = (extra = {}) => {
      const scoped = withEnv(box, { [SPV_PROJECT_ENV]: box.spvRoot, ...extra })
      try {
        return ownSpvProject()
      } finally {
        scoped()
      }
    }
    const own = fromEnv()
    assert.equal(own.root, root)
    assert.deepEqual(own.workers, ['tools/alpha', 'tools/beta'])
    assert.deepEqual(own.deployments.map(item => item.project), ['tools/alpha', 'tools/beta'])
    assert.deepEqual(own.missingWorkers, [])

    const typo = fromEnv({ [SPV_PROJECT_ENV]: join(box.spvRoot, 'tools') })
    assert.equal(typo.root, null, 'an explicit identity is terminal, never a fallback')
    assert.match(typo.reason, /no registered spv project is /)

    // Without the variable only the exact root identifies the session; a directory inside the project does
    // not, even when a deployment could be inferred from it.
    process.chdir(box.spvRoot)
    assert.equal(ownSpvProject().root, root, 'the cwd identifies the root it is started in')
    process.chdir(box.alpha)
    const inside = ownSpvProject()
    assert.equal(inside.root, null, 'a checkout inside the spv root is not the spv project')
    assert.match(inside.reason, /is not the root of a registered spv project/)
    assert.equal(ownDeployment().entry?.project, 'tools/alpha', 'the deployment inference is unchanged, just unused here')

    // A deployment instance may inherit the spv variable through the environment it was spawned in; its
    // queue is the marker that it is the deployment, and it must not run as the spv project instead.
    const inherited = fromEnv({ SPV_QUEUE_DIR: join(box.state, 'alpha', 'spv') })
    assert.equal(inherited.root, null, 'a deployment instance never claims an inherited spv identity')
    assert.match(inherited.reason, /deployment queue/)

    // A bound worker without a deployment is reported, not dropped.
    spvRegistry(box, [{ root: box.spvRoot, workers: ['tools/alpha', 'tools/beta', 'tools/gamma'] }])
    assert.deepEqual(fromEnv().missingWorkers, ['tools/gamma'])
    ok('ownSpvProject reads the spv project, never falls back to a deployment, and reports unregistered workers')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

async function testStatusScope() {
  const box = makeBox()
  const savedCwd = process.cwd()
  const restore = withEnv(box, { [SPV_PROJECT_ENV]: box.spvRoot })
  try {
    prepare(box)
    process.chdir(box.outside)
    const tools = defineSpvTools(box.state, {}, {})
    const status = tools.find(tool => tool.name === 'queue_wca_status')
    assert.notEqual(status, undefined)
    const value = await status.execute({})
    assert.equal(value.problem, undefined, `an spv session reports no ownership problem, got ${value.problem}`)
    assert.equal(value.spvProject.root, realpathSync(box.spvRoot))
    assert.deepEqual(value.spvProject.workers, ['tools/alpha', 'tools/beta'])
    assert.deepEqual(value.deployments.map(group => group.project).sort(), ['tools/alpha', 'tools/beta'])
    const text = status.output.render({}, value).map(part => part.text).join('\n')
    assert.match(text, /^scope: spv project .* \(2 subspv projects\)$/m, text)
    assert.doesNotMatch(text, /^problem:/m)

    const json = JSON.parse(status.output.render({ json: true }, value).map(part => part.text).join('\n'))
    assert.deepEqual(json.spvProject, { root: realpathSync(box.spvRoot), workers: ['tools/alpha', 'tools/beta'] })

    // A bound worker with no deployment is named in the attention list instead of vanishing.
    spvRegistry(box, [{ root: box.spvRoot, workers: ['tools/alpha', 'tools/beta', 'tools/gamma'] }])
    const missing = await status.execute({})
    assert.ok(
      missing.attention.some(line => line.startsWith('not registered: tools/gamma')),
      JSON.stringify(missing.attention),
    )

    // A session that is neither an spv project nor a deployment still gets the ownership problem.
    const scoped = withEnv(box)
    try {
      const anonymous = await status.execute({})
      assert.match(anonymous.problem ?? '', /^ownership: /)
      assert.equal(anonymous.spvProject, undefined)
    } finally {
      scoped()
    }
    ok('queue_wca_status names the spv project, aggregates its subspv queues, and keeps the anonymous problem')
  } finally {
    process.chdir(savedCwd)
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function testRestartRefusal() {
  const box = makeBox()
  const restore = withEnv(box, { [SPV_PROJECT_ENV]: box.spvRoot })
  try {
    prepare(box)
    const echo = join(box.base, 'fake-wheelchair-agent')
    writeFileSync(echo, '#!/bin/sh\nprintf "%s\\n" "$@"\n')
    chmodSync(echo, 0o755)
    let handler
    applyRestartCommand({ commands: { register: registration => { handler = registration.handler } } }, { executable: echo })
    const bare = handler({ rawInput: '', agent: { session: { id: 'session-1' } } })
    assert.equal(bare.kind, 'error', bare.text)
    assert.match(bare.text, /this session is the spv project /)
    assert.match(bare.text, /--project <p>/)
    assert.match(bare.text, /--all/)
    const all = handler({ rawInput: '--all', agent: { session: { id: 'session-1' } } })
    assert.equal(all.kind, 'success', all.text)
    assert.match(all.text, /^--all$/m, 'restarting every deployment needs no install checkout from a sibling')
    ok('/restart-wheelchair-agent refuses to pick one subspv project and leaves --all machine-wide')
  } finally {
    restore()
    rmSync(box.base, { recursive: true, force: true })
  }
}

function main() {
  testResolveIdentity()
  testRegistrationGuards()
  testOwnProject()
  testRestartRefusal()
  return testStatusScope().then(() => {
    console.log(`ok (${PASS.length} passed)`)
  })
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
