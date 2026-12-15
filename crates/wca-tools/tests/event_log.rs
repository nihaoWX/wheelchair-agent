//! Cursor semantics for superagent's runtime event jsonl: complete lines only, rotation/truncation
//! resets, unknown fields/kinds ignored, and idempotent re-reads.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use wca_tools::advance::{advance, AdvanceInput};
use wca_tools::event_log::{consume, CURSOR_KEY};
use wca_tools::store;

fn temp_log() -> (tempfile::TempDir, PathBuf) {
    let directory = tempfile::tempdir().expect("temp dir");
    let path = directory.path().join("events.jsonl");
    (directory, path)
}

fn line(kind: &str, ticket: &str, state: &str) -> String {
    json!({
        "v": 1,
        "at": "2026-12-15T00:00:00.000Z",
        "kind": kind,
        "ticketId": ticket,
        "state": state,
    })
    .to_string()
        + "\n"
}

fn cursor(connection: &rusqlite::Connection) -> Option<Value> {
    let text: Option<String> = connection
        .query_row("SELECT value FROM kv WHERE key = ?1", [CURSOR_KEY], |row| row.get(0))
        .optional()
        .expect("read cursor");
    text.map(|value| serde_json::from_str(&value).expect("cursor json"))
}

use rusqlite::OptionalExtension;

fn write(path: &Path, contents: &str) {
    fs::write(path, contents).expect("write log");
}

fn append(path: &Path, contents: &str) {
    let mut file = OpenOptions::new().append(true).open(path).expect("open for append");
    file.write_all(contents.as_bytes()).expect("append");
}

#[test]
fn a_missing_file_consumes_nothing_and_does_not_create_a_cursor() {
    let (directory, path) = temp_log();
    let mut connection = store::open_in_memory().expect("ledger");
    let events = consume(&mut connection, &path).expect("missing is not an error");
    assert!(events.is_empty());
    assert_eq!(cursor(&connection), None);
    assert!(!path.exists());
    assert!(directory.path().exists());
}

#[test]
fn a_trailing_partial_line_is_discarded_until_its_newline_arrives() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "t1", "open");
    let second = line("assignment.started", "t1", "running");
    let (head, tail) = second.split_at(second.len() / 2);
    write(&path, &format!("{first}{head}"));

    let mut connection = store::open_in_memory().expect("ledger");
    let events = consume(&mut connection, &path).expect("first read");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "ticket.created");
    // The cursor stops before the partial line, not at its end.
    let saved = cursor(&connection).expect("cursor");
    assert_eq!(saved["offset"], first.len() as u64);
    assert_eq!(saved["inode"], fs::metadata(&path).unwrap().ino());

    // Re-reading the same bytes is idempotent.
    assert!(consume(&mut connection, &path).expect("idempotent").is_empty());
    assert_eq!(cursor(&connection).expect("cursor")["offset"], first.len() as u64);

    append(&path, tail);
    let events = consume(&mut connection, &path).expect("completed line");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "assignment.started");
    assert_eq!(events[0].state, "running");
    assert_eq!(cursor(&connection).expect("cursor")["offset"], (first.len() + second.len()) as u64);
    assert!(consume(&mut connection, &path).expect("idempotent").is_empty());
}

#[test]
fn rotation_resets_by_inode_even_when_the_new_file_is_longer_than_the_old_offset() {
    let (_directory, path) = temp_log();
    let old = line("ticket.created", "old", "open");
    write(&path, &old);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("old").len(), 1);
    let old_offset = cursor(&connection).expect("cursor")["offset"].as_u64().unwrap();
    let old_inode = fs::metadata(&path).unwrap().ino();

    // Rotate: the path gets a new inode with more bytes than the old offset.
    let rotated = PathBuf::from(format!("{}.1", path.display()));
    fs::rename(&path, &rotated).expect("rotate old aside");
    let fresh = format!(
        "{}{}",
        line("ticket.resumed", "new", "open"),
        line("ticket.ended", "new", "completed")
    );
    assert!(fresh.len() as u64 > old_offset);
    write(&path, &fresh);
    let new_inode = fs::metadata(&path).unwrap().ino();
    assert_ne!(old_inode, new_inode);

    let events = consume(&mut connection, &path).expect("new file");
    assert_eq!(events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.resumed", "ticket.ended"]);
    assert_eq!(cursor(&connection).expect("cursor")["inode"], new_inode);
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
}

#[test]
fn truncation_resets_by_length_when_the_inode_stays_the_same() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "t1", "open");
    let second = line("assignment.created", "t1", "pending");
    write(&path, &format!("{first}{second}"));
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("full").len(), 2);
    let inode = fs::metadata(&path).unwrap().ino();
    let old_offset = cursor(&connection).expect("cursor")["offset"].as_u64().unwrap();

    // Truncate in place to a shorter log; the inode is unchanged.
    let fresh = line("ticket.reported", "t1", "ready");
    assert!((fresh.len() as u64) < old_offset);
    let mut file = OpenOptions::new().write(true).truncate(true).open(&path).expect("open truncate");
    file.write_all(fresh.as_bytes()).expect("write fresh");
    file.flush().expect("flush");
    assert_eq!(fs::metadata(&path).unwrap().ino(), inode);

    let events = consume(&mut connection, &path).expect("after truncation");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "ticket.reported");
    assert_eq!(events[0].state, "ready");
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
}

#[test]
fn unknown_fields_and_unknown_kinds_are_ignored_while_cursor_moves_past_them() {
    let (_directory, path) = temp_log();
    let known = json!({
        "v": 1,
        "at": "2026-12-15T00:00:00.000Z",
        "kind": "ticket.created",
        "ticketId": "t1",
        "state": "open",
        "futureField": {"nested": true},
    })
    .to_string();
    let contents = format!(
        "{known}\n{}\nnot json at all\n{}\n{}",
        line("future.kind", "t1", "whatever"),
        line("assignment.ended", "t1", "ended"),
        line("ticket.ended", "t1", "merged"),
    );
    write(&path, &contents);

    let mut connection = store::open_in_memory().expect("ledger");
    let events = consume(&mut connection, &path).expect("consume");
    assert_eq!(events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.created", "assignment.ended", "ticket.ended"]);
    assert_eq!(cursor(&connection).expect("cursor")["offset"], contents.len() as u64);
}

#[test]
fn advance_reads_the_event_log_and_persists_the_cursor_in_dispatch_db() {
    let (_directory, path) = temp_log();
    write(&path, &line("ticket.resumed", "t1", "open"));
    let mut connection = store::open_in_memory().expect("ledger");
    let result = advance(
        &mut connection,
        &AdvanceInput {
            state_dirs: vec![],
            event_log: Some(path.to_string_lossy().into_owned()),
        },
    )
    .expect("advance");
    assert!(result.advanced.is_empty());
    assert!(result.errors.is_empty());
    assert_eq!(cursor(&connection).expect("cursor")["path"], path.to_string_lossy().as_ref());

    // A second pass is idempotent.
    let result = advance(
        &mut connection,
        &AdvanceInput {
            state_dirs: vec![],
            event_log: Some(path.to_string_lossy().into_owned()),
        },
    )
    .expect("second advance");
    assert!(result.errors.is_empty());
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fs::metadata(&path).unwrap().len());
}
