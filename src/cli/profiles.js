import { UsageError, load, DSH_HOME, STATE_DIR, DATA_ROOT } from './io.js'
import { PROFILES_USAGE } from './usage.js'

/**
 * `profiles`：the machine-wide profile command. `sync` is the same path install.sh uses; `check` is
 * read-only and safe on a live machine (`--check` in install.sh calls it).
 */
async function commandProfiles(argv) {
  const profiles = await load('src', 'spv', 'profiles.js')
  let action = 'sync'
  let port
  const words = []
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--port') {
      const value = argv[index + 1]
      if (value === undefined) throw new UsageError('profiles --port needs a number')
      index += 1
      port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`invalid --port ${JSON.stringify(value)}`)
    } else if (word.startsWith('--port=')) {
      port = Number(word.slice('--port='.length))
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`invalid --port ${JSON.stringify(word.slice(9))}`)
    } else if (word === '-h' || word === '--help') {
      process.stdout.write(PROFILES_USAGE)
      return
    } else if (word.startsWith('-')) throw new UsageError(`unknown profiles option ${JSON.stringify(word)}`)
    else words.push(word)
  }
  if (words.length > 1) throw new UsageError('profiles takes one of sync|check')
  if (words[0] === 'check') action = 'check'
  else if (words[0] === 'sync') action = 'sync'
  else if (words[0] !== undefined) throw new UsageError(`unknown profiles command ${JSON.stringify(words[0])}`)

  const options = { dshHome: DSH_HOME, dataRoot: DATA_ROOT, stateDir: STATE_DIR }
  if (port !== undefined) options.port = port
  const report = action === 'sync' ? profiles.syncProfiles(options) : profiles.checkProfiles(options)
  const text = action === 'sync' ? profiles.formatSyncReport(report) : profiles.formatCheckReport(report)
  process.stdout.write(`${text}\n`)
  process.exit(action === 'sync' ? (report.problems.length === 0 ? 0 : 1) : (report.ok ? 0 : 1))
}

export { commandProfiles }
