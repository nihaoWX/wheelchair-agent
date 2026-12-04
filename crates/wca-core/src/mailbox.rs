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
//! An entry has exactly two states, `open` and `resolved`; the classification (`kind`) is an open
//! string because `anomaly` is only the first kind (`todo` and others come later). `detail` is
//! clamped to [`DETAIL_LIMIT`] bytes with an explicit truncation note, so the reminder stays one
//! screen while the original text is never silently lost: the note carries the original length.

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
        #[serde(default)]
        now: Option<String>,
    },
    /// List entries; by default only open ones, newest first.
    List {
        #[serde(default)]
        kind: Option<String>,
        #[serde(default)]
        status: Option<String>,
        #[serde(default)]
        project: Option<String>,
        #[serde(default)]
        limit: Option<f64>,
    },
    /// Case-insensitive substring match over `title` and `detail`.
    Search {
        query: String,
        #[serde(default)]
        kind: Option<String>,
        #[serde(default)]
        status: Option<String>,
        #[serde(default)]
        limit: Option<f64>,
    },
    /// One entry by id.
    Get { id: String },
    /// Mark an entry resolved; resolving an already-resolved entry returns it unchanged.
    Resolve {
        id: String,
        #[serde(default)]
        by: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        now: Option<String>,
    },
    /// Reopen a resolved entry; reopening an open one returns it unchanged.
    ///
    /// A reopen also drops the id from the cursor, so the entry is a new unresolved message again:
    /// the next `remind` reports it once more.
    Reopen {
        id: String,
        #[serde(default)]
        by: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        now: Option<String>,
    },
    /// Report entries newer than the cursor (open ones only), grouped by kind, then advance it.
    Remind {
        #[serde(default)]
        now: Option<String>,
    },
    /// Counts by state and kind, plus where the box lives.
    Stats,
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
            message: format!(
                "{}: {}, {}",
                code,
                util::errno_description(&code),
                detail
            ),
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
            message: format!(
                "{} is corrupt at line {}: {}",
                quote(path),
                line,
                detail
            ),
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
    fs::create_dir_all(&directory).map_err(|error| {
        BoxError::io(&error, &format!("mkdir {}", quote(&directory)))
    })?;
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
                    now: now.as_deref(),
                },
            )
        }),
        BoxOp::List {
            kind,
            status,
            project,
            limit,
        } => {
            let entries = read_entries(root)?;
            let selected = select(
                &entries,
                Select {
                    kind: kind.as_deref(),
                    status: Some(status_of(status.as_deref())?),
                    project: project.as_deref(),
                    query: None,
                },
            );
            let selected = clamp(selected, *limit);
            let returned = selected.as_array().map_or(0, Vec::len);
            Ok(json!({ "entries": selected, "total": entries.len(), "returned": returned }))
        }
        BoxOp::Search {
            query,
            kind,
            status,
            limit,
        } => {
            let entries = read_entries(root)?;
            let needle = query.to_lowercase();
            if needle.trim().is_empty() {
                return Err(BoxError::invalid("search needs a non-empty query"));
            }
            let selected = select(
                &entries,
                Select {
                    kind: kind.as_deref(),
                    status: Some(status_of(status.as_deref())?),
                    project: None,
                    query: Some(&needle),
                },
            );
            let returned = selected.len();
            let selected = clamp(selected, *limit);
            Ok(json!({ "entries": selected, "query": query, "returned": returned }))
        }
        BoxOp::Get { id } => {
            let entries = read_entries(root)?;
            find(&entries, id).ok_or_else(|| BoxError::missing(id))
        }
        BoxOp::Resolve {
            id,
            by,
            note,
            now,
        } => with_lock(root, || {
            transition(root, Transition { id, by: by.as_deref(), note: note.as_deref(), now: now.as_deref(), resolve: true })
        }),
        BoxOp::Reopen {
            id,
            by,
            note,
            now,
        } => with_lock(root, || {
            transition(root, Transition { id, by: by.as_deref(), note: note.as_deref(), now: now.as_deref(), resolve: false })
        }),
        BoxOp::Remind { now } => with_lock(root, || {
            let report = remind(root)?;
            advance_cursor(root, &report, now.as_deref())?;
            Ok(report)
        }),
        BoxOp::Stats => {
            let entries = read_entries(root)?;
            Ok(stats(root, &entries))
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
    now: Option<&'a str>,
}

struct Transition<'a> {
    id: &'a str,
    by: Option<&'a str>,
    note: Option<&'a str>,
    now: Option<&'a str>,
    resolve: bool,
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
            if text.len() < 20 || !text.ends_with('Z') {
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

/// Keep only `open`/`resolved`, or `all` for both; an omitted status means the default open view.
fn status_of(status: Option<&str>) -> Result<&'static str, BoxError> {
    match status.map(str::trim).filter(|text| !text.is_empty()) {
        None => Ok("open"),
        Some("open") => Ok("open"),
        Some("resolved") => Ok("resolved"),
        Some("all") => Ok("all"),
        Some(other) => Err(BoxError::invalid(format!(
            "status must be \"open\", \"resolved\" or \"all\", got {}",
            quote(other)
        ))),
    }
}

