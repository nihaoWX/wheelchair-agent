//! `wca-tools` — the only writer of the wheelchair-agent dispatch ledger.
//!
//! The crate exposes a small library ([`store`], [`model`]) and one binary (`wca-tools`) whose
//! contract is one JSON document on stdin and one JSON line on stdout. The CLI is deliberately the
//! only entry point for the future JavaScript shim: it spawns this binary, writes one request, and
//! reads one response. No JavaScript files call it yet.
//!
//! The contract lives in `README.md` next to this crate; the short version:
//!
//! - `register`, `transition`, `get`, `list` read one JSON object from stdin;
//! - success is `{"ok":true,"dispatch":…}` (a missing `get` is `null`), `advance` returns its
//!   report, and `list` returns `{"ok":true,"present":…,"dispatches":[…]}` without `ask`;
//! - `list` is read-only: it never creates the database, its directory or its tables;
//! - refusal is `{"ok":false,"code":…,"message":…}` with exit `1`;
//! - a malformed invocation or JSON is the same envelope with exit `2`.

pub mod advance;
pub mod error;
pub mod event_log;
pub mod model;
pub mod store;
pub mod time;

pub use advance::{AdvanceError, AdvanceInput, AdvanceResult, AdvancedRow, EventLogReport};
pub use error::Error;
pub use event_log::CursorSummary;
pub use model::{Dispatch, GetInput, ListInput, ListRow, RegisterInput, TransitionInput};

/// The contract version printed by `wca-tools --version`.
pub const VERSION: u64 = 1;

/// The program name printed by `wca-tools --version`.
pub const NAME: &str = "wca-tools";

/// The build label: the checkout's short git sha, or `dev` when the build had no git.
pub fn build_label() -> &'static str {
    option_env!("WCA_TOOLS_BUILD").unwrap_or("dev")
}
