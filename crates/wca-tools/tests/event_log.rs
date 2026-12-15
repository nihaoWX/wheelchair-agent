//! Cursor semantics for superagent's runtime event jsonl: complete lines only, rotation/truncation
//! resets, unknown fields/kinds ignored, and idempotent re-reads.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};
use wca_tools::advance::{advance, AdvanceInput};
use wca_tools::event_log::{consume, CURSOR_KEY, RECENT_CAPACITY};
use wca_tools::model::{RegisterInput, TransitionInput};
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

use rusqlite::{params, OptionalExtension};

fn write(path: &Path, contents: &str) {
    fs::write(path, contents).expect("write log");
}

fn append(path: &Path, contents: &str) {
    let mut file = OpenOptions::new().append(true).open(path).expect("open for append");
    file.write_all(contents.as_bytes()).expect("append");
}

fn truncate_and_write(path: &Path, contents: &str) {
    let mut file = OpenOptions::new().write(true).truncate(true).open(path).expect("open truncate");
    file.write_all(contents.as_bytes()).expect("write fresh");
    file.flush().expect("flush");
}

fn binary() -> &'static str {
    env!("CARGO_BIN_EXE_wca-tools")
}

/// Invoke the real `wca-tools advance` binary and return its one-line JSON response.
fn run_advance_process(database: &Path, request: &Value) -> Value {
    let database_text = database.to_string_lossy().into_owned();
    let mut child = Command::new(binary())
        .args(["--db", &database_text, "advance"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the binary starts");
    {
        let mut stdin = child.stdin.take().expect("stdin is piped");
        stdin
            .write_all(request.to_string().as_bytes())
            .expect("write the request");
    }
    let output = child.wait_with_output().expect("the binary exits");
    assert_eq!(
        output.status.code(),
        Some(0),
        "advance failed: stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("one JSON line")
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
fn an_incomplete_no_newline_tail_stops_the_cursor_until_its_newline_arrives() {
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
fn a_complete_event_appended_after_a_partial_line_is_recovered() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "t1", "open");
    let partial = line("assignment.started", "t1", "running");
    let (head, _tail) = partial.split_at(partial.len() / 2);
    // The producer wrote half of one event, then (after a restart) appended a whole new event line
    // without ever finishing the first one.
    write(&path, &format!("{first}{head}"));

    let mut connection = store::open_in_memory().expect("ledger");
    let events = consume(&mut connection, &path).expect("first read");
    assert_eq!(events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.created"]);
    assert_eq!(cursor(&connection).expect("cursor")["offset"], first.len() as u64);

    let recovered = line("ticket.ended", "t1", "completed");
    append(&path, &recovered);
    let events = consume(&mut connection, &path).expect("second read");
    assert_eq!(events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.ended"]);
    assert_eq!(events[0].state, "completed");
    // The cursor advances past the whole glued line (garbage prefix + recovered event).
    assert_eq!(
        cursor(&connection).expect("cursor")["offset"],
        (first.len() + head.len() + recovered.len()) as u64
    );
}

#[test]
fn the_last_complete_valid_json_suffix_of_a_garbage_line_is_taken() {
    let (_directory, path) = temp_log();
    let event_one = json!({
        "v": 1,
        "at": "2026-12-15T00:00:01.000Z",
        "kind": "ticket.created",
        "ticketId": "one",
        "state": "open",
    })
    .to_string();
    let event_two = json!({
        "v": 1,
        "at": "2026-12-15T00:00:02.000Z",
        "kind": "ticket.ended",
        "ticketId": "two",
        "state": "completed",
    })
    .to_string();
    // A later `{` that is not a valid event must not hide the earlier valid event object (here the
    // earlier object has a nested object at the end).
    let nested = json!({
        "v": 1,
        "at": "2026-12-15T00:00:03.000Z",
        "kind": "assignment.started",
        "ticketId": "nested",
        "state": "running",
        "extra": {"notAnEvent": true},
    })
    .to_string();
    // Two complete event objects glued together: the last valid suffix wins.
    let two_candidates = format!("partial{event_one}{event_two}");
    let nested_candidate = format!("partial{nested}");
    let unparseable = "partial{\"not\":\"an event\"}";
    let contents = format!("{two_candidates}\n{nested_candidate}\n{unparseable}\n");

    write(&path, &contents);
    let mut connection = store::open_in_memory().expect("ledger");
    let events = consume(&mut connection, &path).expect("consume");
    assert_eq!(
        events
            .iter()
            .map(|event| (event.kind.as_str(), event.ticket_id.as_str()))
            .collect::<Vec<_>>(),
        vec![("ticket.ended", "two"), ("assignment.started", "nested")]
    );
    assert_eq!(cursor(&connection).expect("cursor")["offset"], contents.len() as u64);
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
fn truncation_skips_already_consumed_lines_and_delivers_new_ones() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "t1", "open");
    let second = line("assignment.created", "t1", "pending");
    let third = line("ticket.ended", "t1", "completed");
    let old = format!("{first}{second}{third}");
    write(&path, &old);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("old").len(), 3);

    // Same inode, shorter file: the first consumed line is repeated and one new line follows it.
    let fresh_line = line("ticket.resumed", "t2", "open");
    let fresh = format!("{first}{fresh_line}");
    assert!(fresh.len() < old.len());
    let inode = fs::metadata(&path).unwrap().ino();
    truncate_and_write(&path, &fresh);
    assert_eq!(fs::metadata(&path).unwrap().ino(), inode);

    let events = consume(&mut connection, &path).expect("after truncation");
    assert_eq!(
        events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.resumed"]
    );
    assert_eq!(events[0].ticket_id, "t2");
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
    // A re-read is idempotent.
    assert!(consume(&mut connection, &path).expect("idempotent").is_empty());
}

#[test]
fn a_reset_read_delivers_same_batch_duplicates_that_were_not_consumed_before() {
    let (_directory, path) = temp_log();
    let old = line("ticket.created", "old", "open");
    write(&path, &old);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("old").len(), 1);

    // Rotation resets at offset 0. Neither B line was ever consumed, so both must be delivered
    // even though their bytes are identical and the first B is pushed into the ring during this read.
    let b = line("ticket.resumed", "b", "open");
    let fresh = format!("{b}{b}");
    fs::rename(&path, PathBuf::from(format!("{}.1", path.display()))).expect("rotate old aside");
    write(&path, &fresh);
    let events = consume(&mut connection, &path).expect("reset read");
    assert_eq!(
        events.iter().map(|event| event.ticket_id.as_str()).collect::<Vec<_>>(),
        vec!["b", "b"]
    );
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
}

#[test]
fn a_reset_read_delivers_b_d_d_when_none_of_those_lines_was_consumed_before() {
    let (_directory, path) = temp_log();
    let old = line("ticket.created", "old", "open");
    write(&path, &old);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("old").len(), 1);

    // Truncation with the same inode resets by length; the two identical D lines are new facts.
    let fresh = format!(
        "{}{}{}",
        line("ticket.resumed", "b", "open"),
        line("ticket.reported", "d", "progress"),
        line("ticket.reported", "d", "progress"),
    );
    truncate_and_write(&path, &fresh);
    let events = consume(&mut connection, &path).expect("reset read");
    assert_eq!(
        events.iter().map(|event| (event.kind.as_str(), event.ticket_id.as_str())).collect::<Vec<_>>(),
        vec![
            ("ticket.resumed", "b"),
            ("ticket.reported", "d"),
            ("ticket.reported", "d"),
        ]
    );
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
}

#[test]
fn a_corrupt_cursor_is_an_error_in_advance_instead_of_a_silent_full_replay() {
    let (_directory, path) = temp_log();
    write(&path, &line("ticket.created", "t1", "open"));
    let mut connection = store::open_in_memory().expect("ledger");
    connection
        .execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2)",
            params![CURSOR_KEY, "{broken"],
        )
        .expect("seed corrupt cursor");

    let result = advance(
        &mut connection,
        &AdvanceInput {
            state_dirs: vec![],
            event_log: Some(path.to_string_lossy().into_owned()),
        },
    )
    .expect("advance reports the corrupt cursor in errors");
    assert!(result.event_log.as_ref().expect("report").consumed == 0, "a corrupt cursor must not replay the file");
    assert!(
        result.errors.iter().any(|error| error.message.contains("cannot parse the event-log cursor")),
        "errors: {:?}",
        result.errors
    );
    let raw: String = connection
        .query_row("SELECT value FROM kv WHERE key = ?1", [CURSOR_KEY], |row| row.get(0))
        .expect("raw cursor");
    assert_eq!(raw, "{broken", "a failed read must not rewrite the corrupt cursor");
}

