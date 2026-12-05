//! Read-only inbox data shared with the existing SPV inbox.
//!
//! The JSON file format and the sort order mirror `src/spv/inbox/items.js`; the
//! panel only ever reads these files. Writes, reviews and refreshes stay in the
//! existing Node/SPV path until the later migration steps.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Deserializer};
use serde_json::Value;

/// Same id constraint as `ID_PATTERN` in `src/spv/inbox/items.js`: the id is
/// also the file name, so an invalid id is skipped rather than joined into a
/// path.
pub const ID_PATTERN_MAX: usize = 200;
/// A single record is small in practice. This cap keeps a stray huge file from
/// turning a page render into an unbounded allocation.
const MAX_ITEM_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    #[serde(default, deserialize_with = "tolerant_string")]
    pub kind: String,
    /// `items.js` writes the review text as `text`; older records used `body`.
    #[serde(default, alias = "body", deserialize_with = "tolerant_string")]
    pub text: String,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub at: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    #[serde(default, deserialize_with = "tolerant_string")]
    pub id: String,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub kind: Option<String>,
    #[serde(default, deserialize_with = "tolerant_string")]
    pub title: String,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub state: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_i64")]
    pub additions: Option<i64>,
    #[serde(default, deserialize_with = "tolerant_opt_i64")]
    pub deletions: Option<i64>,
    #[serde(default, deserialize_with = "tolerant_opt_i64")]
    pub changed_files: Option<i64>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub url: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub body: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub repo: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_i64")]
    pub pr: Option<i64>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub thread: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub at: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub created_at: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub updated_at: Option<String>,
    #[serde(default, deserialize_with = "tolerant_opt_string")]
    pub merged_at: Option<String>,
    #[serde(default, deserialize_with = "tolerant_reviews")]
    pub review: Vec<Review>,
}

/// The webui reads these fields with `??`/coercion and one odd field never
/// drops the whole item. Keep that tolerance here: `null` is absent, scalar
/// values become strings, and objects/arrays are ignored.
fn scalar_string(value: Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(value) => Some(value),
        Value::Number(value) => Some(value.to_string()),
        Value::Bool(value) => Some(value.to_string()),
        Value::Array(_) | Value::Object(_) => None,
    }
}

fn tolerant_opt_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<Value>::deserialize(deserializer)?.and_then(scalar_string))
}

fn tolerant_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(tolerant_opt_string(deserializer)?.unwrap_or_default())
}

fn tolerant_opt_i64<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(match Option::<Value>::deserialize(deserializer)? {
        Some(Value::Number(value)) => value.as_i64(),
        Some(Value::String(value)) => value.trim().parse().ok(),
        _ => None,
    })
}

fn tolerant_reviews<'de, D>(deserializer: D) -> Result<Vec<Review>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    let entries = match value {
        Some(Value::Array(entries)) => entries,
        _ => return Ok(Vec::new()),
    };
    Ok(entries
        .into_iter()
        .filter_map(|entry| serde_json::from_value(entry).ok())
        .collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Pending,
    Approved,
    Issue,
}

impl Status {
    pub fn as_data_tone(self) -> &'static str {
        match self {
            Status::Pending => "pending",
            Status::Approved => "success",
            Status::Issue => "danger",
        }
    }

    pub fn as_data_status(self) -> &'static str {
        match self {
            Status::Pending => "pending",
            Status::Approved => "approved",
            Status::Issue => "issue",
        }
    }

    pub fn label(self, lang: crate::copy::Lang) -> &'static str {
        lang.text(match self {
            Status::Pending => "status.pending",
            Status::Approved => "status.approved",
            Status::Issue => "status.issue",
        })
    }
}

impl Item {
    /// Legacy records have no `kind`; `items.js` treats them as PR items. A `failure` notice is a
    /// letter, not a PR: it has no repo/number and there is nothing to approve or merge.
    pub fn kind(&self) -> &str {
        match self.kind.as_deref() {
            Some("spv_message") => "spv_message",
            Some("failure") => "failure",
            _ => "pr",
        }
    }

    pub fn is_message(&self) -> bool {
        matches!(self.kind(), "spv_message" | "failure")
    }

    pub fn status(&self) -> Status {
        match self.review.last() {
            None => Status::Pending,
            Some(review) if review.kind.trim().eq_ignore_ascii_case("approve") => Status::Approved,
            Some(_) => Status::Issue,
        }
    }

