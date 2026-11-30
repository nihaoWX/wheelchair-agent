//! Durable review-delivery credentials.
//!
//! The panel owns the review write; the dsh host owns the notice, hooks and
//! forwarding. A credential file is the hand-off: its name is the idempotency
//! key, so replaying the same decision cannot enqueue a second notice.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::json;

use crate::inbox::Item;
use crate::store::write_json;

pub fn notices_dir(data_root: &Path) -> PathBuf {
    data_root.join("records").join("review-notices")
}

fn file_name(item: &Item, index: usize, kind: &str) -> String {
    format!("{}-{index}-{kind}.json", item.id)
}

/// Write the credential atomically. The name is deterministic, so a retry
/// overwrites the same file instead of adding a duplicate.
pub fn write(
    data_root: &Path,
    item: &Item,
    index: usize,
    kind: &str,
    text: &str,
    at: &str,
) -> Result<PathBuf, String> {
    let dir = notices_dir(data_root);
    fs::create_dir_all(&dir).map_err(|error| format!("无法创建审阅通知目录：{error}"))?;
    let path = dir.join(file_name(item, index, kind));
    let payload = json!({
        "id": item.id,
        "index": index,
        "kind": kind,
        "text": text,
        "at": at,
        "repo": item.repo,
        "pr": item.pr,
    });
    write_json(&path, &payload).map_err(|error| format!("无法写入审阅通知凭据：{error}"))?;
    Ok(path)
}

/// True while the credential still exists (the dsh side has not consumed it).
pub fn pending(data_root: &Path, item: &Item, index: usize, kind: &str) -> bool {
    notices_dir(data_root)
        .join(file_name(item, index, kind))
        .exists()
}
