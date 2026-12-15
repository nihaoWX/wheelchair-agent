//! `wca-box` — the wheelchair-agent mailbox: pending work and anomaly records for spv/subspv.
//!
//! The mailbox is two files under the data root, both owned by this module:
//!
//!   - `box.jsonl` — one JSON object per line, one line per entry, append-only in normal use;
//!   - `cursor.json` — the reminder cursor: the ids `remind` already reported.
//!
//! Every mutation happens under one cross-process lock (`box.lock`, the same `O_EXCL` idiom the
//! inbox and the subspv ledger use; the file is reaped after [`LOCK_STALE_MS`]). Inside the lock a
//! read-modify-write always rewrites the whole file through a sibling temp file and one `rename`, so
//! a reader never sees a half-written line and two concurrent `add`s cannot lose an entry.
//!
//! The state set depends on the section (`kind`). `anomaly` entries are `open`, `read`, `resolved`
//! or `auto`; `todo` entries are `open` or `resolved`. The sets are disjoint — no state is a child of
//! another — and `kind` itself stays an open string because the sections are a convention, not an
//! enum. Only `open` reminds. `read`, `resolved` and `auto` all mean "handled, do not remind again";
//! `auto` is system-managed and a caller may never set it directly. `detail` is clamped to
//! [`DETAIL_LIMIT`] bytes with an explicit truncation note, so the reminder stays one screen while
//! the original text is never silently lost: the note carries the original length.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::time;
use crate::util::{self, join};

/// Directory name under the data root.
pub const BOX_DIR: &str = "wca-box";
/// Entries file inside [`BOX_DIR`].
pub const BOX_FILE: &str = "box.jsonl";
/// Reminder cursor inside [`BOX_DIR`].
pub const CURSOR_FILE: &str = "cursor.json";
/// Cross-process lock guarding every read-modify-write of the box.
pub const LOCK_FILE: &str = "box.lock";
/// Bumped when the cursor payload shape changes; a cursor of another version replays once.
pub const CURSOR_VERSION: u64 = 1;
/// Longest `detail` stored, in bytes (the ticket's "单条正文建议 ≤ 1 KB").
pub const DETAIL_LIMIT: usize = 1024;
/// How long an open anomaly may sit untouched before a read marks it `auto`.
pub const AUTO_EXPIRE_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// How long a repeated anomaly on the same ticket and project keeps merging into the existing entry.
///
/// A **sliding** window: it is measured from the entry's last occurrence (`lastAt`, or `createdAt`
/// for an entry that never merged), not from its first report, so a symptom that keeps recurring
/// stays one entry instead of opening a new one every day.
pub const MERGE_WINDOW_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
/// How many assignments one merged anomaly keeps: the canonical first report plus the newest 63.
/// The reminder/notification cursor already remembers long-past notices, so the bound keeps a
/// flapping ticket's single row from growing without limit.
const ASSIGNMENT_LIMIT: usize = 64;
/// The states an `anomaly` entry may be in: only `open` reminds.
pub const ANOMALY_STATUSES: &[&str] = &["open", "read", "resolved", "auto"];
/// The states every other section (`todo`, ...) may be in.
pub const TWO_STATUSES: &[&str] = &["open", "resolved"];
/// The `auto` reason recorded by the lazy seven-day sweep.
pub const AUTO_REASON_EXPIRED: &str = "expired";
/// How long a lock file may stay untouched before it is treated as a crashed writer.
pub const LOCK_STALE_MS: f64 = 30_000.0;
/// How long a caller waits for the lock before failing with `busy`.
pub const LOCK_TIMEOUT_MS: f64 = 10_000.0;
/// Retry interval while the lock is held by another process.
const LOCK_RETRY_MS: u64 = 10;

/// One `wca-box` request: the data root every operation needs, plus the typed operation.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BoxRequest {
    /// The data root (`<root>/wca-box` is the mailbox); resolved by `src/shared/home.js`.
    pub root: String,
    #[serde(flatten)]
    pub op: BoxOp,
}

/// One `wca-box` operation. `op` is kebab-case like the other core subcommands; the field names stay
/// camelCase because `src/shared/box.js` is the caller.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum BoxOp {
    /// Add one entry; `kind` is required (at least `anomaly` in practice, never enumerated here).
    Add {
        kind: String,
        title: String,
        #[serde(default)]
        detail: Option<String>,
        #[serde(default)]
        project: Option<String>,
        #[serde(default)]
        thread: Option<String>,
        #[serde(default)]
        ticket: Option<String>,
        #[serde(default)]
        assignment: Option<String>,
        #[serde(default)]
        source: Option<String>,
        /// Who wrote this entry, when the writer knows: `spv`, `subspv:<project>`, `worker:<ticket>`
        /// or `operator`. Optional, and old entries without it stay readable.
        #[serde(default)]
        actor: Option<String>,
        /// When the underlying event happened, if it differs from the recording time (`createdAt`).
        #[serde(default)]
        event_at: Option<String>,
        #[serde(default)]
        now: Option<String>,
    },
    /// List entries; by default only open ones, newest first.
    ///
    /// Listing is a read of the mailbox, so it also applies the lazy expiry sweep first: an `anomaly`
    /// entry older than [`AUTO_EXPIRE_MS`] with no agent action becomes `auto` before it is returned.
    List {
        #[serde(default)]
        kind: Option<String>,
        #[serde(default)]
        status: Option<String>,
        #[serde(default)]
        project: Option<String>,
        #[serde(default)]
        limit: Option<f64>,
        #[serde(default)]
        now: Option<String>,
    },
    /// Case-insensitive substring match over `title`, `detail`, and the assignment identity
    /// (`assignment`, `lastAssignment`, `assignments`).
    Search {
        query: String,
        #[serde(default)]
        kind: Option<String>,
        #[serde(default)]
        status: Option<String>,
        #[serde(default)]
        limit: Option<f64>,
        #[serde(default)]
        now: Option<String>,
    },
    /// One entry by id.
    Get {
        id: String,
        #[serde(default)]
        now: Option<String>,
    },
    /// Move an entry to any manual state (`open`/`read`/`resolved`); `resolved` is the default.
    ///
    /// The target must belong to the entry's section and may never be `auto`: only the system marks
    /// an entry `auto`. Reaching the same state again returns the entry unchanged.
    Resolve {
        id: String,
        #[serde(default)]
        status: Option<String>,
        /// Optional content revision from the read. Omitted keeps the old unconditional write; a
        /// value that no longer matches is a `conflict` and nothing is written.
        #[serde(default)]
        expected: Option<String>,
        #[serde(default)]
        by: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        now: Option<String>,
    },
    /// Reopen an entry; reopening an already-open one returns it unchanged.
    ///
    /// A reopen also drops the id from the cursor, so the entry is a new unresolved message again:
    /// the next `remind` reports it once more.
    Reopen {
        id: String,
        /// Optional content revision from the read; see [`BoxOp::Resolve`].
        #[serde(default)]
        expected: Option<String>,
        #[serde(default)]
        by: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        now: Option<String>,
    },
    /// Move an entry between the manual states. This is the general form behind `resolve`/`reopen`;
    /// a transition to `open` also forgets the reminder cursor id.
    ///
    /// `expected` is the content revision returned with the read (`list`/`search`/`get`). It is
    /// required here: the panel's action forms carry it, and a direct caller that omits it gets a
    /// clean `invalid_request` instead of silently racing another writer. A different revision is a
    /// `conflict` and nothing is written.
    Set {
        id: String,
        status: String,
        #[serde(default)]
        expected: Option<String>,
        #[serde(default)]
        by: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        now: Option<String>,
    },
    /// System-only: mark the open anomalies of one ticket `auto` after that ticket succeeded.
    ///
    /// `before` limits the transition to entries whose latest occurrence is at or before the
    /// successful report, so a later regression on the same ticket still reminds even when it was
    /// merged into the entry the success superseded. Callers never set `auto` by hand; this op is the
    /// only way into the state.
    AutoTicket {
        ticket: String,
        #[serde(default)]
        before: Option<String>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        now: Option<String>,
    },
    /// Report entries newer than the cursor (open ones only), grouped by kind, then advance it.
    Remind {
        #[serde(default)]
        now: Option<String>,
    },
    /// Counts by state and kind, plus where the box lives. Sweeps like every other read.
    Stats {
        #[serde(default)]
        now: Option<String>,
    },
}

