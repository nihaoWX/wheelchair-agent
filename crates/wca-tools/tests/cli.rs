//! The process-boundary contract: spawn the real binary, write one JSON document, assert the exit
//! status and a single-line JSON response. These tests are the proof that the contract holds outside
//! Rust, which is how the future JavaScript shim will use it.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use rusqlite::Connection;
use serde_json::{json, Value};

fn binary() -> &'static str {
    env!("CARGO_BIN_EXE_wca-tools")
}

struct Run {
    code: i32,
    stdout: String,
    stderr: String,
}

fn run(args: &[&str], input: &str, env: &[(&str, &str)], removed: &[&str]) -> Run {
    let mut command = Command::new(binary());
    command
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Never let the ambient machine decide which database these tests touch.
    for name in [
        "WCA_DISPATCH_DB",
        "WHEELCHAIR_AGENT_HOME",
        "HOME",
        "USERPROFILE",
    ] {
        command.env_remove(name);
    }
    for (name, value) in env {
        command.env(name, value);
    }
    for name in removed {
        command.env_remove(name);
    }
    let mut child = command.spawn().expect("the binary starts");
    {
        let mut stdin = child.stdin.take().expect("stdin is piped");
        // `--version` never reads; a closed pipe is not the thing under test.
        let _ = stdin.write_all(input.as_bytes());
    }
    let Output {
        status,
        stdout,
        stderr,
    } = child.wait_with_output().expect("the binary exits");
    Run {
        code: status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    }
}

fn register_input(id: &str) -> String {
    json!({
        "id": id,
        "actor": "operator",
        "target": "worker",
        "project": "tools/wheelchair-agent",
        "thread": "spv:wca-tools",
        "ask": "add the dispatch ledger",
    })
    .to_string()
}

fn transition_input(id: &str, to: &str) -> String {
    json!({ "id": id, "to": to }).to_string()
}

fn get_input(id: &str) -> String {
    json!({ "id": id }).to_string()
}

/// Parse stdout as exactly one JSON line (the trailing newline is allowed).
fn one_line(value: &Run) -> Value {
    assert_eq!(
        value.stdout.lines().count(),
        1,
        "stdout must be exactly one JSON line, got {:?} (stderr: {:?})",
        value.stdout,
        value.stderr
    );
    serde_json::from_str(value.stdout.trim_end())
        .unwrap_or_else(|error| panic!("stdout is not JSON: {error}: {:?}", value.stdout))
}

fn registered(result: &Run) -> Value {
    assert_eq!(result.code, 0, "register failed: stderr: {}", result.stderr);
    one_line(result)
}

fn temp_db() -> (tempfile::TempDir, PathBuf) {
    let directory = tempfile::tempdir().expect("create a temp directory");
    let path = directory.path().join("dispatch.db");
    (directory, path)
}

fn register(database: &Path, id: &str) -> Run {
    run(
        &["--db", &database.to_string_lossy(), "register"],
        &register_input(id),
        &[],
        &[],
    )
}

#[test]
fn version_is_one_json_line_with_the_contract_fields() {
    let result = run(&["--version"], "", &[], &[]);
    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    let version = one_line(&result);
    assert_eq!(version["v"], 1);
    assert_eq!(version["name"], "wca-tools");
    assert!(
        version["build"]
            .as_str()
            .is_some_and(|value| !value.is_empty()),
        "build is a short sha or dev: {}",
        version["build"]
    );
}

#[test]
fn the_envelope_keeps_ok_first_regardless_of_serde_json_features() {
    let (_directory, database) = temp_db();
    let result = register(&database, "d-1");
    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(
        result.stdout.starts_with("{\"ok\":true,\"dispatch\":"),
        "success envelope order: {}",
        result.stdout
    );

    let duplicate = register(&database, "d-1");
    assert_eq!(duplicate.code, 1);
    assert!(
        duplicate.stdout.starts_with("{\"ok\":false,\"code\":"),
        "failure envelope order: {}",
        duplicate.stdout
    );
}

