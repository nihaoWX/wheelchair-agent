//! One review decision appended to an inbox item.
//!
//! The write is deliberately narrow: it preserves every field it does not
//! understand and adds one `{at, kind, text}` entry to `review`. Notice
//! forwarding, hook execution and PR merging stay in the dsh-side code.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use chrono::{SecondsFormat, Utc};
use serde_json::{Map, Value};

use crate::inbox::{read_item, valid_id, Item};
use crate::store::{read_capped, write_json, MAX_ITEM_BYTES};

const COMMENT_LIMIT: usize = 5000;
const LOCK_WAIT: Duration = Duration::from_secs(5);
const LOCK_STALE: Duration = Duration::from_secs(30);

#[derive(Debug)]
pub enum ReviewError {
    NotFound,
    Locked,
    Invalid(String),
    Inconsistent(String),
    Io(String),
}

impl ReviewError {
    pub fn message(&self) -> String {
        match self {
            ReviewError::NotFound => "这条收件箱记录不存在".to_string(),
            ReviewError::Locked => "这条记录正在被另一个操作修改，请稍后再试".to_string(),
            ReviewError::Invalid(message)
            | ReviewError::Inconsistent(message)
            | ReviewError::Io(message) => message.clone(),
        }
    }
}

struct LockGuard {
    path: PathBuf,
    nonce: String,
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        // Only remove the lock we created: another process may have reaped it
        // and installed its own lock at the same path in the meantime.
        if fs::read_to_string(&self.path)
            .map(|content| content.trim() == self.nonce)
            .unwrap_or(false)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn acquire_lock(inbox_root: &Path, id: &str) -> Result<LockGuard, ReviewError> {
    let path = inbox_root.join(format!(".{id}.lock"));
    let deadline = Instant::now() + LOCK_WAIT;
    let nonce = format!(
        "{} {} {}",
        std::process::id(),
        Utc::now().to_rfc3339(),
        SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or_default()
    );
    loop {
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                let _ = writeln!(file, "{nonce}");
                return Ok(LockGuard { path, nonce });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if is_stale(&path) {
                    reap_stale(&path);
                    continue;
                }
                if Instant::now() >= deadline {
                    return Err(ReviewError::Locked);
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(error) => return Err(ReviewError::Io(format!("无法锁定收件箱记录：{error}"))),
        }
    }
}

fn lock_pid(path: &Path) -> Option<u32> {
    let content = fs::read_to_string(path).ok()?;
    content.split_whitespace().next()?.parse().ok()
}

fn is_stale(path: &Path) -> bool {
    // A dead owner is definitely stale; a live owner is never stolen merely
    // because its write is slow (the old mtime-only check did exactly that).
    if let Some(pid) = lock_pid(path) {
        // A live owner is never stolen, however slow its write is.
        return !Path::new("/proc").join(pid.to_string()).exists();
    }
    let modified = fs::metadata(path).and_then(|meta| meta.modified());
    match modified {
        Ok(modified) => SystemTime::now()
            .duration_since(modified)
            .map(|age| age > LOCK_STALE)
            .unwrap_or(false),
        Err(_) => false,
    }
}

fn reap_stale(path: &Path) {
    // Rename first, then delete: a fresh lock created by another process
    // between the check and the delete is never unlinked.
    let unique = path.with_extension(format!(
        "reap-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or_default()
    ));
    if fs::rename(path, &unique).is_ok() {
        let _ = fs::remove_file(unique);
    }
}

fn parse_kind(kind: &str) -> Result<&'static str, ReviewError> {
    match kind {
        "approve" => Ok("approve"),
        "issue" => Ok("issue"),
        _ => Err(ReviewError::Invalid(
            "审阅结果只能是 approve 或 issue".to_string(),
        )),
    }
}

/// One appended review and where it sits in the item's review array.
#[derive(Debug)]
pub struct WrittenReview {
    pub item: Item,
    pub index: usize,
    pub at: String,
}

