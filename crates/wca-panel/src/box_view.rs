//! The `wca-box` side of the panel.
//!
//! All reads and writes go through `wca_core::mailbox`, the same data plane the
//! `wca-box` CLI and the spv/subspv tools use. The panel never opens
//! `box.jsonl` itself, so it cannot drift from the core's lock, truncation and
//! status rules.
//!
//! The mailbox is deliberately tolerant here: an entry with a missing title,
//! source, timestamp or even status still renders. A corrupt line is a
//! whole-file error in the core (there is no way to skip it without rewriting
//! the file), so `load` returns the core's message and the page shows it as a
//! banner instead of failing the request.

use std::path::Path;

use serde_json::Value;
use wca_core::mailbox::{self, BoxError, BoxOp};

/// The three sections of the Box page. `inbox` is the existing letter store;
/// `anomaly` and `todo` live in `wca-box`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section {
    Inbox,
    Anomaly,
    Todo,
}

impl Section {
    pub fn parse(value: Option<&str>) -> Self {
        match value.map(str::trim).unwrap_or_default() {
            "anomaly" => Self::Anomaly,
            "todo" => Self::Todo,
            // `inbox` is the canonical spelling; `user-inbox` is accepted because
            // the operator's spec names the section that way.
            "inbox" | "user-inbox" => Self::Inbox,
            _ => Self::Inbox,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Inbox => "inbox",
            Self::Anomaly => "anomaly",
            Self::Todo => "todo",
        }
    }

    /// The `wca-box` kind, or `None` for the letter store.
    pub fn kind(self) -> Option<&'static str> {
        match self {
            Self::Inbox => None,
            Self::Anomaly => Some("anomaly"),
            Self::Todo => Some("todo"),
        }
    }

    pub fn label_key(self) -> &'static str {
        match self {
            Self::Inbox => "box.section.inbox",
            Self::Anomaly => "box.section.anomaly",
            Self::Todo => "box.section.todo",
        }
    }

    pub fn empty_key(self) -> &'static str {
        match self {
            Self::Inbox => "inbox.empty",
            Self::Anomaly => "box.empty.anomaly",
            Self::Todo => "box.empty.todo",
        }
    }

    /// The manual states this section accepts. `auto` is system-only and is
    /// intentionally absent.
    pub fn manual_statuses(self) -> &'static [&'static str] {
        match self {
            Self::Inbox => &[],
            Self::Anomaly => &["open", "read", "resolved"],
            Self::Todo => &["open", "resolved"],
        }
    }
}

/// The status chips shown above the anomaly/todo list. `All` is the escape
/// hatch for hand-edited or unknown statuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoxFilter {
    All,
    Open,
    Read,
    Resolved,
    Auto,
}

impl BoxFilter {
    pub fn parse(section: Section, value: Option<&str>) -> Self {
        let value = value.map(str::trim).unwrap_or_default();
        match value {
            "all" => Self::All,
            "read" if section != Section::Todo => Self::Read,
            "resolved" => Self::Resolved,
            "auto" if section == Section::Anomaly => Self::Auto,
            // `open` and every illegal value fall back to the default view. A
            // `read`/`auto` URL pasted onto the todo section is still legal
            // input, just not a todo state.
            _ => Self::Open,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Open => "open",
            Self::Read => "read",
            Self::Resolved => "resolved",
            Self::Auto => "auto",
        }
    }

    pub fn label_key(self) -> &'static str {
        match self {
            Self::All => "box.status.all",
            Self::Open => "box.status.open",
            Self::Read => "box.status.read",
            Self::Resolved => "box.status.resolved",
            Self::Auto => "box.status.auto",
        }
    }

    pub fn matches(self, status: &str) -> bool {
        match self {
            Self::All => true,
            Self::Open => status == "open",
            Self::Read => status == "read",
            Self::Resolved => status == "resolved",
            Self::Auto => status == "auto",
        }
    }
}

