//! `wca-box` coverage: the per-section state model, the open-kind classification, the reminder
//! cursor, the lazy auto sweep, and the concurrency guarantees the mailbox claims.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use serde_json::{json, Value};
use wca_core::mailbox::{self, BoxError, BoxOp, BoxRequest, DETAIL_LIMIT};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        let stamp = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!(
            "wca-box-test-{}-{}-{}",
            std::process::id(),
            unique,
            stamp
        ));
        fs::create_dir_all(&base).unwrap();
        Self { base }
    }

    fn root(&self) -> PathBuf {
        self.base.join("queue")
    }

    fn root_text(&self) -> String {
        self.root().to_str().unwrap().to_string()
    }

    fn op(&self, value: Value) -> BoxRequest {
        let mut object = match value {
            Value::Object(object) => object,
            other => panic!("a request must be a JSON object, got {other}"),
        };
        object.insert("root".to_string(), Value::String(self.root_text()));
        request(Value::Object(object)).unwrap()
    }

    fn run(&self, value: Value) -> Value {
        let reply = self.op(value);
        mailbox::run(&self.root_text(), &reply.op).expect("the op should succeed")
    }

    fn run_err(&self, value: Value) -> BoxError {
        let reply = self.op(value);
        mailbox::run(&self.root_text(), &reply.op).expect_err("the op should fail")
    }

    fn box_file(&self) -> PathBuf {
        PathBuf::from(mailbox::box_path(&self.root_text()))
    }

    fn cursor_file(&self) -> PathBuf {
        PathBuf::from(mailbox::cursor_path(&self.root_text()))
    }

    fn lines(&self) -> Vec<Value> {
        let text = fs::read_to_string(self.box_file()).unwrap();
        text.lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn cursor(&self) -> Value {
        serde_json::from_str(&fs::read_to_string(self.cursor_file()).unwrap()).unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn request(value: Value) -> Result<BoxRequest, serde_json::Error> {
    serde_json::from_value(value)
}

/// `add` needs the root plus the op fields, so every test starts from this.
fn add(sandbox: &Sandbox, kind: &str, title: &str) -> Value {
    sandbox.run(json!({ "op": "add", "kind": kind, "title": title }))
}

/// The revision a page would have received when it read this entry.
fn revision(sandbox: &Sandbox, id: &str) -> String {
    sandbox.run(json!({ "op": "get", "id": id }))["revision"]
        .as_str()
        .unwrap()
        .to_string()
}

/// The page form's write: read a revision, then conditionally set the status.
fn set(sandbox: &Sandbox, id: &str, status: &str) -> Value {
    let expected = revision(sandbox, id);
    sandbox.run(json!({ "op": "set", "id": id, "status": status, "expected": expected }))
}

fn current_umask() -> u32 {
    let status = fs::read_to_string("/proc/self/status").unwrap();
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Umask:") {
            return u32::from_str_radix(rest.trim(), 8).unwrap();
        }
    }
    panic!("no Umask line in /proc/self/status");
}

#[test]
fn the_box_lives_under_the_data_root() {
    let sandbox = Sandbox::new();
    assert_eq!(
        mailbox::box_path(&sandbox.root_text()),
        format!("{}/wca-box/box.jsonl", sandbox.root_text())
    );
    assert_eq!(
        mailbox::cursor_path(&sandbox.root_text()),
        format!("{}/wca-box/cursor.json", sandbox.root_text())
    );
    // Reporting paths must not create anything.
    assert!(!PathBuf::from(mailbox::box_dir(&sandbox.root_text())).exists());
}

#[test]
fn an_entry_starts_open_and_resolves_once() {
    let sandbox = Sandbox::new();
    let entry = add(&sandbox, "anomaly", "worker crashed");
    assert_eq!(entry["kind"], json!("anomaly"));
    assert_eq!(entry["status"], json!("open"));
    assert_eq!(entry["title"], json!("worker crashed"));
    assert_eq!(entry["detail"], json!(""));
    let id = entry["id"].as_str().unwrap();
    assert!(id.starts_with("box-"));
    assert_eq!(sandbox.lines().len(), 1);

    let resolved =
        sandbox.run(json!({ "op": "resolve", "id": id, "by": "operator", "note": "fixed" }));
    assert_eq!(resolved["entry"]["status"], json!("resolved"));
    assert_eq!(resolved["entry"]["resolvedBy"], json!("operator"));
    assert_eq!(resolved["entry"]["resolution"], json!("fixed"));
    assert_eq!(resolved["changed"], json!(true));

    // Idempotent: a second resolve returns the stored entry, unchanged, and does not rewrite the file.
    let again = sandbox.run(json!({ "op": "resolve", "id": id, "by": "someone-else" }));
    assert_eq!(again["entry"]["resolvedBy"], json!("operator"));
    assert_eq!(again["changed"], json!(false));
    assert_eq!(sandbox.lines().len(), 1);
}

#[test]
fn resolve_keeps_a_timestamp_and_reopen_clears_it() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "transient")["id"]
        .as_str()
        .unwrap()
        .to_string();
    sandbox.run(json!({ "op": "resolve", "id": id, "now": "2026-01-02T03:04:05.000Z" }));
    let stored = sandbox.lines().remove(0);
    assert_eq!(stored["resolvedAt"], json!("2026-01-02T03:04:05.000Z"));

    let reopened = sandbox.run(json!({ "op": "reopen", "id": id }));
    assert_eq!(reopened["entry"]["status"], json!("open"));
    assert!(reopened["entry"].get("resolvedAt").is_none());
    assert!(reopened["entry"].get("resolvedBy").is_none());
    assert!(reopened["entry"].get("resolution").is_none());
}

#[test]
fn kind_is_an_open_string_not_an_enum() {
    let sandbox = Sandbox::new();
    for kind in ["anomaly", "todo", "anomaly.subspv"] {
        let entry = add(&sandbox, kind, "one");
        assert_eq!(entry["kind"], json!(kind));
    }
    let list = sandbox.run(json!({ "op": "list", "kind": "anomaly" }));
    assert_eq!(list["total"], json!(3));
    assert_eq!(list["returned"], json!(1));
    assert_eq!(list["entries"][0]["kind"], json!("anomaly"));
}

