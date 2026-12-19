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

/// `wca-tools list` input. The read-only query takes no options yet; an empty object keeps the
/// one-JSON-document-on-stdin contract uniform across every subcommand.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ListInput {}

/// One row of the read-only dispatch index. `ask` is deliberately absent: liveness only needs the
/// row's identity, owner, project/thread and state, never the task text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ListRow {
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

/// Evidence for advancing one row on the read side. The evidence gatherer fills these fields from
/// the source of truth (the superagent ticket or the subspv ledger/outbox); the state machine below
/// turns them into the legal list of transitions without guessing about unknown values.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Evidence {
    /// The target accepted the dispatch (a ticket exists, or the subspv ledger recorded the task).
    pub accepted: bool,
    /// Work has started (an assignment has `startedAt`/`running`, or the subspv task is processing).
    pub running: bool,
    /// A terminal outcome proven by evidence: [`DONE`] or [`FAILED`].
    pub terminal: Option<&'static str>,
    /// The other side's ticket id, filled only when the row has none yet.
    pub ticket_id: Option<String>,
    /// One human-readable line naming the evidence, stored on each event this advance appends.
    pub note: String,
}

/// The transitions that evidence proves from `from`. The order follows the state machine, so a
/// single tick can walk `dispatched -> accepted -> running -> done` when the evidence already proves
/// all three. Unknown states and unknown terminal values produce no steps, never an error.
pub fn advance_steps(from: &str, evidence: &Evidence) -> Vec<&'static str> {
    let mut steps = Vec::new();
    let mut state = from;

    // A proved failure may go straight from `dispatched` to `failed`; when acceptance/running is
    // also proved, those steps are recorded first. A proved success must walk through running.
    let needs_accepted = evidence.accepted || evidence.running || evidence.terminal == Some(DONE);
    if state == DISPATCHED && needs_accepted {
        steps.push(ACCEPTED);
        state = ACCEPTED;
    }
    if state == ACCEPTED && (evidence.running || evidence.terminal == Some(DONE)) {
        steps.push(RUNNING);
        state = RUNNING;
    }
    match (state, evidence.terminal) {
        (RUNNING, Some(DONE)) => steps.push(DONE),
        (DISPATCHED | ACCEPTED | RUNNING, Some(FAILED)) => steps.push(FAILED),
        _ => {}
    }
    steps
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
    #[test]
    fn advance_walks_all_legal_steps_that_evidence_proves() {
        let mut evidence = Evidence::default();
        assert!(advance_steps(DISPATCHED, &evidence).is_empty());

        evidence.accepted = true;
        assert_eq!(advance_steps(DISPATCHED, &evidence), vec![ACCEPTED]);
        assert!(advance_steps(ACCEPTED, &evidence).is_empty());

        evidence.running = true;
        assert_eq!(
            advance_steps(DISPATCHED, &evidence),
            vec![ACCEPTED, RUNNING]
        );
        assert_eq!(advance_steps(ACCEPTED, &evidence), vec![RUNNING]);

        evidence.terminal = Some(DONE);
        assert_eq!(
            advance_steps(DISPATCHED, &evidence),
            vec![ACCEPTED, RUNNING, DONE]
        );
        assert_eq!(advance_steps(RUNNING, &evidence), vec![DONE]);
        assert!(advance_steps(DONE, &evidence).is_empty());
        assert!(advance_steps(FAILED, &evidence).is_empty());
    }

    #[test]
    fn advance_can_fail_directly_or_through_proved_steps() {
        let direct = Evidence {
            terminal: Some(FAILED),
            ..Evidence::default()
        };
        assert_eq!(advance_steps(DISPATCHED, &direct), vec![FAILED]);

        let accepted = Evidence {
            accepted: true,
            terminal: Some(FAILED),
            ..Evidence::default()
        };
        assert_eq!(advance_steps(DISPATCHED, &accepted), vec![ACCEPTED, FAILED]);

        let running = Evidence {
            accepted: true,
            running: true,
            terminal: Some(FAILED),
            ..Evidence::default()
        };
        assert_eq!(advance_steps(ACCEPTED, &running), vec![RUNNING, FAILED]);
        assert_eq!(advance_steps(FAILED, &running), Vec::<&str>::new());
    }

    #[test]
    fn terminal_states_never_move_and_unknown_states_are_ignored() {
        let evidence = Evidence {
            accepted: true,
            running: true,
            terminal: Some(DONE),
            ..Evidence::default()
        };
        for state in [DONE, FAILED] {
            assert!(advance_steps(state, &evidence).is_empty(), "{state}");
        }
        assert!(advance_steps("mystery", &evidence).is_empty());
        // Every emitted step is legal.
        for from in STATES {
            let steps = advance_steps(from, &evidence);
            let mut current = from;
            for to in steps {
                assert!(is_legal(current, to), "{current} -> {to}");
                current = to;
            }
        }
    }
}
