//! The SQLite-backed dispatch ledger: one writer entry point, one short `BEGIN IMMEDIATE`
//! transaction per write.
//!
//! Every write is either fully committed or fully rolled back: the duplicate check, the parent
//! check, the insert/update, and the event append happen in the same transaction. There is no
//! half-registered dispatch and no state change without its event.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

use rusqlite::{params, Connection, ErrorCode, OpenFlags, OptionalExtension, TransactionBehavior};

use crate::advance::AdvancedRow;
use crate::error::Error;
use crate::model::{
    advance_steps, is_legal, parse_state, validate_actor, validate_target, Dispatch, Evidence,
    GetInput, ListRow, RegisterInput, TransitionInput, DISPATCHED,
};
use crate::time;

/// The tables the ledger owns. Column names are part of the contract; do not rename them.
const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS dispatch(
    id TEXT PRIMARY KEY,
    parent_id TEXT NULL,
    actor TEXT NOT NULL,
    target TEXT NOT NULL,
    project TEXT NOT NULL,
    thread TEXT NOT NULL,
    ask TEXT NOT NULL,
    state TEXT NOT NULL,
    ticket_id TEXT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS event(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dispatch_id TEXT NOT NULL,
    at TEXT NOT NULL,
    from_state TEXT NULL,
    to_state TEXT NOT NULL,
    note TEXT NULL
);
CREATE INDEX IF NOT EXISTS event_dispatch ON event(dispatch_id);
CREATE TABLE IF NOT EXISTS kv(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

const DISPATCH_COLUMNS: &str = "id, parent_id, actor, target, project, thread, ask, state, \
                                ticket_id, created_at, updated_at";

/// Resolve the database path: explicit `--db` first, then `$WCA_DISPATCH_DB`, then
/// `<WHEELCHAIR_AGENT_HOME or $HOME/.wheelchair-agent>/dispatch.db`.
///
/// Empty environment values count as unset, matching how the JS entry points treat them. Every
/// environment-derived path must be absolute: a relative value would select a different ledger for
/// each spawn directory, and `src/shared/home.js` already rejects a relative
/// `WHEELCHAIR_AGENT_HOME` as `HOME_INVALID`. `--db` is used exactly as the caller wrote it.
pub fn resolve_db_path(explicit: Option<&Path>) -> Result<PathBuf, Error> {
    if let Some(path) = explicit {
        return Ok(path.to_path_buf());
    }
    if let Some(value) = non_empty_env("WCA_DISPATCH_DB") {
        return env_absolute_path("WCA_DISPATCH_DB", value);
    }
    if let Some(value) = non_empty_env("WHEELCHAIR_AGENT_HOME") {
        return Ok(env_absolute_path("WHEELCHAIR_AGENT_HOME", value)?.join("dispatch.db"));
    }
    let home = non_empty_env("HOME")
        .map(|value| ("HOME", value))
        .or_else(|| non_empty_env("USERPROFILE").map(|value| ("USERPROFILE", value)));
    match home {
        Some((name, value)) => Ok(env_absolute_path(name, value)?
            .join(".wheelchair-agent")
            .join("dispatch.db")),
        None => Err(Error::storage(
            "cannot resolve the database path: set --db, $WCA_DISPATCH_DB, $WHEELCHAIR_AGENT_HOME or $HOME",
        )),
    }
}

/// An environment-derived path must be absolute; a relative one is a configuration error.
fn env_absolute_path(name: &str, value: OsString) -> Result<PathBuf, Error> {
    let path = PathBuf::from(value);
    if path.is_absolute() {
        Ok(path)
    } else {
        Err(Error::invalid_path(format!(
            "{name} must be an absolute path, got {:?}",
            path.display()
        )))
    }
}

fn non_empty_env(name: &str) -> Option<OsString> {
    std::env::var_os(name).filter(|value| !value.is_empty())
}

/// Open (and create) the ledger at `path`, creating missing parent directories.
pub fn open(path: &Path) -> Result<Connection, Error> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|error| {
                Error::storage(format!(
                    "cannot create the database directory {}: {error}",
                    parent.display()
                ))
            })?;
        }
    }
    let connection = Connection::open(path).map_err(|error| {
        Error::storage(format!(
            "cannot open the database {}: {error}",
            path.display()
        ))
    })?;
    initialize(&connection)?;
    Ok(connection)
}