#[test]
fn add_rejects_a_blank_or_spaced_kind_and_a_blank_title() {
    let sandbox = Sandbox::new();
    assert_eq!(
        sandbox
            .run_err(json!({ "op": "add", "kind": "  ", "title": "x" }))
            .code,
        "invalid_request"
    );
    assert_eq!(
        sandbox
            .run_err(json!({ "op": "add", "kind": "two words", "title": "x" }))
            .code,
        "invalid_request"
    );
    assert_eq!(
        sandbox
            .run_err(json!({ "op": "add", "kind": "anomaly", "title": " " }))
            .code,
        "invalid_request"
    );
    assert!(
        !sandbox.box_file().exists(),
        "a rejected add writes nothing"
    );
}

#[test]
fn list_defaults_to_open_entries_newest_first() {
    let sandbox = Sandbox::new();
    let first = add(&sandbox, "anomaly", "first")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let second = add(&sandbox, "todo", "second")["id"]
        .as_str()
        .unwrap()
        .to_string();
    sandbox.run(json!({ "op": "resolve", "id": first }));
    let open = sandbox.run(json!({ "op": "list" }));
    assert_eq!(open["returned"], json!(1));
    assert_eq!(open["entries"][0]["id"], json!(second));

    let all = sandbox.run(json!({ "op": "list", "status": "all" }));
    assert_eq!(all["returned"], json!(2));
    let resolved = sandbox.run(json!({ "op": "list", "status": "resolved" }));
    assert_eq!(resolved["returned"], json!(1));

    let limited = sandbox.run(json!({ "op": "list", "status": "all", "limit": 1 }));
    assert_eq!(limited["returned"], json!(1));
    assert_eq!(limited["total"], json!(2));
}

#[test]
fn an_unknown_status_is_a_clean_invalid_request() {
    let sandbox = Sandbox::new();
    assert_eq!(
        sandbox
            .run_err(json!({ "op": "list", "status": "pending" }))
            .code,
        "invalid_request"
    );
}

#[test]
fn new_entries_are_newest_first_even_within_one_millisecond() {
    let sandbox = Sandbox::new();
    // Two adds without an explicit `now` may land in the same millisecond; the append order breaks
    // the tie, so the later entry always counts as newer.
    add(&sandbox, "anomaly", "first");
    add(&sandbox, "anomaly", "second");
    let list = sandbox.run(json!({ "op": "list" }));
    assert_eq!(list["returned"], json!(2));
    let ids: Vec<&str> = list["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    let stored: Vec<String> = sandbox
        .lines()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap().to_string())
        .collect();
    // Newest first is the reverse of the append order whenever the stamps tie.
    let mut expected: Vec<String> = stored.clone();
    expected.reverse();
    assert_eq!(ids, expected);
}

#[test]
fn search_is_case_insensitive_over_title_and_detail() {
    let sandbox = Sandbox::new();
    sandbox.run(json!({ "op": "add", "kind": "anomaly", "title": "Worker CRASHED", "detail": "SIGSEGV in cargo" }));
    sandbox.run(json!({ "op": "add", "kind": "todo", "title": "write docs", "detail": "later" }));
    let hit = sandbox.run(json!({ "op": "search", "query": "sigsegv" }));
    assert_eq!(hit["returned"], json!(1));
    assert_eq!(hit["entries"][0]["title"], json!("Worker CRASHED"));
    let none = sandbox.run(json!({ "op": "search", "query": "nothing-here" }));
    assert_eq!(none["returned"], json!(0));
    assert_eq!(
        sandbox
            .run_err(json!({ "op": "search", "query": "  " }))
            .code,
        "invalid_request"
    );
}

#[test]
fn get_answers_not_found_for_a_missing_id() {
    let sandbox = Sandbox::new();
    let entry = add(&sandbox, "anomaly", "known");
    let id = entry["id"].as_str().unwrap();
    assert_eq!(
        sandbox.run(json!({ "op": "get", "id": id }))["id"],
        json!(id)
    );
    let error = sandbox.run_err(json!({ "op": "get", "id": "box-nope" }));
    assert_eq!(error.code, "not_found");
    assert!(error.message.contains("'box-nope'"), "{}", error.message);
    assert_eq!(
        sandbox
            .run_err(json!({ "op": "resolve", "id": "box-nope" }))
            .code,
        "not_found"
    );
}

#[test]
fn remind_reports_each_open_entry_once() {
    let sandbox = Sandbox::new();
    let first = add(&sandbox, "anomaly", "first anomaly");
    let first_id = first["id"].as_str().unwrap().to_string();
    add(&sandbox, "todo", "a todo");
    let report = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(report["new"], json!(2));
    assert_eq!(report["unresolvedAnomalies"], json!(1));
    assert_eq!(report["byKind"]["anomaly"], json!(1));
    assert_eq!(report["byKind"]["todo"], json!(1));
    let summary = report["summary"].as_array().unwrap();
    assert!(summary[0]
        .as_str()
        .unwrap()
        .contains("[anomaly] first anomaly"));

    // The cursor now knows both ids; a second call has nothing new.
    let cursor = sandbox.cursor();
    assert_eq!(cursor["version"], json!(1));
    assert!(cursor["ids"].get(&first_id).is_some());
    assert_eq!(sandbox.run(json!({ "op": "remind" }))["new"], json!(0));

    // A newly added entry is reported next time, even though the old ones are still open.
    let third = add(&sandbox, "anomaly", "third anomaly");
    let report = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(report["new"], json!(1));
    assert_eq!(report["entries"][0]["id"], third["id"]);
}

#[test]
fn remind_skips_entries_resolved_before_they_were_reported() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "flaky")["id"]
        .as_str()
        .unwrap()
        .to_string();
    sandbox.run(json!({ "op": "resolve", "id": id }));
    assert_eq!(sandbox.run(json!({ "op": "remind" }))["new"], json!(0));
    // The id never reached the cursor, so reopening leaves it unseen and the next call reports it.
    sandbox.run(json!({ "op": "reopen", "id": id }));
    let report = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(report["new"], json!(1));
}

#[test]
fn remind_rearms_an_entry_that_was_reported_and_then_resolved() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "flaky")["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(sandbox.run(json!({ "op": "remind" }))["new"], json!(1));
    assert!(sandbox.cursor()["ids"].get(&id).is_some());
    sandbox.run(json!({ "op": "resolve", "id": id }));
    let quiet = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(quiet["new"], json!(0));
    assert_eq!(quiet["unresolvedAnomalies"], json!(0));
    // Reopening is a new unresolved message: the cursor forgets the id, so the next call reports it once.
    sandbox.run(json!({ "op": "reopen", "id": id }));
    assert!(sandbox.cursor()["ids"].get(&id).is_none());
    let again = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(again["new"], json!(1));
    assert_eq!(again["unresolvedAnomalies"], json!(1));
    assert_eq!(again["entries"][0]["id"], json!(id));
    // ... and only once: the cursor moved again.
    assert_eq!(sandbox.run(json!({ "op": "remind" }))["new"], json!(0));
}

