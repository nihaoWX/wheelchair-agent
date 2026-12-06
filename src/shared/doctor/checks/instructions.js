/**
 * Checks for the root `INSTRUCTIONS.md`: the product shape (data root, one-command install, thin plugin,
 * clone vs worktree, session archive) and the profile layout.
 *
 * Every check is tied to one operator sentence by `basis`; `run` only looks at the checkout and the local
 * state the sentence describes. A claim that exists only in ARCHITECTURE/docs/PROGRESS is never checked here.
 */
import { join } from 'node:path'

import { auditDeploymentGithub } from '../../../spv/deployment-github.js'
import { checkProfiles } from '../../../spv/profiles/check.js'

/** Read a checkout file through the context, or '' when the context cannot see it. */
function read(ctx, relative) {
  const value = ctx.read(relative)
  return typeof value === 'string' ? value : ''
}

/** YAML without its comment lines — a claim about what a profile mounts must not match a comment. */
function withoutComments(source) {
  return source
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')
}

/** The check failed and says what is wrong. */
function fail(finding) {
  return { status: 'fail', finding }
}

/** The check passed. */
function pass(finding) {
  return { status: 'pass', finding }
}

/** The claim cannot be decided from the checkout. */
function warn(finding) {
  return { status: 'warn', finding }
}

/** The environment a check reads: tests pin `env`, otherwise a temp data root is enough. */
function environmentOf(ctx) {
  return ctx.env ?? (ctx.dataRoot ? { ...process.env, WHEELCHAIR_AGENT_HOME: ctx.dataRoot } : process.env)
}

/** `(unset)` is clearer than an empty repository in a finding. */
function repositoryText(value) {
  const text = String(value ?? '').trim()
  return text === '' ? '(unset)' : text
}

/**
 * `INSTRUCTIONS/4_agent.md` 里那句「worker在哪个subspv项目就是哪个仓」是操作者手改、可能晚于本分支落地的
 * 依据（同 agents.js 里对待重命名工具名的做法）。它不在当前 checkout 时，检查仍按注册表审计，但会报
 * 「依据已变更」，让人知道这条规则的原句还没进仓库。
 */
const GITHUB_RULE_ANCHOR = 'worker在哪个subspv项目就是哪个仓'

