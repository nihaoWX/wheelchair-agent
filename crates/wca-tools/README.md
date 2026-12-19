# wca-tools — the dispatch ledger CLI

`wca-tools` is the single write entry point for wheelchair-agent's own dispatch ledger (the "派活
登记表"). The JS dispatch path (`src/shared/dispatch-ledger.js`) now spawns this binary on every
worker and subspv dispatch; `install.sh` places it beside `wheelchair-agent-core` in `BIN_DIR`
(`$SPV_BIN_DIR` or `~/.local/bin`) and the client searches that directory before a checkout build or
`PATH`. The library lives in this crate for now (per `INSTRUCTIONS/architecture.md`); moving it into
`wca-core` later must keep this CLI contract unchanged.

## Commands

```
wca-tools [--db <path>] register   < in.json   > out.json
wca-tools [--db <path>] transition < in.json   > out.json
wca-tools [--db <path>] get        < in.json   > out.json
wca-tools [--db <path>] advance    < in.json   > out.json
wca-tools [--db <path>] list       < in.json   > out.json
wca-tools --version
```

- Input is one JSON document on **stdin** (not argv). The process reads stdin to **EOF** and has no
  timeout; the caller must close the pipe (for example, `end()` the child's stdin), or the process
  waits forever. Two JSON documents are trailing characters: exit `2`, `bad_input` (fail-closed).
- Output is exactly one JSON line on **stdout**. Diagnostics, if any, go to stderr.
- Exit status: `0` success, `1` business refusal, `2` usage/parse error.
- Unknown fields are **rejected**, not ignored. Every input struct denies unknown fields, so a typo
  such as `paren_id` is exit `2`, `bad_input`, with the field named in the message instead of
  silently registering a root dispatch. An extra `state` on `transition` is refused the same way.
- `id`, `project`, `thread`, and `ask` may be empty strings and still register; validation of their
  meaning is the caller's job. `actor` and `target` are validated (`bad_input`).
- `--db` may appear more than once; the **last** occurrence wins.
- A JSON document that cannot be parsed, or whose field shape is wrong, is `bad_input` with exit
  `2`; a parsed value that violates a contract rule is `bad_input` with exit `1`. A JSON parse error
  and a contract refusal therefore share a code but not an exit status.
- Exit `1` is **not only** a business refusal: `storage_error` and `invalid_path` also exit `1`.
  A shim must branch on `code`, not assume every exit `1` means the ledger understood the request.
- Refusal envelope: `{"ok":false,"code":"<stable machine code>","message":"<one sentence>"}`.
  Codes: `duplicate_id`, `parent_missing`, `illegal_transition`, `unknown_dispatch`, `bad_input`,
  `invalid_path` (a relative environment path or `state_dirs` entry), plus `usage` for a bad invocation and
  `storage_error` for a database/filesystem failure.
- Success envelope: `{"ok":true,"dispatch":{...}}`; `get` returns `{"ok":true,"dispatch":null}` for
  an unknown id. `advance` returns `{"ok":true,"advanced":[...],"errors":[...],"event_log":...}`.
  `list` takes `{}` and returns `{"ok":true,"present":<bool>,"dispatches":[{id,parent_id,actor,
  target,project,thread,state,ticket_id,created_at,updated_at},...]}` (never `ask`). It is read-only:
  it never creates or modifies anything under the data root — no database, directory, table,
  `-wal`/`-shm` sidecar or mtime change. It takes a full byte snapshot of the main database plus any
  `-wal` sidecar into a fresh temporary directory under the process temp root (`wca-tools-list-*`),
  reads that copy with `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX`, and removes the snapshot
  afterwards. **The snapshot contains the raw `ask` text** (it is a byte copy of the whole
  database), even though the query and the response never select `ask`; it is therefore created in
  a `0700` directory with every copied file at `0600`, only the current user can read it, and a
  snapshot left by a killed process is swept by the next `list` once it is older than an hour
  (younger leftovers of a live reader are never touched). A missing or empty file (or one without
  the `dispatch` table) is `present:false` with `dispatches:[]`; corrupt bytes or an unreadable file
  are `storage_error`. Because the snapshot includes the WAL, rows the writer has not checkpointed
  are visible, and an unwritable/read-only data root still returns all rows (the normal read-only
  open would fail there with "attempt to write a readonly database"). The writer itself (and
  `get`/`register`/`transition`/`advance`) still opens the live database and creates/uses the
  `-wal`/`-shm` sidecars. `ok` is always the first key, independent of which workspace crates are
  built. Cost: there is no `LIMIT`, pagination or column filter on the copied database yet, so every
  `list` copies the whole file (plus WAL) into the temp root; I/O and temp-space use grow with the
  ledger (a ~80 MB ledger is one ~80 MB copy per call, and the patrol calls `list` once per round).
  Reducing that with a filtered rebuild or pagination is future work.

`--version` prints `{"v":1,"name":"wca-tools","build":"<short git sha or dev>"}`.

## Read-side advance

`advance` reads the evidence sources under the given state directories (read-only) and applies every
state-machine step each `dispatch` row's evidence proves. One row's evidence is described in
`ARCHITECTURE/dispatch.md` in the repository root.

```json
{"state_dirs":["/abs/state-superagent","/abs/state-other"]}
```

- `state_dirs` is a list of deployment state dirs; each entry must be absolute (a relative entry is
  refused with `invalid_path`). Missing dirs/sources are skipped. A source that exists but cannot be
  read or parsed is reported in `errors` (`{state_dir, message}`) and never blocks the other rows.
- `worker` rows follow `<stateDir>/orchestrator.sqlite` `ticket(id, value)` matched by
  `value.mandate.basis.scope.queueId == dispatch.id`. `accepted` = the unique ticket exists;
  `running` = an assignment has a non-empty `startedAt` or `state == "running"`; `done` =
  `ended.outcome` is `completed` or `merged`; `failed` = `stopped`, `dropped` or `closed`.
  `ticket_id` is filled only when the row has none; an existing link is kept. Missing/ambiguous
  tickets (including the same ticket id found in two state dirs) and unknown outcomes never guess.
- `subspv` rows follow `<stateDir>/subspv/state.json` (`tasks[id].state` in
  `queued-to-subspv`/`waiting-slot`/`processing`/`done`), `subspv/{done,pending}/<id>.json`
  (`claimedAt`/`failedAt`/`endedAt`/`releasedAt`/`releasedBy`/`synthetic`), and
  `subspv/outbox{/read}/*.json` (`kind: "report"` with `taskId`). `accepted` = a known state or
  report; `running` = `processing` or `claimedAt`; `done` = a real report or non-empty `reportAt`;
  `failed` = `failedAt`/`releasedAt`/`releasedBy` (winning over a report), synthetic
  report/`synthetic: true`, `state == "done"` with no `reportAt`/real report (the `subspv stop`
  release path and the closed-without-report path), or `endedAt` without a report. Unknown state
  values do not contribute.
- Each changed row gets one event per state step (with an `advance: ...` note naming the evidence)
  in the same `BEGIN IMMEDIATE` transaction as the state update. Re-running with unchanged evidence
  changes nothing. A row whose evidence changed several steps at once walks them in order, so a
  completed worker that was still `dispatched` ends at `done` with all intermediate events.
- `advanced` lists `{id, from, to, ticket_id}` for every changed row (`from == to` when only the
  ticket link was filled).
- The input may also carry `"event_log": "/abs/path/events.jsonl"` (optional; the request shape and
  `deny_unknown_fields` behavior are unchanged). `advance` first consumes complete newline-terminated
  lines from that optional superagent runtime event log and persists the cursor in `kv` under
  `event_log.cursor` as `{path, inode, offset, prefix, recent}`:
  - `path`, `inode` and `offset` are the original fields. `prefix` is the lowercase hex SHA-256 of
    the file's `[0, min(offset, 4096))` bytes; `recent` is an oldest-first ring of at most 256
    lowercase hex SHA-256 hashes of the most recently consumed complete lines. A line hash covers
    the exact bytes between newlines: the trailing `\n` is excluded, a `\r` is included, and empty
    lines are not recorded. The hash is a self-contained pure-Rust SHA-256 (no new dependency).
  - Legacy cursors that only have `{path, inode, offset}` still load. The next consume stores the
    fingerprint at the current offset and seeds `recent` from the lines already consumed, so a later
    reset can still skip them.
  - A changed path or inode, an offset past the file length, or a prefix fingerprint mismatch (an
    in-place truncate-and-regrow past the old offset, or a same-length rewrite) resets to offset
    zero. On such a reset, the reader snapshots `recent` before the batch and skips complete lines
    whose hash was already in that snapshot while the cursor still advances past them; every line
    not in the snapshot is delivered, including two byte-identical new lines in the same batch
    (e.g. `B,B` after a reset delivers both B lines). A line whose bytes match a pre-reset consumed
    line is skipped even if it appears again in this batch, so byte-identical facts inside the ring
    window (including same-batch duplicates of already-consumed bytes) are inherently ambiguous and
    not replayed. A normal forward read never skips a line. Every consumed complete line's hash is
    added to the ring for future resets.
  - A corrupt stored cursor is an error reported through `advance`'s `errors` (and no cursor/file
    progress is written); it is not silently treated as missing and never triggers a full replay.
  - A trailing partial line without a newline is left unconsumed until later bytes arrive. For a
    complete line that is not valid JSON, the parser takes the last `{` suffix that parses as a
    complete valid event object, which recovers an event glued onto a half-written partial line, and
    drops the line when no such suffix exists. A well-formed JSON object that is not a valid event
    (unknown kind or missing fields) is still ignored as a whole. A missing file is not an error.
  - Event lines only trigger perception: row transitions still come from the evidence above;
    consuming the jsonl never changes a dispatch row or appends a dispatch event. A read failure is
    reported in `errors` with the event-log path in `state_dir`, and the sqlite/file evidence pass
    still runs.
