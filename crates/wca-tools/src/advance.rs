//! Read-side advancement of the dispatch ledger.
//!
//! The ledger is the index: every tick reads its rows, follows each row to its evidence source
//! (superagent's `orchestrator.sqlite` for worker dispatches, and `subspv/state.json` plus the
//! subspv task files/outbox for subspv dispatches), and applies only the transitions the evidence
//! proves. Evidence is read-only: this module never writes another program's database or files.
//!
//! Unknown values, missing fields, ambiguous matches and malformed evidence never guess and never
//! abort the pass: that row simply does not move, and the other rows still advance. Each row's
//! write is its own `BEGIN IMMEDIATE` transaction (`store::apply_evidence`), so concurrent pollers
//! cannot double-advance a row.

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::Error;
use crate::model::{Evidence, DONE, FAILED};
use crate::store;

/// `wca-tools advance` input: the absolute state dirs whose superagent/subspv stores are searched.
/// A missing or unreadable state dir is skipped so one deployment's broken store cannot block
/// another's rows.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdvanceInput {
    #[serde(default)]
    pub state_dirs: Vec<String>,
    /// Optional superagent runtime event jsonl; its cursor lives in the ledger's `kv` table.
    #[serde(default)]
    pub event_log: Option<String>,
}

/// One row the pass changed: its state, its newly linked ticket id, or both.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdvancedRow {
    pub id: String,
    pub from: String,
    pub to: String,
    pub ticket_id: Option<String>,
}

/// One source-level or per-row failure; the rest of the pass still runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdvanceError {
    pub state_dir: String,
    pub message: String,
}

/// What this pass did with the optional event log. `consumed` counts the new known event facts this
/// run consumed: complete, parseable lines with a known kind, including events delivered after a reset
/// read. Lines skipped by the dedupe ring, unknown kinds, ignored objects and malformed lines do not
/// count. `cursor` is what is persisted under `event_log.cursor` after the pass, or `None` when no
/// cursor is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EventLogReport {
    pub consumed: usize,
    pub cursor: Option<crate::event_log::CursorSummary>,
}

/// The success payload of `wca-tools advance`.
#[derive(Debug, Clone, Default, Serialize)]
pub struct AdvanceResult {
    pub advanced: Vec<AdvancedRow>,
    pub errors: Vec<AdvanceError>,
    /// `Some` when the input carried an event_log path, `None` when it did not. Serialized as an
    /// explicit `null` in the CLI response when absent.
    pub event_log: Option<EventLogReport>,
}

struct Row {
    id: String,
    target: String,
    state: String,
    ticket_id: Option<String>,
}

fn read_rows(connection: &Connection) -> Result<Vec<Row>, Error> {
    let mut statement = connection
        .prepare("SELECT id, target, state, ticket_id FROM dispatch ORDER BY rowid")
        .map_err(|error| Error::storage(format!("cannot read the dispatch ledger: {error}")))?;
    let rows = statement
        .query_map([], |row| {
            Ok(Row {
                id: row.get(0)?,
                target: row.get(1)?,
                state: row.get(2)?,
                ticket_id: row.get(3)?,
            })
        })
        .map_err(|error| Error::storage(format!("cannot read the dispatch ledger: {error}")))?;
    let mut collected = Vec::new();
    for row in rows {
        collected.push(row.map_err(|error| {
            Error::storage(format!("cannot read the dispatch ledger: {error}"))
        })?);
    }
    Ok(collected)
}

fn push_error(errors: &mut Vec<AdvanceError>, state_dir: &Path, message: impl Into<String>) {
    errors.push(AdvanceError {
        state_dir: state_dir.to_string_lossy().into_owned(),
        message: message.into(),
    });
}

fn non_empty_text(value: &Value, key: &str) -> bool {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(|text| !text.trim().is_empty())
        .unwrap_or(false)
}

fn is_true(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false) == true
}

