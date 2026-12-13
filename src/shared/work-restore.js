/**
 * Reading the reclaim record and rendering the copy-paste rebuild commands (`work restored`).
 *
 * Split from `src/shared/work.js` when the planner bridge gained the explicit-directory and
 * `--older-than` options: the record/rendering half is independent of planning and deleting, and the
 * size guard keeps `work.js` under the same recorded line budget.
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { resolveData } from './home.js'

/** Quote one value for a POSIX shell. The rebuild commands are meant to be pasted, so this matters. */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * The last record for `ticket`, or an error that names the exact file that was searched. A retraction line
 * (`retracted: true`) cancels the record before it, so a failed delete never produces rebuild instructions.
 */
export async function readReclaimed({ home, stateDir, env = process.env, ticket }) {
  const file = resolveData({ env, home, stateDir }).reclaimed
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`no reclaim record at ${file}`)
    throw error
  }
  const records = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      records.push(JSON.parse(line))
    } catch {
      // A truncated final line from a crash is skipped rather than hiding earlier records.
    }
  }
  let chosen
  for (const record of records) {
    if (record?.name !== ticket) continue
    if (record.retracted === true) chosen = undefined
    else chosen = record
  }
  if (chosen === undefined) throw new Error(`no reclaim record for ${ticket} in ${file}`)
  return { file, record: chosen }
}

/** Copy-paste commands that clone the source repository at the recorded commit. */
export function restoreCommands(record, { root = process.cwd() } = {}) {
  if (typeof record?.remote !== 'string' || record.remote === '') {
    throw new Error(`the record for ${record?.name ?? 'this ticket'} has no remote URL`)
  }
  if (typeof record.head !== 'string' || record.head === '') {
    throw new Error(`the record for ${record.name} has no HEAD commit`)
  }
  const target = typeof record.path === 'string' && record.path !== '' ? record.path : join(root, record.name)
  const lines = [
    `mkdir -p ${shellQuote(dirname(target))}`,
    `git clone ${shellQuote(record.remote)} ${shellQuote(target)}`,
    `cd ${shellQuote(target)}`,
  ]
  // The clone's `origin` is exactly `record.remote`, whatever the original remote was named.
  lines.push(record.branch ? `git fetch origin ${shellQuote(record.branch)}` : 'git fetch origin')
  lines.push(`git checkout --detach ${shellQuote(record.head)}`)
  return lines.join('\n')
}