- The `advance` output always has an `event_log` field: `{consumed, cursor}` when the input carried a
  non-empty `event_log` path, and `null` otherwise. `consumed` is the number of new known event facts
  consumed in this run — complete, valid event lines delivered (known kind and all required string
  fields), including events delivered while reading after a reset. Lines skipped by the dedupe ring,
  unknown kinds, ignored objects and malformed lines do not count. `cursor` is
  `{path, inode, offset}` from `event_log.cursor` after the pass, or `null` when no cursor is stored
  (including when the event log is missing). A read failure reports `consumed: 0` and the cursor
  currently stored, alongside the error in `errors`.

## Where the database lives

1. `--db <path>` (highest priority; used exactly as written, so it may be relative)
2. `$WCA_DISPATCH_DB`
3. `< $WHEELCHAIR_AGENT_HOME or $HOME/.wheelchair-agent >/dispatch.db`

Environment-derived paths (`WCA_DISPATCH_DB`, `WHEELCHAIR_AGENT_HOME`, `HOME`/`USERPROFILE`) must be
absolute; a relative value is refused with `invalid_path`. This follows `src/shared/home.js`, which
already rejects a relative `WHEELCHAIR_AGENT_HOME` as `HOME_INVALID`; a relative path would select a
different ledger for every spawn directory.