#[test]
fn register_transition_and_get_round_trip_across_processes() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();

    let registered = run(
        &["--db", &database, "register"],
        &register_input("d-1"),
        &[],
        &[],
    );
    assert_eq!(registered.code, 0, "stderr: {}", registered.stderr);
    let registered = one_line(&registered);
    assert_eq!(registered["ok"], true);
    assert_eq!(registered["dispatch"]["id"], "d-1");
    assert_eq!(registered["dispatch"]["state"], "dispatched");
    assert_eq!(registered["dispatch"]["parent_id"], Value::Null);
    assert_eq!(registered["dispatch"]["ticket_id"], Value::Null);

    let moved = run(
        &["--db", &database, "transition"],
        &transition_input("d-1", "accepted"),
        &[],
        &[],
    );
    assert_eq!(moved.code, 0, "stderr: {}", moved.stderr);
    let moved = one_line(&moved);
    assert_eq!(moved["dispatch"]["state"], "accepted");
    assert_eq!(
        moved["dispatch"]["created_at"],
        registered["dispatch"]["created_at"]
    );

    let fetched = run(&["--db", &database, "get"], &get_input("d-1"), &[], &[]);
    assert_eq!(fetched.code, 0, "stderr: {}", fetched.stderr);
    let fetched = one_line(&fetched);
    assert_eq!(fetched["dispatch"], moved["dispatch"]);
}

#[test]
fn a_duplicate_registration_exits_1_and_keeps_the_original() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();
    let first = register(Path::new(&database), "d-1");
    let first = registered(&first);

    let duplicate = run(
        &["--db", &database, "register"],
        &json!({
            "id": "d-1",
            "actor": "spv",
            "target": "subspv",
            "project": "another/project",
            "thread": "another:thread",
            "ask": "a different ask",
        })
        .to_string(),
        &[],
        &[],
    );
    assert_eq!(duplicate.code, 1);
    let duplicate = one_line(&duplicate);
    assert_eq!(duplicate["ok"], false);
    assert_eq!(duplicate["code"], "duplicate_id");
    assert!(duplicate["message"].is_string());

    let fetched = run(&["--db", &database, "get"], &get_input("d-1"), &[], &[]);
    assert_eq!(one_line(&fetched)["dispatch"], first["dispatch"]);
}

#[test]
fn business_refusals_exit_1_with_their_stable_code() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();

    let missing_parent = run(
        &["--db", &database, "register"],
        &json!({
            "id": "d-child",
            "parent_id": "d-missing",
            "actor": "operator",
            "target": "worker",
            "project": "p",
            "thread": "t",
            "ask": "a",
        })
        .to_string(),
        &[],
        &[],
    );
    assert_eq!(missing_parent.code, 1);
    assert_eq!(one_line(&missing_parent)["code"], "parent_missing");

    let unknown = run(
        &["--db", &database, "transition"],
        &transition_input("d-missing", "accepted"),
        &[],
        &[],
    );
    assert_eq!(unknown.code, 1);
    assert_eq!(one_line(&unknown)["code"], "unknown_dispatch");

    registered(&register(Path::new(&database), "d-1"));
    let illegal = run(
        &["--db", &database, "transition"],
        &transition_input("d-1", "done"),
        &[],
        &[],
    );
    assert_eq!(illegal.code, 1);
    assert_eq!(one_line(&illegal)["code"], "illegal_transition");

    let bad_actor = run(
        &["--db", &database, "register"],
        &json!({
            "id": "d-2",
            "actor": "human",
            "target": "worker",
            "project": "p",
            "thread": "t",
            "ask": "a",
        })
        .to_string(),
        &[],
        &[],
    );
    assert_eq!(bad_actor.code, 1);
    assert_eq!(one_line(&bad_actor)["code"], "bad_input");
}