/// One `BoxOp::List` answer. `stale` means the core could not take the box
/// lock while checking for expired anomalies, so the entries are a snapshot
/// taken just before the lock attempt; `snapshot_at` is when that snapshot was
/// read. A stale snapshot must be shown as such, not as current truth.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub entries: Vec<Entry>,
    pub stale: bool,
    pub snapshot_at: String,
}

/// One entry as the panel needs it. Missing optional fields become empty
/// strings so a hand-written line still renders; `status` keeps an unknown
/// value verbatim instead of normalizing it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub kind: String,
    pub status: String,
    pub title: String,
    pub detail: String,
    pub project: String,
    pub source: String,
    pub ticket: String,
    pub created_at: String,
    pub updated_at: String,
    pub read_at: String,
    pub resolved_at: String,
    pub auto_at: String,
    pub resolved_by: String,
    pub auto_reason: String,
    /// Content revision of the read that produced this entry. The status form sends it back; the
    /// core refuses the write if the stored entry changed meanwhile.
    pub revision: String,
}

impl Entry {
    /// True when the entry has an id the status endpoint can address. A
    /// hand-written line without one (or with a path-like id) still renders,
    /// just without actions.
    pub fn actionable(&self) -> bool {
        let id = self.id.trim();
        !id.is_empty()
            && !self.revision.trim().is_empty()
            && id.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
            })
    }

    /// The time the mailbox sorts by: `createdAt`, with the legacy `updatedAt`
    /// as a fallback for entries the old JS writer touched.
    pub fn display_time(&self) -> &str {
        if !self.created_at.trim().is_empty() {
            &self.created_at
        } else {
            &self.updated_at
        }
    }

    /// The most relevant "when did the current state happen" stamp.
    pub fn state_at(&self) -> Option<(&'static str, &str)> {
        match self.status.as_str() {
            "read" if !self.read_at.is_empty() => Some(("box.at.read", &self.read_at)),
            "resolved" if !self.resolved_at.is_empty() => {
                Some(("box.at.resolved", &self.resolved_at))
            }
            "auto" if !self.auto_at.is_empty() => Some(("box.at.auto", &self.auto_at)),
            _ => None,
        }
    }

    /// A one-string answer to "who recorded this": the raw writer tag. For
    /// the shared tool marker (`wca_box_add`, written by both spv and subspv)
    /// the renderer substitutes a label that says it cannot identify the caller.
    pub fn source_label(&self) -> &str {
        self.source.trim()
    }

    /// True for the one tag that spv and subspv share, so the panel can show
    /// that the tag alone does not identify the caller.
    pub fn is_shared_tool_source(&self) -> bool {
        self.source_label() == "wca_box_add"
    }
}

/// Status counts for one section. `other` covers unknown/hand-edited values
/// that only appear under `All`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub all: usize,
    pub open: usize,
    pub read: usize,
    pub resolved: usize,
    pub auto: usize,
    pub other: usize,
}

impl Counts {
    pub fn for_filter(self, filter: BoxFilter) -> usize {
        match filter {
            BoxFilter::All => self.all,
            BoxFilter::Open => self.open,
            BoxFilter::Read => self.read,
            BoxFilter::Resolved => self.resolved,
            BoxFilter::Auto => self.auto,
        }
    }
}

/// Read every box entry through the core. A corrupt file is an error string
/// (the caller renders it as a banner); an individual odd entry is tolerated.
pub fn load(data_root: &Path) -> Result<Snapshot, String> {
    // Do not create an empty `wca-box/` just because someone opened the panel:
    // the core's `run` starts with `create_dir_all`, so a missing store is a
    // legitimate empty section.
    if !data_root.join("wca-box").join("box.jsonl").exists() {
        return Ok(Snapshot::default());
    }
    let root = data_root
        .to_str()
        .ok_or_else(|| "the data root is not valid UTF-8".to_string())?;
    let value = mailbox::run(
        root,
        &BoxOp::List {
            kind: None,
            status: Some("all".to_string()),
            project: None,
            limit: None,
            now: None,
        },
    )
    .map_err(|error| format!("{}: {}", error.code, error.message))?;
    parse_snapshot(&value)
}