/// Append one review entry and return the refreshed item.
pub fn append(
    inbox_root: &Path,
    id: &str,
    kind: &str,
    note: &str,
) -> Result<WrittenReview, ReviewError> {
    if !valid_id(id) {
        return Err(ReviewError::NotFound);
    }
    let kind = parse_kind(kind)?;
    let note = note.trim();
    if kind == "issue" && note.is_empty() {
        return Err(ReviewError::Invalid(
            "标记为“有问题”时请写一句说明".to_string(),
        ));
    }
    if note.chars().count() > COMMENT_LIMIT {
        return Err(ReviewError::Invalid(format!(
            "说明不能超过 {COMMENT_LIMIT} 个字符"
        )));
    }
    let _guard = acquire_lock(inbox_root, id)?;
    let path = inbox_root.join(format!("{id}.json"));
    let text = match read_capped(&path, MAX_ITEM_BYTES) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ReviewError::NotFound)
        }
        Err(error) => return Err(ReviewError::Io(format!("无法读取收件箱记录：{error}"))),
    };
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| ReviewError::Inconsistent(format!("收件箱记录不是合法 JSON：{error}")))?;
    let Value::Object(mut object) = value else {
        return Err(ReviewError::Inconsistent(
            "收件箱记录的顶层不是对象".to_string(),
        ));
    };
    match object.get("id") {
        Some(Value::String(existing)) if existing == id => {}
        Some(Value::String(_)) => {
            return Err(ReviewError::Inconsistent(
                "收件箱记录的文件名和 id 不一致".to_string(),
            ))
        }
        None => {
            object.insert("id".to_string(), Value::String(id.to_string()));
        }
        Some(_) => {
            return Err(ReviewError::Inconsistent(
                "收件箱记录的 id 不是字符串".to_string(),
            ))
        }
    }
    let reviews = object
        .entry("review".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let Value::Array(reviews) = reviews else {
        return Err(ReviewError::Inconsistent(
            "收件箱记录的 review 不是数组".to_string(),
        ));
    };
    // Repeating an identical decision is a retry, not a second review: reuse
    // the last entry (and its credential filename). This covers approve too,
    // so a double-clicked approval fires `inbox.approved` and forwards once.
    let repeated = reviews.last().and_then(|last| {
        let last_kind = last.get("kind").and_then(Value::as_str).map(|value| {
            if value.eq_ignore_ascii_case("approve") {
                "approve"
            } else {
                "issue"
            }
        });
        let same_text = last.get("text").and_then(Value::as_str) == Some(note);
        if last_kind == Some(kind) && same_text {
            Some((
                reviews.len().saturating_sub(1),
                last.get("at")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            ))
        } else {
            None
        }
    });
    let (index, at) = if let Some(existing) = repeated {
        existing
    } else {
        let index = reviews.len();
        let at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut entry = Map::new();
        entry.insert("at".to_string(), Value::String(at.clone()));
        entry.insert("kind".to_string(), Value::String(kind.to_string()));
        entry.insert("text".to_string(), Value::String(note.to_string()));
        reviews.push(Value::Object(entry));
        write_json(&path, &Value::Object(object))
            .map_err(|error| ReviewError::Io(format!("写入收件箱记录失败：{error}")))?;
        (index, at)
    };
    let item = read_item(inbox_root, id)
        .map_err(|error| ReviewError::Io(format!("读取收件箱记录失败：{error}")))?
        .ok_or(ReviewError::NotFound)?;
    Ok(WrittenReview { item, index, at })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn kinds_are_limited_to_the_two_decisions() {
        assert_eq!(parse_kind("approve").unwrap_or(""), "approve");
        assert_eq!(parse_kind("issue").unwrap_or(""), "issue");
        assert!(parse_kind("merge").is_err());
    }

    #[test]
    fn append_preserves_unknown_fields_and_uses_text() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("abc.json");
        fs::write(
            &path,
            serde_json::to_vec(&json!({
                "id": "abc",
                "kind": "pr",
                "title": "demo",
                "review": [{"kind": "approve", "body": "old"}],
                "unknown": {"keep": true}
            }))
            .expect("json"),
        )
        .expect("write");
        let written = append(dir.path(), "abc", "issue", " needs a test ").expect("append");
        let item = written.item;
        assert_eq!(item.review.len(), 2);
        assert_eq!(item.review[1].kind, "issue");
        assert_eq!(item.review[1].text, "needs a test");
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("parse");
        assert_eq!(raw["unknown"]["keep"], true);
        assert_eq!(raw["review"][0]["body"], "old");
    }

    #[test]
    fn repeating_an_identical_issue_reuses_the_same_review() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("abc.json"), br#"{"id":"abc","review":[]}"#).expect("write");
        let first = append(dir.path(), "abc", "issue", "same").expect("first");
        let second = append(dir.path(), "abc", "issue", "same").expect("retry");
        assert_eq!(first.index, 0);
        assert_eq!(second.index, 0);
        assert_eq!(first.at, second.at);
        assert_eq!(second.item.review.len(), 1);
    }

    #[test]
    fn repeating_an_identical_approval_reuses_the_same_review() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("abc.json"), br#"{"id":"abc","review":[]}"#).expect("write");
        let first = append(dir.path(), "abc", "approve", "ok").expect("first");
        let second = append(dir.path(), "abc", "approve", "ok").expect("retry");
        assert_eq!(first.index, 0);
        assert_eq!(second.index, 0);
        assert_eq!(first.at, second.at);
        assert_eq!(second.item.review.len(), 1);
    }

    #[test]
    fn issue_requires_a_note() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("abc.json"), br#"{"id":"abc","review":[]}"#).expect("write");
        assert!(matches!(
            append(dir.path(), "abc", "issue", "   "),
            Err(ReviewError::Invalid(_))
        ));
    }
}
