//! Library-level ledger rules: the state machine, atomicity, and the append-only event log.
//!
//! These tests talk to the library directly (in-memory or a temp file). The process-boundary tests
//! live in `tests/cli.rs`.

use std::path::Path;

use rusqlite::Connection;
use wca_tools::model::{Dispatch, RegisterInput, TransitionInput};
use wca_tools::store::{self, transition};
use wca_tools::{time, Error};

fn input(id: &str) -> RegisterInput {
    RegisterInput {
        id: id.to_string(),
        parent_id: None,
        actor: "operator".to_string(),
        target: "worker".to_string(),
        project: "tools/wheelchair-agent".to_string(),
        thread: "spv:wca-tools".to_string(),
        ask: "add the dispatch ledger".to_string(),
        ticket_id: None,
    }
}

fn register(connection: &mut Connection, id: &str) -> Dispatch {
    store::register(connection, &input(id)).expect("the dispatch registers")
}

fn move_to(connection: &mut Connection, id: &str, to: &str) -> Result<Dispatch, Error> {
    transition(
        connection,
        &TransitionInput {
            id: id.to_string(),
            to: to.to_string(),
            note: None,
        },
    )
}

fn move_with_note(
    connection: &mut Connection,
    id: &str,
    to: &str,
    note: &str,
) -> Result<Dispatch, Error> {
    transition(
        connection,
        &TransitionInput {
            id: id.to_string(),
            to: to.to_string(),
            note: Some(note.to_string()),
        },
    )
}

type EventRow = (String, Option<String>, String, Option<String>);

fn events(connection: &Connection, id: &str) -> Vec<EventRow> {
    let mut statement = connection
        .prepare(
            "SELECT at, from_state, to_state, note FROM event \
             WHERE dispatch_id = ?1 ORDER BY id",
        )
        .expect("prepare the event query");
    statement
        .query_map([id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .expect("query the events")
        .collect::<Result<Vec<_>, _>>()
        .expect("read the events")
}

fn count(connection: &Connection, table: &str) -> i64 {
    connection
        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .expect("count the rows")
}

fn get(connection: &Connection, id: &str) -> Option<Dispatch> {
    store::get(
        connection,
        &wca_tools::model::GetInput { id: id.to_string() },
    )
    .expect("get succeeds")
}

#[test]
fn register_creates_a_dispatched_row_and_a_creation_event() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    let dispatch = register(&mut connection, "d-1");

    assert_eq!(dispatch.id, "d-1");
    assert_eq!(dispatch.state, "dispatched");
    assert_eq!(dispatch.parent_id, None);
    assert_eq!(dispatch.ticket_id, None);
    assert_eq!(dispatch.created_at, dispatch.updated_at);
    assert_eq!(dispatch.created_at.len(), 24);
    assert_eq!(dispatch.updated_at.len(), 24);
    assert!(dispatch.created_at.ends_with('Z'));
    assert_eq!(
        events(&connection, "d-1"),
        vec![(
            dispatch.created_at.clone(),
            None,
            "dispatched".to_string(),
            None
        )]
    );
}

#[test]
fn a_duplicate_is_refused_and_the_old_row_is_byte_identical() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    let original = register(&mut connection, "d-1");

    let mut second = input("d-1");
    second.ask = "a different ask".to_string();
    second.project = "some/other/project".to_string();
    second.ticket_id = Some("999".to_string());
    let error = store::register(&mut connection, &second).expect_err("the duplicate is refused");

    assert_eq!(error.code, "duplicate_id");
    assert_eq!(error.exit, 1);
    assert_eq!(get(&connection, "d-1"), Some(original));
    assert_eq!(count(&connection, "dispatch"), 1);
    assert_eq!(count(&connection, "event"), 1);
}

#[test]
fn a_missing_parent_is_refused_and_nothing_is_written() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    let mut child = input("d-child");
    child.parent_id = Some("d-missing".to_string());

    let error = store::register(&mut connection, &child).expect_err("the parent is missing");

    assert_eq!(error.code, "parent_missing");
    assert_eq!(error.exit, 1);
    assert_eq!(count(&connection, "dispatch"), 0);
    assert_eq!(count(&connection, "event"), 0);
}

