//! The SQLite-backed dispatch ledger: one writer entry point, one short `BEGIN IMMEDIATE`
//! transaction per write.
//!
//! Every write is either fully committed or fully rolled back: the duplicate check, the parent
//! check, the insert/update, and the event append happen in the same transaction. There is no
//! half-registered dispatch and no state change without its event.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use crate::error::Error;
use crate::model::{
    is_legal, parse_state, validate_actor, validate_target, Dispatch, GetInput, RegisterInput,
    TransitionInput, DISPATCHED,
};
use crate::time;

/// The two tables the ledger owns. Column names are part of the contract; do not rename them.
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

fn initialize(connection: &Connection) -> Result<(), Error> {
    connection
        .execute_batch("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;")
        .map_err(|error| Error::storage(format!("cannot configure the database: {error}")))?;
    connection
        .execute_batch(SCHEMA)
        .map_err(|error| Error::storage(format!("cannot create the ledger tables: {error}")))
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