/// An in-memory ledger, for library users that do not need persistence (and for tests).
pub fn open_in_memory() -> Result<Connection, Error> {
    let connection = Connection::open_in_memory()
        .map_err(|error| Error::storage(format!("cannot open an in-memory database: {error}")))?;
    initialize(&connection)?;
    Ok(connection)
}

/// How many times the cold-start WAL conversion may try while another process holds the write lock.
/// The retry delay is kept short so a brief startup race does not turn into a failed command.
const WAL_ATTEMPTS: usize = 3;
const WAL_RETRY_DELAY: Duration = Duration::from_millis(200);

fn initialize(connection: &Connection) -> Result<(), Error> {
    connection
        .execute_batch("PRAGMA busy_timeout=5000;")
        .map_err(|error| Error::storage(format!("cannot configure the database: {error}")))?;
    enable_wal(connection)?;
    connection
        .execute_batch(SCHEMA)
        .map_err(|error| Error::storage(format!("cannot create the ledger tables: {error}")))
}

/// `PRAGMA journal_mode=WAL` needs an exclusive lock on a cold database. A short-lived lock from a
/// sibling process is a race, not a permanent failure, so retry `SQLITE_BUSY`/`SQLITE_LOCKED` a
/// bounded number of times before reporting `storage_error`. The final error is safe to retry by the
/// caller, like every other `storage_error`.
fn enable_wal(connection: &Connection) -> Result<(), Error> {
    for attempt in 1..=WAL_ATTEMPTS {
        match connection.execute_batch("PRAGMA journal_mode=WAL;") {
            Ok(()) => return Ok(()),
            Err(error) if is_busy_or_locked(&error) && attempt < WAL_ATTEMPTS => {
                std::thread::sleep(WAL_RETRY_DELAY);
            }
            Err(error) => {
                return Err(Error::storage(format!(
                    "cannot configure the database: {error}"
                )));
            }
        }
    }
    // WAL_ATTEMPTS is a positive constant, so every path above returns.
    Err(Error::storage(
        "cannot configure the database: WAL conversion failed",
    ))
}

fn is_busy_or_locked(error: &rusqlite::Error) -> bool {
    match error {
        rusqlite::Error::SqliteFailure(inner, _) => {
            matches!(
                inner.code,
                ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked
            )
        }
        _ => false,
    }
}

/// Register one dispatch. The new row always starts in `dispatched`; the creation event carries
/// `from_state = NULL` so the log is complete without inventing a previous state.
pub fn register(connection: &mut Connection, input: &RegisterInput) -> Result<Dispatch, Error> {
    validate_actor(&input.actor)?;
    validate_target(&input.target)?;

    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| {
            Error::storage(format!("cannot start the register transaction: {error}"))
        })?;
    let now = time::now_iso();

    if exists(&transaction, &input.id)? {
        return Err(Error::reject(
            "duplicate_id",
            format!("dispatch {:?} is already registered", input.id),
        ));
    }
    if let Some(parent_id) = input.parent_id.as_deref() {
        if !exists(&transaction, parent_id)? {
            return Err(Error::reject(
                "parent_missing",
                format!("parent dispatch {parent_id:?} does not exist"),
            ));
        }
    }

    transaction
        .execute(
            "INSERT INTO dispatch \
             (id, parent_id, actor, target, project, thread, ask, state, ticket_id, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
            params![
                input.id,
                input.parent_id,
                input.actor,
                input.target,
                input.project,
                input.thread,
                input.ask,
                DISPATCHED,
                input.ticket_id,
                now
            ],
        )
        .map_err(|error| Error::storage(format!("cannot insert dispatch {:?}: {error}", input.id)))?;
    append_event(&transaction, &input.id, &now, None, DISPATCHED, None)?;

    let dispatch = read_dispatch(&transaction, &input.id)?.ok_or_else(|| {
        Error::storage(format!(
            "dispatch {:?} disappeared inside its register transaction",
            input.id
        ))
    })?;
    transaction.commit().map_err(|error| {
        Error::storage(format!("cannot commit the register transaction: {error}"))
    })?;
    Ok(dispatch)
}