#[test]
fn terminal_states_refuse_transitions_at_the_process_boundary() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();
    registered(&register(Path::new(&database), "d-1"));
    for to in ["accepted", "running", "done"] {
        let result = run(
            &["--db", &database, "transition"],
            &transition_input("d-1", to),
            &[],
            &[],
        );
        assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    }
    let refused = run(
        &["--db", &database, "transition"],
        &transition_input("d-1", "failed"),
        &[],
        &[],
    );
    assert_eq!(refused.code, 1);
    assert_eq!(one_line(&refused)["code"], "illegal_transition");

    let fetched = run(&["--db", &database, "get"], &get_input("d-1"), &[], &[]);
    assert_eq!(one_line(&fetched)["dispatch"]["state"], "done");

    registered(&register(Path::new(&database), "d-2"));
    let failed = run(
        &["--db", &database, "transition"],
        &transition_input("d-2", "failed"),
        &[],
        &[],
    );
    assert_eq!(failed.code, 0, "stderr: {}", failed.stderr);
    let refused_failed = run(
        &["--db", &database, "transition"],
        &transition_input("d-2", "accepted"),
        &[],
        &[],
    );
    assert_eq!(refused_failed.code, 1);
    assert_eq!(one_line(&refused_failed)["code"], "illegal_transition");
    let fetched = run(&["--db", &database, "get"], &get_input("d-2"), &[], &[]);
    assert_eq!(one_line(&fetched)["dispatch"]["state"], "failed");
}

#[test]
fn get_of_an_unknown_id_is_null_with_exit_0() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();

    let result = run(
        &["--db", &database, "get"],
        &get_input("d-missing"),
        &[],
        &[],
    );

    assert_eq!(result.code, 0);
    let result = one_line(&result);
    assert_eq!(result["ok"], true);
    assert_eq!(result["dispatch"], Value::Null);
}

#[test]
fn malformed_json_exits_2_with_one_bad_input_line() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();

    let result = run(&["--db", &database, "register"], "not json", &[], &[]);

    assert_eq!(result.code, 2);
    let result = one_line(&result);
    assert_eq!(result["ok"], false);
    assert_eq!(result["code"], "bad_input");
    assert!(result["message"]
        .as_str()
        .is_some_and(|value| !value.contains('\n')));

    let trailing = run(
        &["--db", &database, "register"],
        &format!("{}\n{}", register_input("d-1"), register_input("d-2")),
        &[],
        &[],
    );
    assert_eq!(trailing.code, 2, "stderr: {}", trailing.stderr);
    let trailing = one_line(&trailing);
    assert_eq!(trailing["code"], "bad_input");
    assert!(
        trailing["message"]
            .as_str()
            .is_some_and(|message| message.contains("trailing characters")),
        "the message names the trailing input: {}",
        trailing["message"]
    );
}

#[test]
fn a_missing_or_unknown_subcommand_exits_2() {
    for args in [&[][..], &["nope"][..]] {
        let result = run(args, "", &[], &[]);
        assert_eq!(result.code, 2, "{args:?}");
        let result = one_line(&result);
        assert_eq!(result["ok"], false);
        assert_eq!(result["code"], "usage");
    }
}

#[test]
fn the_db_option_is_created_with_its_parent_directories() {
    let directory = tempfile::tempdir().expect("create a temp directory");
    let database = directory.path().join("nested/deep/dispatch.db");

    let result = run(
        &["--db", &database.to_string_lossy(), "register"],
        &register_input("d-1"),
        &[],
        &[],
    );

    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(database.is_file(), "the database file exists");
}

#[test]
fn the_environment_database_is_used_and_the_db_option_wins() {
    let (_directory, explicit) = temp_db();
    let environment_directory = tempfile::tempdir().expect("create a temp directory");
    let environment_db = environment_directory.path().join("environment.db");

    let result = run(
        &["--db", &explicit.to_string_lossy(), "register"],
        &register_input("d-1"),
        &[("WCA_DISPATCH_DB", &environment_db.to_string_lossy())],
        &[],
    );
    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(explicit.is_file(), "--db wins");
    assert!(
        !environment_db.exists(),
        "the environment path is untouched"
    );

    let result = run(
        &["register"],
        &register_input("d-2"),
        &[("WCA_DISPATCH_DB", &environment_db.to_string_lossy())],
        &[],
    );
    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(environment_db.is_file(), "WCA_DISPATCH_DB is used");
}

#[test]
fn wheelchair_agent_home_is_the_default_database_root() {
    let home = tempfile::tempdir().expect("create a temp directory");

    let result = run(
        &["register"],
        &register_input("d-1"),
        &[("WHEELCHAIR_AGENT_HOME", &home.path().to_string_lossy())],
        &[],
    );

    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(
        home.path().join("dispatch.db").is_file(),
        "the ledger lands under WHEELCHAIR_AGENT_HOME"
    );
}