#[test]
fn an_existing_parent_is_recorded() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    register(&mut connection, "d-parent");
    let mut child = input("d-child");
    child.parent_id = Some("d-parent".to_string());

    let dispatch = store::register(&mut connection, &child).expect("the parent exists");

    assert_eq!(dispatch.parent_id.as_deref(), Some("d-parent"));
}

#[test]
fn the_happy_path_moves_one_step_at_a_time_and_logs_every_move() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    let created = register(&mut connection, "d-1");

    let accepted = move_to(&mut connection, "d-1", "accepted").expect("dispatched -> accepted");
    assert_eq!(accepted.state, "accepted");
    let running = move_to(&mut connection, "d-1", "running").expect("accepted -> running");
    assert_eq!(running.state, "running");
    let done = move_to(&mut connection, "d-1", "done").expect("running -> done");
    assert_eq!(done.state, "done");

    assert_eq!(done.created_at, created.created_at);
    assert!(done.updated_at >= created.created_at);
    assert_eq!(count(&connection, "dispatch"), 1);
    assert_eq!(count(&connection, "event"), 4);

    let log = events(&connection, "d-1");
    assert_eq!(
        log[0],
        (
            created.created_at.clone(),
            None,
            "dispatched".to_string(),
            None
        )
    );
    assert_eq!(log[1].1.as_deref(), Some("dispatched"));
    assert_eq!(log[1].2, "accepted");
    assert_eq!(log[2].1.as_deref(), Some("accepted"));
    assert_eq!(log[2].2, "running");
    assert_eq!(log[3].1.as_deref(), Some("running"));
    assert_eq!(log[3].2, "done");
    for row in &log {
        assert_eq!(
            row.0.len(),
            24,
            "each event is a UTC ISO timestamp: {:?}",
            row.0
        );
        assert!(row.0.ends_with('Z'));
    }
}

#[test]
fn every_non_terminal_state_can_fail() {
    for (id, path) in [
        ("d-direct", &[][..]),
        ("d-accepted", &["accepted"][..]),
        ("d-running", &["accepted", "running"][..]),
    ] {
        let mut connection = store::open_in_memory().expect("open the ledger");
        register(&mut connection, id);
        for state in path {
            move_to(&mut connection, id, state).expect("advance the fixture");
        }
        let failed = move_to(&mut connection, id, "failed").expect("non-terminal -> failed");
        assert_eq!(failed.state, "failed");
        let log = events(&connection, id);
        assert_eq!(log.last().expect("an event exists").2, "failed");
        assert_eq!(log.len(), path.len() + 2);
    }
}

#[test]
fn terminal_states_refuse_every_move() {
    for (id, terminal) in [("d-done", "done"), ("d-failed", "failed")] {
        let mut connection = store::open_in_memory().expect("open the ledger");
        register(&mut connection, id);
        if terminal == "done" {
            for state in ["accepted", "running", "done"] {
                move_to(&mut connection, id, state).expect("reach done");
            }
        } else {
            move_to(&mut connection, id, "failed").expect("reach failed");
        }
        let before = get(&connection, id).expect("the row exists");

        for to in ["dispatched", "accepted", "running", "done", "failed"] {
            let error = move_to(&mut connection, id, to).expect_err("terminal states are frozen");
            assert_eq!(error.code, "illegal_transition", "{terminal} -> {to}");
        }

        assert_eq!(get(&connection, id), Some(before));
        assert_eq!(
            count(&connection, "event"),
            if terminal == "done" { 4 } else { 2 }
        );
    }
}

