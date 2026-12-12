/**
 * The file set that makes up the vendored dsh-superagent build.
 *
 * The installer fingerprints the plugin so `install.sh --check` can tell "the sources changed, rebuild"
 * from "the checkout is only new commits". The set is its build inputs (`src/**`, `package.json`,
 * `pnpm-lock.yaml`, `tsconfig.json`, `tsdown.config.ts`) plus the build output (`lib/**`). docs/, tests/,
 * node_modules/ and .artifacts/ are deliberately absent: editing the plugin's own documentation or tests
 * does not require rebuilding `lib/`, and folding them in would make every upstream-doc merge look like a
 * stale install.
 *
 * Pure Node builtins; `install-stamp.js` supplies the digest function so this stays testable on its own.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const VENDORED_TOP_FILES = ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsdown.config.ts']

/** sha256 over sorted `name NUL digest LF` lines: the install component's digest. */
function digestOfFiles(files) {
  const names = Object.keys(files).sort()
  return `sha256:${createHash('sha256').update(names.map(name => `${name}\u0000${files[name]}\n`).join('')).digest('hex')}`
}

/** A component object with a digest over its sorted file map (shared by every install component). */
export function componentOf(files) {
  return { digest: digestOfFiles(files), files }
}

/**
 * The `relative-path -> digest` map of the vendored plugin. Missing inputs are simply absent; `/`-joined
 * keys keep the format identical on every platform.
 */
export function vendoredSuperagentFiles(dir, digestFile) {
  const files = {}
  if (typeof dir !== 'string' || dir === '') return files
  for (const name of VENDORED_TOP_FILES) {
    const file = join(dir, name)
    try {
      if (statSync(file).isFile()) files[name] = digestFile(file)
    } catch {
      // A missing top-level input is simply absent from the map; the digest reflects it.
    }
  }
  for (const sub of ['src', 'lib']) {
    const base = join(dir, sub)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const file = join(entry.parentPath ?? base, entry.name)
      const key = relative(base, file).split(sep).join('/')
      files[`${sub}/${key}`] = digestFile(file)
    }
  }
  return files
}