/// Move one dispatch along the state machine, appending exactly one event in the same transaction.
pub fn transition(connection: &mut Connection, input: &TransitionInput) -> Result<Dispatch, Error> {
    let to = parse_state(&input.to)?;
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| {
            Error::storage(format!("cannot start the transition transaction: {error}"))
        })?;
    let now = time::now_iso();

    let from: Option<String> = transaction
        .query_row(
            "SELECT state FROM dispatch WHERE id = ?1",
            [&input.id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| Error::storage(format!("cannot read dispatch {:?}: {error}", input.id)))?;
    let Some(from) = from else {
        return Err(Error::reject(
            "unknown_dispatch",
            format!("dispatch {:?} does not exist", input.id),
        ));
    };
    if !is_legal(&from, to) {
        return Err(Error::reject(
            "illegal_transition",
            format!("cannot move dispatch {:?} from {from} to {to}", input.id),
        ));
    }

    transaction
        .execute(
            "UPDATE dispatch SET state = ?1, updated_at = ?2 WHERE id = ?3",
            params![to, now, input.id],
        )
        .map_err(|error| {
            Error::storage(format!("cannot update dispatch {:?}: {error}", input.id))
        })?;
    append_event(
        &transaction,
        &input.id,
        &now,
        Some(&from),
        to,
        input.note.as_deref(),
    )?;

    let dispatch = read_dispatch(&transaction, &input.id)?.ok_or_else(|| {
        Error::storage(format!(
            "dispatch {:?} disappeared inside its transition transaction",
            input.id
        ))
    })?;
    transaction.commit().map_err(|error| {
        Error::storage(format!("cannot commit the transition transaction: {error}"))
    })?;
    Ok(dispatch)
}

/// Apply one row's read-side evidence: walk every legal step the evidence proves, append one event
/// per state change carrying the evidence note, and fill `ticket_id` when the row has none yet.
///
/// The current state is read inside the same `BEGIN IMMEDIATE` transaction that writes it, so two
/// pollers running at once cannot double-advance a row: the second sees the state the first wrote and
/// computes no further steps. Returning `None` means nothing changed. A missing row is an error only
/// for this row, never for the caller's whole pass.
pub fn apply_evidence(
    connection: &mut Connection,
    id: &str,
    evidence: &Evidence,
) -> Result<Option<AdvancedRow>, Error> {
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| {
            Error::storage(format!("cannot start the advance transaction: {error}"))
        })?;
    let current: Option<(String, Option<String>)> = transaction
        .query_row(
            "SELECT state, ticket_id FROM dispatch WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| Error::storage(format!("cannot read dispatch {id:?}: {error}")))?;
    let Some((from_state, old_ticket)) = current else {
        return Err(Error::reject(
            "unknown_dispatch",
            format!("dispatch {id:?} does not exist"),
        ));
    };

    let steps = advance_steps(&from_state, evidence);
    let missing_ticket = old_ticket
        .as_deref()
        .map(|value| value.trim().is_empty())
        .unwrap_or(true);
    let new_ticket = if missing_ticket {
        evidence
            .ticket_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    } else {
        None
    };
    if steps.is_empty() && new_ticket.is_none() {
        return Ok(None);
    }

    let now = time::now_iso();
    let note = {
        let trimmed = evidence.note.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(format!("advance: {trimmed}"))
        }
    };
    let mut state = from_state.clone();
    for to in &steps {
        if !is_legal(&state, to) {
            return Err(Error::storage(format!(
                "advance produced an illegal step for dispatch {id:?}: {state} -> {to}"
            )));
        }
        transaction
            .execute(
                "UPDATE dispatch SET state = ?1, updated_at = ?2 WHERE id = ?3",
                params![to, now, id],
            )
            .map_err(|error| Error::storage(format!("cannot update dispatch {id:?}: {error}")))?;
        append_event(&transaction, id, &now, Some(&state), to, note.as_deref())?;
        state = (*to).to_string();
    }
    if let Some(ticket_id) = new_ticket {
        transaction
            .execute(
                "UPDATE dispatch SET ticket_id = ?1, updated_at = ?2 WHERE id = ?3",
                params![ticket_id, now, id],
            )
            .map_err(|error| {
                Error::storage(format!(
                    "cannot link the ticket for dispatch {id:?}: {error}"
                ))
            })?;
    }

    let dispatch = read_dispatch(&transaction, id)?.ok_or_else(|| {
        Error::storage(format!(
            "dispatch {id:?} disappeared inside its advance transaction"
        ))
    })?;
    transaction.commit().map_err(|error| {
        Error::storage(format!("cannot commit the advance transaction: {error}"))
    })?;
    Ok(Some(AdvancedRow {
        id: dispatch.id,
        from: from_state,
        to: dispatch.state,
        ticket_id: dispatch.ticket_id,
    }))
}