#[test]
fn illegal_jumps_specifically_are_refused() {
    let cases: &[(&str, &[&str])] = &[
        ("d-dispatched-running", &[]),
        ("d-dispatched-done", &[]),
        ("d-accepted-dispatched", &["accepted"]),
        ("d-accepted-done", &["accepted"]),
        ("d-running-accepted", &["accepted", "running"]),
    ];
    let targets = ["running", "done", "dispatched", "done", "accepted"];
    for ((id, path), target) in cases.iter().zip(targets) {
        let mut connection = store::open_in_memory().expect("open the ledger");
        register(&mut connection, id);
        for state in *path {
            move_to(&mut connection, id, state).expect("advance the fixture");
        }
        let error = move_to(&mut connection, id, target).expect_err("the jump is illegal");
        assert_eq!(error.code, "illegal_transition", "{path:?} -> {target}");
        assert_eq!(
            get(&connection, id).expect("the row exists").state,
            path.last().copied().unwrap_or("dispatched")
        );
    }
}

#[test]
fn an_unknown_state_name_is_bad_input() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    register(&mut connection, "d-1");

    let error = move_to(&mut connection, "d-1", "cancelled").expect_err("unknown state");

    assert_eq!(error.code, "bad_input");
    assert_eq!(error.exit, 1);
    assert_eq!(count(&connection, "event"), 1);
}

#[test]
fn an_unknown_dispatch_is_refused() {
    let mut connection = store::open_in_memory().expect("open the ledger");

    let error = move_to(&mut connection, "d-missing", "accepted").expect_err("unknown dispatch");

    assert_eq!(error.code, "unknown_dispatch");
    assert_eq!(error.exit, 1);
    assert_eq!(count(&connection, "event"), 0);
}

#[test]
fn get_of_an_unknown_id_is_null() {
    let connection = store::open_in_memory().expect("open the ledger");
    assert_eq!(get(&connection, "d-missing"), None);
}

#[test]
fn invalid_actor_and_target_are_bad_input() {
    for (field, value) in [
        ("actor", "human"),
        ("actor", "subspv:"),
        ("target", "orchestrator"),
        ("target", ""),
    ] {
        let mut connection = store::open_in_memory().expect("open the ledger");
        let mut request = input("d-1");
        match field {
            "actor" => request.actor = value.to_string(),
            "target" => request.target = value.to_string(),
            _ => unreachable!(),
        }
        let error = store::register(&mut connection, &request).expect_err("invalid field");
        assert_eq!(error.code, "bad_input", "{field}={value:?}");
        assert_eq!(error.exit, 1);
        assert_eq!(count(&connection, "dispatch"), 0);
    }
}

#[test]
fn a_subspv_actor_and_a_subspv_target_are_accepted() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    let mut request = input("d-1");
    request.actor = "subspv:tools/wheelchair-agent".to_string();
    request.target = "subspv".to_string();

    let dispatch = store::register(&mut connection, &request).expect("valid forms");

    assert_eq!(dispatch.actor, "subspv:tools/wheelchair-agent");
    assert_eq!(dispatch.target, "subspv");
}

#[test]
fn the_transition_note_lands_on_its_event() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    register(&mut connection, "d-1");

    move_with_note(&mut connection, "d-1", "accepted", "picked up by worker 3")
        .expect("transition with a note");

    let log = events(&connection, "d-1");
    assert_eq!(log.len(), 2);
    assert_eq!(log[1].3.as_deref(), Some("picked up by worker 3"));
}

#[test]
fn updated_at_matches_the_transition_event() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    let created = register(&mut connection, "d-1");
    let moved = move_to(&mut connection, "d-1", "accepted").expect("transition");

    let log = events(&connection, "d-1");
    assert_eq!(moved.updated_at, log[1].0);
    assert_eq!(moved.created_at, created.created_at);
}

