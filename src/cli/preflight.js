/**
 * `wheelchair-agent preflight` — one cheap request per commandcode slot to learn whether dispatch can
 * work at all. Exit codes are stable so scripts can branch: 0 ok, 1 credit, 2 rate, 3 network.
 */
import { UsageError } from './io.js'

export const PREFLIGHT_USAGE = `wheelchair-agent preflight [options]

Ask the commandcode provider whether the currently configured slots can send a request
(max_tokens=1). Every slot is tried; the verdict is ok unless no slot is usable.

  --json               print one JSON object instead of lines
  --model <id>         model to probe (default: deepseek/deepseek-v4-pro)
  --api-base <url>     commandcode API base (default: https://api.commandcode.ai)
  --timeout <ms>       per-slot timeout (default: 8000)

Exit: 0 ok, 1 credit, 2 rate limit, 3 network/unknown.`

export async function commandPreflight(argv) {
  let json = false
  let model
  let apiBase
  let timeoutMs
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]
    if (word === '--help' || word === '-h') {
      process.stdout.write(`${PREFLIGHT_USAGE}\n`)
      return 0
    }
    if (word === '--json') {
      json = true
      continue
    }
    if (word === '--model' || word === '--api-base' || word === '--timeout') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${word} needs a value`)
      if (word === '--model') model = value
      else if (word === '--api-base') apiBase = value
      else {
        timeoutMs = Number(value)
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError('--timeout must be a positive number of milliseconds')
      }
      index += 1
      continue
    }
    throw new UsageError(`unknown argument ${JSON.stringify(word)} for "preflight"`)
  }
  const { preflight, PREFLIGHT_EXIT } = await import('../spv/liveness/preflight.js')
  const verdict = await preflight({
    ...(model === undefined ? {} : { model }),
    ...(apiBase === undefined ? {} : { apiBase }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
  if (json) {
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`)
  } else {
    for (const slot of verdict.checked ?? []) {
      process.stdout.write(
        `slot ${slot.id ?? '?'}: ${slot.result}` + `${slot.reason === undefined ? '' : ` — ${slot.reason}`}\n`,
      )
    }
    process.stdout.write(`preflight: ${verdict.result}${verdict.reason === undefined ? '' : ` (${verdict.reason})`}\n`)
  }
  return PREFLIGHT_EXIT[verdict.result] ?? 3
}