/// Read one dispatch by id. A missing id is a successful `null`, not an error.
pub fn get(connection: &Connection, input: &GetInput) -> Result<Option<Dispatch>, Error> {
    read_dispatch(connection, &input.id)
}

fn exists(connection: &Connection, id: &str) -> Result<bool, Error> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM dispatch WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )
        .map_err(|error| Error::storage(format!("cannot check dispatch {id:?}: {error}")))
}

fn append_event(
    connection: &Connection,
    dispatch_id: &str,
    at: &str,
    from_state: Option<&str>,
    to_state: &str,
    note: Option<&str>,
) -> Result<(), Error> {
    connection
        .execute(
            "INSERT INTO event (dispatch_id, at, from_state, to_state, note) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![dispatch_id, at, from_state, to_state, note],
        )
        .map_err(|error| {
            Error::storage(format!(
                "cannot append an event for dispatch {dispatch_id:?}: {error}"
            ))
        })?;
    Ok(())
}

fn read_dispatch(connection: &Connection, id: &str) -> Result<Option<Dispatch>, Error> {
    connection
        .query_row(
            &format!("SELECT {DISPATCH_COLUMNS} FROM dispatch WHERE id = ?1"),
            [id],
            |row| {
                Ok(Dispatch {
                    id: row.get(0)?,
                    parent_id: row.get(1)?,
                    actor: row.get(2)?,
                    target: row.get(3)?,
                    project: row.get(4)?,
                    thread: row.get(5)?,
                    ask: row.get(6)?,
                    state: row.get(7)?,
                    ticket_id: row.get(8)?,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            },
        )
        .optional()
        .map_err(|error| Error::storage(format!("cannot read dispatch {id:?}: {error}")))
}

/// The read-only index: every dispatch row without `ask`, in insertion order.
///
/// This is a reader only. It never creates the database, its parent directory, its tables, or
/// `-wal`/`-shm` sidecars, and it never writes anything under the data root: a read-only open of a
/// WAL database would normally create/use sidecars (making an unwritable data root fail with
/// "attempt to write a readonly database"). Instead `list` takes a snapshot of the main database
/// plus any `-wal` sidecar and reads only that copy. The snapshot is a full byte copy of the
/// database, so it *does* contain the raw `ask` text on disk even though the query and the response
/// never select `ask`; it is therefore created inside a `0700` directory and every copied file is
/// `0600` (only the current user can read it), removed when the read ends, and leftovers from a
/// killed process are swept by the next `list` once they are older than an hour. A WAL that has not
/// been checkpointed is visible, the data root stays untouched (read-only or not), and a
/// missing/empty file is the successful "no ledger yet" answer; corrupt bytes or an unreadable file
/// are `storage_error`.
///
/// Cost: every call copies the entire database plus its WAL into the temp directory (there is no
/// LIMIT, pagination or column filter on the copy yet), so the I/O grows with the ledger size; the
/// patrol calls this once per round. Pagination/filtering is future work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListResult {
    /// False when there is no ledger file yet, or the file has no `dispatch` table.
    pub present: bool,
    pub dispatches: Vec<ListRow>,
}

const READ_BUSY_TIMEOUT: Duration = Duration::from_millis(500);
const SNAPSHOT_DIR_MODE: u32 = 0o700;
const SNAPSHOT_FILE_MODE: u32 = 0o600;
/// A snapshot directory left by a killed process is removed by the next `list` after this age.
const SNAPSHOT_STALE_MS: f64 = 60.0 * 60.0 * 1000.0;
const SNAPSHOT_PREFIX: &str = "wca-tools-list-";

/// A private (`0700`) temp directory holding the snapshot; removed on drop even if a query fails.
struct SnapshotDir(PathBuf);

impl Drop for SnapshotDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Create `base` as a `0700` directory. The mode is masked by umask, so it is set explicitly
/// afterwards as well; the unchanged default umask still leaves at least the owner bits.
fn create_private_dir(base: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(SNAPSHOT_DIR_MODE);
    builder.create(base)?;
    #[cfg(unix)]
    std::fs::set_permissions(base, std::fs::Permissions::from_mode(SNAPSHOT_DIR_MODE))?;
    Ok(())
}

/// Copy one file into the snapshot, creating the destination owner-only (`0600`) from the start so
/// there is no world-readable window between copy and chmod. The source is opened read-only.
fn copy_private(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut source = std::fs::File::open(from)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(SNAPSHOT_FILE_MODE);
    }
    let mut destination = options.open(to)?;
    std::io::copy(&mut source, &mut destination)?;
    std::io::Write::flush(&mut destination)?;
    #[cfg(unix)]
    std::fs::set_permissions(to, std::fs::Permissions::from_mode(SNAPSHOT_FILE_MODE))?;
    Ok(())
}