/// Split one `BoxOp::List` answer into entries and its staleness metadata.
fn parse_snapshot(value: &Value) -> Result<Snapshot, String> {
    let entries = value
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| "wca-box returned no entry list".to_string())?;
    Ok(Snapshot {
        entries: entries.iter().filter_map(Entry::from_value).collect(),
        stale: value.get("stale").and_then(Value::as_bool).unwrap_or(false),
        snapshot_at: value
            .get("snapshotAt")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

impl Entry {
    fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let text = |key: &str| -> String {
            match object.get(key) {
                Some(Value::String(text)) => text.clone(),
                Some(Value::Number(number)) => number.to_string(),
                Some(Value::Bool(flag)) => flag.to_string(),
                _ => String::new(),
            }
        };
        let status = text("status");
        Some(Self {
            id: text("id"),
            kind: text("kind"),
            // Keep a missing/unknown value verbatim: the core's `--status open`
            // matches only the literal `open`, so the panel must not silently
            // promote a hand-edited line into that state.
            status,
            title: text("title"),
            detail: text("detail"),
            project: text("project"),
            source: text("source"),
            ticket: text("ticket"),
            created_at: text("createdAt"),
            updated_at: text("updatedAt"),
            read_at: text("readAt"),
            resolved_at: text("resolvedAt"),
            auto_at: text("autoAt"),
            resolved_by: text("resolvedBy"),
            auto_reason: text("autoReason"),
            revision: text("revision"),
        })
    }
}

/// Count every status in one section. The counts ignore the active status
/// filter, exactly like the inbox's segment counts.
pub fn counts(entries: &[Entry], section: Section) -> Counts {
    let Some(kind) = section.kind() else {
        return Counts::default();
    };
    let mut counts = Counts::default();
    for entry in entries.iter().filter(|entry| entry.kind == kind) {
        counts.all += 1;
        match entry.status.as_str() {
            "open" => counts.open += 1,
            "read" => counts.read += 1,
            "resolved" => counts.resolved += 1,
            "auto" => counts.auto += 1,
            _ => counts.other += 1,
        }
    }
    counts
}

/// The entries of one section under one status chip, preserving the core's
/// newest-first order.
pub fn view<'a>(entries: &'a [Entry], section: Section, filter: BoxFilter) -> Vec<&'a Entry> {
    let Some(kind) = section.kind() else {
        return Vec::new();
    };
    entries
        .iter()
        .filter(|entry| entry.kind == kind && filter.matches(&entry.status))
        .collect()
}

/// Move an anomaly/todo entry to one of its manual states. `auto` is rejected
/// here as well as in the core: no panel action may claim the system state.
pub fn set_status(
    data_root: &Path,
    section: Section,
    id: &str,
    status: &str,
    expected: &str,
) -> Result<(), BoxError> {
    if id.trim().is_empty() {
        return Err(BoxError::invalid("the entry id is missing"));
    }
    if status == "auto" {
        return Err(BoxError::invalid(
            "auto is a system state and cannot be set from the panel",
        ));
    }
    if !section.manual_statuses().contains(&status) {
        return Err(BoxError::invalid(format!(
            "{} entries cannot be marked {}",
            section.as_str(),
            status
        )));
    }
    if expected.trim().is_empty() {
        return Err(BoxError::invalid(
            "the entry revision is required: refresh the page and retry; nothing was written",
        ));
    }
    let root = data_root
        .to_str()
        .ok_or_else(|| BoxError::invalid("the data root is not valid UTF-8"))?;
    mailbox::run(
        root,
        &BoxOp::Set {
            id: id.to_string(),
            status: status.to_string(),
            expected: Some(expected.to_string()),
            by: Some("webui".to_string()),
            note: None,
            now: None,
        },
    )
    .map(|_| ())
}