#[test]
fn a_truncate_and_regrow_past_the_old_offset_skips_old_lines_and_delivers_the_new_event() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "old", "open");
    let second = line("assignment.created", "old", "pending");
    let third = line("assignment.started", "old", "running");
    let old = format!("{first}{second}{third}");
    write(&path, &old);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("old").len(), 3);
    let old_offset = cursor(&connection).expect("cursor")["offset"].as_u64().unwrap();

    // Truncate and regrow past the old offset. The prefix changed (the old third line is gone), and
    // the new line starts before the old offset ends, so only a prefix check catches the rewrite.
    let new_event = json!({
        "v": 1,
        "at": "2030-01-01T00:00:00.000Z",
        "kind": "ticket.resumed",
        "ticketId": "a-brand-new-ticket-with-a-deliberately-long-id",
        "state": "open",
    })
    .to_string()
        + "\n";
    let fresh = format!("{first}{second}{new_event}");
    assert!(fresh.len() as u64 > old_offset);
    let inode = fs::metadata(&path).unwrap().ino();
    truncate_and_write(&path, &fresh);
    assert_eq!(fs::metadata(&path).unwrap().ino(), inode);

    let events = consume(&mut connection, &path).expect("after regrowth");
    assert_eq!(
        events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.resumed"],
        "old lines are skipped and the new event is not lost"
    );
    assert_eq!(events[0].ticket_id, "a-brand-new-ticket-with-a-deliberately-long-id");
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
}