/// A box failure as an envelope code/message pair.
#[derive(Debug)]
pub struct BoxError {
    pub code: String,
    pub message: String,
}

impl BoxError {
    /// A filesystem failure: the errno name becomes the envelope code, like `queue-op` does.
    pub fn io(error: &std::io::Error, detail: &str) -> Self {
        let code = util::errno_name(error)
            .map(str::to_string)
            .unwrap_or_else(|| "EIO".to_string());
        Self {
            message: format!("{}: {}, {}", code, util::errno_description(&code), detail),
            code,
        }
    }

    /// The caller sent something the schema cannot express (an unknown status, a blank kind, ...).
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_request".to_string(),
            message: message.into(),
        }
    }

    /// The entry named by `id` is not in the box.
    pub fn missing(id: &str) -> Self {
        Self {
            code: "not_found".to_string(),
            message: format!("no wca-box entry {}", quote(id)),
        }
    }

    /// The entry changed after the caller read it; nothing was written. `current` is its present
    /// status, and `merged` states how many occurrences the entry now stands for (when a recurrence
    /// was folded into it), so a stale page learns that the revision may have moved because of a
    /// merge rather than only seeing that its status still happens to be `open`.
    pub fn conflict(
        expected: &str,
        actual: &str,
        current: &str,
        merged: Option<(u64, Option<&str>)>,
    ) -> Self {
        let merged_note = match merged {
            Some((count, Some(last_at))) => format!(
                ", this entry has {} merged occurrences, last at {}",
                count,
                quote(last_at)
            ),
            Some((count, None)) => format!(", this entry has {} merged occurrences", count),
            None => String::new(),
        };
        Self {
            code: "conflict".to_string(),
            message: format!(
                "the entry changed since this page was loaded (current status: {}{}); refresh and retry; nothing was written (expected revision {}, found {})",
                quote(current),
                merged_note,
                quote(expected),
                quote(actual)
            ),
        }
    }

    /// Another process kept the lock past the wait window.
    pub fn busy(path: &str, waited_ms: u128) -> Self {
        Self {
            code: "busy".to_string(),
            message: format!(
                "timed out after {}ms waiting for the wca-box lock {}",
                waited_ms,
                quote(path)
            ),
        }
    }

    /// The box file exists but one of its lines is not a JSON object.
    pub fn corrupt(path: &str, line: usize, detail: &str) -> Self {
        Self {
            code: "corrupt".to_string(),
            message: format!("{} is corrupt at line {}: {}", quote(path), line, detail),
        }
    }

    fn other(message: impl Into<String>) -> Self {
        Self {
            code: "box_failed".to_string(),
            message: message.into(),
        }
    }
}

fn quote(value: &str) -> String {
    format!("'{}'", value)
}

/// The box directory under a data root.
pub fn box_dir(root: &str) -> String {
    join(root, BOX_DIR)
}

/// `box.jsonl` under a data root.
pub fn box_path(root: &str) -> String {
    join(&box_dir(root), BOX_FILE)
}

/// `cursor.json` under a data root.
pub fn cursor_path(root: &str) -> String {
    join(&box_dir(root), CURSOR_FILE)
}

/// `box.lock` under a data root.
pub fn lock_path(root: &str) -> String {
    join(&box_dir(root), LOCK_FILE)
}

/// Run one box operation and return its envelope data.
pub fn run(root: &str, request: &BoxOp) -> Result<Value, BoxError> {
    let directory = box_dir(root);
    fs::create_dir_all(&directory)
        .map_err(|error| BoxError::io(&error, &format!("mkdir {}", quote(&directory))))?;
    match request {
        BoxOp::Add {
            kind,
            title,
            detail,
            project,
            thread,
            ticket,
            assignment,
            source,
            actor,
            event_at,
            now,
        } => with_lock(root, || {
            add_entry(
                root,
                AddFields {
                    kind,
                    title,
                    detail: detail.as_deref(),
                    project: project.as_deref(),
                    thread: thread.as_deref(),
                    ticket: ticket.as_deref(),
                    assignment: assignment.as_deref(),
                    source: source.as_deref(),
                    actor: actor.as_deref(),
                    event_at: event_at.as_deref(),
                    now: now.as_deref(),
                },
            )
        }),
        BoxOp::List {
            kind,
            status,
            project,
            limit,
            now,
        } => {
            let at = now_iso(now.as_deref())?;
            let now_ms = parse_iso_ms(&at).ok_or_else(|| {
                BoxError::invalid(format!("now must be an ISO timestamp, got {}", quote(&at)))
            })?;
            let swept = sweep_if_needed(root, now_ms, &at)?;
            let selected = select(
                &swept.entries,
                Select {
                    kind: kind.as_deref(),
                    status: Some(status_of(status.as_deref())?),
                    project: project.as_deref(),
                    query: None,
                },
            );
            let selected = clamp(selected, *limit);
            let returned = selected.as_array().map_or(0, Vec::len);
            let mut out =
                json!({ "entries": selected, "total": swept.entries.len(), "returned": returned });
            mark_stale(&mut out, &swept, &at);
            Ok(out)
        }
        BoxOp::Search {
            query,
            kind,
            status,
            limit,
            now,
        } => {
            let needle = query.to_lowercase();
            if needle.trim().is_empty() {
                return Err(BoxError::invalid("search needs a non-empty query"));
            }
            let at = now_iso(now.as_deref())?;
            let now_ms = parse_iso_ms(&at).ok_or_else(|| {
                BoxError::invalid(format!("now must be an ISO timestamp, got {}", quote(&at)))
            })?;
            let swept = sweep_if_needed(root, now_ms, &at)?;
            let selected = select(
                &swept.entries,
                Select {
                    kind: kind.as_deref(),
                    status: Some(status_of(status.as_deref())?),
                    project: None,
                    query: Some(&needle),
                },
            );
            let returned = selected.len();
            let selected = clamp(selected, *limit);
            let mut out = json!({ "entries": selected, "query": query, "returned": returned });
            mark_stale(&mut out, &swept, &at);
            Ok(out)
        }
        BoxOp::Get { id, now } => {
            let at = now_iso(now.as_deref())?;
            let now_ms = parse_iso_ms(&at).ok_or_else(|| {
                BoxError::invalid(format!("now must be an ISO timestamp, got {}", quote(&at)))
            })?;
            let swept = sweep_if_needed(root, now_ms, &at)?;
            match find(&swept.entries, id) {
                Some(mut entry) => {
                    let revision = revision(&entry);
                    mark_stale(&mut entry, &swept, &at);
                    if let Some(object) = entry.as_object_mut() {
                        object.insert("revision".to_string(), Value::String(revision));
                    }
                    Ok(entry)
                }
                // The snapshot may predate the entry: say "stale", not "missing", so the caller
                // retries instead of creating a duplicate.
                None if swept.stale => Ok(json!({ "id": id, "stale": true, "snapshotAt": at })),
                None => Err(BoxError::missing(id)),
            }
        }
        BoxOp::Resolve {
            id,
            status,
            expected,
            by,
            note,
            now,
        } => with_lock(root, || {
            transition(
                root,
                Transition {
                    id,
                    status: status.as_deref().unwrap_or("resolved"),
                    expected: expected.as_deref(),
                    by: by.as_deref(),
                    note: note.as_deref(),
                    now: now.as_deref(),
                },
            )
        }),
        BoxOp::Reopen {
            id,
            expected,
            by,
            note,
            now,
        } => with_lock(root, || {
            transition(
                root,
                Transition {
                    id,
                    status: "open",
                    expected: expected.as_deref(),
                    by: by.as_deref(),
                    note: note.as_deref(),
                    now: now.as_deref(),
                },
            )
        }),
        BoxOp::Set {
            id,
            status,
            expected,
            by,
            note,
            now,
        } => {
            let Some(expected) = expected
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
            else {
                return Err(BoxError::invalid(
                    "the entry revision is required: refresh the page and retry; nothing was written",
                ));
            };
            with_lock(root, || {
                transition(
                    root,
                    Transition {
                        id,
                        status,
                        expected: Some(expected),
                        by: by.as_deref(),
                        note: note.as_deref(),
                        now: now.as_deref(),
                    },
                )
            })
        }
        BoxOp::AutoTicket {
            ticket,
            before,
            reason,
            now,
        } => {
            let at = now_iso(now.as_deref())?;
            with_lock(root, || {
                auto_ticket(root, ticket, before.as_deref(), reason.as_deref(), &at)
            })
        }
        BoxOp::Remind { now } => {
            let at = now_iso(now.as_deref())?;
            let now_ms = parse_iso_ms(&at).ok_or_else(|| {
                BoxError::invalid(format!("now must be an ISO timestamp, got {}", quote(&at)))
            })?;
            match with_lock_timeout(root, 0.0, || {
                let entries = read_entries(root)?;
                if has_expired_anomaly(&entries, now_ms) {
                    sweep_expired(root, now_ms, &at)?;
                }
                let report = remind(root)?;
                advance_cursor(root, &report, Some(&at))?;
                Ok(report)
            }) {
                Ok(report) => Ok(report),
                Err(error) if error.code == "busy" => {
                    // Do not fail the whole `wca_box_list` because a writer holds the lock: report
                    // the cursor as it stands and mark the answer stale so the caller retries.
                    let mut report = remind(root)?;
                    report["stale"] = json!(true);
                    report["snapshotAt"] = json!(at);
                    Ok(report)
                }
                Err(error) => Err(error),
            }
        }
        BoxOp::Stats { now } => {
            let at = now_iso(now.as_deref())?;
            let now_ms = parse_iso_ms(&at).ok_or_else(|| {
                BoxError::invalid(format!("now must be an ISO timestamp, got {}", quote(&at)))
            })?;
            let swept = sweep_if_needed(root, now_ms, &at)?;
            let mut out = stats(root, &swept.entries);
            mark_stale(&mut out, &swept, &at);
            Ok(out)
        }
    }
}