Missing parent directories are created. The connection opens with `PRAGMA busy_timeout=5000` and
`PRAGMA journal_mode=WAL`; every write is a short `BEGIN IMMEDIATE` transaction. If another process
holds the exclusive lock needed for the cold-start WAL conversion, the conversion retries up to three
attempts with a 200 ms pause; if it still cannot convert, the command returns `storage_error`, which
is safe to retry. Read commands also open (and create) the ledger: `get` against a missing path
creates the file and its parent directories. A read-only path therefore fails with `storage_error`
(exit `1`), not `get`-specific `bad_input`.

## Tables

Column names are the JSON keys and are part of the contract.

```sql
CREATE TABLE dispatch(
  id         TEXT PRIMARY KEY,
  parent_id  TEXT NULL,
  actor      TEXT NOT NULL,
  target     TEXT NOT NULL,
  project    TEXT NOT NULL,
  thread     TEXT NOT NULL,
  ask        TEXT NOT NULL,
  state      TEXT NOT NULL,
  ticket_id  TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE event(
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatch_id TEXT NOT NULL,
  at          TEXT NOT NULL,
  from_state  TEXT NULL,
  to_state    TEXT NOT NULL,
  note        TEXT NULL
);
CREATE INDEX IF NOT EXISTS event_dispatch ON event(dispatch_id);
CREATE TABLE kv(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

Timestamps are UTC ISO-8601 with millisecond precision (`2026-12-14T11:09:42.100Z`).

## State machine

```
dispatched ──> accepted ──> running ──> done
     │             │            │
     └─────────────┴────────────┴──> failed