/// Remove snapshot directories left behind by a killed process. Only `wca-tools-list-*` directories
/// under `temp_root` older than one hour are removed, so a live reader's snapshot is never touched.
fn sweep_stale_snapshots(temp_root: &Path, now_ms: f64) {
    let Ok(entries) = std::fs::read_dir(temp_root) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with(SNAPSHOT_PREFIX) {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|metadata| metadata.modified()) else {
            continue;
        };
        let Ok(since_epoch) = modified.duration_since(std::time::UNIX_EPOCH) else {
            continue;
        };
        if now_ms - since_epoch.as_millis() as f64 > SNAPSHOT_STALE_MS {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn snapshot_database(path: &Path, source_dir: &Path) -> Result<(SnapshotDir, PathBuf), Error> {
    snapshot_database_in(&std::env::temp_dir(), path, source_dir, time::now_ms())
}

fn snapshot_database_in(
    temp_root: &Path,
    path: &Path,
    source_dir: &Path,
    now_ms: f64,
) -> Result<(SnapshotDir, PathBuf), Error> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    sweep_stale_snapshots(temp_root, now_ms);
    let stamp = time::now_ms();
    let sequence = COUNTER.fetch_add(1, Ordering::Relaxed);
    let base = temp_root.join(format!(
        "{SNAPSHOT_PREFIX}{}-{stamp}-{sequence}",
        std::process::id()
    ));
    let snapshot = SnapshotDir(base.clone());
    create_private_dir(&base).map_err(|error| {
        Error::storage(format!(
            "cannot prepare a read-only snapshot of {}: {error}",
            path.display()
        ))
    })?;
    let copy = |name: &str| -> Result<(), Error> {
        let from = source_dir.join(name);
        let to = base.join(name);
        match copy_private(&from, &to) {
            Ok(_) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(Error::storage(format!(
                "cannot snapshot {}: {error}",
                from.display()
            ))),
        }
    };
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            Error::storage(format!(
                "the database path {} has no usable file name",
                path.display()
            ))
        })?;
    copy(file_name)?;
    // Copy only the WAL, not `-shm`: the shared-memory index carries live lock state and SQLite
    // rebuilds it in the writable snapshot directory when the read-only connection opens the WAL.
    copy(&format!("{file_name}-wal"))?;
    Ok((snapshot, base.join(file_name)))
}