#[test]
fn a_rewritten_prefix_is_detected_even_when_the_offset_still_fits() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "t1", "open");
    let second = line("ticket.ended", "t1", "completed");
    let old = format!("{first}{second}");
    write(&path, &old);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("old").len(), 2);

    // Same length, same inode, offset still <= length: only the prefix fingerprint can tell that the
    // already-consumed prefix was rewritten.
    let changed = line("ticket.created", "t2", "open");
    assert_eq!(changed.len(), first.len());
    let fresh = format!("{changed}{second}");
    assert_eq!(fresh.len(), old.len());
    truncate_and_write(&path, &fresh);

    let events = consume(&mut connection, &path).expect("after rewrite");
    assert_eq!(
        events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.created"],
        "the rewritten prefix line is delivered; the unchanged consumed line is skipped"
    );
    assert_eq!(events[0].ticket_id, "t2");
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
}

#[test]
fn a_legacy_cursor_is_upgraded_with_a_prefix_and_seeded_recent_hashes() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "legacy", "open");
    let second = line("assignment.created", "legacy", "pending");
    let third = line("assignment.started", "legacy", "running");
    let fourth = line("ticket.ended", "legacy", "completed");
    let old = format!("{first}{second}{third}{fourth}");
    write(&path, &old);
    let inode = fs::metadata(&path).unwrap().ino();
    let mut connection = store::open_in_memory().expect("ledger");
    let legacy = json!({
        "path": path.to_string_lossy(),
        "inode": inode,
        "offset": old.len() as u64,
    });
    connection
        .execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2)",
            rusqlite::params![CURSOR_KEY, legacy.to_string()],
        )
        .expect("install legacy cursor");

    // Upgrading reads no new bytes, stores the fingerprint at the current offset, and seeds the ring
    // from the lines already consumed.
    let events = consume(&mut connection, &path).expect("upgrade");
    assert!(events.is_empty());
    let upgraded = cursor(&connection).expect("cursor");
    assert!(upgraded["prefix"].is_string(), "prefix fingerprint stored: {upgraded}");
    assert_eq!(upgraded["offset"], old.len() as u64);
    assert_eq!(upgraded["recent"].as_array().expect("recent ring").len(), 4);

    // A reset right after the upgrade still dedupes the pre-upgrade lines and delivers the new one.
    let fresh_line = line("ticket.resumed", "legacy", "open");
    let fresh = format!("{first}{second}{fresh_line}");
    assert!(fresh.len() < old.len());
    truncate_and_write(&path, &fresh);
    let events = consume(&mut connection, &path).expect("after truncation");
    assert_eq!(
        events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.resumed"]
    );
    assert_eq!(cursor(&connection).expect("cursor")["offset"], fresh.len() as u64);
}