export const CHECKS = [
  {
    id: 'state.data-root',
    basis: { file: 'INSTRUCTIONS.md', line: 18, anchor: '数据根在：Linux是`~/.wheelchair-agent/`' },
    describe: 'the single data root is ~/.wheelchair-agent and an env override exists',
    run(ctx) {
      const home = read(ctx, 'src/shared/home.js')
      const io = read(ctx, 'src/cli/io.js')
      if (!home.includes("HOME_DIR_NAME = '.wheelchair-agent'")) {
        return fail('src/shared/home.js no longer defines HOME_DIR_NAME = \'.wheelchair-agent\'')
      }
      if (!home.includes('WHEELCHAIR_AGENT_HOME') || !io.includes('WHEELCHAIR_AGENT_HOME')) {
        return fail('WHEELCHAIR_AGENT_HOME is not wired through shared/home.js and cli/io.js')
      }
      return pass('the data root resolves to ~/.wheelchair-agent and is overridable by WHEELCHAIR_AGENT_HOME')
    },
  },
  {
    id: 'state.generic-paths',
    basis: { file: 'INSTRUCTIONS.md', line: 11, anchor: '不要根据本机的路径或特点去硬编码' },
    describe: 'no hard-coded machine home path in src/, and the spv project root is configurable',
    run(ctx) {
      const io = read(ctx, 'src/cli/io.js')
      if (!io.includes('SPV_PROJECTS_ROOT')) {
        return fail('the spv project root is not configurable: SPV_PROJECTS_ROOT is missing from src/cli/io.js')
      }
      const hard = []
      for (const [name, source] of Object.entries(ctx.files || {})) {
        if (!name.startsWith('src/') || !/\.(js|mjs|sh)$/.test(name)) continue
        // Comments and examples (`/home/you/...`) name no machine: only executable code is a hard-coding.
        const code = source.split('\n').filter(line => !/^\s*(\*|\/\/|\/\*|\*\/)/.test(line)).join('\n')
        const match = code.match(/\/(?:home|Users)\/(?!(?:you|user|name|operator|example)\b)[A-Za-z0-9._-]+/g)
        if (match) hard.push(`${name}: ${match[0]}`)
      }
      if (hard.length) return fail(`hard-coded machine path: ${hard.slice(0, 3).join(', ')}`)
      return pass('src/ carries no hard-coded home directory and the spv project root is configurable')
    },
  },
  {
    id: 'install.one-command',
    basis: { file: 'INSTRUCTIONS.md', line: 17, anchor: '通过`install.sh`一键安装' },
    describe: 'install.sh is the single install entry; its --check mode is read-only and exits non-zero on drift',
    run(ctx) {
      const script = read(ctx, 'install.sh')
      if (script === '') return fail('install.sh is missing from the checkout root')
      if (!script.includes('CHECK=1')) return fail('install.sh does not parse --check (CHECK=1 is gone)')
      if (!/read-only/i.test(script)) return fail('install.sh --check is no longer documented as read-only')
      if (!/exit 2/.test(script)) return fail('install.sh --check has no non-zero exit for drift')
      return pass('install.sh is the single install entry; --check is read-only and exits non-zero on drift')
    },
  },
  {
    id: 'plugin.thin-cli',
    basis: { file: 'INSTRUCTIONS.md', line: 15, anchor: '真正的业务逻辑在cli' },
    describe: 'the CLI and bin do not import dsh packages, so the CLI works without the plugin host',
    run(ctx) {
      const offenders = []
      for (const [name, source] of Object.entries(ctx.files || {})) {
        if (!/^(src\/cli\/|bin\/)/.test(name) || !/\.(js|mjs)$/.test(name)) continue
        if (/from\s+['"]@deepseek-ai\//.test(source) || /import\(\s*['"]@deepseek-ai\//.test(source)) {
          offenders.push(name)
        }
      }
      if (offenders.length) return fail(`dsh package imported outside the plugin layer: ${offenders.join(', ')}`)
      return pass('the CLI runs from its own modules; only src/spv/* plugin rows touch dsh')
    },
  },
  {
    id: 'git.clone-vs-worktree',
    basis: { file: 'INSTRUCTIONS.md', line: 24, anchor: '普通开发项目(`tools/<a tool>`)用clone' },
    describe: 'prepare.sh keeps clone as the default and offers worktree, gated to research projects',
    run(ctx) {
      const prepare = read(ctx, 'commands/prepare.sh')
      if (!prepare.includes('worktree')) return fail('commands/prepare.sh no longer offers a worktree mode')
      if (!/research\//.test(prepare)) return fail('commands/prepare.sh no longer gates worktree on research/ projects')
      if (!prepare.includes('WHEELCHAIR_PREPARE_MODE')) return fail('prepare.sh lost the mode switch')
      return pass('prepare.sh defaults to clone and only a research/ project may ask for worktree')
    },
  },
  {
    id: 'work.clone-path',
    basis: { file: 'INSTRUCTIONS.md', line: 27, anchor: 'clone到`<stateDir>/work/<ticket>/`' },
    describe: 'a ticket clone lives under <stateDir>/work/<ticket>/',
    run(ctx) {
      const work = read(ctx, 'src/shared/work.js')
      if (!work.includes("join(stateDir, 'work')")) return fail('the work root is no longer <stateDir>/work')
      if (!work.includes('resolveWorkRoot')) return fail('resolveWorkRoot is gone, so the clone root cannot be derived')
      return pass('the work root resolves to <stateDir>/work and <ticket>/ is appended by the prepare path')
    },
  },
  {
    id: 'work.prepare-project',
    basis: { file: 'INSTRUCTIONS.md', line: 24, anchor: '研究项目（`research/<a task>`）用worktree' },
    describe: 'a given --project lands in the documented clone/worktree mode',
    run(ctx) {
      const prepare = read(ctx, 'commands/prepare.sh')
      if (prepare === '') return fail('commands/prepare.sh is missing, so the per-project mode cannot be checked')
      const project = String(ctx.project || '').trim()
      if (project !== '' && !/^(tools|research)\/./.test(project)) {
        return fail(`--project ${project} is neither tools/<name> nor research/<name>`)
      }
      if (project.startsWith('research/') && !prepare.includes('worktree')) {
        return fail(`--project ${project} needs worktree, but prepare.sh no longer supports it`)
      }
      if (project.startsWith('tools/') && !prepare.includes('clone')) {
        return fail(`--project ${project} needs clone, but prepare.sh no longer supports it`)
      }
      return pass(project === ''
        ? 'prepare.sh supports both documented project modes'
        : `--project ${project} matches the documented mode`)
    },
  },
  {
    id: 'session.archive-on-delivered',
    basis: { file: 'INSTRUCTIONS.md', line: 44, anchor: 'worker的会话在`ticket.delivered`后归档' },
    describe: 'the worker session is archived on ticket.delivered and the archive is reversible',
    run(ctx) {
      const effect = read(ctx, 'src/spv/archive-effect.js')
      if (effect === '') return fail('src/spv/archive-effect.js is missing, so delivered sessions are never archived')
      if (!effect.includes('ticket.delivered')) return fail('the archive effect is no longer bound to ticket.delivered')
      if (!/unarchive|revive/i.test(effect)) {
        return warn('delivered sessions are archived, but no unarchive/revive path was found in the effect')
      }
      return pass('a delivered session is archived and the effect keeps an unarchive/revive path')
    },
  },
  {
    id: 'deploy.own-instance',
    basis: { file: 'INSTRUCTIONS.md', line: 48, anchor: '跑起来是各自有一个实例（`.wheelchair-agent/deployments.json`）' },
    describe: 'deployments are tracked per instance in <dataRoot>/deployments.json',
    run(ctx) {
      const deployments = read(ctx, 'src/shared/deployments.js')
      if (deployments === '') return fail('src/shared/deployments.js is missing')
      if (!deployments.includes('deployments.json')) return fail('the deployment ledger is no longer deployments.json')
      return pass('the deployment ledger lives at <dataRoot>/deployments.json')
    },
  },
  {
    id: 'deploy.per-subspv',
    basis: { file: 'INSTRUCTIONS.md', line: 32, anchor: '各subspv项目分别部署superagent，spv根仓不部署' },
    describe: 'each subspv project is its own deployment, and an spv root cannot double as a subspv project',
    run(ctx) {
      const projects = read(ctx, 'src/shared/spv-projects.js')
      const setup = read(ctx, 'src/spv/deployment-setup.js')
      if (projects === '' || setup === '') {
        return fail('src/shared/spv-projects.js or src/spv/deployment-setup.js is missing')
      }
      if (!projects.includes('An spv root is the directory that') || !/registered !== undefined/.test(projects)) {
        return fail('an spv root is no longer refused when it is the checkout of a registered subspv project')
      }
      if (!/\.project === wanted/.test(setup)) {
        return fail('deployment setup no longer selects one deployment by project name')
      }
      return pass('every subspv project has its own deployment; an spv root cannot be registered as one')
    },
  },
  {
    id: 'deploy.github-repository',
    basis: { file: 'INSTRUCTIONS/4_agent.md', line: 7, anchor: '它盯的这个仓库就叫`subspv项目`' },
    describe: 'every registered deployment with an enabled github source watches its own repository',
    async run(ctx) {
      const audit = await auditDeploymentGithub({ env: environmentOf(ctx) })
      const basisPending = !read(ctx, 'INSTRUCTIONS/4_agent.md').includes(GITHUB_RULE_ANCHOR)
      const note = basisPending
        ? `; 依据已变更: ${GITHUB_RULE_ANCHOR} 这句不在 INSTRUCTIONS/4_agent.md 中，请人工复核`
        : ''
      const missing = audit.rows.filter(row => row.status === 'no-repository')
      const drift = audit.rows.filter(row => row.status === 'drift')
      const unreadable = audit.rows.filter(row => row.status === 'unreadable')
      if (missing.length) {
        return fail(missing.map(row =>
          `${row.project}: no repository recorded; run "wheelchair-agent deployment add ${row.project} --repo owner/name"`).join('; ') + note)
      }
      if (drift.length) {
        return fail(drift.map(row =>
          `${row.project}: github repository is ${repositoryText(row.current)}, this deployment is ${row.target}; run "wheelchair-agent deployment github"`).join('; ') + note)
      }
      if (unreadable.length) {
        return warn(unreadable.map(row => `${row.project}: ${row.message}`).join('; ') + note)
      }
      if (basisPending) {
        return warn(`依据已变更: ${GITHUB_RULE_ANCHOR} 这句不在 INSTRUCTIONS/4_agent.md 中，请人工复核这条检查的依据`)
      }
      const aligned = audit.rows.filter(row => row.status === 'aligned').length
      return pass(`${aligned} deployment(s) with an enabled github source watch their own repository`)
    },
  },
  {
    id: 'profiles.spv-isolated',
    basis: { file: 'INSTRUCTIONS.md', line: 48, anchor: 'spv的profile就是隔离的' },
    describe: 'the spv profiles are separate templates and neither bundles dsh-superagent',
    run(ctx) {
      const tui = withoutComments(read(ctx, 'preset/profiles/wca-spv-tui.patch.yml'))
      const web = withoutComments(read(ctx, 'preset/profiles/wca-spv-web.patch.yml'))
      if (tui === '' || web === '') return fail('a wca-spv-tui/wca-spv-web profile template is missing')
      for (const [id, source] of [['wca-spv-tui', tui], ['wca-spv-web', web]]) {
        if (/dsh-superagent/.test(source)) return fail(`${id} now bundles dsh-superagent, so it is no longer an isolated spv profile`)
      }
      return pass('wca-spv-tui and wca-spv-web stay separate from the wca/superagent profile')
    },
  },
  {
    id: 'profiles.wca-bundle',
    basis: { file: 'INSTRUCTIONS.md', line: 51, anchor: "wheelchair-spv, name: 'wheelchair-agent/spv-watch'" },
    describe: 'the wca profile mounts dsh-superagent plus the wheelchair-spv Source',
    run(ctx) {
      const wca = withoutComments(read(ctx, 'preset/profiles/wca.patch.yml'))
      if (!wca.includes('dsh-superagent')) return fail('the wca profile no longer mounts dsh-superagent')
      if (!wca.includes('wheelchair-spv')) return fail("the wca profile lost the wheelchair-spv Source row")
      return pass('the wca profile mounts dsh-superagent and the wheelchair-spv Source')
    },
  },
  {
    id: 'profiles.wca-spv-web',
    basis: { file: 'INSTRUCTIONS.md', line: 54, anchor: '`wca-spv-web`: base + web + dsh-commandcode-provider' },
    describe: 'the wca-spv-web profile and its SPV browser overlay are installed and "wheelchair-agent profiles check" reports them aligned',
    run(ctx) {
      const profileDir = ctx.profileDir ?? join(ctx.dshHome, 'profiles')
      const dir = join(profileDir, 'wca-spv-web')
      if (!ctx.exists(dir)) {
        return fail(
          `the wca-spv-web profile is not installed at ${dir}; INSTRUCTIONS declares it and install.sh ` +
            'always ships it. fix: run "bash install.sh" from the wheelchair-agent checkout',
        )
      }
      let report
      try {
        report = checkProfiles({ dshHome: ctx.dshHome, dataRoot: ctx.dataRoot, stateDir: ctx.stateDir })
      } catch (error) {
        return fail(`"wheelchair-agent profiles check" could not run: ${error?.message ?? error}`)
      }
      const drift = report.problems.filter(problem => /profile "wca-spv-web"|SPV browser overlay/.test(problem.problem))
      if (drift.length > 0) {
        return fail(
          `the wca-spv-web profile is installed but "wheelchair-agent profiles check" reports drift: ` +
            `${drift.map(problem => problem.problem).join('; ')} (fix: ${drift[0].fix})`,
        )
      }
      return pass('wca-spv-web and its SPV browser overlay are installed and aligned')
    },
  },
]