/// The id: a millisecond stamp plus 16 random hex digits, the same shape the queue ids use.
fn new_id(random: u64) -> String {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    format!("box-{}-{:016x}", milliseconds, random)
}

fn random_bits() -> u64 {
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
    ] {
        if let Some(text) = non_empty(value) {
            entry.insert(key.to_string(), Value::String(text));
        }
    }
    entry.insert("createdAt".to_string(), Value::String(created_at));
    let entry = Value::Object(entry);
    let mut entries = read_entries(root)?;
    entries.push(entry.clone());
    write_entries(root, &entries)?;
    Ok(entry)
}

fn transition(root: &str, fields: Transition<'_>) -> Result<Value, BoxError> {
    let id = fields.id.trim();
    if id.is_empty() {
        return Err(BoxError::invalid("resolve/reopen need the entry id"));
    }
    let mut entries = read_entries(root)?;
    let index = entries
        .iter()
        .position(|entry| entry.get("id").map(util::js_string).as_deref() == Some(id))
        .ok_or_else(|| BoxError::missing(id))?;
    let wanted = if fields.resolve { "resolved" } else { "open" };
    let current = entries[index]
        .get("status")
        .map(util::js_string)
        .unwrap_or_default();
    if current == wanted {
        // Idempotent: an already-resolved entry comes back untouched, with no rewrite and no lock-held work.
        return Ok(json!({ "entry": entries[index], "changed": false }));
    }
    let at = now_iso(fields.now)?;
    let object = entries[index]
        .as_object_mut()
        .ok_or_else(|| BoxError::other("the stored entry is not a JSON object"))?;
    object.insert("status".to_string(), Value::String(wanted.to_string()));
    if fields.resolve {
        object.insert("resolvedAt".to_string(), Value::String(at.clone()));
        if let Some(by) = non_empty(fields.by) {
            object.insert("resolvedBy".to_string(), Value::String(by));
        }
        if let Some(note) = non_empty(fields.note) {
            object.insert("resolution".to_string(), Value::String(note));
        }
    } else {
        object.insert("reopenedAt".to_string(), Value::String(at.clone()));
        if let Some(by) = non_empty(fields.by) {
            object.insert("reopenedBy".to_string(), Value::String(by));
        }
        if let Some(note) = non_empty(fields.note) {
            object.insert("reopenNote".to_string(), Value::String(note));
        }
        // A reopened entry is open again: its resolution must not keep a stale timestamp around.
        object.remove("resolvedAt");
        object.remove("resolvedBy");
        object.remove("resolution");
    }
    let entry = entries[index].clone();
    write_entries(root, &entries)?;
    if !fields.resolve {
        forget_cursor_id(root, id)?;
    }
    Ok(json!({ "entry": entry, "changed": true }))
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
                let title = entry
                    .get("title")
                    .map(util::js_string)
                    .unwrap_or_default()
                    .to_lowercase();
                let detail = entry
                    .get("detail")
                    .map(util::js_string)
                    .unwrap_or_default()
                    .to_lowercase();
                if !title.contains(needle) && !detail.contains(needle) {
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
        let left_at = left.get("createdAt").map(util::js_string).unwrap_or_default();
        let right_at = right.get("createdAt").map(util::js_string).unwrap_or_default();
        let order = right_at.cmp(&left_at);
        order.then_with(|| right_index.cmp(left_index))
    });
    selected.into_iter().map(|(_, entry)| entry).collect()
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
    let mut resolved = 0_u64;
    let mut by_kind = Map::new();
    let mut open_by_kind = Map::new();
    for entry in entries {
        let kind = entry.get("kind").map(util::js_string).unwrap_or_default();
        let status = entry.get("status").map(util::js_string).unwrap_or_default();
        let counter = by_kind
            .entry(kind.clone())
            .or_insert_with(|| json!(0));
        *counter = json!(counter.as_u64().unwrap_or(0) + 1);
        if status == "resolved" {
            resolved += 1;
            continue;
        }
        open += 1;
        let counter = open_by_kind.entry(kind).or_insert_with(|| json!(0));
        *counter = json!(counter.as_u64().unwrap_or(0) + 1);
    }
    json!({
        "total": entries.len(),
        "open": open,
        "resolved": resolved,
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
        let left_at = left.get("createdAt").map(util::js_string).unwrap_or_default();
        let right_at = right.get("createdAt").map(util::js_string).unwrap_or_default();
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
            format!("{}  [{}] {}", id, kind, title)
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
            return Err(BoxError::corrupt(&path, index + 1, "expected a JSON object"));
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
            &serde_json::to_string(entry)
                .map_err(|error| BoxError::other(format!("cannot serialize an entry: {}", error)))?,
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
        BoxError::io(&error, &format!("rename {} -> {}", quote(&temporary), quote(path)))
    })
}

/// Run `work` while holding `box.lock`; the lock is released on every exit path.
fn with_lock<T>(root: &str, work: impl FnOnce() -> Result<T, BoxError>) -> Result<T, BoxError> {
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
                if started.elapsed() >= Duration::from_millis(LOCK_TIMEOUT_MS as u64) {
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