/// Read the ledger at `path` without writing. The caller resolves `path` through [`resolve_db_path`].
pub fn list(path: &Path) -> Result<ListResult, Error> {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ListResult {
                present: false,
                dispatches: Vec::new(),
            });
        }
        Err(error) => {
            return Err(Error::storage(format!(
                "cannot inspect the database {}: {error}",
                path.display()
            )));
        }
    };
    if !metadata.is_file() {
        return Err(Error::storage(format!(
            "the database path {} is not a file",
            path.display()
        )));
    }
    if metadata.len() == 0 {
        return Ok(ListResult {
            present: false,
            dispatches: Vec::new(),
        });
    }

    let source_dir = path.parent().unwrap_or_else(|| Path::new("."));
    let (_snapshot, snapshot_path) = snapshot_database(path, source_dir)?;
    let connection = Connection::open_with_flags(
        &snapshot_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| {
        Error::storage(format!(
            "cannot open the database {}: {error}",
            path.display()
        ))
    })?;
    let _ = connection.busy_timeout(READ_BUSY_TIMEOUT);
    let _ = connection.execute_batch("PRAGMA query_only = ON");

    let table_exists: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dispatch')",
            [],
            |row| row.get(0),
        )
        .map_err(|error| {
            Error::storage(format!(
                "cannot read the database {}: {error}",
                path.display()
            ))
        })?;
    if !table_exists {
        return Ok(ListResult {
            present: false,
            dispatches: Vec::new(),
        });
    }

    let mut statement = connection
        .prepare(
            "SELECT id, parent_id, actor, target, project, thread, state, ticket_id, created_at, updated_at \
             FROM dispatch ORDER BY rowid",
        )
        .map_err(|error| Error::storage(format!("cannot read the database {}: {error}", path.display())))?;
    let dispatches = statement
        .query_map([], |row| {
            Ok(ListRow {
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
        })
        .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
        .map_err(|error| {
            Error::storage(format!(
                "cannot read the database {}: {error}",
                path.display()
            ))
        })?;
    Ok(ListResult {
        present: true,
        dispatches,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn snapshot_directory_and_copies_are_owner_only_and_removed_on_drop() {
        let temp = tempfile::tempdir().expect("temp root");
        let source = tempfile::tempdir().expect("source dir");
        let database = source.path().join("dispatch.db");
        let wal = source.path().join("dispatch.db-wal");
        std::fs::write(&database, b"main bytes").expect("write main db");
        std::fs::write(&wal, b"wal bytes").expect("write wal");
        // A permissive source must not leak into the snapshot.
        std::fs::set_permissions(&database, std::fs::Permissions::from_mode(0o644))
            .expect("make the source world-readable");
        std::fs::set_permissions(&wal, std::fs::Permissions::from_mode(0o644))
            .expect("make the wal world-readable");

        let (snapshot, snapshot_path) =
            snapshot_database_in(temp.path(), &database, source.path(), time::now_ms())
                .expect("snapshot");
        let base = snapshot.0.clone();
        assert!(snapshot_path.starts_with(&base));
        let dir_mode = std::fs::metadata(&base)
            .expect("snapshot dir metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            dir_mode, 0o700,
            "snapshot directory must be 0700, got {dir_mode:o}"
        );
        for name in ["dispatch.db", "dispatch.db-wal"] {
            let file_mode = std::fs::metadata(base.join(name))
                .expect("snapshot file metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(file_mode, 0o600, "{name} must be 0600, got {file_mode:o}");
        }
        drop(snapshot);
        assert!(!base.exists(), "the snapshot directory is removed on drop");
    }

    #[test]
    fn stale_snapshots_from_a_killed_process_are_swept_but_fresh_ones_stay() {
        let temp = tempfile::tempdir().expect("temp root");
        let old = temp.path().join(format!("{SNAPSHOT_PREFIX}old"));
        let fresh = temp.path().join(format!("{SNAPSHOT_PREFIX}fresh"));
        let unrelated = temp.path().join("unrelated-dir");
        for dir in [&old, &fresh, &unrelated] {
            std::fs::create_dir(dir).expect("create candidate dir");
        }
        let now = std::time::SystemTime::now();
        let two_hours_ago = now - Duration::from_secs(2 * 60 * 60);
        std::fs::File::open(&old)
            .expect("open old snapshot dir")
            .set_modified(two_hours_ago)
            .expect("age the old snapshot dir");
        let now_ms = now
            .duration_since(std::time::UNIX_EPOCH)
            .expect("epoch")
            .as_millis() as f64;

        sweep_stale_snapshots(temp.path(), now_ms);
        assert!(!old.exists(), "a snapshot older than an hour is swept");
        assert!(fresh.exists(), "a young snapshot is never touched");
        assert!(
            unrelated.exists(),
            "unrelated temp directories are never touched"
        );
    }
}