#[test]
fn a_file_ledger_creates_missing_parents_and_uses_wal_with_a_busy_timeout() {
    let directory = tempfile::tempdir().expect("create a temp directory");
    let path = directory.path().join("nested/deep/dispatch.db");
    let _connection = store::open(&path).expect("open a nested ledger");

    assert!(Path::new(&path).is_file(), "the database file exists");
    let connection = store::open(&path).expect("reopen the ledger");
    let journal: String = connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .expect("read the journal mode");
    assert_eq!(journal.to_lowercase(), "wal");
    let timeout: i64 = connection
        .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
        .expect("read the busy timeout");
    assert_eq!(timeout, 5000);
    let index: String = connection
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'event_dispatch'",
            [],
            |row| row.get(0),
        )
        .expect("the event dispatch index exists");
    assert_eq!(index, "event_dispatch");
}

#[test]
fn a_failed_write_leaves_the_event_log_untouched() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    register(&mut connection, "d-1");
    let _ = move_to(&mut connection, "d-1", "done"); // illegal, must not append anything

    let error = move_to(&mut connection, "d-1", "done").expect_err("illegal");
    assert_eq!(error.code, "illegal_transition");
    assert_eq!(events(&connection, "d-1").len(), 1);
}

#[test]
fn a_failure_after_the_dispatch_insert_rolls_the_row_back() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    connection
        .execute_batch(
            "CREATE TRIGGER reject_event BEFORE INSERT ON event \
             BEGIN SELECT RAISE(ABORT, 'event rejected'); END;",
        )
        .expect("install the failing trigger");

    let error = store::register(&mut connection, &input("d-1"))
        .expect_err("the event insert fails inside the transaction");

    assert_eq!(error.code, "storage_error");
    assert_eq!(count(&connection, "dispatch"), 0, "the row rolled back");
    assert_eq!(count(&connection, "event"), 0);

    connection
        .execute_batch("DROP TRIGGER reject_event;")
        .expect("drop the failing trigger");
    register(&mut connection, "d-1");
    assert_eq!(count(&connection, "dispatch"), 1);
}

#[test]
fn a_failure_after_the_state_update_rolls_the_state_back() {
    let mut connection = store::open_in_memory().expect("open the ledger");
    register(&mut connection, "d-1");
    connection
        .execute_batch(
            "CREATE TRIGGER reject_event BEFORE INSERT ON event \
             BEGIN SELECT RAISE(ABORT, 'event rejected'); END;",
        )
        .expect("install the failing trigger");

    let error = move_to(&mut connection, "d-1", "accepted")
        .expect_err("the event insert fails inside the transaction");

    assert_eq!(error.code, "storage_error");
    assert_eq!(
        get(&connection, "d-1").expect("the row exists").state,
        "dispatched",
        "the state update rolled back"
    );
    assert_eq!(count(&connection, "event"), 1);
}

#[test]
fn concurrent_registrations_of_one_id_have_exactly_one_winner() {
    use std::sync::{Arc, Barrier};

    let directory = tempfile::tempdir().expect("create a temp directory");
    let path = directory.path().join("dispatch.db");
    drop(store::open(&path).expect("create the schema"));

    let barrier = Arc::new(Barrier::new(4));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let path = path.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            barrier.wait();
            let mut connection = store::open(&path).expect("open the shared ledger");
            match store::register(&mut connection, &input("d-race")) {
                Ok(_) => None,
                Err(error) => Some(error.code),
            }
        }));
    }
    let outcomes: Vec<Option<&'static str>> = handles
        .into_iter()
        .map(|handle| handle.join().expect("the thread does not panic"))
        .collect();

    assert_eq!(
        outcomes.iter().filter(|outcome| outcome.is_none()).count(),
        1,
        "{outcomes:?}"
    );
    assert!(
        outcomes
            .iter()
            .flatten()
            .all(|code| *code == "duplicate_id"),
        "{outcomes:?}"
    );
    let connection = store::open(&path).expect("reopen the ledger");
    assert_eq!(count(&connection, "dispatch"), 1);
    assert_eq!(count(&connection, "event"), 1);
}

#[test]
fn timestamps_are_strictly_shaped_even_when_the_clock_is_odd() {
    // The binary only ever formats "now"; this guards the formatter the rows will use.
    let sample = time::iso(0.0);
    assert_eq!(sample, "1970-01-01T00:00:00.000Z");
}