struct AddFields<'a> {
    kind: &'a str,
    title: &'a str,
    detail: Option<&'a str>,
    project: Option<&'a str>,
    thread: Option<&'a str>,
    ticket: Option<&'a str>,
    assignment: Option<&'a str>,
    source: Option<&'a str>,
    actor: Option<&'a str>,
    event_at: Option<&'a str>,
    now: Option<&'a str>,
}

struct Transition<'a> {
    id: &'a str,
    status: &'a str,
    expected: Option<&'a str>,
    by: Option<&'a str>,
    note: Option<&'a str>,
    now: Option<&'a str>,
}

struct Select<'a> {
    kind: Option<&'a str>,
    status: Option<&'a str>,
    project: Option<&'a str>,
    query: Option<&'a str>,
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn now_iso(now: Option<&str>) -> Result<String, BoxError> {
    match now {
        Some(text) if !text.trim().is_empty() => {
            let text = text.trim();
            // Keep the ISO shape the rest of the repository writes; a free-form value would sort wrong.
            if text.len() < 20 || !text.ends_with('Z') || parse_iso_ms(text).is_none() {
                return Err(BoxError::invalid(format!(
                    "now must be an ISO timestamp ending in Z, got {}",
                    quote(text)
                )));
            }
            Ok(text.to_string())
        }
        _ => Ok(time::iso(time::now_ms())),
    }
}

/// Every status is a legal filter; `all` keeps the view unfiltered. An omitted status means open.
fn status_of(status: Option<&str>) -> Result<&'static str, BoxError> {
    match status.map(str::trim).filter(|text| !text.is_empty()) {
        None => Ok("open"),
        Some("open") => Ok("open"),
        Some("read") => Ok("read"),
        Some("resolved") => Ok("resolved"),
        Some("auto") => Ok("auto"),
        Some("all") => Ok("all"),
        Some(other) => Err(BoxError::invalid(format!(
            "status must be \"open\", \"read\", \"resolved\", \"auto\" or \"all\", got {}",
            quote(other)
        ))),
    }
}

/// The states a section may be in. `anomaly` has the four-state model; every other section keeps
/// the original two-state model, and an unknown section is treated as two-state (open string kind).
fn statuses_for_kind(kind: &str) -> &'static [&'static str] {
    if kind == "anomaly" {
        ANOMALY_STATUSES
    } else {
        TWO_STATUSES
    }
}

/// Milliseconds since the Unix epoch for an ISO-like stamp, or `None`.
///
/// This accepts the strict `YYYY-MM-DDTHH:MM:SS[.mmm]Z` shape the repository writes and the
/// variants historic/external data uses (space separator, numeric UTC offset, date-only, minute
/// precision). Callers that must enforce the repository's strict Z shape check the text themselves
/// (the inbox add/close paths do). Comparisons here are real instants, never strings.
pub(crate) fn parse_iso_ms(text: &str) -> Option<f64> {
    let text = text.trim();
    let (date, rest) = match text.find(|ch| ch == 'T' || ch == 't' || ch == ' ') {
        Some(index) => (
            &text[..index],
            Some(text[index + 1..].trim_start_matches(' ')),
        ),
        None => (text, None),
    };
    let mut parts = date.split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut hour = 0_i64;
    let mut minute = 0_i64;
    let mut second = 0_i64;
    let mut milliseconds = 0_i64;
    let mut offset_ms = 0_i64;
    if let Some(rest) = rest {
        if rest.is_empty() {
            return None;
        }
        let (clock, offset) = match rest.strip_suffix('Z').or_else(|| rest.strip_suffix('z')) {
            Some(clock) => (clock, 0_i64),
            None => match rest
                .char_indices()
                .rev()
                .find(|(_, ch)| *ch == '+' || *ch == '-')
            {
                Some((index, _)) => {
                    let (clock, suffix) = rest.split_at(index);
                    (clock, parse_offset_ms(suffix)?)
                }
                None => (rest, 0_i64),
            },
        };
        offset_ms = offset;
        let (clock, fraction) = match clock.split_once('.') {
            Some((clock, fraction)) => (clock, Some(fraction)),
            None => (clock, None),
        };
        if clock.is_empty() {
            return None;
        }
        let mut clock_parts = clock.split(':');
        hour = clock_parts.next()?.parse().ok()?;
        minute = clock_parts.next()?.parse().ok()?;
        second = match clock_parts.next() {
            Some(value) => value.parse().ok()?,
            None => 0,
        };
        if clock_parts.next().is_some() || hour > 23 || minute > 59 || second > 59 {
            return None;
        }
        milliseconds = match fraction {
            None => 0_i64,
            Some(fraction) => {
                if fraction.is_empty()
                    || fraction.len() > 9
                    || !fraction.bytes().all(|byte| byte.is_ascii_digit())
                {
                    return None;
                }
                let mut padded = fraction.to_string();
                while padded.len() < 3 {
                    padded.push('0');
                }
                padded[..3].parse().ok()?
            }
        };
    }
    let days = days_from_civil(year, month, day);
    Some(
        (days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1_000 + milliseconds
            - offset_ms) as f64,
    )
}