/// Read the evidence for worker rows from each state dir's `orchestrator.sqlite`. A dispatch id is
/// matched through `value.mandate.basis.scope.queueId`; one unique matching ticket is required.
fn collect_worker_evidence(
    needed: &BTreeSet<String>,
    state_dirs: &[PathBuf],
    errors: &mut Vec<AdvanceError>,
) -> HashMap<String, (String, Evidence)> {
    if needed.is_empty() {
        return HashMap::new();
    }
    // dispatch id -> (state dir, ticket id) -> ticket value. The state dir is part of the key so
    // the same ticket id in two deployments is ambiguous instead of silently overwriting one another.
    let mut matches: HashMap<String, HashMap<(String, String), Value>> = HashMap::new();

    for state_dir in state_dirs {
        let database = state_dir.join("orchestrator.sqlite");
        if !database.is_file() {
            continue;
        }
        let connection =
            match Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY) {
                Ok(connection) => connection,
                Err(error) => {
                    push_error(
                        errors,
                        state_dir,
                        format!("cannot open orchestrator.sqlite read-only: {error}"),
                    );
                    continue;
                }
            };
        let _ = connection.busy_timeout(Duration::from_millis(5000));
        let mut statement = match connection.prepare("SELECT id, value FROM ticket") {
            Ok(statement) => statement,
            Err(error) => {
                push_error(
                    errors,
                    state_dir,
                    format!("cannot read the ticket table: {error}"),
                );
                continue;
            }
        };
        let rows = match statement.query_map([], |row| {
            let id: String = row.get(0)?;
            let value: Option<String> = row.get(1)?;
            Ok((id, value))
        }) {
            Ok(rows) => rows,
            Err(error) => {
                push_error(
                    errors,
                    state_dir,
                    format!("cannot read the ticket table: {error}"),
                );
                continue;
            }
        };
        for row in rows {
            let (ticket_id, raw) = match row {
                Ok(row) => row,
                Err(error) => {
                    push_error(
                        errors,
                        state_dir,
                        format!("cannot read a ticket row: {error}"),
                    );
                    break;
                }
            };
            let Some(raw) = raw else { continue };
            let Ok(value) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(dispatch_id) = value
                .pointer("/mandate/basis/scope/queueId")
                .and_then(Value::as_str)
            else {
                continue;
            };
            if !needed.contains(dispatch_id) {
                continue;
            }
            let ticket_id = ticket_id.trim();
            if ticket_id.is_empty() {
                continue;
            }
            matches.entry(dispatch_id.to_string()).or_default().insert(
                (
                    state_dir.to_string_lossy().into_owned(),
                    ticket_id.to_string(),
                ),
                value.clone(),
            );
        }
    }

    let mut evidence = HashMap::new();
    for (dispatch_id, candidates) in matches {
        // Two tickets claiming the same dispatch is ambiguous evidence: leave the row untouched.
        if candidates.len() != 1 {
            continue;
        }
        let Some(((state_dir, ticket_id), value)) = candidates.into_iter().next() else {
            continue;
        };
        evidence.insert(
            dispatch_id,
            (state_dir, worker_evidence(&ticket_id, &value)),
        );
    }
    evidence
}

fn worker_evidence(ticket_id: &str, value: &Value) -> Evidence {
    let running = value
        .get("assignments")
        .and_then(Value::as_array)
        .map(|assignments| {
            assignments.iter().any(|assignment| {
                let started = assignment
                    .get("startedAt")
                    .and_then(Value::as_str)
                    .map(|text| !text.trim().is_empty())
                    .unwrap_or(false);
                let state = assignment.get("state").and_then(Value::as_str);
                started || state == Some("running")
            })
        })
        .unwrap_or(false);

    let outcome = value
        .pointer("/ended/outcome")
        .and_then(Value::as_str)
        .map(str::trim);
    let terminal = match outcome {
        Some("completed") | Some("merged") => Some(DONE),
        Some("stopped") | Some("dropped") | Some("closed") => Some(FAILED),
        _ => None,
    };

    let mut note = format!("worker ticket {ticket_id}");
    if let Some(outcome) = outcome.filter(|text| !text.is_empty()) {
        note.push_str(&format!(" ended with outcome {outcome}"));
    } else {
        note.push_str(" exists");
    }
    if running {
        note.push_str(", an assignment started");
    }
    Evidence {
        accepted: true,
        running,
        terminal,
        ticket_id: Some(ticket_id.to_string()),
        note,
    }
}

fn parse_subspv_state(value: &str) -> Option<&'static str> {
    match value.trim() {
        "queued-to-subspv" => Some("queued-to-subspv"),
        "waiting-slot" => Some("waiting-slot"),
        "processing" => Some("processing"),
        "done" => Some("done"),
        _ => None,
    }
}

fn state_rank(state: &str) -> u8 {
    match state {
        "queued-to-subspv" | "waiting-slot" => 1,
        "processing" => 2,
        "done" => 3,
        _ => 0,
    }
}

#[derive(Debug, Default)]
struct SubspvEvidence {
    /// A known state in the shared ledger `state.json` proves the task was accepted.
    ledger_state: Option<&'static str>,
    /// A known state on the task file `done/<id>.json` / `pending/<id>.json`.
    file_state: Option<&'static str>,
    entry_unknown_state: bool,
    claimed_at: bool,
    report_at: bool,
    failed_at: bool,
    ended_at: bool,
    released_at: bool,
    released_by: bool,
    synthetic: bool,
    real_report: bool,
    synthetic_report: bool,
}

impl SubspvEvidence {
    fn merge_timestamp_flags(&mut self, value: &Value) {
        self.claimed_at |= non_empty_text(value, "claimedAt");
        self.report_at |= non_empty_text(value, "reportAt");
        self.failed_at |= non_empty_text(value, "failedAt");
        self.ended_at |= non_empty_text(value, "endedAt");
        self.released_at |= non_empty_text(value, "releasedAt");
        self.released_by |= non_empty_text(value, "releasedBy");
        self.synthetic |= is_true(value, "synthetic");
    }

