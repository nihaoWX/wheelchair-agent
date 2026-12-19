//! `wca-tools` CLI: one subcommand, one JSON document on stdin, one JSON line on stdout.
//!
//! Exit status is part of the contract: `0` success, `1` business rejection, `2` usage/parse error.
//! Nothing but the response envelope is ever written to stdout; diagnostics belong on stderr, and
//! the current implementation has none to add.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use serde::de::DeserializeOwned;
use serde::Serialize;
use wca_tools::advance::{self, AdvanceInput, AdvanceResult};
use wca_tools::model::{GetInput, ListInput, RegisterInput, TransitionInput};
use wca_tools::{build_label, store, Error, NAME, VERSION};

const USAGE: &str = "usage: wca-tools [--db <path>] <register|transition|get|advance|list>  (one JSON request on stdin)\n       wca-tools --version";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() == 1 && args[0] == "--version" {
        println!(
            "{{\"v\":{},\"name\":\"{}\",\"build\":\"{}\"}}",
            VERSION,
            NAME,
            build_label()
        );
        return ExitCode::SUCCESS;
    }
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            emit_failure(&error);
            ExitCode::from(error.exit)
        }
    }
}

fn run(args: &[String]) -> Result<(), Error> {
    let cli = Cli::parse(args)?;
    let db_path = store::resolve_db_path(cli.db.as_deref())?;
    if let Command::List = cli.command {
        // A read must never create the ledger or its tables: skip `store::open` entirely.
        let _: ListInput = read_input()?;
        let result = store::list(&db_path)?;
        return emit_list(&result);
    }
    let mut connection = store::open(&db_path)?;
    match cli.command {
        Command::Register => {
            let input: RegisterInput = read_input()?;
            let dispatch = store::register(&mut connection, &input)?;
            emit_success(&dispatch)
        }
        Command::Transition => {
            let input: TransitionInput = read_input()?;
            let dispatch = store::transition(&mut connection, &input)?;
            emit_success(&dispatch)
        }
        Command::Get => {
            let input: GetInput = read_input()?;
            let dispatch = store::get(&connection, &input)?;
            emit_success(&dispatch)
        }
        Command::Advance => {
            let input: AdvanceInput = read_input()?;
            let result = advance::advance(&mut connection, &input)?;
            emit_advance(&result)
        }
        Command::List => unreachable!("handled before opening the writer"),
    }
}

#[derive(Debug, Clone, Copy)]
enum Command {
    Register,
    Transition,
    Get,
    Advance,
    List,
}

impl Command {
    fn parse(value: &str) -> Result<Self, Error> {
        match value {
            "register" => Ok(Self::Register),
            "transition" => Ok(Self::Transition),
            "get" => Ok(Self::Get),
            "advance" => Ok(Self::Advance),
            "list" => Ok(Self::List),
            other => Err(Error::usage(format!(
                "unknown subcommand {other:?}; expected \"register\", \"transition\", \"get\", \"advance\" or \"list\""
            ))),
        }
    }
}

#[derive(Debug)]
struct Cli {
    command: Command,
    db: Option<PathBuf>,
}

impl Cli {
    fn parse(args: &[String]) -> Result<Self, Error> {
        let mut command = None;
        let mut db = None;
        let mut index = 0;
        while index < args.len() {
            let argument = &args[index];
            if argument == "--db" {
                index += 1;
                let value = args
                    .get(index)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| Error::usage("--db needs a path"))?;
                db = Some(PathBuf::from(value));
            } else if let Some(value) = argument.strip_prefix("--db=") {
                if value.is_empty() {
                    return Err(Error::usage("--db needs a path"));
                }
                db = Some(PathBuf::from(value));
            } else if argument.starts_with('-') {
                return Err(Error::usage(format!("unknown option {argument:?}")));
            } else if command.is_some() {
                return Err(Error::usage(format!(
                    "unexpected argument {argument:?}; expected exactly one subcommand"
                )));
            } else {
                command = Some(Command::parse(argument)?);
            }
            index += 1;
        }
        match command {
            Some(command) => Ok(Self { command, db }),
            None => Err(Error::usage(USAGE)),
        }
    }
}

fn read_input<T: DeserializeOwned>() -> Result<T, Error> {
    let mut text = String::new();
    std::io::stdin()
        .read_to_string(&mut text)
        .map_err(|error| Error::parse(format!("cannot read stdin: {error}")))?;
    serde_json::from_str(&text)
        .map_err(|error| Error::parse(format!("the request is not valid JSON: {error}")))
}

/// A dedicated struct, not a `serde_json::json!` map: struct fields serialize in declaration order,
/// so the envelope's `ok` always comes first even when `serde_json`'s `preserve_order` feature is
/// unified on by another workspace crate.
#[derive(Serialize)]
struct Success<'a, T: Serialize> {
    ok: bool,
    dispatch: &'a T,
}

#[derive(Serialize)]
struct AdvanceSuccess {
    ok: bool,
    advanced: Vec<wca_tools::AdvancedRow>,
    errors: Vec<wca_tools::AdvanceError>,
    event_log: Option<wca_tools::EventLogReport>,
}

#[derive(Serialize)]
struct ListSuccess {
    ok: bool,
    present: bool,
    dispatches: Vec<wca_tools::ListRow>,
}

fn emit_list(result: &store::ListResult) -> Result<(), Error> {
    write_line(&ListSuccess {
        ok: true,
        present: result.present,
        dispatches: result.dispatches.clone(),
    })
}

fn emit_advance(result: &AdvanceResult) -> Result<(), Error> {
    write_line(&AdvanceSuccess {
        ok: true,
        advanced: result.advanced.clone(),
        errors: result.errors.clone(),
        event_log: result.event_log.clone(),
    })
}

#[derive(Serialize)]
struct Failure<'a> {
    ok: bool,
    code: &'a str,
    message: &'a str,
}

fn emit_success<T: Serialize>(dispatch: &T) -> Result<(), Error> {
    write_line(&Success { ok: true, dispatch })
}

fn emit_failure(error: &Error) {
    let message = one_line(&error.message);
    let response = Failure {
        ok: false,
        code: error.code,
        message: &message,
    };
    // There is no second channel for "could not write the failure"; exit code still says 1.
    let _ = write_line(&response);
}

/// Flatten a message so the response is guaranteed to be one physical line.
fn one_line(message: &str) -> String {
    message.replace(['\n', '\r'], " ")
}

fn write_line<T: Serialize>(value: &T) -> Result<(), Error> {
    let text = serde_json::to_string(value)
        .map_err(|error| Error::storage(format!("cannot serialize the response: {error}")))?;
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(text.as_bytes())
        .and_then(|()| stdout.write_all(b"\n"))
        .map_err(|error| Error::storage(format!("cannot write stdout: {error}")))
}
