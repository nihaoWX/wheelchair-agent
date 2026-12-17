//! Read-only view of the dispatch ledger at `<data root>/dispatch.db`.
//!
//! The panel is a reader only: this module opens the SQLite file with
//! `SQLITE_OPEN_READ_ONLY` and never creates the main database file, its
//! directory, tables or rows. `crates/wca-tools` remains the single writer.
//! Because `wca-tools` enables WAL, a read-only open still makes SQLite use or
//! create `dispatch.db-wal` and `dispatch.db-shm` sidecars in the data root and
//! may leave them behind; the main database's bytes and mtime do not change.
//! A non-writable data root prevents sidecar creation and the read degrades to
//! `LedgerIssue::Unreadable`. The path is fixed at `<data root>/dispatch.db`
//! and does not follow `wca-tools`'s `$WCA_DISPATCH_DB` / `--db` override.
//! Every failure that can happen while reading a local ledger (missing file,
//! empty file, missing `dispatch` table, corrupt bytes, lock timeout, read-only
//! data root) is represented in the view and rendered as a page banner instead
//! of becoming a 500.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

const DB_FILE: &str = "dispatch.db";
const BUSY_TIMEOUT: Duration = Duration::from_millis(500);

/// One row of the `dispatch` table, reduced to the columns the panel shows.
/// `ask` is deliberately not selected: the panel only displays the ledger's
/// status and references, never the task text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DispatchRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub actor: String,
    pub target: String,
    pub project: String,
    pub thread: String,
    pub state: String,
    pub ticket_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Why the page is showing less than the full ledger (or nothing).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LedgerIssue {
    /// `<data root>/dispatch.db` does not exist yet.
    Missing,
    /// The file exists but is empty or has no `dispatch` table yet.
    Empty,
    /// The file could not be opened or parsed as the dispatch ledger.
    Unreadable(String),
}

/// The view model for `/dispatches`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DispatchView {
    pub rows: Vec<DispatchRow>,
    pub issue: Option<LedgerIssue>,
}

impl DispatchView {
    fn issue(issue: LedgerIssue) -> Self {
        Self {
            rows: Vec::new(),
            issue: Some(issue),
        }
    }

    fn unreadable(reason: impl Into<String>) -> Self {
        let reason = reason.into();
        eprintln!("[panel] dispatch read failed: {reason}");
        Self::issue(LedgerIssue::Unreadable(reason))
    }

    /// Group rows by project and then by thread, with stable bytewise
    /// (case-sensitive) keys. Rows inside a thread are newest-updated first,
    /// then by id. The SQL query does not order rows; this method does.
    pub fn grouped(&self) -> Vec<ProjectGroup<'_>> {
        let mut projects: BTreeMap<&str, BTreeMap<&str, Vec<&DispatchRow>>> = BTreeMap::new();
        for row in &self.rows {
            projects
                .entry(row.project.as_str())
                .or_default()
                .entry(row.thread.as_str())
                .or_default()
                .push(row);
        }
        projects
            .into_iter()
            .map(|(project, threads)| ProjectGroup {
                project,
                threads: threads
                    .into_iter()
                    .map(|(thread, mut rows)| {
                        rows.sort_by(|left, right| {
                            right
                                .updated_at
                                .cmp(&left.updated_at)
                                .then_with(|| left.id.cmp(&right.id))
                        });
                        ThreadGroup { thread, rows }
                    })
                    .collect(),
            })
            .collect()
    }
}

/// One project heading and its threads.
pub struct ProjectGroup<'a> {
    pub project: &'a str,
    pub threads: Vec<ThreadGroup<'a>>,
}

/// One thread heading and its dispatches.
pub struct ThreadGroup<'a> {
    pub thread: &'a str,
    pub rows: Vec<&'a DispatchRow>,
}

// The panel renders every matching row; there is no LIMIT or pagination yet.
// Add a bounded query before the ledger can grow large.
const SELECT_SQL: &str =
    "SELECT id, parent_id, actor, target, project, thread, state, ticket_id, created_at, updated_at \
     FROM dispatch";