#[test]
fn home_is_the_last_default_when_no_explicit_root_exists() {
    let home = tempfile::tempdir().expect("create a temp directory");

    let result = run(
        &["register"],
        &register_input("d-1"),
        &[("HOME", &home.path().to_string_lossy())],
        &[],
    );

    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(
        home.path().join(".wheelchair-agent/dispatch.db").is_file(),
        "the ledger lands under $HOME/.wheelchair-agent"
    );
}

#[test]
fn the_dispatch_db_environment_beats_the_home_environment() {
    let db_directory = tempfile::tempdir().expect("create a temp directory");
    let home_directory = tempfile::tempdir().expect("create a temp directory");
    let database = db_directory.path().join("dispatch.db");

    let result = run(
        &["register"],
        &register_input("d-1"),
        &[
            ("WCA_DISPATCH_DB", &database.to_string_lossy()),
            (
                "WHEELCHAIR_AGENT_HOME",
                &home_directory.path().to_string_lossy(),
            ),
        ],
        &[],
    );

    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(database.is_file(), "WCA_DISPATCH_DB wins");
    assert!(
        !home_directory.path().join("dispatch.db").exists(),
        "the home path is untouched"
    );
}

#[test]
fn empty_environment_values_count_as_unset() {
    let home = tempfile::tempdir().expect("create a temp directory");

    let result = run(
        &["register"],
        &register_input("d-1"),
        &[
            ("WCA_DISPATCH_DB", ""),
            ("WHEELCHAIR_AGENT_HOME", ""),
            ("HOME", &home.path().to_string_lossy()),
        ],
        &[],
    );

    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    assert!(
        home.path().join(".wheelchair-agent/dispatch.db").is_file(),
        "an empty env value falls through to HOME"
    );
}

#[test]
fn relative_environment_paths_are_rejected_with_invalid_path() {
    for (name, value) in [
        ("WCA_DISPATCH_DB", "relative/ledger.db"),
        ("WHEELCHAIR_AGENT_HOME", "relative-home"),
    ] {
        let result = run(&["register"], &register_input("d-1"), &[(name, value)], &[]);
        assert_eq!(result.code, 1, "{name}={value}");
        let response = one_line(&result);
        assert_eq!(response["ok"], false);
        assert_eq!(response["code"], "invalid_path", "{name}={value}");
        assert!(
            response["message"]
                .as_str()
                .is_some_and(|message| message.contains(name)),
            "{name} is named in the message: {}",
            response["message"]
        );
    }
}

#[test]
fn a_db_option_without_a_value_exits_2() {
    let result = run(&["--db"], "", &[], &[]);
    assert_eq!(result.code, 2);
    assert_eq!(one_line(&result)["code"], "usage");
}

#[test]
fn a_version_with_extra_arguments_is_a_usage_error() {
    let result = run(&["--version", "register"], "", &[], &[]);
    assert_eq!(result.code, 2);
    assert_eq!(one_line(&result)["code"], "usage");
}

#[test]
fn a_typo_in_parent_id_is_refused_as_bad_input() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();

    // `paren_id` is exactly the silent-breakage case: without deny_unknown_fields the typo would
    // be ignored and the dispatch would be registered as a root.
    let result = run(
        &["--db", &database, "register"],
        &json!({
            "id": "d-1",
            "paren_id": "p-1",
            "actor": "operator",
            "target": "worker",
            "project": "p",
            "thread": "t",
            "ask": "a",
        })
        .to_string(),
        &[],
        &[],
    );

    assert_eq!(result.code, 2, "stderr: {}", result.stderr);
    let response = one_line(&result);
    assert_eq!(response["ok"], false);
    assert_eq!(response["code"], "bad_input");
    assert!(
        response["message"]
            .as_str()
            .is_some_and(|message| message.contains("paren_id")),
        "the message names the unknown field: {}",
        response["message"]
    );

    let fetched = run(&["--db", &database, "get"], &get_input("d-1"), &[], &[]);
    assert_eq!(
        one_line(&fetched)["dispatch"],
        Value::Null,
        "the typo must not create a row"
    );
}