/// Numeric ISO offset (`+08:00`, `-0500`, `+08`) to milliseconds east of UTC.
fn parse_offset_ms(suffix: &str) -> Option<i64> {
    let mut chars = suffix.chars();
    let sign = match chars.next()? {
        '+' => 1_i64,
        '-' => -1_i64,
        _ => return None,
    };
    let body = &suffix[1..];
    if !body.is_ascii() {
        return None;
    }
    let (hours, minutes) = match body.split_once(':') {
        Some((hours, minutes)) => (hours, minutes),
        None if body.len() == 4 => (&body[..2], &body[2..]),
        None if body.len() == 2 => (body, "0"),
        None => return None,
    };
    let hours: i64 = hours.parse().ok()?;
    let minutes: i64 = minutes.parse().ok()?;
    if hours > 23 || minutes > 59 {
        return None;
    }
    Some(sign * (hours * 3_600_000 + minutes * 60_000))
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's civil-to-days).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let shifted_month = (i64::from(month) + 9) % 12;
    let day_of_year = (153 * shifted_month + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The id: a millisecond stamp plus 16 random hex digits, the same shape the queue ids use.
fn new_id(random: u64) -> String {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    format!("box-{}-{:016x}", milliseconds, random)
}

pub(crate) fn random_bits() -> u64 {
    use std::io::Read;
    // `/dev/urandom` is the same source Node's `randomUUID` uses; the fallback keeps ids unique
    // enough to be useful if the device is unavailable (a sandbox with no /dev).
    if let Ok(mut device) = fs::File::open("/dev/urandom") {
        let mut bytes = [0_u8; 8];
        if device.read_exact(&mut bytes).is_ok() {
            return u64::from_le_bytes(bytes);
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    (nanos as u64) ^ ((std::process::id() as u64) << 32)
}

/// Clamp `detail` to [`DETAIL_LIMIT`] bytes on a character boundary and say so in the text.
fn clamp_detail(detail: &str) -> String {
    if detail.len() <= DETAIL_LIMIT {
        return detail.to_string();
    }
    let mut end = DETAIL_LIMIT;
    while end > 0 && !detail.is_char_boundary(end) {
        end -= 1;
    }
    let dropped = detail.len() - end;
    format!(
        "{}\n…[truncated {} bytes of {}]",
        &detail[..end],
        dropped,
        detail.len()
    )
}

fn add_entry(root: &str, fields: AddFields<'_>) -> Result<Value, BoxError> {
    let kind = fields.kind.trim();
    if kind.is_empty() {
        return Err(BoxError::invalid("add needs a non-empty kind"));
    }
    if kind.chars().any(|character| character.is_whitespace()) {
        return Err(BoxError::invalid(
            "kind must not contain whitespace; use a single token such as \"anomaly\"",
        ));
    }
    let title = fields.title.trim();
    if title.is_empty() {
        return Err(BoxError::invalid("add needs a non-empty title"));
    }
    let created_at = now_iso(fields.now)?;
    let mut entry = Map::new();
    entry.insert("id".to_string(), Value::String(new_id(random_bits())));
    entry.insert("kind".to_string(), Value::String(kind.to_string()));
    entry.insert("status".to_string(), Value::String("open".to_string()));
    entry.insert("title".to_string(), Value::String(title.to_string()));
    entry.insert(
        "detail".to_string(),
        Value::String(clamp_detail(fields.detail.unwrap_or(""))),
    );
    for (key, value) in [
        ("project", fields.project),
        ("thread", fields.thread),
        ("ticket", fields.ticket),
        ("assignment", fields.assignment),
        ("source", fields.source),
        ("actor", fields.actor),
    ] {
        if let Some(text) = non_empty(value) {
            entry.insert(key.to_string(), Value::String(text));
        }
    }
    if let Some(event_at) = non_empty(fields.event_at) {
        entry.insert("eventAt".to_string(), Value::String(event_at));
    }
    entry.insert("createdAt".to_string(), Value::String(created_at));
    let entry = Value::Object(entry);
    let mut entries = read_entries(root)?;
    // A repeated anomaly for the same ticket is the same problem recurring: fold it into the
    // unresolved entry instead of appending a line per occurrence. The first report stays canonical
    // and only `count`/`lastAt`/`assignments` move; `merged` is returned to the caller, never
    // persisted. A recurrence in a `read` entry reopens it and re-arms its reminder, so an anomaly
    // acknowledged earlier is not silently absorbed when it happens again.
    if let Some(MergeOutcome {
        entry: merged,
        reopened,
    }) = merge_anomaly(&mut entries, &entry)
    {
        if reopened {
            // Forget before writing the box: if the cursor write fails, nothing has been written
            // yet, so the caller can retry the merge. If the box write then fails, the entry is
            // still `read` (remind only reports `open`), so the retained cursor id cannot hide an
            // unresolved anomaly.
            let id = merged.get("id").map(util::js_string).unwrap_or_default();
            forget_cursor_id(root, &id)?;
        }
        write_entries(root, &entries)?;
        return Ok(merged);
    }
    entries.push(entry.clone());
    write_entries(root, &entries)?;
    Ok(entry)
}

/// What one merge did: the entry returned to the writer, and whether a `read` entry was reopened.
struct MergeOutcome {
    entry: Value,
    reopened: bool,
}

/// Fold one new anomaly into an unresolved entry for the same ticket, returning the merged entry
/// with `merged: true` added, or `None` when the caller must append a fresh entry.
///
/// Only `anomaly` merges: a repeated `todo` is a new request, not a symptom. The candidate must be
/// `open` or `read` (a `resolved`/`auto` entry means the issue was settled, so a new occurrence is a
/// new entry), carry the same non-empty `project`, and its last occurrence must be inside
/// [`MERGE_WINDOW_MS`]. A missing `project` (a hand-written or pre-project row) never merges: two
/// projects may legitimately reuse the same ticket string, so guessing would cross them. Several
/// candidates can qualify; the most recent occurrence wins.
fn merge_anomaly(entries: &mut [Value], entry: &Value) -> Option<MergeOutcome> {
    if !kind_is(entry, "anomaly") {
        return None;
    }
    let ticket = entry
        .get("ticket")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())?;
    // A project-less entry is the conservative case: it never merges, and a project-less candidate
    // is never merged into.
    let project = entry
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())?;
    let now_ms = entry
        .get("createdAt")
        .map(util::js_string)
        .and_then(|text| parse_iso_ms(&text))?;
    let mut best: Option<(usize, f64)> = None;
    for (index, existing) in entries.iter().enumerate() {
        if !kind_is(existing, "anomaly") {
            continue;
        }
        if existing.get("ticket").and_then(Value::as_str) != Some(ticket) {
            continue;
        }
        if existing.get("project").and_then(Value::as_str) != Some(project) {
            continue;
        }
        if !(status_is(existing, "open") || status_is(existing, "read")) {
            continue;
        }
        let Some(occurred_ms) = last_occurrence_ms(existing) else {
            continue;
        };
        if now_ms < occurred_ms {
            // A backdated add is an earlier occurrence, not this episode repeating: merging it would
            // move `lastAt` (and the expiry window) backwards.
            continue;
        }
        if now_ms - occurred_ms > MERGE_WINDOW_MS {
            continue;
        }
        if best.map_or(true, |(_, best_ms)| occurred_ms > best_ms) {
            best = Some((index, occurred_ms));
        }
    }
    let (index, _) = best?;
    let reopened = status_is(&entries[index], "read");
    let object = entries[index]
        .as_object_mut()
        .expect("every stored entry is a JSON object");
    // An entry written before this feature has no `count`; its single report is occurrence one.
    let count = object.get("count").and_then(Value::as_u64).unwrap_or(1) + 1;
    object.insert("count".to_string(), json!(count));
    let occurred_at = entry
        .get("createdAt")
        .map(util::js_string)
        .unwrap_or_default();
    object.insert("lastAt".to_string(), Value::String(occurred_at.clone()));
    // The canonical `assignment` stays the first report's id; `assignments` remembers every failure
    // folded into this entry so a later `alreadyInBox`/search can still find its own card.
    record_assignment(
        object,
        entry
            .get("assignment")
            .and_then(Value::as_str)
            .map(str::to_string),
    );
    if reopened {
        // `read` means "acknowledged, do not remind again" — a new occurrence is a new event, so
        // reopen the entry; `add_entry` forgets its cursor id afterwards so `remind` reports it again.
        apply_status(
            object,
            "open",
            &occurred_at,
            None,
            Some("merge"),
            Some("the same anomaly recurred while read"),
        );
    }
    let mut merged = entries[index].clone();
    if let Some(object) = merged.as_object_mut() {
        // Returned only: `revision`, `merged` and friends are response decoration, not file state.
        object.insert("merged".to_string(), json!(true));
    }
    Some(MergeOutcome {
        entry: merged,
        reopened,
    })
}

/// Remember one more assignment on a merged anomaly, without changing the canonical `assignment`.
///
/// The first merged occurrence seeds the array from that canonical field, so `assignments` is a
/// chronological list capped at [`ASSIGNMENT_LIMIT`]: the canonical first report plus the newest
/// occurrences. An empty or repeated assignment is ignored for the array (the occurrence still
/// counts); `lastAssignment` always names the newest non-empty one.
fn record_assignment(object: &mut Map<String, Value>, assignment: Option<String>) {
    let Some(assignment) = assignment
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
    else {
        return;
    };
    let mut ids: Vec<String> = object
        .get("assignments")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        if let Some(first) = object
            .get("assignment")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
        {
            ids.push(first);
        }
    }
    if !ids.iter().any(|id| id == &assignment) {
        ids.push(assignment.clone());
    }
    if ids.len() > ASSIGNMENT_LIMIT {
        let keep = ASSIGNMENT_LIMIT - 1;
        let canonical = ids.remove(0);
        let start = ids.len().saturating_sub(keep);
        let mut bounded = Vec::with_capacity(ASSIGNMENT_LIMIT);
        bounded.push(canonical);
        bounded.extend(ids[start..].iter().cloned());
        ids = bounded;
    }
    object.insert(
        "assignments".to_string(),
        Value::Array(ids.into_iter().map(Value::String).collect()),
    );
    object.insert("lastAssignment".to_string(), Value::String(assignment));
}

/// The last moment an entry occurred: `lastAt` for a merged anomaly, `createdAt` otherwise.
fn last_occurrence_ms(entry: &Value) -> Option<f64> {
    for key in ["lastAt", "createdAt"] {
        let raw = entry.get(key).map(util::js_string).unwrap_or_default();
        if let Some(ms) = parse_iso_ms(&raw) {
            return Some(ms);
        }
    }
    None
}

/// The newest moment an entry stands for: its first report's event time or the latest merged
/// occurrence, whichever is newer. Hand-written rows may carry neither.
fn latest_occurrence_ms(entry: &Value) -> Option<f64> {
    let mut newest: Option<f64> = None;
    for key in ["eventAt", "lastAt"] {
        let raw = entry.get(key).map(util::js_string).unwrap_or_default();
        let Some(ms) = parse_iso_ms(&raw) else {
            continue;
        };
        if newest.map_or(true, |current| ms > current) {
            newest = Some(ms);
        }
    }
    newest
}

fn transition(root: &str, fields: Transition<'_>) -> Result<Value, BoxError> {
    let id = fields.id.trim();
    if id.is_empty() {
        return Err(BoxError::invalid("resolve/reopen/set need the entry id"));
    }
    let wanted = fields.status.trim();
    if wanted.is_empty() {
        return Err(BoxError::invalid("resolve/reopen/set need a target status"));
    }
    if wanted == "auto" {
        return Err(BoxError::invalid(
            "auto is a system-managed state: only the mailbox itself marks an entry auto; choose open, read or resolved",
        ));
    }
    let mut entries = read_entries(root)?;
    let index = entries
        .iter()
        .position(|entry| entry.get("id").map(util::js_string).as_deref() == Some(id))
        .ok_or_else(|| BoxError::missing(id))?;
    let current = entries[index]
        .get("status")
        .map(util::js_string)
        .unwrap_or_default();
    if let Some(expected) = fields.expected {
        let expected = expected.trim();
        if expected.is_empty() {
            return Err(BoxError::invalid(
                "expected revision must not be blank; omit it for an unconditional resolve/reopen",
            ));
        }
        let actual = revision(&entries[index]);
        if expected != actual {
            let merged = entries[index]
                .get("count")
                .and_then(Value::as_u64)
                .filter(|count| *count > 1)
                .map(|count| {
                    let last_at = entries[index]
                        .get("lastAt")
                        .map(util::js_string)
                        .filter(|text| !text.is_empty());
                    (count, last_at)
                });
            return Err(BoxError::conflict(
                expected,
                &actual,
                &current,
                merged
                    .as_ref()
                    .map(|(count, last_at)| (*count, last_at.as_deref())),
            ));
        }
    }
    if current == wanted {
        // Idempotent: an entry already in the target state comes back untouched, with no rewrite.
        return Ok(json!({ "entry": entries[index], "changed": false }));
    }
    let kind = entries[index]
        .get("kind")
        .map(util::js_string)
        .unwrap_or_default();
    let allowed = statuses_for_kind(&kind);
    if !allowed.contains(&wanted) {
        return Err(BoxError::invalid(format!(
            "{} entries have no {} state; allowed: {}",
            quote(&kind),
            quote(wanted),
            allowed.join(", ")
        )));
    }
    let at = now_iso(fields.now)?;
    let object = entries[index]
        .as_object_mut()
        .ok_or_else(|| BoxError::other("the stored entry is not a JSON object"))?;
    apply_status(object, wanted, &at, None, fields.by, fields.note);
    let entry = entries[index].clone();
    write_entries(root, &entries)?;
    if wanted == "open" {
        // A reopened entry is a new unresolved message again: the next remind reports it once more.
        forget_cursor_id(root, id)?;
    }
    Ok(json!({ "entry": entry, "changed": true }))
}

/// Write one manual or system state onto an entry, clearing every timestamp of the previous state.
fn apply_status(
    object: &mut Map<String, Value>,
    status: &str,
    at: &str,
    reason: Option<&str>,
    by: Option<&str>,
    note: Option<&str>,
) {
    object.insert("status".to_string(), Value::String(status.to_string()));
    for key in [
        "resolvedAt",
        "resolvedBy",
        "resolution",
        "readAt",
        "readBy",
        "readNote",
        "autoAt",
        "autoReason",
    ] {
        object.remove(key);
    }
    match status {
        "resolved" => {
            object.insert("resolvedAt".to_string(), Value::String(at.to_string()));
            if let Some(by) = non_empty(by) {
                object.insert("resolvedBy".to_string(), Value::String(by));
            }
            if let Some(note) = non_empty(note) {
                object.insert("resolution".to_string(), Value::String(note));
            }
        }
        "read" => {
            object.insert("readAt".to_string(), Value::String(at.to_string()));
            if let Some(by) = non_empty(by) {
                object.insert("readBy".to_string(), Value::String(by));
            }
            if let Some(note) = non_empty(note) {
                object.insert("readNote".to_string(), Value::String(note));
            }
        }
        "auto" => {
            object.insert("autoAt".to_string(), Value::String(at.to_string()));
            object.insert(
                "autoReason".to_string(),
                Value::String(non_empty(reason).unwrap_or_else(|| "system".to_string())),
            );
        }
        "open" => {
            object.insert("reopenedAt".to_string(), Value::String(at.to_string()));
            if let Some(by) = non_empty(by) {
                object.insert("reopenedBy".to_string(), Value::String(by));
            }
            if let Some(note) = non_empty(note) {
                object.insert("reopenNote".to_string(), Value::String(note));
            }
        }
        _ => {}
    }
}

/// The newest moment the agent touched this entry: creation, a later `reopen`, or the latest merged
/// occurrence (`lastAt`).
///
/// A reopened entry is a new unresolved message again, so expiry must measure from `reopenedAt`;
/// looking only at `createdAt` would turn it straight back into `auto` on the next read. A recurring
/// anomaly measured only from `createdAt` would expire seven days after its first report even while
/// it keeps happening, so `lastAt` counts too.
fn last_activity_ms(entry: &Value) -> Option<f64> {
    let mut newest: Option<f64> = None;
    for key in ["createdAt", "reopenedAt", "lastAt"] {
        let raw = entry.get(key).map(util::js_string).unwrap_or_default();
        let Some(ms) = parse_iso_ms(&raw) else {
            continue;
        };
        if newest.map_or(true, |current| ms > current) {
            newest = Some(ms);
        }
    }
    newest
}

/// Does any open anomaly need the sweep? Used for the lock-free fast path.
fn has_expired_anomaly(entries: &[Value], now_ms: f64) -> bool {
    entries.iter().any(|entry| {
        kind_is(entry, "anomaly")
            && status_is(entry, "open")
            && last_activity_ms(entry)
                .map_or(false, |activity_ms| now_ms - activity_ms >= AUTO_EXPIRE_MS)
    })
}

/// Read entries, sweeping only when an expired candidate exists.
///
/// A plain read must not contend for `box.lock`: the common case has no expired anomaly, so it takes
/// one lock-free read and returns. Only when that read finds a candidate do we take the lock, re-read
/// under it (double check), and write. If a writer holds the lock, the single-attempt lock returns
/// the snapshot we already read, marked `stale`, so callers retry instead of treating it as current.
struct Swept {
    entries: Vec<Value>,
    stale: bool,
    snapshot_at: Option<String>,
}

/// Mark a response that came from the pre-lock snapshot: the caller cannot tell "no card" from
/// "stale snapshot" otherwise, and the liveness callers use this to retry instead of creating a card.
fn mark_stale(out: &mut Value, swept: &Swept, at: &str) {
    if !swept.stale {
        return;
    }
    if let Some(object) = out.as_object_mut() {
        object.insert("stale".to_string(), json!(true));
        object.insert(
            "snapshotAt".to_string(),
            json!(swept.snapshot_at.clone().unwrap_or_else(|| at.to_string())),
        );
    }
}

fn sweep_if_needed(root: &str, now_ms: f64, at: &str) -> Result<Swept, BoxError> {
    let snapshot = read_entries(root)?;
    if !has_expired_anomaly(&snapshot, now_ms) {
        return Ok(Swept {
            entries: snapshot,
            stale: false,
            snapshot_at: None,
        });
    }
    // A read must not fail or block for 10 s just because a writer holds the lock: if the
    // candidate is still there, return the snapshot we already read and let the next read sweep.
    // The callers treat a read failure as "no card", so a busy read here would let them create a
    // second card; returning stale data closes that window.
    match with_lock_timeout(root, 0.0, || {
        let entries = read_entries(root)?;
        if !has_expired_anomaly(&entries, now_ms) {
            return Ok(Swept {
                entries,
                stale: false,
                snapshot_at: None,
            });
        }
        sweep_expired(root, now_ms, at)?;
        Ok(Swept {
            entries: read_entries(root)?,
            stale: false,
            snapshot_at: None,
        })
    }) {
        Ok(swept) => Ok(swept),
        Err(error) if error.code == "busy" => Ok(Swept {
            entries: snapshot,
            stale: true,
            snapshot_at: Some(at.to_string()),
        }),
        Err(error) => Err(error),
    }
}

/// Lazily sweep the anomaly section: an open anomaly untouched for [`AUTO_EXPIRE_MS`] becomes
/// `auto`. Every read path (`list`, `search`, `get`, `stats`, `remind`) calls this with `now` or the
/// real clock, so omitting `now` never silently disables expiry. No timer process exists.
fn sweep_expired(root: &str, now_ms: f64, at: &str) -> Result<usize, BoxError> {
    let mut entries = read_entries(root)?;
    let mut changed = 0;
    for entry in entries.iter_mut() {
        if !(kind_is(entry, "anomaly") && status_is(entry, "open")) {
            continue;
        }
        let Some(activity_ms) = last_activity_ms(entry) else {
            continue;
        };
        if now_ms - activity_ms < AUTO_EXPIRE_MS {
            continue;
        }
        if let Some(object) = entry.as_object_mut() {
            apply_status(object, "auto", at, Some(AUTO_REASON_EXPIRED), None, None);
            changed += 1;
        }
    }
    if changed > 0 {
        write_entries(root, &entries)?;
    }
    Ok(changed)
}

/// System-only bulk transition: mark one ticket's open anomalies `auto` after it succeeded.
///
/// `before` keeps a later regression open: only anomalies whose latest occurrence is at or before
/// the successful report are settled. A merged entry stands for every occurrence up to `lastAt`, so
/// it is compared by its newest moment (`max(eventAt, lastAt)`, falling back to `createdAt`) instead
/// of the first report's event time. A missing or unparseable `before` means "every open anomaly of
/// the ticket".
fn auto_ticket(
    root: &str,
    ticket: &str,
    before: Option<&str>,
    reason: Option<&str>,
    at: &str,
) -> Result<Value, BoxError> {
    let ticket = ticket.trim();
    if ticket.is_empty() {
        return Err(BoxError::invalid("auto-ticket needs a non-empty ticket"));
    }
    let before_ms = match before.map(str::trim).filter(|text| !text.is_empty()) {
        None => None,
        Some(text) => Some(parse_iso_ms(text).ok_or_else(|| {
            BoxError::invalid(format!(
                "before must be an ISO timestamp ending in Z, got {}",
                quote(text)
            ))
        })?),
    };
    let mut entries = read_entries(root)?;
    let mut ids = Vec::new();
    for entry in entries.iter_mut() {
        if !(kind_is(entry, "anomaly") && status_is(entry, "open")) {
            continue;
        }
        if entry.get("ticket").map(util::js_string).as_deref() != Some(ticket) {
            continue;
        }
        if let Some(limit) = before_ms {
            // The entry stands for its newest occurrence, not just its first report: after a merge,
            // settling by `eventAt` would also swallow a recurrence that happened after the success.
            // `createdAt` is the fallback for hand-written rows where neither stamps parse.
            let occurred = latest_occurrence_ms(entry).or_else(|| {
                entry
                    .get("createdAt")
                    .map(util::js_string)
                    .and_then(|text| parse_iso_ms(&text))
            });
            match occurred {
                Some(occurred_ms) if occurred_ms <= limit => {}
                _ => continue,
            }
        }
        let id = entry.get("id").map(util::js_string).unwrap_or_default();
        if let Some(object) = entry.as_object_mut() {
            apply_status(object, "auto", at, reason, None, None);
            ids.push(Value::String(id));
        }
    }
    let updated = ids.len();
    if updated > 0 {
        write_entries(root, &entries)?;
    }
    Ok(json!({ "updated": updated, "ids": ids, "status": "auto" }))
}

/// Case-insensitive substring match for `search`: the human fields plus the assignment identity.
///
/// A merged anomaly keeps its first report's `assignment` canonical and lists every folded
/// assignment in `assignments`, so searching for a later assignment id must match there too.
fn matches_query(entry: &Value, needle: &str) -> bool {
    for key in ["title", "detail", "assignment", "lastAssignment"] {
        if entry
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_lowercase()
            .contains(needle)
        {
            return true;
        }
    }
    entry
        .get("assignments")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items.iter().any(|item| {
                item.as_str()
                    .unwrap_or_default()
                    .to_lowercase()
                    .contains(needle)
            })
        })
}