    fn merge_file(&mut self, value: &Value) {
        if let Some(state) = value.get("state").and_then(Value::as_str) {
            match parse_subspv_state(state) {
                Some(known) => {
                    if self
                        .file_state
                        .map(|current| state_rank(known) >= state_rank(current))
                        .unwrap_or(true)
                    {
                        self.file_state = Some(known);
                    }
                }
                None if !state.trim().is_empty() => self.entry_unknown_state = true,
                None => {}
            }
        }
        self.merge_timestamp_flags(value);
    }

    fn into_evidence(self) -> Option<Evidence> {
        // Prefer the shared ledger's state; a task file can fill in when the ledger has no entry.
        let state = self.ledger_state.or(self.file_state);
        // A task entry whose state is an unknown value is not used for acceptance on its own; known
        // evidence (a report, a known task-file state) can still prove the row.
        if self.entry_unknown_state
            && state.is_none()
            && !self.real_report
            && !self.synthetic_report
        {
            return None;
        }
        let accepted = state.is_some() || self.real_report || self.synthetic_report;
        let running = state == Some("processing") || self.claimed_at;
        let reported = self.real_report || self.report_at;
        // Explicit failure evidence beats a report: failedAt, a release (subspv stop), and a
        // host-synthetic close all mean the task did not deliver a real report. A done state with
        // neither reportAt nor a real report is the consumer's closed-without-report path, so it
        // cannot be left running forever.
        let explicit_failure = self.failed_at || self.released_at || self.released_by;
        let ended_without_report = self.ended_at && !reported;
        let terminal = if explicit_failure {
            Some(FAILED)
        } else if reported {
            Some(DONE)
        } else if self.synthetic
            || self.synthetic_report
            || state == Some("done")
            || ended_without_report
        {
            Some(FAILED)
        } else {
            None
        };
        if !accepted && terminal.is_none() {
            return None;
        }
        let mut note = String::from("subspv task");
        if let Some(state) = state {
            note.push_str(&format!(" state {state}"));
        }
        if self.claimed_at {
            note.push_str(", claimed");
        }
        if self.report_at || self.real_report {
            note.push_str(", report received");
        }
        if self.failed_at {
            note.push_str(", failedAt recorded");
        }
        if self.released_at || self.released_by {
            note.push_str(", released without a report");
        }
        if self.synthetic || self.synthetic_report || (state == Some("done") && !reported) {
            note.push_str(", ended without a report");
        }
        Some(Evidence {
            accepted,
            running,
            terminal,
            ticket_id: None,
            note,
        })
    }
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-')
        })
}

fn read_json_object(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    match serde_json::from_str::<Value>(&text) {
        Ok(value) if value.is_object() => Some(value),
        _ => None,
    }
}

fn subspv_entry<'a>(
    map: &'a mut HashMap<String, (String, SubspvEvidence)>,
    id: &str,
    state_dir: &Path,
) -> &'a mut SubspvEvidence {
    &mut map
        .entry(id.to_string())
        .or_insert_with(|| {
            (
                state_dir.to_string_lossy().into_owned(),
                SubspvEvidence::default(),
            )
        })
        .1
}