#[test]
fn the_anomaly_count_covers_the_whole_open_box_not_just_this_call() {
    let sandbox = Sandbox::new();
    let mut anomaly_ids = Vec::new();
    for title in ["one", "two", "three"] {
        anomaly_ids.push(
            add(&sandbox, "anomaly", title)["id"]
                .as_str()
                .unwrap()
                .to_string(),
        );
    }
    add(&sandbox, "todo", "not an anomaly");
    let first = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(first["new"], json!(4));
    assert_eq!(first["unresolvedAnomalies"], json!(3));
    // The cursor advanced, so nothing is new — but three anomalies are still unresolved.
    let quiet = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(quiet["new"], json!(0));
    assert_eq!(quiet["unresolvedAnomalies"], json!(3));
    assert_eq!(quiet["byKind"], json!({}));
    // Resolving one drops the header count even though the cursor is untouched.
    sandbox.run(json!({ "op": "resolve", "id": anomaly_ids[0] }));
    assert_eq!(
        sandbox.run(json!({ "op": "remind" }))["unresolvedAnomalies"],
        json!(2)
    );
}

#[test]
fn a_corrupt_cursor_replays_instead_of_dropping_reminders() {
    let sandbox = Sandbox::new();
    add(&sandbox, "anomaly", "keep me");
    fs::create_dir_all(sandbox.box_file().parent().unwrap()).unwrap();
    fs::write(sandbox.cursor_file(), "{not json").unwrap();
    assert_eq!(sandbox.run(json!({ "op": "remind" }))["new"], json!(1));
    // ... and a cursor of another version is ignored the same way.
    fs::write(
        sandbox.cursor_file(),
        json!({ "version": 99, "ids": {} }).to_string(),
    )
    .unwrap();
    assert_eq!(sandbox.run(json!({ "op": "remind" }))["new"], json!(1));
}

#[test]
fn a_long_detail_is_clamped_with_an_explicit_note() {
    let sandbox = Sandbox::new();
    let long = "x".repeat(DETAIL_LIMIT * 3);
    let entry =
        sandbox.run(json!({ "op": "add", "kind": "anomaly", "title": "big", "detail": long }));
    let detail = entry["detail"].as_str().unwrap();
    assert!(detail.starts_with(&"x".repeat(DETAIL_LIMIT)));
    assert!(
        detail.contains("[truncated 2048 bytes of 3072]"),
        "{detail}"
    );
    // The clamp happens on a character boundary, so multi-byte text stays valid UTF-8.
    let unicode = "中文".repeat(DETAIL_LIMIT);
    let entry =
        sandbox.run(json!({ "op": "add", "kind": "anomaly", "title": "big", "detail": unicode }));
    assert!(entry["detail"].as_str().unwrap().contains("中文"));
    // A short detail is stored verbatim.
    let entry = sandbox
        .run(json!({ "op": "add", "kind": "anomaly", "title": "small", "detail": "line\nbreak" }));
    assert_eq!(entry["detail"], json!("line\nbreak"));
}

#[test]
fn stats_count_by_state_and_kind() {
    let sandbox = Sandbox::new();
    let first = add(&sandbox, "anomaly", "one")["id"]
        .as_str()
        .unwrap()
        .to_string();
    add(&sandbox, "anomaly", "two");
    add(&sandbox, "todo", "three");
    sandbox.run(json!({ "op": "resolve", "id": first }));
    let stats = sandbox.run(json!({ "op": "stats" }));
    assert_eq!(stats["total"], json!(3));
    assert_eq!(stats["open"], json!(2));
    assert_eq!(stats["resolved"], json!(1));
    assert_eq!(stats["byKind"]["anomaly"], json!(2));
    assert_eq!(stats["openByKind"]["anomaly"], json!(1));
    assert_eq!(stats["box"], json!(mailbox::box_path(&sandbox.root_text())));
}

#[test]
fn the_box_file_is_one_object_per_line_with_a_trailing_newline() {
    let sandbox = Sandbox::new();
    add(&sandbox, "anomaly", "one");
    add(&sandbox, "anomaly", "two");
    let text = fs::read_to_string(sandbox.box_file()).unwrap();
    assert!(text.ends_with('\n'));
    assert_eq!(text.lines().count(), 2);
    for line in text.lines() {
        let parsed: Value = serde_json::from_str(line).unwrap();
        assert!(parsed.is_object());
    }
}

#[test]
fn a_bad_line_is_reported_as_corrupt_not_silently_dropped() {
    let sandbox = Sandbox::new();
    add(&sandbox, "anomaly", "good");
    let mut text = fs::read_to_string(sandbox.box_file()).unwrap();
    text.push_str("{not json\n");
    fs::write(sandbox.box_file(), text).unwrap();
    let error = sandbox.run_err(json!({ "op": "list" }));
    assert_eq!(error.code, "corrupt");
    assert!(error.message.contains("line 2"), "{}", error.message);
    // A JSON array line is corrupt too: every line must be one entry object.
    fs::write(sandbox.box_file(), "[1,2]\n").unwrap();
    assert_eq!(sandbox.run_err(json!({ "op": "list" })).code, "corrupt");
}

#[test]
fn the_box_and_cursor_are_world_readable() {
    let sandbox = Sandbox::new();
    add(&sandbox, "anomaly", "one");
    sandbox.run(json!({ "op": "remind" }));
    let umask = current_umask();
    for path in [sandbox.box_file(), sandbox.cursor_file()] {
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644 & !umask, "{} mode", path.display());
    }
}

#[test]
fn a_leftover_lock_is_reaped_after_its_writer_died() {
    let sandbox = Sandbox::new();
    add(&sandbox, "anomaly", "one");
    fs::write(mailbox::lock_path(&sandbox.root_text()), "999999\n").unwrap();
    // A lock whose mtime is 60 s old cannot belong to a live writer.
    let stale = SystemTime::now() - std::time::Duration::from_secs(60);
    let file = fs::File::options()
        .write(true)
        .open(mailbox::lock_path(&sandbox.root_text()))
        .unwrap();
    file.set_modified(stale).unwrap();
    drop(file);
    assert_eq!(add(&sandbox, "anomaly", "two")["kind"], json!("anomaly"));
    assert!(!PathBuf::from(mailbox::lock_path(&sandbox.root_text())).exists());
}

