//! One failure shape for every caller-controlled error: a stable machine code, one human sentence,
//! and the process exit status the CLI must use.
//!
//! Exit codes are part of the contract: `1` means the request was understood and refused (a business
//! rejection such as `duplicate_id`), `2` means it could not be understood at all (bad JSON, bad
//! invocation). Storage failures are reported as `storage_error` with exit `1`; they are not a
//! malformed request.

use std::fmt;

/// The request was understood and refused.
pub const EXIT_BUSINESS: u8 = 1;
/// The request could not be understood: argv or JSON failed to parse.
pub const EXIT_USAGE: u8 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    /// Stable machine code. Callers branch on this, never on `message`.
    pub code: &'static str,
    /// One human sentence. The CLI flattens it to a single line.
    pub message: String,
    /// [`EXIT_BUSINESS`] or [`EXIT_USAGE`].
    pub exit: u8,
}

impl Error {
    /// A business rejection: exit `1`.
    pub fn reject(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            exit: EXIT_BUSINESS,
        }
    }

    /// A value that parsed as JSON but violates the contract: exit `1`.
    pub fn bad_input(message: impl Into<String>) -> Self {
        Self::reject("bad_input", message)
    }

    /// Malformed stdin JSON: a parse error, exit `2`.
    pub fn parse(message: impl Into<String>) -> Self {
        Self {
            code: "bad_input",
            message: message.into(),
            exit: EXIT_USAGE,
        }
    }

    /// A bad invocation (unknown subcommand, missing option value): exit `2`.
    pub fn usage(message: impl Into<String>) -> Self {
        Self {
            code: "usage",
            message: message.into(),
            exit: EXIT_USAGE,
        }
    }

    /// An environment-supplied database path that cannot be trusted: exit `1`.
    ///
    /// The repository's `home.js` rejects a relative `WHEELCHAIR_AGENT_HOME` with `HOME_INVALID`;
    /// this process follows the same rule for every environment-derived path, because a relative
    /// path would silently select a different ledger per spawn directory.
    pub fn invalid_path(message: impl Into<String>) -> Self {
        Self::reject("invalid_path", message)
    }

    /// A database or filesystem failure: exit `1`.
    pub fn storage(message: impl Into<String>) -> Self {
        Self::reject("storage_error", message)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for Error {}