fn collect_subspv_evidence(
    needed: &BTreeSet<String>,
    state_dirs: &[PathBuf],
    errors: &mut Vec<AdvanceError>,
) -> HashMap<String, (String, Evidence)> {
    if needed.is_empty() {
        return HashMap::new();
    }
    let mut aggregate: HashMap<String, (String, SubspvEvidence)> = HashMap::new();

    for state_dir in state_dirs {
        let subspv_dir = state_dir.join("subspv");
        // 1. The shared ledger `subspv/state.json`.
        let state_file = subspv_dir.join("state.json");
        if state_file.is_file() {
            match fs::read_to_string(&state_file) {
                Ok(text) => match serde_json::from_str::<Value>(&text) {
                    Ok(value) => {
                        if let Some(tasks) = value.get("tasks").and_then(Value::as_object) {
                            for (id, task) in tasks {
                                if !needed.contains(id) || !task.is_object() {
                                    continue;
                                }
                                let row = subspv_entry(&mut aggregate, id, state_dir);
                                if let Some(raw_state) = task.get("state").and_then(Value::as_str) {
                                    match parse_subspv_state(raw_state) {
                                        Some(known) => {
                                            if row
                                                .ledger_state
                                                .map(|current| {
                                                    state_rank(known) >= state_rank(current)
                                                })
                                                .unwrap_or(true)
                                            {
                                                row.ledger_state = Some(known);
                                            }
                                        }
                                        None if !raw_state.trim().is_empty() => {
                                            row.entry_unknown_state = true;
                                        }
                                        None => {}
                                    }
                                }
                                row.merge_timestamp_flags(task);
                            }
                        }
                    }
                    Err(error) => push_error(
                        errors,
                        state_dir,
                        format!("cannot parse subspv/state.json: {error}"),
                    ),
                },
                Err(error) => push_error(
                    errors,
                    state_dir,
                    format!("cannot read subspv/state.json: {error}"),
                ),
            }
        }

        // 2. The task file itself carries claimedAt/failedAt and the processing state.
        for id in needed {
            let row = subspv_entry(&mut aggregate, id, state_dir);
            if !safe_id(id) {
                continue;
            }
            for directory in ["done", "pending"] {
                let path = subspv_dir.join(directory).join(format!("{id}.json"));
                if !path.is_file() {
                    continue;
                }
                match read_json_object(&path) {
                    Some(task) => row.merge_file(&task),
                    None => push_error(
                        errors,
                        state_dir,
                        format!("cannot parse subspv {directory}/{id}.json"),
                    ),
                }
            }
        }

        // 3. The outbox reports (`outbox/*.json` and `outbox/read/*.json`).
        for directory in [
            subspv_dir.join("outbox"),
            subspv_dir.join("outbox").join("read"),
        ] {
            let Ok(entries) = fs::read_dir(&directory) else {
                continue;
            };
            for file in entries.flatten() {
                let path = file.path();
                if !path.is_file()
                    || path.extension().and_then(|value| value.to_str()) != Some("json")
                {
                    continue;
                }
                let Some(message) = read_json_object(&path) else {
                    continue;
                };
                if message.get("kind").and_then(Value::as_str) != Some("report") {
                    continue;
                }
                let Some(task_id) = message.get("taskId").and_then(Value::as_str) else {
                    continue;
                };
                if !needed.contains(task_id) {
                    continue;
                }
                let row = subspv_entry(&mut aggregate, task_id, state_dir);
                if is_true(&message, "synthetic") {
                    row.synthetic_report = true;
                } else {
                    row.real_report = true;
                }
            }
        }
    }

    aggregate
        .into_iter()
        .filter_map(|(id, (state_dir, evidence))| {
            evidence
                .into_evidence()
                .map(|evidence| (id, (state_dir, evidence)))
        })
        .collect()
}