#[test]
fn a_reset_read_that_stops_on_a_partial_tail_still_dedupes_when_the_lines_complete_later() {
    let (_directory, path) = temp_log();
    let first = line("ticket.created", "t1", "open");
    let second = line("assignment.created", "t1", "pending");
    let old = format!("{first}{second}");
    write(&path, &old);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(consume(&mut connection, &path).expect("old").len(), 2);

    // Truncate to just the first half of an already-consumed line: the reset read has no complete
    // line, so the stored offset stays zero.
    let (head, tail) = first.split_at(first.len() / 2);
    truncate_and_write(&path, head);
    assert!(consume(&mut connection, &path).expect("reset with no complete line").is_empty());
    assert_eq!(cursor(&connection).expect("cursor")["offset"], 0);

    // The rest of that consumed line and a new event arrive later. The read from zero must keep
    // deduping the old line (`first`) and deliver only the new event.
    let new_event = line("ticket.resumed", "t2", "open");
    append(&path, &format!("{tail}{new_event}"));
    let events = consume(&mut connection, &path).expect("after completion");
    assert_eq!(
        events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(),
        vec!["ticket.resumed"]
    );
    assert_eq!(
        cursor(&connection).expect("cursor")["offset"],
        (first.len() + new_event.len()) as u64
    );
}

#[test]
fn the_recent_hash_ring_is_bounded_and_keeps_the_latest_lines() {
    let (_directory, path) = temp_log();
    let mut contents = String::new();
    for index in 0..(RECENT_CAPACITY + 44) {
        contents.push_str(&line("ticket.created", &format!("t{index}"), "open"));
    }
    write(&path, &contents);
    let mut connection = store::open_in_memory().expect("ledger");
    assert_eq!(
        consume(&mut connection, &path).expect("consume").len(),
        RECENT_CAPACITY + 44
    );
    let saved = cursor(&connection).expect("cursor");
    let recent = saved["recent"].as_array().expect("recent ring");
    assert_eq!(recent.len(), RECENT_CAPACITY);
    assert!(RECENT_CAPACITY >= 256);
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
    let report = result.event_log.as_ref().expect("event_log report");
    assert_eq!(report.consumed, 1);
    let report_cursor = report.cursor.as_ref().expect("cursor in report");
    assert_eq!(report_cursor.path, path.to_string_lossy());
    assert_eq!(report_cursor.offset, fs::metadata(&path).unwrap().len());
    assert_eq!(report_cursor.inode, fs::metadata(&path).unwrap().ino());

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
    assert_eq!(result.event_log.as_ref().expect("report").consumed, 0);
}