fn select(entries: &[Value], filter: Select<'_>) -> Vec<Value> {
    let needle = filter.query.map(str::to_lowercase);
    let mut selected: Vec<(usize, Value)> = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| {
            if let Some(kind) = filter.kind {
                if entry.get("kind").map(util::js_string).as_deref() != Some(kind) {
                    return false;
                }
            }
            if filter.status != Some("all") {
                let status = entry.get("status").map(util::js_string).unwrap_or_default();
                if Some(status.as_str()) != filter.status {
                    return false;
                }
            }
            if let Some(project) = filter.project {
                if entry.get("project").map(util::js_string).as_deref() != Some(project) {
                    return false;
                }
            }
            if let Some(needle) = &needle {
                if !matches_query(entry, needle) {
                    return false;
                }
            }
            true
        })
        .map(|(index, entry)| (index, entry.clone()))
        .collect();
    // Newest first: `createdAt` descending, and the file position breaks a same-millisecond tie, so
    // an entry appended later always sorts as newer.
    selected.sort_by(|(left_index, left), (right_index, right)| {
        let left_at = left
            .get("createdAt")
            .map(util::js_string)
            .unwrap_or_default();
        let right_at = right
            .get("createdAt")
            .map(util::js_string)
            .unwrap_or_default();
        let order = right_at.cmp(&left_at);
        order.then_with(|| right_index.cmp(left_index))
    });
    selected
        .into_iter()
        .map(|(_, entry)| with_revision(entry))
        .collect()
}

