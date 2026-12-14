/**
 * Check that the installed `wca-tools` can actually run, without opening the ledger database.
 *
 * Dispatch deliberately degrades to "deliver + box anomaly" when this binary is missing, so a broken
 * install would otherwise stay silent until an operator noticed the anomalies. This check runs
 * `--version` only; a clean machine with no `dispatch.db` must still pass.
 */
import { spawnSync } from 'node:child_process'

import { EXPECTED_VERSION, resolveBinary } from '../../dispatch-ledger.js'

function fail(finding) {
  return { status: 'fail', finding }
}

function pass(finding) {
  return { status: 'pass', finding }
}

export const CHECKS = [
  {
    id: 'ledger.wca-tools-version',
    source: {
      file: 'INSTRUCTIONS/architecture.md',
      quote: 'rust写，就写在`wca-tools`里。2026-12-14此时的wca rust端还只是napi被js用，所以我们目前一点点迁移为rust的话就先做在一个独立的`wca-tools`先，后续再处理怎么合并。',
    },
    describe: 'the wca-tools binary is executable and reports the ledger contract version this client expects',
    run(ctx) {
      const binary = resolveBinary({ env: ctx.env ?? process.env, binary: ctx.wcaToolsBin })
      const out = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 5_000, env: ctx.env ?? process.env })
      if (out.error) {
        return fail(
          `the wca-tools binary could not run (${binary}): ${out.error.message}. ` +
          'fix: reinstall with "bash install.sh", or set WCA_TOOLS_BIN to the binary',
        )
      }
      if (out.status !== 0) {
        return fail(
          `"${binary} --version" exited ${out.status}: ${String(out.stderr ?? '').trim() || 'no diagnostic'}. ` +
          'fix: reinstall with "bash install.sh", or set WCA_TOOLS_BIN to the binary',
        )
      }
      let version
      try {
        version = JSON.parse(String(out.stdout ?? '').trim())
      } catch {
        return fail(`"${binary} --version" did not print one JSON object: ${String(out.stdout ?? '').trim() || '<empty>'}`)
      }
      if (version?.name !== 'wca-tools' || version?.v !== EXPECTED_VERSION) {
        return fail(
          `the wca-tools binary speaks ${JSON.stringify(version)}, but the client expects {"v":${EXPECTED_VERSION},"name":"wca-tools"}. ` +
          'fix: rebuild with "bash build/build-core.sh" and reinstall with "bash install.sh"',
        )
      }
      return pass(`wca-tools ${version.v} runs from ${binary}`)
    },
  },
]
