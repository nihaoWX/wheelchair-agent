//! The dispatch ledger's data shapes and the state machine.
//!
//! The ledger is one row per dispatch plus an append-only event per state change. Field names are
//! the column names; the CLI speaks JSON with these exact snake_case keys.

use serde::{Deserialize, Serialize};

use crate::error::Error;

pub const DISPATCHED: &str = "dispatched";
pub const ACCEPTED: &str = "accepted";
pub const RUNNING: &str = "running";
pub const DONE: &str = "done";
pub const FAILED: &str = "failed";

/// Every state the ledger knows. `done` and `failed` are terminal.
pub const STATES: [&str; 5] = [DISPATCHED, ACCEPTED, RUNNING, DONE, FAILED];

/// One row of `dispatch`. `register` creates it in [`DISPATCHED`]; only `transition` changes
/// `state`/`updated_at`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dispatch {
    pub id: String,
    pub parent_id: Option<String>,
    pub actor: String,
    pub target: String,
    pub project: String,
    pub thread: String,
    pub ask: String,
    pub state: String,
    pub ticket_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// `wca-tools register` input. The caller owns the id; the ledger refuses a duplicate.
///
/// `deny_unknown_fields` is deliberate: the parent chain is joined by `parent_id`, so a typo such
/// as `paren_id` must fail loudly instead of silently creating a root dispatch.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegisterInput {
    pub id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub actor: String,
    pub target: String,
    pub project: String,
    pub thread: String,
    pub ask: String,
    #[serde(default)]
    pub ticket_id: Option<String>,
}

/// `wca-tools transition` input. `to` must be a state name; legality is checked against the stored
/// current state, never supplied by the caller.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransitionInput {
    pub id: String,
    pub to: String,
    #[serde(default)]
    pub note: Option<String>,
}

/// `wca-tools get` input.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GetInput {
    pub id: String,
}

/// `actor` is `operator`, `spv`, or `subspv:<project>` (project non-empty).
pub fn validate_actor(actor: &str) -> Result<(), Error> {
    if actor == "operator" || actor == "spv" {
        return Ok(());
    }
    if let Some(project) = actor.strip_prefix("subspv:") {
        if !project.is_empty() {
            return Ok(());
        }
    }
    Err(Error::bad_input(format!(
        "actor must be \"operator\", \"spv\" or \"subspv:<project>\", got {actor:?}"
    )))
}

/// `target` is `worker` or `subspv`.
pub fn validate_target(target: &str) -> Result<(), Error> {
    match target {
        "worker" | "subspv" => Ok(()),
        _ => Err(Error::bad_input(format!(
            "target must be \"worker\" or \"subspv\", got {target:?}"
        ))),
    }
}

/// A state name as a `'static` value the rest of the code can compare without allocating.
pub fn parse_state(value: &str) -> Result<&'static str, Error> {
    match value {
        DISPATCHED => Ok(DISPATCHED),
        ACCEPTED => Ok(ACCEPTED),
        RUNNING => Ok(RUNNING),
        DONE => Ok(DONE),
        FAILED => Ok(FAILED),
        _ => Err(Error::bad_input(format!(
            "unknown state {value:?}; expected one of {}",
            STATES.join(", ")
        ))),
    }
}

/// The whole state machine. `dispatched -> accepted -> running -> done`, and any non-terminal state
/// may go to `failed`. Everything else is refused, including every move out of a terminal state.
pub fn is_legal(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        (DISPATCHED, ACCEPTED)
            | (ACCEPTED, RUNNING)
            | (RUNNING, DONE)
            | (DISPATCHED, FAILED)
            | (ACCEPTED, FAILED)
            | (RUNNING, FAILED)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_the_three_actor_forms() {
        for actor in ["operator", "spv", "subspv:tools/wheelchair-agent"] {
            assert!(validate_actor(actor).is_ok(), "{actor}");
        }
    }

    #[test]
    fn refuses_a_bare_or_empty_subspv_actor() {
        for actor in ["subspv", "subspv:", "human", ""] {
            let error = validate_actor(actor).unwrap_err();
            assert_eq!(error.code, "bad_input");
            assert_eq!(error.exit, 1);
        }
    }

    #[test]
    fn accepts_only_the_two_targets() {
        assert!(validate_target("worker").is_ok());
        assert!(validate_target("subspv").is_ok());
        for target in ["orchestrator", "", "Worker"] {
            assert_eq!(validate_target(target).unwrap_err().code, "bad_input");
        }
    }

    #[test]
    fn only_the_six_listed_moves_are_legal() {
        let legal = [
            (DISPATCHED, ACCEPTED),
            (ACCEPTED, RUNNING),
            (RUNNING, DONE),
            (DISPATCHED, FAILED),
            (ACCEPTED, FAILED),
            (RUNNING, FAILED),
        ];
        for from in STATES {
            for to in STATES {
                assert_eq!(
                    is_legal(from, to),
                    legal.contains(&(from, to)),
                    "{from} -> {to}"
                );
            }
        }
    }
}