/// A stable content revision for optimistic concurrency. It is derived from the entry itself, so
/// every writer (the core, the liveness box-update path, a hand edit) invalidates an old page
/// without having to maintain a counter. It is returned with reads and never persisted.
fn revision(entry: &Value) -> String {
    let mut canonical = String::new();
    canonical_json(entry, &mut canonical);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in canonical.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            out.push('{');
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                canonical_json(&map[*key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                canonical_json(item, out);
            }
            out.push(']');
        }
        _ => out.push_str(&serde_json::to_string(value).unwrap_or_default()),
    }
}

fn with_revision(mut entry: Value) -> Value {
    let revision = revision(&entry);
    if let Some(object) = entry.as_object_mut() {
        object.insert("revision".to_string(), Value::String(revision));
    }
    entry
}

/// Apply the caller's `limit`; the default (and every invalid value) keeps everything.
fn clamp(mut entries: Vec<Value>, limit: Option<f64>) -> Value {
    entries.truncate(clamp_to(limit));
    Value::Array(entries)
}

fn clamp_to(limit: Option<f64>) -> usize {
    limit
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value.trunc() as usize)
        .unwrap_or(usize::MAX)
}

fn find(entries: &[Value], id: &str) -> Option<Value> {
    entries
        .iter()
        .find(|entry| entry.get("id").map(util::js_string).as_deref() == Some(id))
        .cloned()
}

