/**
 * The atomic writers for the deployment queue.
 *
 * A record is visible to its consumer only after the final rename, so a crash mid-write can never hand
 * it half a JSON document. `submitTask()` (dispatch) uses `writeTaskRecord`; `submitMessage()` (a live
 * worker message, marked `kind: 'message'`) writes exclusively through `link` in dispatch.js, not here;
 * `stop_ticket` writes through `writeTicketCommand` into `ticket-command/`, a sibling of `pending/` —
 * never into `pending/`, which is the Source's human-message queue.
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

async function writeAtomically(directory, record) {
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${record.id}.tmp`)
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  await rename(temporary, join(directory, `${record.id}.json`))
}

export async function writeTaskRecord(dirs, record) {
  await writeAtomically(dirs.pending, record)
}

/** `<queue>/ticket-command/`: read by dsh-superagent's ticket-command Source, moved into its `read/`. */
export async function writeTicketCommand(dirs, record) {
  await writeAtomically(join(dirs.root, 'ticket-command'), record)
}