#[test]
fn the_op_tag_selects_the_variant_and_rejects_an_unknown_one() {
    assert!(matches!(
        request(json!({ "op": "stats", "root": "/tmp/x" }))
            .unwrap()
            .op,
        BoxOp::Stats { now: None }
    ));
    let error = request(json!({ "op": "nope", "root": "/tmp/x" })).unwrap_err();
    assert!(error.to_string().contains("unknown variant"), "{error}");
    // A missing root is a parse failure, not a panic.
    assert!(request(json!({ "op": "stats", "root": 1 })).is_err());
}

#[test]
fn now_must_be_an_iso_timestamp() {
    let sandbox = Sandbox::new();
    let error = sandbox
        .run_err(json!({ "op": "add", "kind": "anomaly", "title": "x", "now": "yesterday" }));
    assert_eq!(error.code, "invalid_request");
    let entry = sandbox.run(
        json!({ "op": "add", "kind": "anomaly", "title": "x", "now": "2026-01-01T00:00:00.000Z" }),
    );
    assert_eq!(entry["createdAt"], json!("2026-01-01T00:00:00.000Z"));
}

#[test]
fn anomaly_has_four_states_and_auto_is_system_only() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "degraded")["id"]
        .as_str()
        .unwrap()
        .to_string();

    // read is a real state with its own evidence: it is not "resolved" with a note.
    let read = sandbox.run(json!({
        "op": "resolve",
        "id": id,
        "status": "read",
        "by": "agent",
        "note": "acknowledged, not acting",
        "now": "2026-01-02T03:04:05.000Z",
    }));
    assert_eq!(read["entry"]["status"], json!("read"));
    assert_eq!(read["entry"]["readAt"], json!("2026-01-02T03:04:05.000Z"));
    assert_eq!(read["entry"]["readBy"], json!("agent"));
    assert_eq!(read["entry"]["readNote"], json!("acknowledged, not acting"));
    assert!(read["entry"].get("resolvedAt").is_none());

    // The agent may not write auto by hand.
    let error = sandbox.run_err(json!({ "op": "resolve", "id": id, "status": "auto" }));
    assert_eq!(error.code, "invalid_request");
    assert!(
        error.message.contains("system-managed"),
        "{}",
        error.message
    );

    // set is the general manual form; open re-arms the reminder.
    let reopened = set(&sandbox, &id, "open");
    assert_eq!(reopened["entry"]["status"], json!("open"));
    assert!(reopened["entry"].get("readAt").is_none());

    // auto is reachable only through the system op, and the agent may correct it afterwards.
    let auto = sandbox.run(json!({ "op": "add", "kind": "anomaly", "title": "ticket failed", "ticket": "t-1", "now": "2026-01-02T00:00:00.000Z" }));
    let auto_id = auto["id"].as_str().unwrap().to_string();
    sandbox.run(json!({
        "op": "auto-ticket",
        "ticket": "t-1",
        "reason": "ticket-succeeded",
        "now": "2026-01-03T00:00:00.000Z",
    }));
    let stored = sandbox.run(json!({ "op": "get", "id": auto_id }));
    assert_eq!(stored["status"], json!("auto"));
    assert_eq!(stored["autoReason"], json!("ticket-succeeded"));
    let corrected = set(&sandbox, &auto_id, "read");
    assert_eq!(corrected["entry"]["status"], json!("read"));

    // todo keeps the two-state model: read does not exist there.
    let todo = add(&sandbox, "todo", "cleanup")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let expected = revision(&sandbox, &todo);
    let error =
        sandbox.run_err(json!({ "op": "set", "id": todo, "status": "read", "expected": expected }));
    assert_eq!(error.code, "invalid_request");
    assert!(error.message.contains("todo"), "{}", error.message);
    assert!(
        error.message.contains("no 'read' state"),
        "{}",
        error.message
    );
}

#[test]
fn set_requires_an_expected_revision() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "needs a token")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let error = sandbox.run_err(json!({ "op": "set", "id": id, "status": "read" }));
    assert_eq!(error.code, "invalid_request");
    assert!(error.message.contains("revision"), "{}", error.message);
    assert!(error.message.contains("refresh"), "{}", error.message);
    let stored = sandbox.run(json!({ "op": "get", "id": id }));
    assert_eq!(stored["status"], json!("open"));
    assert!(stored.get("readAt").is_none(), "nothing was written");
}

#[test]
fn a_stale_revision_is_a_conflict_and_writes_nothing() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "two tabs")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let old = revision(&sandbox, &id);
    let first = set(&sandbox, &id, "resolved");
    assert_eq!(first["changed"], json!(true));
    let resolved_at = sandbox.run(json!({ "op": "get", "id": &id }))["resolvedAt"].clone();

    let error = sandbox.run_err(json!({
        "op": "set", "id": &id, "status": "open", "expected": old,
    }));
    assert_eq!(error.code, "conflict");
    assert!(error.message.contains("changed since"), "{}", error.message);
    assert!(
        error.message.contains("nothing was written"),
        "{}",
        error.message
    );

    let current = sandbox.run(json!({ "op": "get", "id": &id }));
    assert_eq!(current["status"], json!("resolved"));
    assert_eq!(current["resolvedAt"], resolved_at);
    assert!(
        current.get("reopenedAt").is_none(),
        "the conflict must not reopen"
    );
}

#[test]
fn two_tabs_sharing_a_revision_have_one_winner() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "race")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let revision = revision(&sandbox, &id);
    let first = sandbox.run(json!({
        "op": "set", "id": &id, "status": "resolved", "expected": revision,
        "now": "2026-01-02T00:00:00.000Z",
    }));
    assert_eq!(first["entry"]["status"], json!("resolved"));
    let second = sandbox.run_err(json!({
        "op": "set", "id": &id, "status": "open", "expected": revision,
        "now": "2026-01-02T00:00:01.000Z",
    }));
    assert_eq!(second.code, "conflict");
    let current = sandbox.run(json!({ "op": "get", "id": &id }));
    assert_eq!(current["status"], json!("resolved"));
    assert_eq!(current["resolvedAt"], json!("2026-01-02T00:00:00.000Z"));
}

#[test]
fn a_matching_revision_sets_the_state() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "normal write")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let written = set(&sandbox, &id, "read");
    assert_eq!(written["entry"]["status"], json!("read"));
    assert_eq!(written["changed"], json!(true));
}

#[test]
fn only_open_reminds_and_a_handled_entry_stays_quiet() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "noisy")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let first = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(first["new"], json!(1));

    set(&sandbox, &id, "read");
    let quiet = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(quiet["new"], json!(0));
    assert_eq!(quiet["unresolvedAnomalies"], json!(0));

    // open again means unresolved again, even though the cursor reported the id before.
    set(&sandbox, &id, "open");
    let again = sandbox.run(json!({ "op": "remind" }));
    assert_eq!(again["new"], json!(1));
    assert_eq!(again["unresolvedAnomalies"], json!(1));
}