fn stats(root: &str, entries: &[Value]) -> Value {
    let mut open = 0_u64;
    let mut read = 0_u64;
    let mut resolved = 0_u64;
    let mut auto = 0_u64;
    let mut unknown = 0_u64;
    let mut occurrences = 0_u64;
    let mut by_kind = Map::new();
    let mut open_by_kind = Map::new();
    for entry in entries {
        // `total`/`open`/... count entries; `occurrences` counts reports, so a merged anomaly counts
        // its `count`. An entry without `count` was reported once.
        occurrences += entry.get("count").and_then(Value::as_u64).unwrap_or(1);
        let kind = entry.get("kind").map(util::js_string).unwrap_or_default();
        let status = entry.get("status").map(util::js_string).unwrap_or_default();
        let counter = by_kind.entry(kind.clone()).or_insert_with(|| json!(0));
        *counter = json!(counter.as_u64().unwrap_or(0) + 1);
        match status.as_str() {
            "open" => {
                open += 1;
                let counter = open_by_kind.entry(kind).or_insert_with(|| json!(0));
                *counter = json!(counter.as_u64().unwrap_or(0) + 1);
            }
            "resolved" => resolved += 1,
            "read" => read += 1,
            "auto" => auto += 1,
            // A status outside both sections' state sets is not "open": `list`/`remind` match `open`
            // exactly, so counting it here would make `stats` disagree with the other read paths. It
            // is reported separately so the bad line is visible instead of silently unresolved.
            _ => unknown += 1,
        }
    }
    json!({
        "total": entries.len(),
        "open": open,
        "read": read,
        "resolved": resolved,
        "auto": auto,
        "unknown": unknown,
        "occurrences": occurrences,
        "byKind": by_kind,
        "openByKind": open_by_kind,
        "dir": box_dir(root),
        "box": box_path(root),
        "cursor": cursor_path(root),
    })
}

/// Entries newer than the cursor that are still open, grouped by kind, plus the raw list.
fn remind(root: &str) -> Result<Value, BoxError> {
    let entries = read_entries(root)?;
    // The header count is the box's state, not this call's delta: a caller asking "anything unresolved?"
    // must see every open anomaly, including the ones a previous call already reported.
    let unresolved = entries
        .iter()
        .filter(|entry| status_is(entry, "open") && kind_is(entry, "anomaly"))
        .count();
    let seen = read_cursor(root)?;
    let mut fresh: Vec<Value> = entries
        .into_iter()
        .filter(|entry| {
            let status = entry.get("status").map(util::js_string).unwrap_or_default();
            if status != "open" {
                return false;
            }
            let id = entry.get("id").map(util::js_string).unwrap_or_default();
            !seen.contains_key(&id)
        })
        .collect();
    fresh.sort_by(|left, right| {
        let left_at = left
            .get("createdAt")
            .map(util::js_string)
            .unwrap_or_default();
        let right_at = right
            .get("createdAt")
            .map(util::js_string)
            .unwrap_or_default();
        left_at.cmp(&right_at)
    });
    let mut counts = Map::new();
    for entry in &fresh {
        let kind = entry.get("kind").map(util::js_string).unwrap_or_default();
        let counter = counts.entry(kind).or_insert_with(|| json!(0));
        *counter = json!(counter.as_u64().unwrap_or(0) + 1);
    }
    let summary: Vec<String> = fresh
        .iter()
        .map(|entry| {
            let id = entry.get("id").map(util::js_string).unwrap_or_default();
            let kind = entry.get("kind").map(util::js_string).unwrap_or_default();
            let title = entry.get("title").map(util::js_string).unwrap_or_default();
            // `unresolvedAnomalies`/`new` stay per-entry counts; only the line says how often the
            // same anomaly has occurred.
            let count = entry.get("count").and_then(Value::as_u64).unwrap_or(1);
            let occurrences = if count > 1 {
                format!(" (×{})", count)
            } else {
                String::new()
            };
            format!("{}  [{}] {}{}", id, kind, title, occurrences)
        })
        .collect();
    Ok(json!({
        "new": fresh.len(),
        "unresolvedAnomalies": unresolved,
        "byKind": counts,
        "entries": fresh,
        "summary": summary,
    }))
}

