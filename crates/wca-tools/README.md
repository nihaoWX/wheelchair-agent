# wca-tools — the dispatch ledger CLI

`wca-tools` is the single write entry point for wheelchair-agent's own dispatch ledger (the "派活
登记表"). The first milestone is deliberately narrow: a library plus the command-line contract. No
JavaScript file calls it yet; the future JS shim will spawn this binary once per operation. The
library lives in this crate for now (per `INSTRUCTIONS/architecture.md`); moving it into `wca-core`
later must keep this CLI contract unchanged.

## Commands

```
wca-tools [--db <path>] register   < in.json   > out.json
wca-tools [--db <path>] transition < in.json   > out.json
wca-tools [--db <path>] get        < in.json   > out.json
wca-tools --version
```

- Input is one JSON document on **stdin** (not argv).
- Output is exactly one JSON line on **stdout**. Diagnostics, if any, go to stderr.
- Exit status: `0` success, `1` business refusal, `2` usage/parse error.
- A JSON document that cannot be parsed, or whose field shape is wrong, is `bad_input` with exit
  `2`; a parsed value that violates a contract rule is `bad_input` with exit `1`. A JSON parse error
  and a contract refusal therefore share a code but not an exit status.
- Refusal envelope: `{"ok":false,"code":"<stable machine code>","message":"<one sentence>"}`.
  Codes: `duplicate_id`, `parent_missing`, `illegal_transition`, `unknown_dispatch`, `bad_input`,
  `invalid_path` (a relative environment path), plus `usage` for a bad invocation and
  `storage_error` for a database/filesystem failure.
- Success envelope: `{"ok":true,"dispatch":{...}}`; `get` returns `{"ok":true,"dispatch":null}` for
  an unknown id. `ok` is always the first key, independent of which workspace crates are built.

`--version` prints `{"v":1,"name":"wca-tools","build":"<short git sha or dev>"}`.

## Where the database lives

1. `--db <path>` (highest priority; used exactly as written, so it may be relative)
2. `$WCA_DISPATCH_DB`
3. `< $WHEELCHAIR_AGENT_HOME or $HOME/.wheelchair-agent >/dispatch.db`

Environment-derived paths (`WCA_DISPATCH_DB`, `WHEELCHAIR_AGENT_HOME`, `HOME`/`USERPROFILE`) must be
absolute; a relative value is refused with `invalid_path`. This follows `src/shared/home.js`, which
already rejects a relative `WHEELCHAIR_AGENT_HOME` as `HOME_INVALID`; a relative path would select a
different ledger for every spawn directory.

Missing parent directories are created. The connection opens with `PRAGMA busy_timeout=5000` and
`PRAGMA journal_mode=WAL`; every write is a short `BEGIN IMMEDIATE` transaction.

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
   query-time only; nothing is denormalised.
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
back on a refusal, the event log growing with the row, database path precedence, and the process
boundary (spawning the real binary and asserting exit codes plus one-line stdout).
