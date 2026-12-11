//! World Jigsaw game rules: a deterministic port of the Java backend's `BoardValidator`,
//! `LocalGeometry` and `DraftRules`. No I/O, clocks or randomness live here.

pub mod board;
pub mod draft;
pub mod geometry;
pub mod ids;
pub mod model;

pub use board::{Board, Invalid};
pub use draft::{ActionView, Confirmation, Draft, GroupView, JoinState};

/// A rule rejection with a wire error code (`DraftRules.RuleError`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{code}: {message}")]
pub struct RuleError {
    pub code: &'static str,
    pub message: String,
}

impl RuleError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Any failure from a draft operation.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Rule(#[from] RuleError),
    /// Board data that cannot be processed (`IllegalArgumentException`).
    #[error(transparent)]
    Invalid(#[from] Invalid),
}

impl Error {
    pub fn rule(code: &'static str, message: impl Into<String>) -> Self {
        Self::Rule(RuleError::new(code, message))
    }
}

pub type Result<T, E = Error> = std::result::Result<T, E>;