#[test]
fn an_extra_field_is_refused_at_exit_2() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();
    registered(&register(Path::new(&database), "d-1"));

    let extra_state = run(
        &["--db", &database, "transition"],
        &json!({"id": "d-1", "to": "accepted", "state": "done"}).to_string(),
        &[],
        &[],
    );
    assert_eq!(extra_state.code, 2, "stderr: {}", extra_state.stderr);
    let response = one_line(&extra_state);
    assert_eq!(response["code"], "bad_input");
    assert!(
        response["message"]
            .as_str()
            .is_some_and(|message| message.contains("state")),
        "the message names the extra field: {}",
        response["message"]
    );

    let extra_on_get = run(
        &["--db", &database, "get"],
        &json!({"id": "d-1", "state": "done"}).to_string(),
        &[],
        &[],
    );
    assert_eq!(extra_on_get.code, 2);
    assert_eq!(one_line(&extra_on_get)["code"], "bad_input");

    let fetched = run(&["--db", &database, "get"], &get_input("d-1"), &[], &[]);
    assert_eq!(
        one_line(&fetched)["dispatch"]["state"],
        "dispatched",
        "the refused transition did not change the row"
    );
}

#[test]
fn a_cold_start_wal_conversion_retries_a_short_exclusive_lock() {
    let directory = tempfile::tempdir().expect("create a temp directory");
    let database = directory.path().join("dispatch.db");

    // A fresh database is in delete-journal mode. Hold it exclusively so the CLI's first
    // `journal_mode=WAL` attempt waits out the 5s busy timeout and fails; release just after, so only
    // the bounded retry can make the command succeed. A shorter lock would already be absorbed by
    // the busy handler and would not exercise the retry.
    let holder = Connection::open(&database).expect("open the holder connection");
    holder
        .execute_batch("BEGIN EXCLUSIVE;")
        .expect("hold the write lock");

    let mut child = Command::new(binary())
        .args(["--db", &database.to_string_lossy(), "register"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the binary starts");
    child
        .stdin
        .take()
        .expect("stdin is piped")
        .write_all(register_input("d-1").as_bytes())
        .expect("write the request");

    std::thread::sleep(Duration::from_millis(5_500));
    holder.execute_batch("ROLLBACK;").expect("release the lock");

    let output = child.wait_with_output().expect("the binary exits");
    assert_eq!(
        output.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let response: Value = serde_json::from_slice(&output.stdout).expect("one JSON line");
    assert_eq!(response["ok"], true);
    assert_eq!(response["dispatch"]["id"], "d-1");

    let connection = Connection::open(&database).expect("reopen the ledger");
    let journal: String = connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .expect("read the journal mode");
    assert_eq!(journal.to_lowercase(), "wal");
}

#[test]
fn a_failed_event_insert_rolls_back_the_transition_across_the_process_boundary() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();
    let before = registered(&register(Path::new(&database), "d-1"));
    let before_state = before["dispatch"]["state"].clone();
    let before_updated_at = before["dispatch"]["updated_at"].clone();

    let connection = Connection::open(&database).expect("open the ledger");
    connection
        .execute_batch(
            "CREATE TRIGGER reject_boom BEFORE INSERT ON event \
             WHEN NEW.note = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .expect("install the failing trigger");
    drop(connection);

    let result = run(
        &["--db", &database, "transition"],
        &json!({"id": "d-1", "to": "accepted", "note": "boom"}).to_string(),
        &[],
        &[],
    );

    assert_eq!(result.code, 1, "stderr: {}", result.stderr);
    assert_eq!(one_line(&result)["code"], "storage_error");

    let connection = Connection::open(&database).expect("reopen the ledger");
    let (state, updated_at): (String, String) = connection
        .query_row(
            "SELECT state, updated_at FROM dispatch WHERE id = 'd-1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("read the dispatch");
    assert_eq!(Value::String(state), before_state, "state rolled back");
    assert_eq!(
        Value::String(updated_at),
        before_updated_at,
        "updated_at rolled back"
    );
    let events: i64 = connection
        .query_row("SELECT COUNT(*) FROM event", [], |row| row.get(0))
        .expect("count the events");
    assert_eq!(events, 1, "only the creation event remains");
}

#[test]
fn list_reads_every_row_without_ask_and_never_writes() {
    let (_directory, database) = temp_db();
    let database = database.to_string_lossy().to_string();

    for id in ["d-1", "d-2"] {
        let registered = run(
            &["--db", &database, "register"],
            &register_input(id),
            &[],
            &[],
        );
        assert_eq!(registered.code, 0, "stderr: {}", registered.stderr);
    }
    let before = std::fs::read(&database).expect("snapshot the ledger bytes");

    let result = run(&["--db", &database, "list"], "{}", &[], &[]);
    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    let response = one_line(&result);
    assert_eq!(response["ok"], true);
    assert_eq!(response["present"], true);
    let rows = response["dispatches"]
        .as_array()
        .expect("dispatches is an array");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["id"], "d-1");
    assert_eq!(rows[0]["state"], "dispatched");
    assert_eq!(rows[0]["ticket_id"], Value::Null);
    assert!(rows[0].get("ask").is_none(), "the index never selects ask");
    assert_eq!(
        std::fs::read(&database).expect("re-snapshot the ledger bytes"),
        before,
        "the main database bytes are unchanged"
    );
}

#[test]
fn list_answers_missing_and_empty_ledgers_without_creating_them() {
    let directory = tempfile::tempdir().expect("create a temp directory");
    let missing = directory.path().join("nested/missing.db");
    let missing_text = missing.to_string_lossy().to_string();
    let result = run(&["--db", &missing_text, "list"], "{}", &[], &[]);
    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    let response = one_line(&result);
    assert_eq!(response["ok"], true);
    assert_eq!(response["present"], false);
    assert_eq!(response["dispatches"], json!([]));
    assert!(!missing.exists(), "a read must not create the database");

    let empty = directory.path().join("empty.db");
    std::fs::write(&empty, "").expect("write an empty file");
    let empty_text = empty.to_string_lossy().to_string();
    let result = run(&["--db", &empty_text, "list"], "{}", &[], &[]);
    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    let response = one_line(&result);
    assert_eq!(response["present"], false);
    assert_eq!(response["dispatches"], json!([]));
}

#[test]
fn list_reads_a_readonly_data_root_without_creating_sidecars() {
    use std::os::unix::fs::PermissionsExt;

    let directory = tempfile::tempdir().expect("create a temp directory");
    let database = directory.path().join("dispatch.db");
    for id in ["ro-1", "ro-2"] {
        let registered = register(&database, id);
        assert_eq!(registered.code, 0, "stderr: {}", registered.stderr);
    }
    // Drop every WAL sidecar, then make the data root unwritable: a plain read-only open of a WAL
    // database would fail with "attempt to write a readonly database" or recreate -wal/-shm.
    for name in ["dispatch.db-wal", "dispatch.db-shm"] {
        let _ = std::fs::remove_file(directory.path().join(name));
    }
    let before_bytes = std::fs::read(&database).expect("snapshot the ledger bytes");
    let before_entries = {
        let mut names: Vec<String> = std::fs::read_dir(directory.path())
            .expect("list the temp directory")
            .filter_map(|entry| {
                entry
                    .ok()
                    .map(|item| item.file_name().to_string_lossy().to_string())
            })
            .collect();
        names.sort();
        names
    };
    let original = std::fs::metadata(directory.path()).unwrap().permissions();
    let mut readonly = original.clone();
    readonly.set_mode(0o555);
    std::fs::set_permissions(directory.path(), readonly).expect("make the data root read-only");

    let text = database.to_string_lossy().to_string();
    let result = run(&["--db", &text, "list"], "{}", &[], &[]);

    let after_entries = {
        let mut names: Vec<String> = std::fs::read_dir(directory.path())
            .expect("list the temp directory")
            .filter_map(|entry| {
                entry
                    .ok()
                    .map(|item| item.file_name().to_string_lossy().to_string())
            })
            .collect();
        names.sort();
        names
    };
    std::fs::set_permissions(directory.path(), original)
        .expect("restore the data root permissions");

    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    let response = one_line(&result);
    assert_eq!(response["ok"], true);
    assert_eq!(response["present"], true);
    let rows = response["dispatches"]
        .as_array()
        .expect("dispatches is an array");
    assert_eq!(rows.len(), 2, "both rows are visible from the snapshot");
    assert_eq!(rows[0]["id"], "ro-1");
    assert_eq!(rows[1]["id"], "ro-2");
    assert_eq!(
        before_entries, after_entries,
        "the data root gains no -wal/-shm sidecars"
    );
    assert_eq!(
        std::fs::read(&database).expect("re-snapshot the ledger bytes"),
        before_bytes,
        "the main database bytes are unchanged"
    );
}

#[test]
fn list_reads_uncheckpointed_wal_rows_from_a_readonly_data_root() {
    use std::os::unix::fs::PermissionsExt;

    let directory = tempfile::tempdir().expect("create a temp directory");
    let database = directory.path().join("dispatch.db");
    let writer = Connection::open(&database).expect("open the writer");
    writer
        .execute_batch(
            "PRAGMA journal_mode=WAL;\n\
             CREATE TABLE dispatch(id TEXT PRIMARY KEY, parent_id TEXT NULL, actor TEXT NOT NULL, \
               target TEXT NOT NULL, project TEXT NOT NULL, thread TEXT NOT NULL, ask TEXT NOT NULL, \
               state TEXT NOT NULL, ticket_id TEXT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);\n\
             INSERT INTO dispatch VALUES('wal-1', NULL, 'spv', 'worker', 'tools/demo', 'main', \
               'ask', 'dispatched', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');\n\
             PRAGMA wal_checkpoint(PASSIVE);",
        )
        .expect("create the ledger and checkpoint the base row");
    // This row lives only in dispatch.db-wal until a later checkpoint; the writer keeps the file open.
    writer
        .execute_batch(
            "INSERT INTO dispatch VALUES('wal-2', NULL, 'subspv:tools/demo', 'worker', 'tools/other', \
               'ops', 'ask', 'accepted', NULL, '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z');",
        )
        .expect("insert an uncheckpointed row");
    assert!(
        std::fs::metadata(directory.path().join("dispatch.db-wal"))
            .map(|metadata| metadata.len() > 0)
            .unwrap_or(false),
        "the WAL sidecar holds the uncheckpointed row"
    );

    let original = std::fs::metadata(directory.path()).unwrap().permissions();
    let mut readonly = original.clone();
    readonly.set_mode(0o555);
    std::fs::set_permissions(directory.path(), readonly).expect("make the data root read-only");
    let text = database.to_string_lossy().to_string();
    let result = run(&["--db", &text, "list"], "{}", &[], &[]);
    std::fs::set_permissions(directory.path(), original)
        .expect("restore the data root permissions");
    drop(writer);

    assert_eq!(result.code, 0, "stderr: {}", result.stderr);
    let response = one_line(&result);
    assert_eq!(response["present"], true);
    let ids: Vec<&str> = response["dispatches"]
        .as_array()
        .expect("dispatches is an array")
        .iter()
        .filter_map(|row| row["id"].as_str())
        .collect();
    assert_eq!(
        ids,
        vec!["wal-1", "wal-2"],
        "the snapshot includes WAL-only rows"
    );
}

#[test]
fn list_reports_corrupt_bytes_as_storage_error_and_leaves_them_alone() {
    let directory = tempfile::tempdir().expect("create a temp directory");
    let corrupt = directory.path().join("corrupt.db");
    std::fs::write(&corrupt, "not a sqlite database at all").expect("write corrupt bytes");
    let before = std::fs::read(&corrupt).expect("snapshot corrupt bytes");
    let text = corrupt.to_string_lossy().to_string();

    let result = run(&["--db", &text, "list"], "{}", &[], &[]);
    assert_eq!(result.code, 1, "stderr: {}", result.stderr);
    let response = one_line(&result);
    assert_eq!(response["ok"], false);
    assert_eq!(response["code"], "storage_error");
    assert_eq!(std::fs::read(&corrupt).expect("re-snapshot"), before);
}