    /// The state tag is display-only here; `stateOf`/`stateTone` in the webui
    /// normalize the same values.
    pub fn state_label(&self) -> Option<String> {
        self.state
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_uppercase())
    }

    pub fn state_tone(&self) -> &'static str {
        match self
            .state
            .as_deref()
            .map(str::trim)
            .map(str::to_uppercase)
            .as_deref()
        {
            Some("OPEN") => "info",
            Some("MERGED") => "success",
            Some("CLOSED") => "danger",
            _ => "neutral",
        }
    }

    /// The list order: `readItems` sorts by `at ?? ""`, even for old PR items
    /// without `createdAt`. Keep that separate from the displayed timestamp.
    pub fn sort_time(&self) -> &str {
        self.at.as_deref().unwrap_or("")
    }

    /// The card timestamp: `at ?? createdAt ?? updatedAt`, the same fallback
    /// `letterTimeOf` uses. `at: ""` is present data in the JS reader, so it
    /// stays empty here rather than falling through.
    pub fn display_time(&self) -> &str {
        self.at
            .as_deref()
            .or(self.created_at.as_deref())
            .or(self.updated_at.as_deref())
            .unwrap_or("")
    }
}

/// Resolve the data root with the same semantics as `src/shared/home.js`:
/// explicit `--data-root`, then `$WHEELCHAIR_AGENT_HOME` (absolute only), then
/// `$HOME/.wheelchair-agent`.
pub fn resolve_data_root(explicit: Option<PathBuf>) -> io::Result<PathBuf> {
    if let Some(value) = explicit {
        if value.as_os_str().is_empty() || !value.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "--data-root must be an absolute path",
            ));
        }
        return Ok(value);
    }
    if let Some(value) = env_nonempty("WHEELCHAIR_AGENT_HOME") {
        let path = PathBuf::from(value);
        if !path.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "WHEELCHAIR_AGENT_HOME must be an absolute path",
            ));
        }
        return Ok(path);
    }
    let home = env_nonempty("HOME").ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "HOME is not set; pass --data-root or WHEELCHAIR_AGENT_HOME",
        )
    })?;
    Ok(PathBuf::from(home).join(".wheelchair-agent"))
}

/// `SPV_INBOX_DIR` wins over `<data root>/inbox`, matching `resolveInboxRoot`.
/// When the new inbox is absent/empty, the un-migrated legacy state inbox wins,
/// matching `resolveData()`/`effectivePath()` in `src/shared/home.js`.
pub fn resolve_inbox_root(explicit_data_root: Option<PathBuf>) -> io::Result<PathBuf> {
    if let Some(value) = env_nonempty("SPV_INBOX_DIR") {
        return Ok(PathBuf::from(value));
    }
    let current = resolve_data_root(explicit_data_root)?.join("inbox");
    Ok(choose_inbox_root(current, legacy_inbox_root()))
}

fn legacy_inbox_root() -> Option<PathBuf> {
    if let Some(value) = env_nonempty("DSH_SUPERAGENT_STATE_DIR") {
        return Some(PathBuf::from(value).join("inbox"));
    }
    let dsh_home = env_nonempty("DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| env_nonempty("HOME").map(|home| PathBuf::from(home).join(".dsh")))?;
    Some(dsh_home.join("state").join("superagent").join("inbox"))
}

fn choose_inbox_root(current: PathBuf, legacy: Option<PathBuf>) -> PathBuf {
    if dir_has_entries(&current) {
        return current;
    }
    match legacy {
        Some(legacy) if dir_has_entries(&legacy) => legacy,
        _ => current,
    }
}

/// A directory exists and holds at least one entry. An unreadable path reads as
/// empty, the same degradation `dirHasEntries()` uses.
fn dir_has_entries(path: &Path) -> bool {
    fs::read_dir(path)
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false)
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Read every valid item in the inbox directory. Invalid ids, malformed JSON
/// and unserializable files are skipped exactly like the JS reader.
pub fn read_items(root: &Path) -> io::Result<Vec<Item>> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };

    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = match path.file_name().and_then(|value| value.to_str()) {
            Some(name) => name,
            None => continue,
        };
        if name.starts_with('.') || !name.ends_with(".json") {
            continue;
        }
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if !valid_id(id) {
            continue;
        }
        if let Ok(metadata) = entry.metadata() {
            if metadata.len() > MAX_ITEM_BYTES {
                continue;
            }
        }
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let mut item: Item = match serde_json::from_str(&text) {
            Ok(item) => item,
            Err(_) => continue,
        };
        if item.id.trim().is_empty() {
            item.id = id.to_string();
        }
        if !valid_id(&item.id) {
            continue;
        }
        items.push(item);
    }

    // ISO-8601 timestamps sort lexicographically; the id tie-break keeps the
    // order stable for items created in the same second.
    items.sort_by(|left, right| {
        right
            .sort_time()
            .cmp(left.sort_time())
            .then_with(|| left.id.cmp(&right.id))
    });
    Ok(items)
}

