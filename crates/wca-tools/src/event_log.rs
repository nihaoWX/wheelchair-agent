//! Curated cursor reader for superagent's runtime event jsonl.
//!
//! The jsonl is a freshness signal, not truth: this module only consumes complete lines and
//! remembers how far it read in the dispatch ledger's `kv` table. Rotation or truncation resets the
//! offset to zero; unknown fields, unknown kinds and malformed lines are ignored. The caller
//! still advances dispatch rows from the read-only sqlite/file evidence.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::Error;

/// The `dispatch.db` kv key holding the event-log cursor.
pub const CURSOR_KEY: &str = "event_log.cursor";

/// Event kinds emitted by dsh-superagent. Unknown kinds are ignored.
pub const KNOWN_KINDS: [&str; 7] = [
    "ticket.created",
    "ticket.resumed",
    "ticket.reported",
    "ticket.ended",
    "assignment.created",
    "assignment.started",
    "assignment.ended",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub at: String,
    pub kind: String,
    pub ticket_id: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Cursor {
    path: String,
    inode: u64,
    offset: u64,
}

/// Consume every complete new event line from `path`, persist the cursor in `dispatch.db`'s kv
/// table, and return the known facts read. A missing file is not an error; a trailing partial
/// line stays unconsumed until its newline arrives.
pub fn consume(connection: &mut Connection, path: &Path) -> Result<Vec<Event>, Error> {
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| Error::storage(format!("cannot start the event-log transaction: {error}")))?;
    let stored = read_cursor(&transaction)?;

    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            transaction
                .commit()
                .map_err(|error| Error::storage(format!("cannot commit the event-log transaction: {error}")))?;
            return Ok(Vec::new());
        }
        Err(error) => {
            return Err(Error::storage(format!(
                "cannot open the event log {}: {error}",
                path.display()
            )));
        }
    };
    let metadata = file.metadata().map_err(|error| {
        Error::storage(format!("cannot stat the event log {}: {error}", path.display()))
    })?;
    let inode = metadata.ino();
    let length = metadata.len();
    let path_text = path.to_string_lossy().into_owned();
    let offset = match stored.as_ref() {
        Some(cursor)
            if cursor.path == path_text && cursor.inode == inode && cursor.offset <= length =>
        {
            cursor.offset
        }
        // A different path or inode is rotation, and an offset past the length is truncation.
        _ => 0,
    };

    let mut file = file;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| Error::storage(format!("cannot seek the event log {}: {error}", path.display())))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|error| Error::storage(format!("cannot read the event log {}: {error}", path.display())))?;

    // Only newline-terminated lines are facts. A trailing partial line is left for the next read.
    let complete = bytes
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let new_offset = offset.saturating_add(complete as u64);
    let mut events = Vec::new();
    for raw_line in bytes[..complete].split(|byte| *byte == b'\n') {
        if raw_line.is_empty() {
            continue;
        }
        let Ok(line) = std::str::from_utf8(raw_line) else {
            continue;
        };
        if let Some(event) = parse_event(line.trim_end_matches('\r')) {
            events.push(event);
        }
    }

    let next = Cursor {
        path: path_text,
        inode,
        offset: new_offset,
    };
    if stored.as_ref() != Some(&next) {
        write_cursor(&transaction, &next)?;
    }
    transaction
        .commit()
        .map_err(|error| Error::storage(format!("cannot commit the event-log transaction: {error}")))?;
    Ok(events)
}

fn parse_event(line: &str) -> Option<Event> {
    let value: Value = serde_json::from_str(line).ok()?;
    let kind = value.get("kind")?.as_str()?;
    if !KNOWN_KINDS.contains(&kind) {
        return None;
    }
    let at = value.get("at")?.as_str()?.to_string();
    let ticket_id = value.get("ticketId")?.as_str()?.to_string();
    let state = value.get("state")?.as_str()?.to_string();
    Some(Event {
        at,
        kind: kind.to_string(),
        ticket_id,
        state,
    })
}

fn read_cursor(connection: &Connection) -> Result<Option<Cursor>, Error> {
    let value: Option<String> = connection
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [CURSOR_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| Error::storage(format!("cannot read the event-log cursor: {error}")))?;
    Ok(value.and_then(|text| serde_json::from_str(&text).ok()))
}

fn write_cursor(connection: &Connection, cursor: &Cursor) -> Result<(), Error> {
    let value = serde_json::to_string(cursor)
        .map_err(|error| Error::storage(format!("cannot serialize the event-log cursor: {error}")))?;
    connection
        .execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![CURSOR_KEY, value],
        )
        .map_err(|error| Error::storage(format!("cannot write the event-log cursor: {error}")))?;
    Ok(())
}