#[test]
fn advance_output_reports_consumed_count_and_cursor_when_an_event_log_is_supplied() {
    let (directory, log_path) = temp_log();
    let contents = format!(
        "{}{}",
        line("ticket.resumed", "t1", "open"),
        line("ticket.ended", "t1", "completed")
    );
    write(&log_path, &contents);
    let database = directory.path().join("dispatch.db");

    let response = run_advance_process(
        &database,
        &json!({"state_dirs": [], "event_log": log_path.to_string_lossy()}),
    );
    assert_eq!(response["ok"], true);
    assert!(
        response.as_object().expect("response object").contains_key("event_log"),
        "the output always carries event_log: {response}"
    );
    assert_eq!(response["advanced"], json!([]));
    assert_eq!(response["errors"], json!([]));
    assert_eq!(response["event_log"]["consumed"], 2);
    assert_eq!(
        response["event_log"]["cursor"]["path"],
        log_path.to_string_lossy().as_ref()
    );
    assert_eq!(
        response["event_log"]["cursor"]["inode"],
        fs::metadata(&log_path).unwrap().ino()
    );
    assert_eq!(
        response["event_log"]["cursor"]["offset"],
        contents.len() as u64
    );

    let second = run_advance_process(
        &database,
        &json!({"state_dirs": [], "event_log": log_path.to_string_lossy()}),
    );
    assert_eq!(second["event_log"]["consumed"], 0);
    assert_eq!(
        second["event_log"]["cursor"]["offset"],
        contents.len() as u64
    );

    // Without an event_log path the old request shape works and the field is an explicit null.
    let absent = run_advance_process(&database, &json!({"state_dirs": []}));
    assert_eq!(absent["ok"], true);
    assert!(
        absent.as_object().expect("response object").contains_key("event_log"),
        "event_log is present even when absent from input: {absent}"
    );
    assert_eq!(absent["event_log"], Value::Null);
}

#[test]
fn advancing_jsonl_only_does_not_change_dispatch_truth() {
    let (directory, log_path) = temp_log();
    let database = directory.path().join("dispatch.db");

    // Set up a non-terminal row (`running`) in the ledger.
    let mut connection = store::open(&database).expect("open ledger");
    store::register(
        &mut connection,
        &RegisterInput {
            id: "d-1".to_string(),
            parent_id: None,
            actor: "operator".to_string(),
            target: "worker".to_string(),
            project: "tools/demo".to_string(),
            thread: "main".to_string(),
            ask: "do the thing".to_string(),
            ticket_id: None,
        },
    )
    .expect("register");
    for to in ["accepted", "running"] {
        store::transition(
            &mut connection,
            &TransitionInput {
                id: "d-1".to_string(),
                to: to.to_string(),
                note: None,
            },
        )
        .expect("transition");
    }
    drop(connection);

    // The runtime event log claims the ticket ended/completed. It is only a freshness signal, never
    // dispatch truth, so a jsonl-only advance must consume the line without moving the row.
    let event = line("ticket.ended", "t1", "completed");
    write(&log_path, &event);
    let response = run_advance_process(
        &database,
        &json!({"state_dirs": [], "event_log": log_path.to_string_lossy()}),
    );
    assert_eq!(response["ok"], true);
    assert_eq!(response["advanced"], json!([]));
    assert_eq!(response["event_log"]["consumed"], 1);
    assert_eq!(
        response["event_log"]["cursor"]["offset"],
        event.len() as u64,
        "the terminal event line was consumed"
    );

    let connection = store::open(&database).expect("reopen ledger");
    let (state, events): (String, i64) = connection
        .query_row(
            "SELECT state, (SELECT COUNT(*) FROM event WHERE dispatch_id = 'd-1') \
             FROM dispatch WHERE id = 'd-1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("read dispatch");
    assert_eq!(state, "running", "jsonl must not change the dispatch state");
    assert_eq!(events, 3, "jsonl must not append dispatch events");
}
