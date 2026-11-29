import { join } from 'node:path'

import { load, PRESET_DIR, STATE_DIR, PROJECTS_ROOT } from './io.js'

/** `check`：四项运行时健康检查，任一项失败退出 1。 */
async function commandCheck() {
  const { runChecks } = await load('src', 'spv', 'check.js')
  const results = runChecks({
    serviceScript: join(PRESET_DIR, 'commands', 'superagent-service.py'),
    presetDir: PRESET_DIR,
    stateDir: STATE_DIR,
    prepareScript: join(PRESET_DIR, 'prepare.sh'),
    projectsRoot: PROJECTS_ROOT,
  })
  let failed = 0
  for (const item of results) {
    if (item.ok) {
      process.stdout.write(`OK: ${item.name} — ${item.detail}\n`)
    } else {
      failed += 1
      process.stdout.write(`FAIL: ${item.name} — ${item.detail}\n`)
      if (item.fix) process.stdout.write(`fix: ${item.fix}\n`)
    }
  }
  process.exit(failed === 0 ? 0 : 1)
}

export { commandCheck }