/// Only a same-origin absolute path may be used as the post-change redirect.
/// This rejects `//evil.example`, `/\evil.example`, control characters and
/// anything that is not a local path.
pub fn safe_return(value: &str) -> Option<&str> {
    let value = value.trim();
    if !value.starts_with('/') || value.starts_with("//") || value.starts_with("/\\") {
        return None;
    }
    if value
        .chars()
        .any(|character| character.is_control() || character == '\\')
    {
        return None;
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: &str, status: &str, title: &str) -> Entry {
        Entry {
            id: format!("box-{kind}-{status}"),
            kind: kind.to_string(),
            status: status.to_string(),
            title: title.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn sections_parse_and_fall_back_to_the_inbox() {
        assert_eq!(Section::parse(Some("anomaly")), Section::Anomaly);
        assert_eq!(Section::parse(Some("todo")), Section::Todo);
        assert_eq!(Section::parse(Some("inbox")), Section::Inbox);
        assert_eq!(Section::parse(Some("user-inbox")), Section::Inbox);
        assert_eq!(Section::parse(Some("nope")), Section::Inbox);
        assert_eq!(Section::parse(None), Section::Inbox);
    }

    #[test]
    fn todo_rejects_read_and_auto_filters() {
        assert_eq!(
            BoxFilter::parse(Section::Todo, Some("read")),
            BoxFilter::Open
        );
        assert_eq!(
            BoxFilter::parse(Section::Todo, Some("auto")),
            BoxFilter::Open
        );
        assert_eq!(
            BoxFilter::parse(Section::Anomaly, Some("read")),
            BoxFilter::Read
        );
        assert_eq!(
            BoxFilter::parse(Section::Anomaly, Some("auto")),
            BoxFilter::Auto
        );
        assert_eq!(
            BoxFilter::parse(Section::Anomaly, Some("banana")),
            BoxFilter::Open
        );
    }

    #[test]
    fn counts_are_per_section_and_ignore_unknown_statuses() {
        let entries = vec![
            entry("anomaly", "open", "a"),
            entry("anomaly", "read", "b"),
            entry("anomaly", "resolved", "c"),
            entry("anomaly", "auto", "d"),
            entry("anomaly", "pending", "e"),
            entry("todo", "open", "f"),
            entry("todo", "resolved", "g"),
        ];
        let anomaly = counts(&entries, Section::Anomaly);
        assert_eq!(
            anomaly,
            Counts {
                all: 5,
                open: 1,
                read: 1,
                resolved: 1,
                auto: 1,
                other: 1,
            }
        );
        assert_eq!(anomaly.for_filter(BoxFilter::All), 5);
        assert_eq!(anomaly.for_filter(BoxFilter::Read), 1);
        let todo = counts(&entries, Section::Todo);
        assert_eq!(todo.all, 2);
        assert_eq!(todo.for_filter(BoxFilter::Resolved), 1);
    }

    #[test]
    fn the_view_keeps_order_and_filters_by_section_and_status() {
        let entries = vec![
            entry("anomaly", "resolved", "old"),
            entry("todo", "open", "todo"),
            entry("anomaly", "open", "new"),
        ];
        let open = view(&entries, Section::Anomaly, BoxFilter::Open);
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].title, "new");
        let all = view(&entries, Section::Anomaly, BoxFilter::All);
        assert_eq!(
            all.iter()
                .map(|entry| entry.title.as_str())
                .collect::<Vec<_>>(),
            ["old", "new"]
        );
        assert!(view(&entries, Section::Inbox, BoxFilter::All).is_empty());
    }

    #[test]
    fn missing_and_odd_fields_still_render() {
        let parsed = Entry::from_value(&serde_json::json!({
            "id": 7,
            "kind": "anomaly",
            "title": null,
            "detail": {"not": "a string"},
            "createdAt": 1234,
            "status": "read"
        }))
        .unwrap();
        assert_eq!(parsed.id, "7");
        assert_eq!(parsed.title, "");
        assert_eq!(parsed.detail, "");
        assert_eq!(parsed.created_at, "1234");
        assert_eq!(parsed.status, "read");
        assert_eq!(parsed.display_time(), "1234");

        let missing = Entry::from_value(&serde_json::json!({"title": "no status"})).unwrap();
        assert_eq!(missing.status, "");
        assert!(!BoxFilter::Open.matches(&missing.status));
        assert!(!missing.actionable());
        let mut missing = missing;
        missing.kind = "anomaly".to_string();
        let counts = counts(std::slice::from_ref(&missing), Section::Anomaly);
        assert_eq!(counts.all, 1);
        assert_eq!(counts.other, 1);
        assert_eq!(counts.open, 0);

        assert!(Entry::from_value(&serde_json::json!(null)).is_none());
    }

    #[test]
    fn display_time_prefers_created_and_falls_back_to_updated() {
        let mut entry = entry("anomaly", "open", "t");
        entry.created_at = "2026-11-30T10:00:00Z".into();
        entry.updated_at = "2026-11-29T10:00:00Z".into();
        assert_eq!(entry.display_time(), "2026-11-30T10:00:00Z");
        entry.created_at.clear();
        assert_eq!(entry.display_time(), "2026-11-29T10:00:00Z");
    }

    #[test]
    fn a_missing_store_is_empty_and_is_not_created() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()).unwrap(), Snapshot::default());
        assert!(!dir.path().join("wca-box").exists());
    }

    #[test]
    fn load_reports_stale_when_an_expired_anomaly_cannot_be_swept() {
        let dir = tempfile::tempdir().unwrap();
        let box_dir = dir.path().join("wca-box");
        std::fs::create_dir_all(&box_dir).unwrap();
        std::fs::write(
            box_dir.join("box.jsonl"),
            "{\"id\":\"box-1\",\"kind\":\"anomaly\",\"status\":\"open\",\"title\":\"old\",\"createdAt\":\"2020-01-01T00:00:00Z\"}\n",
        )
        .unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::write(
            mailbox::lock_path(root),
            format!("{}\n", std::process::id()),
        )
        .unwrap();

        let snapshot = load(dir.path()).unwrap();
        assert!(snapshot.stale);
        assert_eq!(snapshot.entries.len(), 1);
        assert!(!snapshot.snapshot_at.is_empty());
    }

    #[test]
    fn a_stale_list_keeps_its_snapshot_time() {
        let stale = parse_snapshot(&serde_json::json!({
            "entries": [{"id": "box-1", "kind": "anomaly", "status": "open"}],
            "stale": true,
            "snapshotAt": "2026-11-30T10:00:00Z"
        }))
        .unwrap();
        assert!(stale.stale);
        assert_eq!(stale.snapshot_at, "2026-11-30T10:00:00Z");
        assert_eq!(stale.entries.len(), 1);

        let fresh = parse_snapshot(&serde_json::json!({"entries": []})).unwrap();
        assert!(!fresh.stale);
        assert!(fresh.snapshot_at.is_empty());
    }

    #[test]
    fn safe_returns_are_local_absolute_paths_only() {
        assert_eq!(safe_return("/?section=anomaly"), Some("/?section=anomaly"));
        assert_eq!(safe_return("/"), Some("/"));
        assert_eq!(safe_return(" //evil.example"), None);
        assert_eq!(safe_return("/\\evil.example"), None);
        assert_eq!(safe_return("https://evil.example"), None);
        assert_eq!(safe_return("javascript:alert(1)"), None);
        assert_eq!(safe_return("/x\nSet-Cookie: a=b"), None);
    }
}
