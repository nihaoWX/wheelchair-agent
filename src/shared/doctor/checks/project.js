/**
 * Project-scoped checks: `doctor --project <project>` inspects one checkout of this machine.
 *
 * The repo-wide checks are about the code; these are about a project on disk, so they only run when the
 * operator names one.
 */

import { statSync } from 'node:fs'
import { join } from 'node:path'

const PROJECT_PREFIX = /^(tools|research)\/[^/]+/

function fail(finding) {
  return { status: 'fail', finding }
}

function pass(finding) {
  return { status: 'pass', finding }
}

export const CHECKS = [
  {
    id: 'project.mode',
    scope: 'project',
    basis: {
      file: 'INSTRUCTIONS.md',
      line: 24,
      anchor: '普通开发项目(`tools/<a tool>`)用clone，研究项目（`research/<a task>`）用worktree',
    },
    describe: 'the named project is a plain clone under tools/ and a linked worktree under research/',
    run(ctx) {
      const project = String(ctx.project ?? '').replace(/\/+$/, '')
      if (!PROJECT_PREFIX.test(project)) {
        return fail(`project must be tools/<name> or research/<name>, got ${JSON.stringify(ctx.project)}`)
      }
      const root = ctx.projectsRoot ?? join(process.env.HOME ?? '', 'bioagentforge')
      const checkout = join(root, project)
      let info
      try {
        info = statSync(checkout)
      } catch {
        return fail(`no checkout at ${checkout}`)
      }
      if (!info.isDirectory()) return fail(`${checkout} is not a directory`)
      let gitInfo
      try {
        gitInfo = statSync(join(checkout, '.git'))
      } catch {
        return fail(`${checkout}/.git is missing; the project is not a git checkout`)
      }
      const actual = gitInfo.isDirectory() ? 'clone' : 'worktree'
      const expected = project.startsWith('research/') ? 'worktree' : 'clone'
      if (actual !== expected) {
        return fail(`${project} is a ${actual}; INSTRUCTIONS says ${expected === 'clone' ? 'tools/ projects are clones' : 'research/ projects are worktrees'}`)
      }
      return pass(`${project} is a ${actual}, as INSTRUCTIONS prescribes`)
    },
  },
]
