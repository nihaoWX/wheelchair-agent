# Liveness patrol, held dispatch, and the supervisor retry ladder

Design note for the four-plane liveness patrol (part A), held dispatch, and the retry ladder (part B).
It mirrors `src/spv/liveness/` one section per module; the operator-facing surface is
`wheelchair-agent preflight`, `wheelchair-agent retry`, and the `force` argument of the dispatch tools.

## Why the inbox watcher

All of it runs once per inbox poll (`src/spv/inbox/watcher.js` → `pollOnce`), inside the same
try/catch as the failure/end scans, so a deployment process gets patrols only while it is up, uses
the interval the operator already configured (`SPV_INBOX_INTERVAL_SECONDS`, default 60s), and a
failed round only logs a warning and is retried on the next poll. Rounds are skipped entirely when
the watcher has no own deployment (`own.entry === null`): a process that cannot name its deployment
cannot patrol planes or release that deployment's held tasks.

## The four planes (`planes.js`)

Each plane reports `running`, `stale`, or `unknown` with a one-line reason; the reasons are shown in
the anomaly detail and in `retry --status`. "stale" means the plane's evidence contradicts a live
worker; "unknown" means the check could not be made (missing file, no pid, unreadable state).

1. **Service**: the deployment's own `/orchestrator/api/state` HTTP answer, plus
   `portListenerPid(port)` from `src/spv/panel-instance.js`. No HTTP answer → stale. HTTP answers but
   no listener pid → stale (the other half of "HTTP says running").
2. **Session**: the dsh session log, `<dshHome>/.artifacts/<newest>.log` by default
   (`SPV_LIVENESS_LOG` pins one). Missing → unknown; zero bytes or older than
   `SPV_LIVENESS_SESSION_IDLE_MS` (24h) → stale; otherwise running. This is deliberately weak
   evidence (a quiet agent is not a dead one), so it only ever *supports* running.
3. **Orchestrator**: `probe()`/`deploymentState()` from `src/spv/health.js` (the existing
   `x-orchestrator-request: 1` client), combined with the owning host pid:
   - HTTP alive **and** `portListenerPid`/`processAlive` say the pid is gone → **stale**
     (`HTTP 说 running，但 pid 4242 已死`). This is the "HTTP says running but pid dead" case.
   - HTTP alive and the pid is ours → running; HTTP alive with no listener pid → stale; a pid the
     kernel refuses to report (EPERM) → unknown.
   - No HTTP answer → stale (`探活无应答`).
   It never scans `/proc` beyond the owning process's cmdline via the existing helpers, and never
   probes a non-deployment port.
4. **Subspv**: reads `<stateDir>/subspv/host.json` with `readHostRecord()` and asks
   `subspvHostState()` (pid + HTTP on the recorded port) whether the host is ours, then reduces that
   to the subspv lifecycle words with `subspvLifecycle()` — both moved to
   `src/shared/subspv/lifecycle.js` so the patrol does not import the CLI. `unknown` stays
   `unknown`; `stopped`/`occupied`/`unconfigured` mean stale for the worker plane. A `running`
   answer now also needs the consumer's fresh heartbeat and a matching `/proc` start time (a pid is
   not identity), so a live-but-crippled host is stale here too. The conclusion is *consumed*, not
   reimplemented.

## Stale assignments (`staleAssignments` in `planes.js`)

A ticket assignment is stale when, at the same moment:

- its `state` is `running` (an `ended` assignment is the failure/end scanners' business);
- its last activity — `max(startedAt, deliveredAt, report.at, ticket.updatedAt)` — is older than
  `SPV_LIVENESS_STALE_MS` (default 30m);
- the plane that owns it is not `running`. Ownership comes from `mandate.basis.scope`: a `queueId`
  or `source` mentioning `subspv` means the subspv plane, everything else means the orchestrator.

## Reporting once (`patrol.js`, `box-update.js`)

`records/liveness.json` is the idempotency ledger: `reported[<ticketId>:<assignmentId>:liveness]`
stores `{at, ticket, assignment, cause, plane}` and `lastPatrol` keeps the last planes for status.
The key contains ticket **and** assignment plus the `liveness` marker, so a re-dispatch or a retry
gets its own notice while the same assignment is reported exactly once.

The cursor also caches a snapshot of every open ticket's assignments
(`tickets[id] = {title, ended, updatedAt, mandate, assignments, seenAt}`, pruned after 7 days).
The failure/end scanners only refetch a ticket whose `updatedAt` moved, but staleness grows with
time, so every poll re-evaluates the cached assignments without a second listing or detail request;
a fresh detail from this round replaces its snapshot.

The anomaly and the notice have different guarantees. The box entry is **exactly-once**: the loop
adopts an entry already on record for the assignment (`findCard`, e.g. the `#107` failure anomaly)
and otherwise creates one; it then persists `{boxId, injected: false}` immediately, *before*
injecting. A crash between the box write and the cursor write therefore leaves one entry that the
next poll injects, never a second entry. The notice is **at-least-once**: after injection the cursor
is updated to `injected: true`; a crash between the inbox write and that update repeats the notice
once on the next poll (it does not add a second box entry).

Each notice also creates a `wca-box` anomaly — title `worker 掉了（<cause>）：<ticket> / <assignment8>`,
`source: liveness`, the ticket/assignment ids, and a detail body with the last activity, the owning
plane and its reason, the project/thread, the cause class, and the actionable line. After recovery
the same assignment produces nothing: the ledger entry stays, the predicate no longer matches.

Because `crates/**` is out of scope, `box-update.js` appends lines to an existing anomaly by
read-modify-write of `<dataRoot>/wca-box/box.jsonl` under the same `box.lock` protocol as the Rust
core (O_EXCL, 30s stale, atomic temp+rename, 1024-byte clamp). It is the only JS path that touches
the mailbox file, and it is used solely to update the retry/held anomaly the code itself created.

## Cause classification (`cause.js`)

Text is normalized through `safeSummary()` from `src/spv/inbox/failures.js` (redaction included)
before matching, so secrets never reach a title. First match wins:

| cause | matches | actionable sentence |
| --- | --- | --- |
| `provider-credit` | insufficient credits / credit balance / quota / 余额 / 额度 / 402 | top up `COMMANDCODE_API_KEY_2`/`_3`, then `wheelchair-agent retry <ticket>` |
| `provider-rate` | 429 / rate limit / too many requests / 限流 | wait or switch `COMMANDCODE_API_KEY_2`/`_3` |
| `provider-network` | `ECONN*`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, timeout, 网络/连接 | check network, retry |
| `interrupt` | the existing interrupt regex (`restart|interrupt|shutdown|crash|host|killed|abort`) | retry |
| `auth` | `401`/`403`, invalid api key/credential/token, unauthorized, authentication | switch `COMMANDCODE_API_KEY_2`/`_3` (or re-login), re-dispatch; **never retried** |
| `other` | everything else | inspect the log |

`auth` is checked before the credit words on purpose: a 401 body often also says
"insufficient credits", and waiting the 15m tail forever would never fix a dead key. It is the only
non-retryable provider class here (`RETRYABLE_CAUSES` excludes it); context-too-long, 413 and
malformed-body causes remain `other` and are also non-retryable at the ladder level.

A failed assignment classifies from its report summary; an ended assignment without a report uses
the interrupt regex; a stale assignment without either uses the session-log tail and falls back to
`interrupt` (the worker disappeared, which is indistinguishable from a host restart).

## Preflight (`preflight.js`)

`wheelchair-agent preflight` (and every gate) sends one cheap request — `max_tokens: 1`, one `ping`
message — to the currently effective commandcode slot(s), then to the fallbacks, and reports whether
*any* slot can send. It uses the same wire shape as the provider's OpenAI transport
(`POST <apiBase>/provider/v1/chat/completions` with `authorization: Bearer`, `content-type`,
`accept` and a small `user-agent`), because importing the installed provider bundle is not possible
outside cordis. It deliberately does not pretend to be the CLI: the preflight asks only whether a
slot can send one token.

The probe model comes from one resolver shared by `probeSlot` and `preflight`: an explicit `model`
(the CLI's `--model`), then `WCA_PREFLIGHT_MODEL`, then the cheap default
`deepseek/deepseek-v4.1-flash`. A blank value counts as unset at every level, so an empty
environment variable does not switch the model to the empty string. The verdict carries the model
that was actually used, and the CLI prints it (`--json` exposes it as `model`).

Slots come from `~/.dsh/.credentials.yaml` `refs:` entries matching `COMMANDCODE` (merged with
`COMMANDCODE_API_KEY` from the environment, which wins, plus `~/.commandcode/auth.json` as
`default`), de-duplicated by key. A 402, 429 whose body mentions credits/quota/balance, or a 401/403 is
`credit` (the slot cannot send); a plain 429 is `rate`; a thrown fetch/network error or 5xx is
`network`. A 400 counts as "the endpoint answered, so the credential is sendable" (`ok`).

The verdict carries `auth: true` when **every** probed slot answered 401/403 (or an auth word):
that is a key problem, not a balance problem, so the reason says `密钥无效` and the supervisor
ladder stops with the must-fail note instead of waiting the tail forever. The dispatch verdict stays
`credit` (the slot still cannot send), so dispatch still holds, with a key-switch note. One 401 plus
one 402 is a balance wait, not an auth stop.

`preflight` returns `ok` on the first working slot and otherwise the worst aggregate
(credit > rate > network); no slots at all is `network` with "no configured slots" — a machine with
no key is *cannot judge*, not *out of credit*, so it must not hold every dispatch. Exit codes are
`0 ok / 1 credit / 2 rate / 3 network`; the CLI prints the model, one line per slot, then the
verdict, and `--json` prints the full verdict.

## Held dispatch (`held.js`, `release.js`, `gate.js`)

Holding happens inside `dispatch_worker`/`dispatch_subspv` after validation *and* after
routing/admission (`ensureDeploymentStarted`, `ensureDispatchAllowed`): if preflight says
credit/rate (and `force !== true`), the task is persisted in `records/held.json` and the tool
returns `{id, thread, project, note}` with a "held, not dispatched" note instead of a task id.
Running it last keeps a bad project path or a policy miss failing with its own error rather than a
hold. The gate is skipped when the repository test suite is running
(`WCA_TEST_RUN_ID`/`NODE_TEST_CONTEXT` set and no injected `preflight` seam), so tests never reach
the real provider. Nothing is silently lost: the payload (task, preset,
goal, acceptance, allowMerge, timeoutMs) is in the record.

The id is `held-<worker|subspv>-<sha256(kind\0project\0thread\0task)[0:12]>`, so a held task is
idempotent by task text: submitting the same task again never queues a second copy. If the provider
still blocks it, the gate returns the same record (`fresh: false`) and creates no second anomaly; if
the provider is `ok` (or the call passes `force`), the gate returns the persisted record and the tool
releases it through `releaseHeldTask` — marked due first (`releaseHeld`) so a just-held record
(`nextAt = now + 15m`) is released immediately, then `tickHeld({only: id})` dispatches it exactly
once and marks it `released`. A later watcher tick therefore has nothing left to release: no
duplicate task, the dispatch tool's `force` only decides which `releasedBy` the history records.
An anomaly `已挂起（provider-credit）：<task>` is created once (`source: held`, `boxId` remembered),
and every 24h of waiting appends exactly one `仍在挂起` line to it.

`tickHeld` runs once per liveness round when the deployment identity is known (the round is skipped
without one). It works in three phases so an 8s provider probe never blocks `retry --force` or a
second tick: (1) under `records/held.lock` (`mkdir` lock with stale reap) it classifies `releasing`
records and collects the due ones; (2) outside the lock it probes them with preflight, each probe
wrapped so one provider throw cannot abort the other records; (3) under the lock again it settles
each record — but only if it is still `held` with the `nextAt` observed in phase one, so a
concurrent tick that already moved it is left alone. A record is then moved to `releasing`
*before* `releaseHeldTask` is called, so the watcher and a concurrent `retry --force` in another
process cannot both dispatch it.
A crash after the claim leaves `releasing`: past a five-minute grace it is recorded once as
`释放中断` and never re-dispatched (at-most-once on crash, never twice). Recovery calls
`releaseHeldTask`, which re-validates the deployment and re-submits through the same `submitTask` /
`dispatchSubspvTask` primitives as a normal dispatch, marking the record `released` with the new
task id, and closes the same card with `已释放（<new id>）` plus a `已释放：<id>` line so it cannot
stay open promising an auto-release. A failed release keeps it held and retries in 15m; if an operator
stop arrived while that release was in flight (`stopRequested`), the failed settle honours the stop
instead (record `stopped`, card `已停止（operator stop）`) and it is never probed again. A successful
release after such a stop is still recorded as released, with `operator stop 请求时已释放` in the line.
`wheelchair-agent retry --force <id>`
sets `nextAt = now` and `force = true`, then runs the release synchronously (it reports `released`
or `release failed` before returning, rather than waiting for the next watcher tick); `retry --stop-all`
stops held records too.

## Retry ladder (`retry.js`, `tickets.js`)

`records/retries.json` maps `<ticketId>:<assignmentId>` to
`{ticketId, assignmentId, attempts, rungs, nextAt, lastCause, mode, cardId, cardInjected, history[]}`
and is written atomically on every change, so a restart resumes the schedule. `attempts` counts
**every fired attempt**, including the credit/rate waits, so titles and notes stay honest; `rungs`
advances only when a rung is consumed (credit/rate waits do not). Entries are created by
`enqueueRetries` for the latest assignment of an open ticket that either failed with a retryable
cause (credit/rate/network/interrupt) or was reported stale; the first rung is `ladder[0]` (1m).
Closed tickets (`ticket.ended`) and tickets the upstream predicate already rejects are not enqueued
(the stale ones get `mode: 'host-resume'` instead, see below).

Each due tick:

1. re-reads the ticket through `tickets.js`; a vanished ticket stops the entry;
2. applies the same predicate the orchestrator's `canRetry` applies (`retryBlocker`), and records
   the exact unmet condition as `stopReason` if it fails (no silent skip);
3. runs preflight. `credit`/`rate` do **not** advance `rungs` but do count as a fired attempt: the
   entry stays waiting and is re-probed on the tail (15m). `network` uses the ladder and is recorded
   like any attempt. A rung is the wait *before* the next attempt, so after attempt 1 the entry
   waits `ladder[1]` (5m), after attempt 2 `ladder[2]` (15m), and beyond that the tail forever;
4. only then `POST /orchestrator/api/tickets/:id/retry` with the same-origin headers. `2xx` →
   `retried`; `400 notRetryable` → stopped with the server's text (this is how a running/stale
   assignment would end, but such assignments stay in `host-resume` instead); other statuses → next
   tail attempt.

## One interruption, three outcomes (`interrupt.js`)

Every interruption owns exactly **one** box entry, keyed by ticket+assignment. `findCard` adopts the
`#107` failure anomaly or a liveness entry already on record; only when none exists is one created,
so a retry never adds a second entry and a crash between box and cursor cannot duplicate it.

- **First three retries are silent**: the entry exists and stays open, no line, no extra injection;
  the initial failure anomaly/notice from `#107` is the only signal.
- **From attempt 4**: the title carries the next retry time (`（重试中，下次 HH:MM）`, HH:MM in the
  operator's local timezone — never UTC), one line
  `第 N 次尝试：<cause>（<reason>）；下次 <iso>。` is appended, and the dispatcher is injected
  **once** (a persisted `cardInjected` flag; later attempts only update in place). A crash between
  the injection and that flag repeats the notice on the next start (at-least-once notice), never
  creates a second entry.
- **Success**: the same entry is resolved with `recovered after N attempts, <elapsed>` — also on the
  `host-resume` recovery path. Resolving strips the retry suffix from the title, so a resolved card
  never still promises a next attempt. It is never left open silently.
- **Must-fail** (`notRetryable`, invalid key, context too long, 413, 400-class): the entry stays open
  with `不会自动重试：<reason>`, and its title loses the retry suffix and gains `（不会自动重试）`.
  If the assignment never had a failure anomaly, exactly one is created at that point. There is no
  infinite loop for a request that can never succeed.

The in-session plugin mirrors the same three outcomes per request, keyed by
`sessionId:turnId:step` (fallback `provider/model:firstRetryAt` when the payload carries no session).
It creates the entry on the first retryable failure, stays quiet for attempts 1–3, updates the title
and injects once from attempt 4. A downstream `next()` decision is returned untouched but **does not**
resolve the card: only a real turn boundary is a success signal.

A real recovery has **no** request-error at all, so the plugin also listens to
`agent/turn-stopping` (payload `{agent, turn, signal}`): once the turn reaches its stop boundary, an
open card for that session/turn that actually scheduled a retry (`attempts > 0`, not `mustFail`) is
resolved with `recovered after N attempt(s), <elapsed>`. A cancelled/aborted turn resolves neutrally
with `中断结束（会话已取消）` rather than claiming a recovery, and a must-fail card stays open (if a
card had already been resolved, `mustFailCard` reopens it). A session killed before the turn boundary
still has no signal — that is the documented limitation rather than an invented hook; every
box/inbox call is wrapped so an unwritable data root cannot fail the session.

The plugin ledger is keyed by the interruption (`session:turn:step`; a no-session payload keeps a
`provider/model:<timestamp>` key and is adopted by its provider/model prefix), so two concurrent
interruptions for the same provider/model own two slots and two ladders instead of overwriting each
other. The handler re-reads the ledger immediately before writing it (the box/inbox work in between is
awaited), so a slow handler cannot drop a slot another session wrote meanwhile; slots untouched for over
seven days are pruned on the next write, since a session killed before its turn boundary never asks us to
forget its entry. It is per interruption, not per provider/model forever: resolving or
must-failing an interruption deletes its ledger entry, so the next interruption starts again at 1m
(restart-resume of the *same* interruption still reads its attempt). The ledger entry stores
`{cardId, displayAttempts, injected, baseTitle, firstAt}` inside `interruption`; a restart hydrates
those into the in-memory state, so the quiet-1–3 counter, the one-shot injection and the title's
next-time stay honest across process restarts. Resolved entries are pruned from the in-memory map.

`retry --stop`/`--stop-all` and a held stop are terminal visible states, not silent ones: the card
title loses `（重试中，下次 …）` / the `已挂起…自动释放` promise (it becomes
`…（不会自动重试）` for retries, `已停止（operator stop）：…` for held work) and the detail gets
`不会自动重试：operator stop`. `retry --force` during an in-flight release prints that a release is
already running and exits 0 instead of throwing (the claim in `held.json` is authoritative).

## Operations notes

- The doctor check `liveness.interrupted-worker` is **static**: it asserts that the watcher wires
  `livenessRound(` and that the modules/exports exist. It does not probe a deployment, so a green
  doctor means "the patrol is installed and wired", not "every plane is alive right now".
- `wheelchair-agent retry --resume-all` only deletes
  `<dataRoot>/records/llm-retry-always.stop`; it re-enables live plugin retries and does not restart
  supervisor ladder records or release held dispatches (use `--force`/the next tick for those).

## Configuration

No `settings.json` keys: the settings contract is generated by the frozen Rust core, so all knobs
are environment variables (the `SPV_INBOX_INTERVAL_SECONDS` precedent) with injected overrides for
tests (`{ 'retry.ladder': [...], 'retry.tail': '15m' }`):

- `SPV_LIVENESS_STALE_MS` (30m), `SPV_LIVENESS_SESSION_IDLE_MS` (24h), `SPV_LIVENESS_LOG`
- `SPV_RETRY_LADDER` (`1m,5m,15m`), `SPV_RETRY_TAIL` (`15m`)

Missing/garbage values fall back to the defaults; the tail is always used after the ladder ends and
there is no maximum attempt count.

## Tests

- `tests/test-liveness.mjs` — cause matrix, four planes (including HTTP-running-but-pid-dead),
  staleness predicate, config, and the once-only report + recovery behaviour through `pollOnce`'s
  seams.
- `tests/test-preflight.mjs` — classification matrix, wire shape, slot discovery/aggregation, and
  the `auth` flag for an all-401/403 candidate set.
- `tests/test-retry.mjs` — credit wait without burning a rung then one POST after recovery, network
  consuming rungs, running-assignment refusal, endpoint `notRetryable`, restart/future `nextAt`,
  24h reminder, operator stop, status text, the closed-ticket skip, and the one-entry three-outcome
  lifecycle (silent 1–3, one injection at 4, next-time title, success resolve without a retry
  suffix, must-fail note incl. the late `notRetryable` title flip, dead-key enqueue, auth preflight
  stop).
- `tests/test-held.mjs` — idempotent hold, 15m reprobe, release on recovery, `--force` (tool and
  synchronous `retry --force`), the auth note, failed
  release, 24h reminder, stop, id + status, and the real `dispatch_worker` execute path (credit
  verdict → `state: 'held'` + no queue file; `--force` → one pending file).
- `tests/test-service-watch.mjs` — the SPV-parent watchdog: first observation is silent, a running
  deployment that goes down pages once after `downAfterMs`, recovery pages once, duplicate ticks are
  silent, a throwing probe still counts as down, a corrupt ledger reads empty, no temp debris.
- `tests/test-retry.mjs` also covers host-resume: a down host (running assignment, throwing POST)
  waits and pages at most once per 24h, a new assignment id marks `recovered`, and an
  ended/failed ticket then uses the normal ladder.
- `tests/test-llm-retry-always.mjs` — the request-layer plugin (part C): credit/QUOTA-402 retries after 1m,
  401 does not, a downstream decision is never overridden, abort/dispose clear timers, the
  ladder/tail/provider hint, the ledger across a restart, one 24h summary, the kill switch, the
  classification matrix, the three-outcome card, `agent/turn-stopping` resolution (recovered vs
  cancelled vs must-fail), and the three preset rows/package export/install lists.

All are in `tests/run-suite.mjs`; nothing binds a real port or calls commandcode.

## Part C — the request-layer retry plugin

`src/spv/llm-retry-always.js` is mounted above dsh's `llm-retry` (whose `mode: "always"` delegates to
the provider's own policy, which is exactly what runs out of credits). The SPV's own ladder (part B)
reacts after a whole worker *assignment* has failed; this plugin keeps the assignment's *request*
alive, so a session that hits a temporary outage never ends at all.

- Event: `ctx.on('agent/request-error', async (payload, next) => …)`. We call `next()` first and
  return its decision unchanged when it exists; otherwise we classify `payload.failure` and return
  `{ kind: 'retry' }` after a cancellable wait. dsh re-sends the same request; the session survives
  and no assistant message is written for the failed attempt.
- Retry: credit/quota text (`insufficient credits`, `额度不足`, `credit`, `quota`), `RATE_LIMIT`,
  `THROTTLED`, `PROVIDER_HTTP_5XX`, `TIMEOUT`, `TRANSPORT`, `SERVER`, status 429 and ≥500. Do not
  retry `INVALID_CREDENTIAL`/401, `CONTEXT_WINDOW_EXCEEDED`/413, 400-class structure errors,
  model-not-found and plan-not-allowed — each logs one warning naming the reason and lets the turn
  fail.
- Delay: `failure.providerRetryAfterMs` when it is ≤ 15m, else the ladder `1m`, `5m`, `15m`, then the
  tail (default `15m`, configurable, still works when a template omits it) forever. No attempt cap,
  no give-up. Waits are chunked at `2 ** 31 - 1` ms so a long tail never overflows `setTimeout`;
  `payload.signal` abort and plugin disposal both clear the timer and resolve without a decision.
- Visibility: one `llm-retry-always: attempt N for <provider>/<model> after <delay> (<code>: …)` line
  per attempt and one `still retrying …` summary per consecutive 24h, never once per 15m.
- Ledger: `<data root>/records/llm-retries.json`, atomic temp+rename, keyed by
  `<provider>/<model>` with `attempt`, `firstRetryAt`, `lastRetryAt`, `lastSummaryAt`,
  `lastReason`, `lastCode`, `lastDelayMs`. A restart resumes the same attempt count and rung.
- Kill switch: `llm.retryForever` config default true, rendered/overridable as
  `WHEELCHAIR_LLM_RETRY_FOREVER=0`; `false` makes the plugin return no decision (the turn fails as
  before) without touching the classification.
- Wiring: rows in `preset/profiles/wca.patch.yml`, `wca-spv-tui.patch.yml` and
  `wca-spv-web.patch.yml` as `wheelchair-agent/llm-retry-always` (the `wca-spv-tui` package now
  links the `wheelchair-agent` package so the specifier resolves there), `package.json` exports it
  as `./llm-retry-always`, and `install.sh` copies it into the preset, so a preset-mounted session
  can load it too.