/// Advance every ledger row that the evidence in `input.state_dirs` proves. Only the ledger is
/// written; evidence sources are opened read-only.
pub fn advance(connection: &mut Connection, input: &AdvanceInput) -> Result<AdvanceResult, Error> {
    let rows = read_rows(connection)?;
    let mut needed_worker = BTreeSet::new();
    let mut needed_subspv = BTreeSet::new();
    for row in &rows {
        let terminal = row.state == DONE || row.state == FAILED;
        let has_ticket = row
            .ticket_id
            .as_deref()
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
        match row.target.as_str() {
            "worker" if !terminal || !has_ticket => {
                needed_worker.insert(row.id.clone());
            }
            "subspv" if !terminal => {
                needed_subspv.insert(row.id.clone());
            }
            _ => {}
        }
    }

    let mut state_dirs = Vec::new();
    let mut seen = BTreeSet::new();
    let mut result = AdvanceResult::default();
    if let Some(raw) = input.event_log.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let consumed = match crate::event_log::consume(connection, Path::new(raw)) {
            Ok(events) => events.len(),
            Err(error) => {
                result.errors.push(AdvanceError {
                    state_dir: raw.to_string(),
                    message: error.message,
                });
                0
            }
        };
        // Report the current stored cursor even when the log was missing or the read failed.
        // `consume` committed its cursor transaction before this read, so a concurrent `advance` may
        // make this summary newer than the pass above; the count and errors still describe this pass.
        let cursor = match crate::event_log::cursor_summary(connection) {
            Ok(cursor) => cursor,
            Err(error) => {
                result.errors.push(AdvanceError {
                    state_dir: raw.to_string(),
                    message: error.message,
                });
                None
            }
        };
        result.event_log = Some(EventLogReport { consumed, cursor });
    }

    for raw in &input.state_dirs {
        let path = PathBuf::from(raw.trim());
        if !path.is_absolute() {
            return Err(Error::invalid_path(format!(
                "state_dirs entries must be absolute paths, got {:?}",
                path.display()
            )));
        }
        if seen.insert(path.clone()) {
            state_dirs.push(path);
        }
    }

    let worker = collect_worker_evidence(&needed_worker, &state_dirs, &mut result.errors);
    let subspv = collect_subspv_evidence(&needed_subspv, &state_dirs, &mut result.errors);

    for row in &rows {
        let evidence = match row.target.as_str() {
            "worker" => worker.get(&row.id),
            "subspv" => subspv.get(&row.id),
            _ => None,
        };
        let Some((state_dir, evidence)) = evidence else {
            continue;
        };
        match store::apply_evidence(connection, &row.id, evidence) {
            Ok(Some(advanced)) => result.advanced.push(advanced),
            Ok(None) => {}
            Err(error) => result.errors.push(AdvanceError {
                state_dir: state_dir.clone(),
                message: format!("dispatch {}: {}", row.id, error.message),
            }),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{RegisterInput, ACCEPTED, DISPATCHED, RUNNING};
    use crate::store;
    use serde_json::json;

    fn register(connection: &mut Connection, id: &str, target: &str) {
        store::register(
            connection,
            &RegisterInput {
                id: id.to_string(),
                parent_id: None,
                actor: "operator".to_string(),
                target: target.to_string(),
                project: "tools/demo".to_string(),
                thread: "main".to_string(),
                ask: "do the thing".to_string(),
                ticket_id: None,
            },
        )
        .expect("register");
    }

    fn state_of(connection: &Connection, id: &str) -> (String, Option<String>) {
        connection
            .query_row(
                "SELECT state, ticket_id FROM dispatch WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("read dispatch")
    }

    fn temp_state() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp state dir")
    }

    fn write_ticket_db(state_dir: &Path, tickets: &[(&str, Value)]) {
        let database = state_dir.join("orchestrator.sqlite");
        let connection = Connection::open(&database).expect("open ticket db");
        connection
            .execute_batch("CREATE TABLE ticket(id TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .expect("create ticket table");
        for (id, value) in tickets {
            connection
                .execute(
                    "INSERT INTO ticket(id, value) VALUES (?1, ?2)",
                    rusqlite::params![id, value.to_string()],
                )
                .expect("insert ticket");
        }
    }

    fn run(connection: &mut Connection, dirs: &[&Path]) -> AdvanceResult {
        let input = AdvanceInput {
            state_dirs: dirs
                .iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
            event_log: None,
        };
        advance(connection, &input).expect("advance")
    }

    #[test]
    fn worker_rows_follow_ticket_creation_assignments_and_outcomes() {
        let mut ledger = store::open_in_memory().expect("memory ledger");
        register(&mut ledger, "worker-1", "worker");
        let state = temp_state();
        write_ticket_db(
            state.path(),
            &[(
                "ticket-1",
                json!({
                    "createdAt": "2026-12-15T00:00:00.000Z",
                    "mandate": {"basis": {"scope": {"queueId": "worker-1"}}},
                    "assignments": [{"id": "a1", "state": "pending"}]
                }),
            )],
        );

        let first = run(&mut ledger, &[state.path()]);
        assert_eq!(first.advanced.len(), 1);
        assert_eq!(first.advanced[0].from, DISPATCHED);
        assert_eq!(first.advanced[0].to, ACCEPTED);
        assert_eq!(first.advanced[0].ticket_id.as_deref(), Some("ticket-1"));
        assert_eq!(
            state_of(&ledger, "worker-1"),
            (ACCEPTED.to_string(), Some("ticket-1".to_string()))
        );

        // Change the fixture in place: the next tick walks accepted -> running.
        let database = Connection::open(state.path().join("orchestrator.sqlite")).unwrap();
        database
            .execute(
                "UPDATE ticket SET value = ?1 WHERE id = 'ticket-1'",
                [json!({
                    "mandate": {"basis": {"scope": {"queueId": "worker-1"}}},
                    "assignments": [{"id": "a1", "state": "running", "startedAt": "2026-12-15T00:00:01.000Z"}]
                })
                .to_string()],
            )
            .unwrap();
        drop(database);
        let second = run(&mut ledger, &[state.path()]);
        assert_eq!(second.advanced[0].from, ACCEPTED);
        assert_eq!(second.advanced[0].to, RUNNING);

        let database = Connection::open(state.path().join("orchestrator.sqlite")).unwrap();
        database
            .execute(
                "UPDATE ticket SET value = ?1 WHERE id = 'ticket-1'",
                [json!({
                    "mandate": {"basis": {"scope": {"queueId": "worker-1"}}},
                    "assignments": [{"id": "a1", "state": "ended", "startedAt": "2026-12-15T00:00:01.000Z", "endedAt": "2026-12-15T00:00:02.000Z"}],
                    "ended": {"at": "2026-12-15T00:00:02.000Z", "by": "executor", "outcome": "merged"}
                })
                .to_string()],
            )
            .unwrap();
        drop(database);
        let third = run(&mut ledger, &[state.path()]);
        assert_eq!(third.advanced[0].from, RUNNING);
        assert_eq!(third.advanced[0].to, DONE);

        // Idempotent: a terminal row is not scanned or changed again.
        let fourth = run(&mut ledger, &[state.path()]);
        assert!(fourth.advanced.is_empty());
        assert!(fourth.errors.is_empty());

        // Every state change has an event carrying the evidence note.
        let notes: Vec<String> = {
            let mut statement = ledger
                .prepare("SELECT note FROM event WHERE dispatch_id = 'worker-1' ORDER BY id")
                .unwrap();
            let rows = statement
                .query_map([], |row| row.get::<_, Option<String>>(0))
                .unwrap();
            rows.map(|row| row.unwrap().unwrap_or_default()).collect()
        };
        assert_eq!(notes.len(), 4); // registered + 3 transitions
        assert!(notes[1].contains("worker ticket ticket-1"));
        assert!(notes[3].contains("outcome merged"));
    }

    #[test]
    fn worker_failure_outcomes_and_unknown_values_do_not_guess() {
        for (outcome, expected) in [
            ("stopped", FAILED),
            ("dropped", FAILED),
            ("closed", FAILED),
            ("completed", DONE),
            ("weird-future-outcome", ""),
        ] {
            let mut ledger = store::open_in_memory().unwrap();
            register(&mut ledger, "worker-x", "worker");
            let state = temp_state();
            write_ticket_db(
                state.path(),
                &[(
                    "ticket-x",
                    json!({
                        "mandate": {"basis": {"scope": {"queueId": "worker-x"}}},
                        "assignments": [{"id": "a1", "state": "ended", "startedAt": "2026-12-15T00:00:01.000Z"}],
                        "ended": {"outcome": outcome}
                    }),
                )],
            );
            let result = run(&mut ledger, &[state.path()]);
            let (current, _) = state_of(&ledger, "worker-x");
            if expected.is_empty() {
                // The known running evidence still moves it, but the unknown outcome never guesses a terminal state.
                assert_eq!(current, RUNNING, "{outcome}");
                assert!(result.errors.is_empty());
            } else {
                assert_eq!(current, expected, "{outcome}");
            }
        }
    }

    #[test]
    fn ambiguous_or_absent_worker_tickets_leave_the_row_alone() {
        let mut ledger = store::open_in_memory().unwrap();
        register(&mut ledger, "worker-amb", "worker");
        register(&mut ledger, "worker-none", "worker");
        let state = temp_state();
        write_ticket_db(
            state.path(),
            &[
                (
                    "ticket-a",
                    json!({"mandate": {"basis": {"scope": {"queueId": "worker-amb"}}}}),
                ),
                (
                    "ticket-b",
                    json!({"mandate": {"basis": {"scope": {"queueId": "worker-amb"}}}}),
                ),
            ],
        );
        let result = run(&mut ledger, &[state.path()]);
        assert!(result.advanced.is_empty());
        assert_eq!(
            state_of(&ledger, "worker-amb"),
            (DISPATCHED.to_string(), None)
        );
        assert_eq!(
            state_of(&ledger, "worker-none"),
            (DISPATCHED.to_string(), None)
        );
    }

    #[test]
    fn subspv_rows_follow_ledger_state_task_files_and_outbox_reports() {
        let mut ledger = store::open_in_memory().unwrap();
        for id in [
            "s-queued",
            "s-processing",
            "s-report",
            "s-synthetic",
            "s-failed",
            "s-unknown",
        ] {
            register(&mut ledger, id, "subspv");
        }
        let state = temp_state();
        let subspv = state.path().join("subspv");
        fs::create_dir_all(subspv.join("outbox").join("read")).unwrap();
        fs::create_dir_all(subspv.join("done")).unwrap();
        fs::write(
            subspv.join("state.json"),
            json!({
                "tasks": {
                    "s-queued": {"state": "queued-to-subspv"},
                    "s-processing": {"state": "processing", "reportAt": ""},
                    "s-report": {"state": "done", "reportAt": "2026-12-15T00:00:02.000Z"},
                    "s-synthetic": {"state": "done", "endedAt": "2026-12-15T00:00:03.000Z", "synthetic": true},
                    "s-failed": {"state": "processing"},
                    "s-unknown": {"state": "future-state"}
                }
            })
            .to_string(),
        )
        .unwrap();
        // The task file carries claimedAt (state.json drops it), and failedAt for the failed task.
        fs::write(
            subspv.join("done").join("s-processing.json"),
            json!({"state": "processing", "claimedAt": "2026-12-15T00:00:01.000Z"}).to_string(),
        )
        .unwrap();
        fs::write(
            subspv.join("done").join("s-failed.json"),
            json!({"state": "done", "failedAt": "2026-12-15T00:00:04.000Z"}).to_string(),
        )
        .unwrap();
        // A real report in outbox/read closes a task whose ledger has not caught up yet.
        fs::write(
            subspv.join("outbox").join("read").join("1.json"),
            json!({"kind": "report", "taskId": "s-report", "synthetic": false}).to_string(),
        )
        .unwrap();
        // Synthetic report: the round ended without an answer.
        fs::write(
            subspv.join("outbox").join("2.json"),
            json!({"kind": "report", "taskId": "s-synthetic", "synthetic": true}).to_string(),
        )
        .unwrap();

        let result = run(&mut ledger, &[state.path()]);
        assert_eq!(state_of(&ledger, "s-queued").0, ACCEPTED);
        assert_eq!(state_of(&ledger, "s-processing").0, RUNNING);
        assert_eq!(state_of(&ledger, "s-report").0, DONE);
        assert_eq!(state_of(&ledger, "s-synthetic").0, FAILED);
        assert_eq!(state_of(&ledger, "s-failed").0, FAILED);
        assert_eq!(state_of(&ledger, "s-unknown").0, DISPATCHED);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.advanced.len(), 5);

        // Second pass changes nothing.
        let second = run(&mut ledger, &[state.path()]);
        assert!(second.advanced.is_empty());
    }

    #[test]
    fn subspv_task_file_and_outbox_alone_are_evidence() {
        let mut ledger = store::open_in_memory().unwrap();
        register(&mut ledger, "s-file", "subspv");
        register(&mut ledger, "s-outbox", "subspv");
        let state = temp_state();
        let subspv = state.path().join("subspv");
        fs::create_dir_all(subspv.join("done")).unwrap();
        fs::create_dir_all(subspv.join("outbox")).unwrap();
        fs::write(
            subspv.join("done").join("s-file.json"),
            json!({"state": "processing", "claimedAt": "2026-12-15T00:00:01.000Z"}).to_string(),
        )
        .unwrap();
        fs::write(
            subspv.join("outbox").join("1.json"),
            json!({"kind": "report", "taskId": "s-outbox"}).to_string(),
        )
        .unwrap();
        let result = run(&mut ledger, &[state.path()]);
        assert_eq!(state_of(&ledger, "s-file").0, RUNNING);
        assert_eq!(state_of(&ledger, "s-outbox").0, DONE);
        assert_eq!(result.advanced.len(), 2);
    }

    #[test]
    fn corrupt_sources_are_reported_but_never_block_other_rows() {
        let mut ledger = store::open_in_memory().unwrap();
        register(&mut ledger, "worker-good", "worker");
        register(&mut ledger, "subspv-bad", "subspv");
        let bad = temp_state();
        let good = temp_state();
        fs::write(bad.path().join("orchestrator.sqlite"), b"not a database").unwrap();
        let subspv_bad = bad.path().join("subspv");
        fs::create_dir_all(&subspv_bad).unwrap();
        fs::write(subspv_bad.join("state.json"), "{not json").unwrap();
        write_ticket_db(
            good.path(),
            &[(
                "ticket-good",
                json!({
                    "mandate": {"basis": {"scope": {"queueId": "worker-good"}}},
                    "assignments": []
                }),
            )],
        );
        let result = run(&mut ledger, &[bad.path(), good.path()]);
        assert_eq!(state_of(&ledger, "worker-good").0, ACCEPTED);
        assert_eq!(result.advanced.len(), 1);
        assert!(result.errors.len() >= 2, "{:?}", result.errors);
    }

    #[test]
    fn a_broken_ticket_database_in_one_state_dir_does_not_hide_another() {
        let mut ledger = store::open_in_memory().unwrap();
        register(&mut ledger, "worker-1", "worker");
        let bad = temp_state();
        let good = temp_state();
        fs::write(bad.path().join("orchestrator.sqlite"), b"garbage").unwrap();
        write_ticket_db(
            good.path(),
            &[(
                "ticket-1",
                json!({"mandate": {"basis": {"scope": {"queueId": "worker-1"}}}}),
            )],
        );
        let result = run(&mut ledger, &[bad.path(), good.path()]);
        assert_eq!(state_of(&ledger, "worker-1").0, ACCEPTED);
        assert_eq!(result.advanced.len(), 1);
        assert_eq!(result.errors.len(), 1, "{:?}", result.errors);
    }

    #[test]
    fn an_existing_ticket_id_is_kept_and_filled_only_when_missing() {
        let mut ledger = store::open_in_memory().unwrap();
        store::register(
            &mut ledger,
            &RegisterInput {
                id: "worker-prefilled".to_string(),
                parent_id: None,
                actor: "operator".to_string(),
                target: "worker".to_string(),
                project: "tools/demo".to_string(),
                thread: "main".to_string(),
                ask: "thing".to_string(),
                ticket_id: Some("old-ticket".to_string()),
            },
        )
        .unwrap();
        let state = temp_state();
        write_ticket_db(
            state.path(),
            &[(
                "new-ticket",
                json!({"mandate": {"basis": {"scope": {"queueId": "worker-prefilled"}}}}),
            )],
        );
        let result = run(&mut ledger, &[state.path()]);
        assert_eq!(
            state_of(&ledger, "worker-prefilled"),
            (ACCEPTED.to_string(), Some("old-ticket".to_string()))
        );
        assert_eq!(result.advanced[0].ticket_id.as_deref(), Some("old-ticket"));
    }

    #[test]
    fn subspv_release_and_done_without_a_report_are_terminal_failures() {
        let mut ledger = store::open_in_memory().unwrap();
        for id in ["s-stop", "s-done", "s-stop-report"] {
            register(&mut ledger, id, "subspv");
        }
        let state = temp_state();
        let subspv = state.path().join("subspv");
        fs::create_dir_all(subspv.join("done")).unwrap();
        fs::create_dir_all(subspv.join("outbox")).unwrap();
        fs::write(
            subspv.join("state.json"),
            json!({
                "tasks": {
                    "s-stop": {"state": "done"},
                    "s-done": {"state": "done"},
                    "s-stop-report": {"state": "done", "reportAt": "2026-12-15T00:00:02.000Z"}
                }
            })
            .to_string(),
        )
        .unwrap();
        // Path A: subspv stop frees the slot, marking the ledger done and the consumed task file
        // with releasedAt/releasedBy. It deliberately writes no reportAt.
        fs::write(
            subspv.join("done").join("s-stop.json"),
            json!({
                "state": "done",
                "claimedAt": "2026-12-15T00:00:01.000Z",
                "releasedAt": "2026-12-15T00:00:04.000Z",
                "releasedBy": "subspv stop"
            })
            .to_string(),
        )
        .unwrap();
        // Path B: the synthetic-report write failed, so the consumer closed the task with state done
        // and doneAt only (no reportAt/endedAt/synthetic).
        fs::write(
            subspv.join("done").join("s-done.json"),
            json!({"state": "done", "doneAt": "2026-12-15T00:00:03.000Z"}).to_string(),
        )
        .unwrap();
        // Explicit release evidence wins over a late real report.
        fs::write(
            subspv.join("done").join("s-stop-report.json"),
            json!({
                "state": "done",
                "claimedAt": "2026-12-15T00:00:01.000Z",
                "releasedAt": "2026-12-15T00:00:04.000Z",
                "releasedBy": "subspv stop"
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            subspv.join("outbox").join("1.json"),
            json!({"kind": "report", "taskId": "s-stop-report"}).to_string(),
        )
        .unwrap();

        let result = run(&mut ledger, &[state.path()]);
        for id in ["s-stop", "s-done", "s-stop-report"] {
            assert_eq!(state_of(&ledger, id).0, FAILED, "{id}");
        }
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.advanced.len(), 3);
    }

    #[test]
    fn a_failing_row_does_not_block_other_rows() {
        let mut ledger = store::open_in_memory().unwrap();
        register(&mut ledger, "worker-blocked", "worker");
        register(&mut ledger, "worker-good", "worker");
        let state = temp_state();
        write_ticket_db(
            state.path(),
            &[
                (
                    "ticket-blocked",
                    json!({"mandate": {"basis": {"scope": {"queueId": "worker-blocked"}}}}),
                ),
                (
                    "ticket-good",
                    json!({"mandate": {"basis": {"scope": {"queueId": "worker-good"}}}}),
                ),
            ],
        );
        // Force only the blocked row's event insert to fail; apply_evidence must roll that row back
        // while the next row still advances.
        ledger
            .execute_batch(
                "CREATE TRIGGER block_worker_blocked BEFORE INSERT ON event \
                 WHEN NEW.dispatch_id = 'worker-blocked' \
                 BEGIN SELECT RAISE(ABORT, 'blocked event'); END;",
            )
            .unwrap();

        let result = run(&mut ledger, &[state.path()]);
        assert_eq!(state_of(&ledger, "worker-blocked").0, DISPATCHED);
        assert_eq!(state_of(&ledger, "worker-good").0, ACCEPTED);
        assert_eq!(result.advanced.len(), 1);
        assert_eq!(result.advanced[0].id, "worker-good");
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.message.contains("worker-blocked")
                    && error.message.contains("blocked event")),
            "{:?}",
            result.errors
        );
    }

    #[test]
    fn the_same_ticket_id_in_two_state_dirs_is_ambiguous() {
        let mut ledger = store::open_in_memory().unwrap();
        register(&mut ledger, "worker-cross", "worker");
        let first = temp_state();
        let second = temp_state();
        let value = json!({"mandate": {"basis": {"scope": {"queueId": "worker-cross"}}}});
        write_ticket_db(first.path(), &[("ticket-shared", value.clone())]);
        write_ticket_db(second.path(), &[("ticket-shared", value)]);
        let result = run(&mut ledger, &[first.path(), second.path()]);
        assert!(result.advanced.is_empty());
        assert_eq!(state_of(&ledger, "worker-cross").0, DISPATCHED);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn non_absolute_state_dirs_are_refused_as_invalid_path() {
        let mut ledger = store::open_in_memory().unwrap();
        for bad in ["relative/state", ""] {
            let error = advance(
                &mut ledger,
                &AdvanceInput {
                    state_dirs: vec![bad.to_string()],
                    event_log: None,
                },
            )
            .unwrap_err();
            assert_eq!(error.code, "invalid_path", "{bad:?}");
        }
    }
}