#[test]
fn expired_anomalies_become_auto_on_the_next_read() {
    let sandbox = Sandbox::new();
    let old = sandbox.run(json!({
        "op": "add",
        "kind": "anomaly",
        "title": "stale failure",
        "now": "2026-01-01T00:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();
    let young = sandbox.run(json!({
        "op": "add",
        "kind": "anomaly",
        "title": "fresh failure",
        "now": "2026-01-09T00:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();
    let read = add(&sandbox, "anomaly", "already read")["id"]
        .as_str()
        .unwrap()
        .to_string();
    sandbox.run(json!({ "op": "resolve", "id": &read, "status": "read" }));
    let todo = sandbox.run(json!({
        "op": "add",
        "kind": "todo",
        "title": "old todo",
        "now": "2026-01-01T00:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();

    let listed = sandbox.run(json!({
        "op": "list",
        "status": "all",
        "now": "2026-01-10T00:00:00.000Z",
    }));
    let by_id = |id: &str| {
        listed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == json!(id))
            .unwrap()
            .clone()
    };
    assert_eq!(by_id(&old)["status"], json!("auto"));
    assert_eq!(by_id(&old)["autoReason"], json!("expired"));
    assert_eq!(by_id(&old)["autoAt"], json!("2026-01-10T00:00:00.000Z"));
    assert_eq!(by_id(&young)["status"], json!("open"));
    assert_eq!(
        by_id(&read)["status"],
        json!("read"),
        "read is already handled"
    );
    assert_eq!(
        by_id(&todo)["status"],
        json!("open"),
        "the sweep is anomaly-only"
    );

    let report = sandbox.run(json!({ "op": "remind", "now": "2026-01-10T00:00:00.000Z" }));
    assert_eq!(
        report["new"],
        json!(2),
        "only the fresh anomaly and the todo remind"
    );
    assert_eq!(report["unresolvedAnomalies"], json!(1));
}

#[test]
fn auto_ticket_settles_only_earlier_open_anomalies_of_that_ticket() {
    let sandbox = Sandbox::new();
    let older = sandbox.run(json!({
        "op": "add",
        "kind": "anomaly",
        "title": "failure one",
        "ticket": "t-1",
        "now": "2026-01-01T00:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();
    let newer = sandbox.run(json!({
        "op": "add",
        "kind": "anomaly",
        "title": "failure two",
        "ticket": "t-1",
        // 12 h after the success: still "newer", but far enough from the 01-06 late report that the
        // two stay separate entries under the same-ticket merge window (see the merge test below).
        "now": "2026-01-03T12:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();
    // Recorded after the success, but the failure itself happened before it: the event time wins.
    let recorded_late = sandbox.run(json!({
        "op": "add",
        "kind": "anomaly",
        "title": "failure recorded by a later poll",
        "ticket": "t-1",
        "eventAt": "2026-01-02T00:00:00.000Z",
        "now": "2026-01-06T00:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();
    let other = sandbox.run(json!({
        "op": "add",
        "kind": "anomaly",
        "title": "other ticket",
        "ticket": "t-2",
        "now": "2026-01-01T00:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();
    let todo = sandbox.run(json!({
        "op": "add",
        "kind": "todo",
        "title": "same ticket but a todo",
        "ticket": "t-1",
        "now": "2026-01-01T00:00:00.000Z",
    }))["id"]
        .as_str()
        .unwrap()
        .to_string();

    let settled = sandbox.run(json!({
        "op": "auto-ticket",
        "ticket": "t-1",
        "before": "2026-01-03T00:00:00.000Z",
        "reason": "ticket-succeeded",
        "now": "2026-01-04T00:00:00.000Z",
    }));
    assert_eq!(settled["updated"], json!(2));
    let mut settled_ids = settled["ids"].as_array().unwrap().clone();
    settled_ids.sort_by_key(|value| value.as_str().unwrap().to_string());
    let mut expected_ids = vec![json!(older), json!(recorded_late)];
    expected_ids.sort_by_key(|value| value.as_str().unwrap().to_string());
    assert_eq!(settled_ids, expected_ids);
    let get =
        |id: &str| sandbox.run(json!({ "op": "get", "id": id, "now": "2026-01-05T00:00:00.000Z" }));
    assert_eq!(get(&older)["status"], json!("auto"));
    assert_eq!(get(&recorded_late)["status"], json!("auto"));
    assert_eq!(get(&newer)["status"], json!("open"));
    assert_eq!(get(&other)["status"], json!("open"));
    assert_eq!(get(&todo)["status"], json!("open"));

    // Without before, the remaining open anomaly of the ticket settles too; nothing else changes.
    let settled = sandbox
        .run(json!({ "op": "auto-ticket", "ticket": "t-1", "now": "2026-01-05T01:00:00.000Z" }));
    assert_eq!(settled["updated"], json!(1));
    assert_eq!(get(&newer)["status"], json!("auto"));
    assert_eq!(get(&other)["status"], json!("open"));
    assert_eq!(get(&todo)["status"], json!("open"));
}

#[test]
fn legacy_two_state_lines_are_still_readable() {
    let sandbox = Sandbox::new();
    fs::create_dir_all(mailbox::box_dir(&sandbox.root_text())).unwrap();
    let lines = [
        json!({
            "id": "box-legacy-open",
            "kind": "anomaly",
            "status": "open",
            "title": "old open anomaly",
            "detail": "",
            "createdAt": "2025-01-01T00:00:00.000Z",
        }),
        json!({
            "id": "box-legacy-resolved",
            "kind": "anomaly",
            "status": "resolved",
            "title": "old resolved anomaly",
            "detail": "",
            "resolvedAt": "2025-01-01T00:00:00.000Z",
            "createdAt": "2025-01-01T00:00:00.000Z",
        }),
        json!({
            "id": "box-legacy-todo",
            "kind": "todo",
            "status": "open",
            "title": "old todo",
            "createdAt": "2025-01-01T00:00:00.000Z",
        }),
    ];
    let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
    fs::write(sandbox.box_file(), text).unwrap();

    let listed = sandbox.run(json!({
        "op": "list",
        "status": "all",
        "now": "2025-01-02T00:00:00.000Z",
    }));
    assert_eq!(listed["returned"], json!(3));
    let resolved = sandbox.run(json!({ "op": "get", "id": "box-legacy-resolved" }));
    assert_eq!(resolved["status"], json!("resolved"));

    // The old open anomaly accepts the new read state without a migration.
    let expected = revision(&sandbox, "box-legacy-open");
    let read = sandbox.run(
        json!({ "op": "set", "id": "box-legacy-open", "status": "read", "expected": expected }),
    );
    assert_eq!(read["entry"]["status"], json!("read"));
    let report = sandbox.run(json!({ "op": "remind", "now": "2025-01-02T00:00:00.000Z" }));
    assert_eq!(
        report["new"],
        json!(1),
        "the todo is still the only open entry"
    );
    assert_eq!(report["unresolvedAnomalies"], json!(0));
}

#[test]
fn concurrent_adds_both_land() {
    let sandbox = Sandbox::new();
    let root = sandbox.root_text().to_string();
    let mut handles = Vec::new();
    for index in 0..2 {
        let root = root.clone();
        handles.push(std::thread::spawn(move || {
            let reply: BoxRequest = serde_json::from_value(json!({
                "root": root,
                "op": "add",
                "kind": "anomaly",
                "title": format!("thread {index}"),
            }))
            .unwrap();
            mailbox::run(&root, &reply.op)
        }));
    }
    for handle in handles {
        handle.join().unwrap().expect("both adds succeed");
    }
    let entries = sandbox.lines();
    assert_eq!(
        entries.len(),
        2,
        "the lock must serialize the read-modify-write"
    );
    let ids: Vec<&str> = entries
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert_ne!(ids[0], ids[1], "ids are unique per entry");
}

#[test]
fn resolve_rejects_a_stale_expected_revision_and_names_the_current_state() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "two resolvers")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let old = revision(&sandbox, &id);
    let now = "2026-01-02T00:00:00.000Z";
    let first = sandbox.run(json!({
        "op": "resolve", "id": &id, "status": "read", "expected": old, "now": now,
    }));
    assert_eq!(first["entry"]["status"], json!("read"));

    let error = sandbox.run_err(json!({
        "op": "resolve", "id": &id, "status": "resolved", "expected": old,
    }));
    assert_eq!(error.code, "conflict");
    assert!(
        error.message.contains("current status: 'read'"),
        "the conflict must name the current state: {}",
        error.message
    );
    assert!(error.message.contains("nothing was written"), "{}", error.message);
    let stored = sandbox.run(json!({ "op": "get", "id": &id }));
    assert_eq!(stored["status"], json!("read"));
    assert!(stored.get("resolvedAt").is_none());
}

#[test]
fn reopen_rejects_a_stale_expected_revision_and_writes_nothing() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "stale reopen")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let old = revision(&sandbox, &id);
    set(&sandbox, &id, "resolved");
    let error = sandbox.run_err(json!({
        "op": "reopen", "id": &id, "expected": old,
    }));
    assert_eq!(error.code, "conflict");
    assert!(error.message.contains("current status: 'resolved'"), "{}", error.message);
    let stored = sandbox.run(json!({ "op": "get", "id": &id }));
    assert_eq!(stored["status"], json!("resolved"));
    assert!(stored.get("reopenedAt").is_none(), "the stale reopen must not write");
}

#[test]
fn resolve_without_an_expected_revision_keeps_the_old_unconditional_behaviour() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "legacy caller")["id"]
        .as_str()
        .unwrap()
        .to_string();
    // Another writer moves the entry first; a caller that omits `expected` still wins, exactly as
    // before this contract change. This is the compatibility half of the optional field.
    set(&sandbox, &id, "read");
    let resolved = sandbox.run(json!({ "op": "resolve", "id": &id }));
    assert_eq!(resolved["entry"]["status"], json!("resolved"));
    assert_eq!(resolved["changed"], json!(true));
    let reopened = sandbox.run(json!({ "op": "reopen", "id": &id }));
    assert_eq!(reopened["entry"]["status"], json!("open"));
}

#[test]
fn concurrent_resolves_with_the_same_revision_have_one_winner() {
    let sandbox = Sandbox::new();
    let id = add(&sandbox, "anomaly", "concurrent resolve")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let expected = revision(&sandbox, &id);
    let root = sandbox.root_text();
    let (first, second) = std::thread::scope(|scope| {
        let spawn = |status: &'static str, now: &'static str| {
            let root = root.clone();
            let id = id.clone();
            let expected = expected.clone();
            scope.spawn(move || {
                let request: BoxRequest = request(json!({
                    "root": root,
                    "op": "resolve",
                    "id": id,
                    "status": status,
                    "expected": expected,
                    "now": now,
                }))
                .unwrap();
                mailbox::run(&request.root, &request.op)
            })
        };
        let first = spawn("resolved", "2026-01-02T00:00:00.000Z");
        let second = spawn("resolved", "2026-01-02T00:00:01.000Z");
        (first.join().unwrap(), second.join().unwrap())
    });
    let winners = [&first, &second].iter().filter(|result| result.is_ok()).count();
    let conflicts = [&first, &second].iter().filter(|result| {
        result.as_ref().err().map(|error| error.code.as_str()) == Some("conflict")
    }).count();
    assert_eq!((winners, conflicts), (1, 1), "first={first:?} second={second:?}");
    let stored = sandbox.run(json!({ "op": "get", "id": &id }));
    assert_eq!(stored["status"], json!("resolved"));
}

#[test]
fn add_records_an_optional_actor_and_old_entries_without_one_stay_readable() {
    let sandbox = Sandbox::new();
    let with_actor = sandbox.run(json!({
        "op": "add", "kind": "anomaly", "title": "actor recorded", "actor": "subspv:tools/alpha",
    }));
    assert_eq!(with_actor["actor"], json!("subspv:tools/alpha"));
    let without_actor = add(&sandbox, "anomaly", "legacy writer");
    assert!(without_actor.get("actor").is_none(), "the field stays optional");
    assert_eq!(
        sandbox.run(json!({ "op": "get", "id": without_actor["id"] }))["actor"],
        Value::Null
    );

    // A file written before this field existed keeps working: put a real old line on disk and read it.
    let legacy_id = "box-1-0123456789abcdef";
    let path = sandbox.box_file();
    let mut text = fs::read_to_string(&path).unwrap();
    text.push_str(&format!(
        "{}\n",
        serde_json::to_string(&json!({
            "id": legacy_id,
            "kind": "anomaly",
            "status": "open",
            "title": "written by an older release",
            "detail": "",
            "createdAt": "2025-01-01T00:00:00.000Z",
        }))
        .unwrap()
    ));
    fs::write(&path, text).unwrap();
    let legacy = sandbox.run(json!({ "op": "get", "id": legacy_id }));
    assert_eq!(legacy["title"], json!("written by an older release"));
    assert!(legacy.get("actor").is_none(), "an old entry has no actor and still reads");
}

#[test]
fn repeated_same_ticket_anomalies_merge_inside_the_window_only() {
    let sandbox = Sandbox::new();
    let add = |now: &str, ticket: Option<&str>, kind: &str| {
        let mut request = json!({
            "op": "add",
            "kind": kind,
            "title": "job failed",
            "project": "tools/alpha",
            "now": now,
        });
        if let Some(ticket) = ticket {
            request["ticket"] = json!(ticket);
        }
        sandbox.run(request)
    };

    let first = add("2026-02-01T00:00:00.000Z", Some("t-merge"), "anomaly");
    let second = add("2026-02-01T01:00:00.000Z", Some("t-merge"), "anomaly");
    assert_eq!(second["id"], first["id"]);
    assert_eq!(second["count"], json!(2));
    assert_eq!(second["lastAt"], json!("2026-02-01T01:00:00.000Z"));
    assert_eq!(second["merged"], json!(true));
    assert_eq!(second["createdAt"], first["createdAt"], "the first report stays canonical");

    // The window slides from the last occurrence: 20 h later is still the same entry.
    let third = add("2026-02-01T21:00:00.000Z", Some("t-merge"), "anomaly");
    assert_eq!(third["id"], first["id"]);
    assert_eq!(third["count"], json!(3));

    // 25 h of silence starts a new entry.
    let fourth = add("2026-02-03T00:00:00.000Z", Some("t-merge"), "anomaly");
    assert_ne!(fourth["id"], first["id"]);
    assert_eq!(fourth["count"], json!(null), "a fresh entry has no count yet");

    // A todo, a ticket-less anomaly and a different ticket never merge into it.
    let todo = add("2026-02-03T00:10:00.000Z", Some("t-merge"), "todo");
    assert_ne!(todo["id"], fourth["id"]);
    let no_ticket = add("2026-02-03T00:20:00.000Z", None, "anomaly");
    assert_eq!(no_ticket["count"], json!(null));
    let other = add("2026-02-03T00:30:00.000Z", Some("t-other"), "anomaly");
    assert_eq!(other["count"], json!(null));

    // The stored lines carry the merge fields; `merged` is a response-only flag.
    let stats = sandbox.run(json!({ "op": "stats", "now": "2026-02-03T01:00:00.000Z" }));
    assert_eq!(stats["occurrences"], json!(7), "3 + 1 + 1 + 1 + 1 occurrences across five entries");
    let listed = sandbox.run(json!({ "op": "list", "status": "all", "now": "2026-02-03T01:00:00.000Z" }));
    let merged = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == first["id"])
        .unwrap();
    assert_eq!(merged["count"], json!(3));
    assert_eq!(merged["lastAt"], json!("2026-02-01T21:00:00.000Z"));
    assert_eq!(merged.get("merged"), None, "merged is never stored");
}

#[test]
fn a_merge_requires_the_same_non_empty_project() {
    let sandbox = Sandbox::new();
    let add = |now: &str, ticket: &str, project: Option<&str>| {
        let mut request = json!({
            "op": "add",
            "kind": "anomaly",
            "title": "job failed",
            "ticket": ticket,
            "now": now,
        });
        if let Some(project) = project {
            request["project"] = json!(project);
        }
        sandbox.run(request)
    };

    // The same ticket string in two projects is two facts, not one repeating.
    let alpha = add("2026-02-01T00:00:00.000Z", "same-1", Some("tools/a"));
    let beta = add("2026-02-01T01:00:00.000Z", "same-1", Some("tools/b"));
    assert_ne!(beta["id"], alpha["id"], "a different project never merges");
    assert_eq!(beta["count"], json!(null));

    // The same project still merges, and the project stays part of the canonical entry.
    let alpha_again = add("2026-02-01T02:00:00.000Z", "same-1", Some("tools/a"));
    assert_eq!(alpha_again["id"], alpha["id"]);
    assert_eq!(alpha_again["count"], json!(2));
    assert_eq!(alpha_again["project"], json!("tools/a"));

    // A project-less row is the conservative case: it never merges, and nothing merges into it.
    let no_project = add("2026-02-01T03:00:00.000Z", "same-1", None);
    let no_project_again = add("2026-02-01T04:00:00.000Z", "same-1", None);
    assert_ne!(no_project_again["id"], no_project["id"], "two project-less rows stay separate");
    assert_eq!(no_project_again["count"], json!(null));
    // Past alpha's 2 h window, so this is a fresh row rather than a merge into alpha; the recent
    // project-less row is skipped because it has no project.
    let with_project = add("2026-02-03T00:00:00.000Z", "same-1", Some("tools/a"));
    assert_ne!(with_project["id"], no_project["id"], "a project-less candidate is never merged into");
    assert_ne!(with_project["id"], alpha["id"], "alpha's window closed, so this is fresh");
}

#[test]
fn a_merge_keeps_every_assignment_and_reopens_a_read_entry() {
    let sandbox = Sandbox::new();
    let add = |now: &str, title: &str, assignment: &str| {
        sandbox.run(json!({
            "op": "add",
            "kind": "anomaly",
            "title": title,
            "project": "tools/alpha",
            "ticket": "t-assign",
            "assignment": assignment,
            "now": now,
        }))
    };
    let first = add("2026-02-01T00:00:00.000Z", "first failure", "a-1");
    let reminded = sandbox.run(json!({ "op": "remind", "now": "2026-02-01T00:00:00.000Z" }));
    assert_eq!(reminded["new"], json!(1), "the first occurrence reminds once");
    let id = first["id"].as_str().unwrap().to_string();
    sandbox.run(json!({
        "op": "resolve", "id": &id, "status": "read", "now": "2026-02-01T00:30:00.000Z",
    }));

    let second = add("2026-02-01T01:00:00.000Z", "second failure", "a-2");
    assert_eq!(second["id"], first["id"]);
    assert_eq!(second["count"], json!(2));
    assert_eq!(second["assignment"], json!("a-1"), "the first assignment stays canonical");
    assert_eq!(second["lastAssignment"], json!("a-2"));
    assert_eq!(second["assignments"], json!(["a-1", "a-2"]));
    assert_eq!(second["status"], json!("open"), "a recurrence reopens a read entry");
    assert_eq!(second["reopenedBy"], json!("merge"));
    assert_eq!(
        second["reopenedAt"],
        json!("2026-02-01T01:00:00.000Z")
    );

    // Both assignments can still find their own card, and the reopened entry reminds again.
    let by_second = sandbox.run(json!({
        "op": "search", "query": "a-2", "status": "all", "now": "2026-02-01T01:00:00.000Z",
    }));
    assert_eq!(by_second["entries"][0]["id"], first["id"]);
    let again = sandbox.run(json!({ "op": "remind", "now": "2026-02-01T01:00:00.000Z" }));
    assert_eq!(again["new"], json!(1), "the reopened recurrence is reported again");
    assert_eq!(again["unresolvedAnomalies"], json!(1));
}

#[test]
fn a_stale_revision_after_a_merge_says_the_entry_was_merged() {
    let sandbox = Sandbox::new();
    let first = sandbox.run(json!({
        "op": "add", "kind": "anomaly", "title": "flapping job",
        "project": "tools/alpha", "ticket": "t-conflict", "now": "2026-02-01T00:00:00.000Z",
    }));
    let id = first["id"].as_str().unwrap().to_string();
    let stale = sandbox.run(json!({
        "op": "get", "id": &id, "now": "2026-02-01T00:30:00.000Z",
    }))["revision"]
        .as_str()
        .unwrap()
        .to_string();
    sandbox.run(json!({
        "op": "add", "kind": "anomaly", "title": "flapping job again",
        "project": "tools/alpha", "ticket": "t-conflict", "now": "2026-02-01T01:00:00.000Z",
    }));

    let error = sandbox.run_err(json!({
        "op": "resolve", "id": &id, "expected": stale, "now": "2026-02-01T01:00:00.000Z",
    }));
    assert_eq!(error.code, "conflict");
    assert!(
        error.message.contains("current status: 'open'"),
        "{}",
        error.message
    );
    assert!(
        error.message.contains("2 merged occurrences"),
        "the conflict explains the merge instead of only the unchanged status: {}",
        error.message
    );
    assert!(error.message.contains("nothing was written"), "{}", error.message);
}

#[test]
fn a_merge_without_a_canonical_assignment_still_records_the_new_one() {
    let sandbox = Sandbox::new();
    let first = sandbox.run(json!({
        "op": "add", "kind": "anomaly", "title": "no assignment yet",
        "project": "tools/alpha", "ticket": "t-noassign",
        "now": "2026-02-01T00:00:00.000Z",
    }));
    assert_eq!(first.get("assignment"), None, "the first report has no assignment");
    let merged = sandbox.run(json!({
        "op": "add", "kind": "anomaly", "title": "assignment appears",
        "project": "tools/alpha", "ticket": "t-noassign", "assignment": "a-9",
        "now": "2026-02-01T01:00:00.000Z",
    }));
    assert_eq!(merged["id"], first["id"]);
    assert_eq!(merged.get("assignment"), None, "the canonical field stays absent");
    assert_eq!(merged["assignments"], json!(["a-9"]));
    assert_eq!(merged["lastAssignment"], json!("a-9"));
    let found = sandbox.run(json!({
        "op": "search", "query": "a-9", "status": "all", "now": "2026-02-01T02:00:00.000Z",
    }));
    assert_eq!(found["entries"][0]["id"], first["id"]);

    // An occurrence with no assignment still counts and keeps the last assignment name.
    let third = sandbox.run(json!({
        "op": "add", "kind": "anomaly", "title": "no assignment again",
        "project": "tools/alpha", "ticket": "t-noassign",
        "now": "2026-02-01T02:00:00.000Z",
    }));
    assert_eq!(third["count"], json!(3));
    assert_eq!(third["assignments"], json!(["a-9"]));
    assert_eq!(third["lastAssignment"], json!("a-9"));
}

#[test]
fn the_assignment_history_is_capped_but_keeps_the_canonical_and_newest_ids() {
    let sandbox = Sandbox::new();
    let first = sandbox.run(json!({
        "op": "add", "kind": "anomaly", "title": "flapping job",
        "project": "tools/alpha", "ticket": "t-cap", "assignment": "a-0",
        "now": "2026-02-01T00:00:00.000Z",
    }));
    for index in 1..70_u32 {
        let at = format!("2026-02-01T{:02}:{:02}:00.000Z", index / 60, index % 60);
        sandbox.run(json!({
            "op": "add", "kind": "anomaly", "title": "flapping job again",
            "project": "tools/alpha", "ticket": "t-cap", "assignment": format!("a-{index}"),
            "now": at,
        }));
    }
    let listed = sandbox.run(json!({
        "op": "get", "id": first["id"], "now": "2026-02-01T01:30:00.000Z",
    }));
    assert_eq!(listed["count"], json!(70));
    let assignments = listed["assignments"].as_array().unwrap();
    assert_eq!(assignments.len(), 64, "canonical plus newest 63");
    assert_eq!(assignments[0], json!("a-0"), "the canonical id is kept");
    assert_eq!(assignments[63], json!("a-69"), "the newest id is kept");
    assert_eq!(assignments[1], json!("a-7"), "the oldest non-canonical ids are dropped");
    assert_eq!(listed["lastAssignment"], json!("a-69"));
}

#[test]
fn concurrent_same_ticket_adds_still_merge_into_one_counted_entry() {
    let sandbox = Sandbox::new();
    let root = sandbox.root_text().to_string();
    let mut handles = Vec::new();
    for index in 0..16 {
        let root = root.clone();
        handles.push(std::thread::spawn(move || {
            let reply: BoxRequest = serde_json::from_value(json!({
                "root": root,
                "op": "add",
                "kind": "anomaly",
                "title": "concurrent flapping job",
                "project": "tools/alpha",
                "ticket": "t-concurrent-merge",
                "assignment": format!("a-{index}"),
                "now": "2026-02-01T00:00:00.000Z",
            }))
            .unwrap();
            mailbox::run(&root, &reply.op)
        }));
    }
    for handle in handles {
        handle.join().unwrap().expect("every concurrent add succeeds");
    }
    let entries = sandbox.lines();
    assert_eq!(entries.len(), 1, "the lock serializes every merge");
    assert_eq!(entries[0]["count"], json!(16), "sixteen occurrences, one line");
    let assignments = entries[0]["assignments"].as_array().unwrap();
    assert_eq!(assignments.len(), 16, "every assignment keeps its identity");
    for index in 0..16 {
        let wanted = format!("a-{index}");
        assert!(
            assignments
                .iter()
                .any(|value| value.as_str() == Some(wanted.as_str())),
            "assignment {wanted} is still findable"
        );
    }
}