/// Read the ledger at `<data_root>/dispatch.db`. The main database file is
/// never written, but SQLite may create or leave WAL sidecars (`-wal`/`-shm`)
/// in the data root. This function never returns an error: all failures become
/// a degraded view.
pub fn load(data_root: &Path) -> DispatchView {
    let path = data_root.join(DB_FILE);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return DispatchView::issue(LedgerIssue::Missing);
        }
        Err(error) => {
            return DispatchView::unreadable(format!("cannot inspect {}: {error}", path.display()));
        }
    };
    if !metadata.is_file() {
        return DispatchView::unreadable(format!("{} is not a file", path.display()));
    }
    if metadata.len() == 0 {
        return DispatchView::issue(LedgerIssue::Empty);
    }

    let connection = match Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(connection) => connection,
        Err(error) => {
            return DispatchView::unreadable(format!("cannot open {}: {error}", path.display()));
        }
    };
    let _ = connection.busy_timeout(BUSY_TIMEOUT);
    let _ = connection.execute_batch("PRAGMA query_only = ON");

    let table_exists: bool = match connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dispatch')",
        [],
        |row| row.get::<_, bool>(0),
    ) {
        Ok(exists) => exists,
        Err(error) => {
            return DispatchView::unreadable(format!("cannot read {}: {error}", path.display()));
        }
    };
    if !table_exists {
        return DispatchView::issue(LedgerIssue::Empty);
    }

    let mut statement = match connection.prepare(SELECT_SQL) {
        Ok(statement) => statement,
        Err(error) => {
            return DispatchView::unreadable(format!("cannot read {}: {error}", path.display()));
        }
    };
    let rows = match statement.query_map([], |row| {
        Ok(DispatchRow {
            id: row.get(0)?,
            parent_id: row.get(1)?,
            actor: row.get(2)?,
            target: row.get(3)?,
            project: row.get(4)?,
            thread: row.get(5)?,
            state: row.get(6)?,
            ticket_id: row.get(7)?,
            created_at: row.get(8)?,
            updated_at: row.get(9)?,
        })
    }) {
        Ok(rows) => match rows.collect::<Result<Vec<_>, _>>() {
            Ok(rows) => rows,
            Err(error) => {
                return DispatchView::unreadable(format!(
                    "cannot read {}: {error}",
                    path.display()
                ));
            }
        },
        Err(error) => {
            return DispatchView::unreadable(format!("cannot read {}: {error}", path.display()));
        }
    };
    DispatchView { rows, issue: None }
}