/// Forget one reported id so the entry can be reported again (used by `reopen`).
fn forget_cursor_id(root: &str, id: &str) -> Result<(), BoxError> {
    let mut seen = read_cursor(root)?;
    if seen.remove(id).is_none() {
        return Ok(());
    }
    write_cursor(root, &seen, None)
}

fn advance_cursor(root: &str, report: &Value, now: Option<&str>) -> Result<(), BoxError> {
    let at = now_iso(now)?;
    let mut seen = read_cursor(root)?;
    if let Some(entries) = report.get("entries").and_then(Value::as_array) {
        for entry in entries {
            let id = entry.get("id").map(util::js_string).unwrap_or_default();
            if !id.is_empty() {
                seen.insert(id, Value::String(at.clone()));
            }
        }
    }
    write_cursor(root, &seen, Some(&at))
}

fn write_cursor(root: &str, seen: &Map<String, Value>, at: Option<&str>) -> Result<(), BoxError> {
    let at = match at {
        Some(at) => at.to_string(),
        None => now_iso(None)?,
    };
    let mut payload = Map::new();
    payload.insert("version".to_string(), json!(CURSOR_VERSION));
    payload.insert("updatedAt".to_string(), Value::String(at));
    payload.insert("ids".to_string(), Value::Object(seen.clone()));
    write_json_atomic(&cursor_path(root), &Value::Object(payload))
}

fn read_cursor(root: &str) -> Result<Map<String, Value>, BoxError> {
    let path = cursor_path(root);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if util::errno_name(&error) == Some("ENOENT") => return Ok(Map::new()),
        Err(error) => {
            return Err(BoxError::io(&error, &format!("open {}", quote(&path))));
        }
    };
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(parsed) => parsed,
        // A corrupt cursor means "nothing was reminded yet": replaying is the safe direction.
        Err(_) => return Ok(Map::new()),
    };
    if parsed.get("version").and_then(Value::as_u64) != Some(CURSOR_VERSION) {
        return Ok(Map::new());
    }
    let mut seen = Map::new();
    if let Some(ids) = parsed.get("ids").and_then(Value::as_object) {
        for (id, at) in ids {
            seen.insert(id.clone(), at.clone());
        }
    }
    Ok(seen)
}

fn status_is(entry: &Value, wanted: &str) -> bool {
    entry.get("status").map(util::js_string).as_deref() == Some(wanted)
}

fn kind_is(entry: &Value, wanted: &str) -> bool {
    entry.get("kind").map(util::js_string).as_deref() == Some(wanted)
}

fn read_entries(root: &str) -> Result<Vec<Value>, BoxError> {
    let path = box_path(root);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if util::errno_name(&error) == Some("ENOENT") => return Ok(Vec::new()),
        Err(error) => {
            return Err(BoxError::io(&error, &format!("open {}", quote(&path))));
        }
    };
    let mut entries = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(trimmed)
            .map_err(|error| BoxError::corrupt(&path, index + 1, &error.to_string()))?;
        if !value.is_object() {
            return Err(BoxError::corrupt(
                &path,
                index + 1,
                "expected a JSON object",
            ));
        }
        entries.push(value);
    }
    Ok(entries)
}

/// Rewrite the whole box through a sibling temp file and one `rename`; every line is one entry.
fn write_entries(root: &str, entries: &[Value]) -> Result<(), BoxError> {
    let path = box_path(root);
    let mut text = String::new();
    for entry in entries {
        text.push_str(
            &serde_json::to_string(entry).map_err(|error| {
                BoxError::other(format!("cannot serialize an entry: {}", error))
            })?,
        );
        text.push('\n');
    }
    write_text_atomic(&path, &text)
}

fn write_json_atomic(path: &str, value: &Value) -> Result<(), BoxError> {
    let mut text = serde_json::to_string_pretty(value)
        .map_err(|error| BoxError::other(format!("cannot serialize {}: {}", quote(path), error)))?;
    text.push('\n');
    write_text_atomic(path, &text)
}

fn write_text_atomic(path: &str, text: &str) -> Result<(), BoxError> {
    let parent = Path::new(path)
        .parent()
        .map(|dir| dir.to_string_lossy().into_owned())
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| ".".to_string());
    fs::create_dir_all(&parent)
        .map_err(|error| BoxError::io(&error, &format!("mkdir {}", quote(&parent))))?;
    let name = util::basename(path);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let temporary = join(
        &parent,
        &format!(".tmp-{}-{}-{}", name, std::process::id(), stamp),
    );
    let mut handle = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o644)
        .open(&temporary)
        .map_err(|error| BoxError::io(&error, &format!("create {}", quote(&temporary))))?;
    let written = handle
        .write_all(text.as_bytes())
        .map_err(|error| BoxError::io(&error, &format!("write {}", quote(&temporary))));
    drop(handle);
    if let Err(error) = written {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        BoxError::io(
            &error,
            &format!("rename {} -> {}", quote(&temporary), quote(path)),
        )
    })
}

/// Run `work` while holding `box.lock`; the lock is released on every exit path.
fn with_lock<T>(root: &str, work: impl FnOnce() -> Result<T, BoxError>) -> Result<T, BoxError> {
    with_lock_timeout(root, LOCK_TIMEOUT_MS, work)
}

/// Like [`with_lock`], but waits at most `timeout_ms` (0 = one attempt).
fn with_lock_timeout<T>(
    root: &str,
    timeout_ms: f64,
    work: impl FnOnce() -> Result<T, BoxError>,
) -> Result<T, BoxError> {
    let path = lock_path(root);
    let parent = Path::new(&path)
        .parent()
        .map(|dir| dir.to_string_lossy().into_owned())
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| ".".to_string());
    fs::create_dir_all(&parent)
        .map_err(|error| BoxError::io(&error, &format!("mkdir {}", quote(&parent))))?;
    let started = Instant::now();
    loop {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o644)
            .open(&path)
        {
            Ok(mut handle) => {
                let _ = writeln!(handle, "{}", std::process::id());
                drop(handle);
                // The guard removes the lock even if `work` panics inside the same process.
                let _guard = LockGuard { path: path.clone() };
                return work();
            }
            Err(error) if util::errno_name(&error) == Some("EEXIST") => {
                reap_stale(&path);
                if started.elapsed() >= Duration::from_millis(timeout_ms as u64) {
                    return Err(BoxError::busy(&path, started.elapsed().as_millis()));
                }
                std::thread::sleep(Duration::from_millis(LOCK_RETRY_MS));
            }
            Err(error) => {
                return Err(BoxError::io(&error, &format!("create {}", quote(&path))));
            }
        }
    }
}

/// Drop a lock file nobody touched for [`LOCK_STALE_MS`]: its writer is gone.
fn reap_stale(path: &str) {
    let Ok(metadata) = fs::metadata(path) else {
        return;
    };
    let Ok(modified) = metadata.modified() else {
        return;
    };
    let age = SystemTime::now()
        .duration_since(modified)
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    if age >= LOCK_STALE_MS {
        let _ = fs::remove_file(path);
    }
}

struct LockGuard {
    path: String,
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
