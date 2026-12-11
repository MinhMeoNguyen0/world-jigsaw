//! Clock, time formatting and canonical JSON shared by every module.

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;

pub type Instant = DateTime<Utc>;

/// Wall clock. Tests and the simulator can swap this via `Clock::fixed`.
#[derive(Clone, Default)]
pub struct Clock {
    fixed: Option<std::sync::Arc<std::sync::Mutex<Instant>>>,
}

impl Clock {
    pub fn system() -> Self {
        Self { fixed: None }
    }

    pub fn fixed(at: Instant) -> Self {
        Self {
            fixed: Some(std::sync::Arc::new(std::sync::Mutex::new(at))),
        }
    }

    pub fn advance(&self, by: chrono::Duration) {
        if let Some(fixed) = &self.fixed {
            let mut at = fixed.lock().expect("clock");
            *at += by;
        }
    }

    /// Microsecond precision, as Java's system clock gives on Linux.
    pub fn now(&self) -> Instant {
        match &self.fixed {
            Some(fixed) => *fixed.lock().expect("clock"),
            None => {
                let now = Utc::now();
                DateTime::from_timestamp_micros(now.timestamp_micros()).unwrap_or(now)
            }
        }
    }
}

/// Java `Instant.toString()`: ISO-8601 UTC, fraction in 0/3/6/9 digits, `Z` suffix.
pub fn iso(at: &Instant) -> String {
    at.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

/// RFC 8785 canonical JSON text, used for idempotency comparisons.
pub fn canonical(value: &Value) -> String {
    serde_json_canonicalizer::to_string(value).unwrap_or_default()
}

/// Lower-case canonical UUID text, or `None` when the value is not a UUID.
pub fn uuid_text(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|s| wj_rules::ids::is_uuid(s))
        .map(wj_rules::ids::key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_matches_java_instant() {
        let at = DateTime::parse_from_rfc3339("2026-11-07T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(iso(&at), "2026-11-07T12:00:00Z");
        let at = DateTime::parse_from_rfc3339("2026-11-07T12:00:00.120Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(iso(&at), "2026-11-07T12:00:00.120Z");
        let at = DateTime::parse_from_rfc3339("2026-11-07T12:00:00.123456Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(iso(&at), "2026-11-07T12:00:00.123456Z");
    }
}
