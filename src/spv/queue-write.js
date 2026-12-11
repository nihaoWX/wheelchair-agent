/**
 * The one atomic writer for `<queue>/pending/<id>.json`.
 *
 * A task record is visible to the Source only after the final rename, so a crash mid-write can never
 * hand the orchestrator half a JSON document. `submitTask()` (dispatch), `submitMessage()` (a live
 * worker message) and `stop_ticket` share this implementation rather than each carrying its own
 * temporary-file dance.
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function writeTaskRecord(dirs, record) {
  await mkdir(dirs.pending, { recursive: true })
  const temporary = join(dirs.pending, `.${record.id}.tmp`)
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, join(dirs.pending, `${record.id}.json`))
}