```

`done` and `failed` are terminal: every move out of them is refused. Every other jump (for example
`dispatched -> running`, or a self-transition) is refused with `illegal_transition`. An unknown `to`
value is `bad_input`. Registration always creates the row in `dispatched`; the creation event has
`from_state = NULL`.

## Requests

`register`:

```json
{"id":"d-1","parent_id":null,"actor":"operator","target":"worker",
 "project":"tools/wheelchair-agent","thread":"spv:wca-tools","ask":"add the ledger",
 "ticket_id":null}
```

`actor` is `operator`, `spv`, or `subspv:<project>`; `target` is `worker` or `subspv`. Anything else
is `bad_input`.

`transition`:

```json
{"id":"d-1","to":"accepted","note":"picked up"}
```

`note` is optional and lands on the event row. The current state is read inside the transaction;
the caller never supplies the `from` state.

`get`:

```json
{"id":"d-1"}
```

## Rules the implementation enforces

1. The caller owns the id. Registering it twice is `duplicate_id`; the first row is untouched.
2. A non-null `parent_id` must already exist in the same database (`parent_missing`). The chain is
   query-time only; nothing is denormalised. The CLI keeps refusing a missing parent, but the JS
   dispatch layer treats it as degradation: `recordDispatch()` retries the row with `parent_id:
   null`, delivers the task, and records one deduplicated anomaly naming the lost parent.
3. Every successful transition appends exactly one `event` in the **same transaction**. A refused
   transition appends nothing.
4. Every write is all-or-nothing: a rejection leaves no partial row and no partial event.
5. Actor/target validation happens before the duplicate and parent checks, so a duplicate
   registration with an invalid actor reports `bad_input` rather than `duplicate_id`.

## Example session

```console
$ printf '%s\n' '{"id":"d-1","actor":"operator","target":"worker","project":"tools/wheelchair-agent","thread":"spv:wca-tools","ask":"add the ledger"}' \
    | wca-tools --db /tmp/wca/dispatch.db register
{"ok":true,"dispatch":{"id":"d-1","parent_id":null,"actor":"operator","target":"worker","project":"tools/wheelchair-agent","thread":"spv:wca-tools","ask":"add the ledger","state":"dispatched","ticket_id":null,"created_at":"...","updated_at":"..."}}

$ printf '%s\n' '{"id":"d-1","to":"accepted"}' \
    | wca-tools --db /tmp/wca/dispatch.db transition
{"ok":true,"dispatch":{...,"state":"accepted","updated_at":"..."}}

$ printf '%s\n' '{"id":"d-1"}' | wca-tools --db /tmp/wca/dispatch.db get
{"ok":true,"dispatch":{...}}
```

## Verification

`cargo test -p wca-tools` covers the state machine, duplicate/parent/unknown-id refusals, rolling
back on a refusal, the event log growing with the row, database path precedence, unknown-field
rejection, the cold-start WAL retry, a process-level rollback after a failed event insert, and the
process boundary (spawning the real binary and asserting exit codes plus one-line stdout).
