import { existsSync } from 'node:fs'

import { exec } from './io.js'

/** `service` / `jobctl`：把参数原样交给 python 实现。 */
function commandPython(script, argv, name) {
  if (!existsSync(script)) {
    process.stderr.write(`wheelchair-agent: ${name} is missing at ${script}\n`)
    process.stderr.write('fix: run "bash install.sh" from the wheelchair-agent checkout\n')
    process.exit(1)
  }
  exec('python3', [script, ...argv])
}

export { commandPython }
