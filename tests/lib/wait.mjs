/**
 * tests/lib/wait.mjs — condition polling for tests.
 *
 * A fixed `sleep(2000)` is both too short under load and wasted time when the condition is already
 * true. These helpers poll a condition instead, and when the deadline passes they report what the
 * predicate last observed, so a failure names the state that never arrived rather than only saying
 * "timed out".
 *
 * The default interval is deliberately small: most test conditions are local file/state changes.
 */

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Compact, bounded rendering of a predicate value for timeout messages. */
function observed(value, describe) {
  try {
    const shown = describe === undefined ? value : describe(value)
    if (typeof shown === 'string') return shown
    const text = JSON.stringify(shown)
    return text === undefined ? String(shown) : text.slice(0, 500)
  } catch (error) {
    return `<unprintable: ${error?.message ?? error}>`
  }
}

/**
 * Poll `predicate` until it returns truthy.
 *
 * @param {() => unknown | Promise<unknown>} predicate condition; the truthy value is returned
 * @param {{timeoutMs?: number, intervalMs?: number, label?: string, describe?: (value: unknown) => unknown}} options
 *   `label` is the predicate's description; `describe` can turn the last value into a readable state.
 * @returns the truthy value
 */
export async function waitFor(predicate, { timeoutMs = 5_000, intervalMs = 25, label = 'the condition', describe } = {}) {
  const started = Date.now()
  let last
  let lastError
  while (true) {
    try {
      last = await predicate()
      lastError = undefined
      if (last) return last
    } catch (error) {
      lastError = error
    }
    const elapsed = Date.now() - started
    if (elapsed >= timeoutMs) {
      const state = lastError === undefined
        ? observed(last, describe)
        : `last error: ${lastError?.message ?? lastError}`
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}; last observed: ${state}`)
    }
    await sleep(Math.min(intervalMs, Math.max(1, timeoutMs - elapsed)))
  }
}

/**
 * Wait for `path` to exist and return its contents.
 *
 * `readFile` is injectable so the guard test can exercise the timeout without touching the disk.
 */
export async function waitForFile(path, { timeoutMs = 5_000, intervalMs = 25, label = `file ${path}`, readFile } = {}) {
  const read = readFile ?? (async file => (await import('node:fs/promises')).readFile(file, 'utf8'))
  let lastError
  return waitFor(
    async () => {
      try {
        const text = await read(path)
        lastError = undefined
        return text
      } catch (error) {
        lastError = error
        return false
      }
    },
    {
      timeoutMs,
      intervalMs,
      label,
      describe: () => (lastError === undefined ? `<no ${path}>` : `<${lastError?.code ?? lastError?.message ?? lastError}>`),
    },
  )
}
