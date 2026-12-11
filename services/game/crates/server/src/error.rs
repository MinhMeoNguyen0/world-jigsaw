//! Failures and their wire mapping, matching `GameCommandErrors` and `GameStream.code()`.

use serde_json::{Value, json};

/// Every failure a game operation can produce.
#[derive(Debug, Clone, thiserror::Error)]
pub enum Failure {
    /// A rule, lease or HTTP rejection with a wire code and a client-visible message.
    #[error("{code}: {message}")]
    Coded { code: String, message: String },
    /// No puzzle for today (`PuzzleUnavailable`).
    #[error("puzzle unavailable")]
    Unavailable,
    /// Malformed or inconsistent input (`IllegalArgumentException`).
    #[error("invalid request: {0}")]
    BadRequest(String),
    /// Server-side fault, including storage (`IllegalStateException`, `DataAccessException`).
    #[error("internal: {0}")]
    Internal(String),
}

pub type Result<T, E = Failure> = std::result::Result<T, E>;

pub fn coded(code: &str, message: &str) -> Failure {
    Failure::Coded {
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

impl From<wj_rules::Error> for Failure {
    fn from(value: wj_rules::Error) -> Self {
        match value {
            wj_rules::Error::Rule(rule) => Failure::Coded {
                code: rule.code.to_owned(),
                message: rule.message,
            },
            wj_rules::Error::Invalid(invalid) => Failure::BadRequest(invalid.0),
        }
    }
}

impl From<wj_rules::RuleError> for Failure {
    fn from(rule: wj_rules::RuleError) -> Self {
        Failure::Coded {
            code: rule.code.to_owned(),
            message: rule.message,
        }
    }
}

impl From<wj_rules::Invalid> for Failure {
    fn from(value: wj_rules::Invalid) -> Self {
        Failure::BadRequest(value.0)
    }
}

impl From<sqlx::Error> for Failure {
    fn from(value: sqlx::Error) -> Self {
        Failure::Internal(value.to_string())
    }
}

impl Failure {
    /// Wire code; legacy orientation is reported as an invalid action.
    pub fn code(&self) -> String {
        let code = match self {
            Failure::Coded { code, .. } => code.as_str(),
            Failure::Unavailable => "PUZZLE_UNAVAILABLE",
            Failure::BadRequest(_) => "INVALID_REQUEST",
            Failure::Internal(_) => "INTERNAL_ERROR",
        };
        if code == "UNSUPPORTED_LEGACY_ORIENTATION" {
            "INVALID_ACTION".into()
        } else {
            code.into()
        }
    }

    /// HTTP command message (`GameCommandErrors.handle`).
    pub fn http_message(&self) -> String {
        match self {
            Failure::Coded { code, .. } if code == "UNSUPPORTED_LEGACY_ORIENTATION" => code.clone(),
            Failure::Coded { message, .. } if !message.trim().is_empty() => message.clone(),
            _ => "Unable to process request".into(),
        }
    }

    /// Stream message (`GameStream.message`).
    pub fn stream_message(&self) -> String {
        self.http_message()
    }

    pub fn status(&self) -> u16 {
        match self.code().as_str() {
            "UNAUTHENTICATED" => 401,
            "FORBIDDEN" => 403,
            "MESSAGE_TOO_LARGE" => 413,
            "PUZZLE_UNAVAILABLE" => 503,
            "PIECE_BUSY" | "STALE_REVISION" | "QUOTA_EXCEEDED" | "TURN_CLOSED"
            | "PUZZLE_CLOSED" | "COMMAND_CONFLICT" => 409,
            "INTERNAL_ERROR" => 500,
            _ => 400,
        }
    }

    pub fn retryable(&self) -> bool {
        matches!(
            self.code().as_str(),
            "INTERNAL_ERROR" | "PUZZLE_UNAVAILABLE"
        )
    }

    /// The `Error` object of the contract.
    pub fn error_object(&self, message: String) -> Value {
        json!({
            "code": self.code(),
            "message": message,
            "requestId": uuid::Uuid::new_v4().to_string(),
            "retryable": self.retryable(),
        })
    }
}