/// Read one item by id without ever joining an unvalidated id into a path.
pub fn read_item(root: &Path, id: &str) -> io::Result<Option<Item>> {
    if !valid_id(id) {
        return Ok(None);
    }
    let path = root.join(format!("{id}.json"));
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if metadata.len() > MAX_ITEM_BYTES {
        return Ok(None);
    }
    let text = fs::read_to_string(&path)?;
    let mut item: Item = serde_json::from_str(&text).map_err(|error| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{}: {error}", path.display()),
        )
    })?;
    if item.id.trim().is_empty() {
        item.id = id.to_string();
    }
    if !valid_id(&item.id) {
        return Ok(None);
    }
    Ok(Some(item))
}

pub(crate) fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > ID_PATTERN_MAX {
        return false;
    }
    let first = bytes[0];
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_match_the_js_constraint() {
        assert!(valid_id("nihaoWX-wheelchair-agent-7"));
        assert!(valid_id("A"));
        assert!(valid_id("a.b_c-d"));
        assert!(!valid_id(""));
        assert!(!valid_id("../etc/passwd"));
        assert!(!valid_id(".hidden"));
        assert!(!valid_id("-leading"));
        assert!(!valid_id(&"a".repeat(201)));
    }

    #[test]
    fn status_uses_the_latest_review() {
        let mut item = Item::default();
        assert_eq!(item.status(), Status::Pending);
        item.review.push(Review {
            kind: "question".into(),
            ..Review::default()
        });
        assert_eq!(item.status(), Status::Issue);
        item.review.push(Review {
            kind: "APPROVE".into(),
            ..Review::default()
        });
        assert_eq!(item.status(), Status::Approved);
    }

    #[test]
    fn time_fields_follow_items_js() {
        let mut item = Item {
            at: Some("2026-11-30T10:00:00Z".into()),
            created_at: Some("2026-11-29T10:00:00Z".into()),
            updated_at: Some("2026-11-28T10:00:00Z".into()),
            ..Item::default()
        };
        assert_eq!(item.sort_time(), "2026-11-30T10:00:00Z");
        assert_eq!(item.display_time(), "2026-11-30T10:00:00Z");

        // A JSON `at: ""` is present, so `??` does not fall through in the JS
        // reader; neither does the panel.
        item.at = Some("".into());
        assert_eq!(item.sort_time(), "");
        assert_eq!(item.display_time(), "");

        item.at = None;
        assert_eq!(item.display_time(), "2026-11-29T10:00:00Z");

        item.created_at = Some("".into());
        assert_eq!(item.display_time(), "");
    }

    #[test]
    fn empty_new_inbox_falls_back_to_the_legacy_state_inbox() {
        let root = tempfile::tempdir().unwrap();
        let current = root.path().join("new/inbox");
        let legacy = root.path().join("legacy/inbox");
        fs::create_dir_all(&current).unwrap();
        assert_eq!(
            choose_inbox_root(current.clone(), Some(legacy.clone())),
            current
        );

        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("a.json"), "{}").unwrap();
        assert_eq!(
            choose_inbox_root(current.clone(), Some(legacy.clone())),
            legacy
        );

        fs::write(current.join("b.json"), "{}").unwrap();
        assert_eq!(choose_inbox_root(current.clone(), Some(legacy)), current);
    }

    #[test]
    fn status_tones_and_attributes_are_distinct() {
        assert_eq!(Status::Approved.as_data_status(), "approved");
        assert_eq!(Status::Approved.as_data_tone(), "success");
        assert_eq!(Status::Issue.as_data_status(), "issue");
        assert_eq!(Status::Issue.as_data_tone(), "danger");
    }

    #[test]
    fn null_and_scalar_fields_do_not_drop_an_item() {
        let item: Item = serde_json::from_str(
            r#"{"title":null,"review":null,"pr":"8","additions":"5","deletions":true,"at":5,"url":{"x":1}}"#,
        )
        .unwrap();
        assert_eq!(item.title, "");
        assert!(item.review.is_empty());
        assert_eq!(item.pr, Some(8));
        assert_eq!(item.additions, Some(5));
        assert_eq!(item.deletions, None);
        assert_eq!(item.at.as_deref(), Some("5"));
        assert_eq!(item.url, None);
    }

    #[test]
    fn legacy_items_are_pr_items() {
        let item = Item::default();
        assert_eq!(item.kind(), "pr");
        assert!(!item.is_message());
    }

    #[test]
    fn failure_notices_are_letters() {
        let item: Item = serde_json::from_str(r#"{"kind":"failure","title":"worker 失败"}"#).unwrap();
        assert_eq!(item.kind(), "failure");
        assert!(item.is_message(), "a failure notice has no PR to approve or merge");
    }
}