/// Test helper: create a ledger with the same schema as `wca-tools`, so tests
/// exercise the real SQLite shape instead of an in-memory model.
#[cfg(test)]
pub(crate) fn test_ledger(path: &Path, rows: &[DispatchRow]) {
    let connection = Connection::open(path).expect("create test ledger");
    connection
        .execute_batch(
            "PRAGMA journal_mode=WAL;\
             CREATE TABLE dispatch(\
                 id TEXT PRIMARY KEY,\
                 parent_id TEXT NULL,\
                 actor TEXT NOT NULL,\
                 target TEXT NOT NULL,\
                 project TEXT NOT NULL,\
                 thread TEXT NOT NULL,\
                 ask TEXT NOT NULL,\
                 state TEXT NOT NULL,\
                 ticket_id TEXT NULL,\
                 created_at TEXT NOT NULL,\
                 updated_at TEXT NOT NULL\
             );",
        )
        .expect("schema");
    for row in rows {
        connection
            .execute(
                "INSERT INTO dispatch \
                 (id, parent_id, actor, target, project, thread, ask, state, ticket_id, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                rusqlite::params![
                    row.id,
                    row.parent_id,
                    row.actor,
                    row.target,
                    row.project,
                    row.thread,
                    "ask",
                    row.state,
                    row.ticket_id,
                    row.created_at,
                    row.updated_at
                ],
            )
            .expect("insert");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn row(id: &str, project: &str, thread: &str, updated_at: &str) -> DispatchRow {
        DispatchRow {
            id: id.to_string(),
            parent_id: None,
            actor: "spv".to_string(),
            target: "worker".to_string(),
            project: project.to_string(),
            thread: thread.to_string(),
            state: "dispatched".to_string(),
            ticket_id: None,
            created_at: "2026-12-16T00:00:00Z".to_string(),
            updated_at: updated_at.to_string(),
        }
    }

    #[test]
    fn missing_empty_and_corrupt_ledgers_degrade() {
        let dir = TempDir::new().unwrap();
        let p = dir.path();
        let view = load(p);
        assert_eq!(view.rows, Vec::new());
        assert_eq!(view.issue, Some(LedgerIssue::Missing));

        let path = dir.path().join(DB_FILE);
        fs::write(&path, b"").unwrap();
        let view = load(dir.path());
        assert_eq!(view.issue, Some(LedgerIssue::Empty));

        fs::write(&path, b"not a sqlite database").unwrap();
        let view = load(dir.path());
        assert!(matches!(view.issue, Some(LedgerIssue::Unreadable(_))));
        assert!(view.rows.is_empty());
    }

    #[test]
    fn sqlite_without_dispatch_table_is_empty() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE);
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch("CREATE TABLE other(v TEXT);")
            .unwrap();
        drop(connection);
        let view = load(dir.path());
        assert_eq!(view.issue, Some(LedgerIssue::Empty));
        assert!(view.rows.is_empty());
    }

    #[test]
    fn reads_rows_and_groups_by_project_then_thread() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE);
        let rows = vec![
            row("d-1", "tools/b", "thread-a", "2026-12-16T01:00:00Z"),
            row("d-2", "tools/a", "thread-z", "2026-12-16T02:00:00Z"),
            row("d-3", "tools/a", "thread-z", "2026-12-16T03:00:00Z"),
            row("d-4", "tools/a", "thread-a", "2026-12-16T00:00:00Z"),
        ];
        test_ledger(&path, &rows);
        let view = load(dir.path());
        assert_eq!(view.issue, None);
        let grouped = view.grouped();
        assert_eq!(grouped.len(), 2);
        assert_eq!(grouped[0].project, "tools/a");
        assert_eq!(grouped[0].threads.len(), 2);
        assert_eq!(grouped[0].threads[0].thread, "thread-a");
        assert_eq!(grouped[0].threads[1].thread, "thread-z");
        let thread_rows: Vec<&str> = grouped[0].threads[1]
            .rows
            .iter()
            .map(|row| row.id.as_str())
            .collect();
        assert_eq!(thread_rows, vec!["d-3", "d-2"]);
        assert_eq!(grouped[1].project, "tools/b");
    }

    fn entries(path: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(path)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn reading_does_not_modify_the_ledger() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE);
        test_ledger(
            &path,
            &[row("d-1", "tools/a", "thread-a", "2026-12-16T01:00:00Z")],
        );
        assert_eq!(entries(dir.path()), vec!["dispatch.db"]);
        let before = fs::read(&path).unwrap();
        let view = load(dir.path());
        assert!(view.issue.is_none(), "valid ledger must load: {view:?}");
        assert_eq!(view.rows.len(), 1);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(
            entries(dir.path()),
            vec!["dispatch.db", "dispatch.db-shm", "dispatch.db-wal"],
            "a WAL read leaves SQLite's sidecars in the data root"
        );
    }

    #[cfg(unix)]
    #[test]
    fn read_only_data_root_degrades_without_creating_sidecars() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE);
        test_ledger(
            &path,
            &[row("d-1", "tools/a", "thread-a", "2026-12-16T01:00:00Z")],
        );
        assert_eq!(entries(dir.path()), vec!["dispatch.db"]);
        let before = fs::read(&path).unwrap();
        let original = fs::metadata(dir.path()).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_mode(0o555);
        fs::set_permissions(dir.path(), readonly).unwrap();

        let view = load(dir.path());

        fs::set_permissions(dir.path(), original).unwrap();
        let reason = match view.issue {
            Some(LedgerIssue::Unreadable(reason)) => reason,
            other => panic!("expected unreadable degradation, got {other:?}"),
        };
        assert!(
            reason.to_ascii_lowercase().contains("readonly"),
            "unexpected read failure: {reason}"
        );
        assert!(view.rows.is_empty());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(
            entries(dir.path()),
            vec!["dispatch.db"],
            "a read-only data root cannot create WAL sidecars"
        );
    }
}
