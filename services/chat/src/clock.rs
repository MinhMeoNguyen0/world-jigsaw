//! Wall clock, replaceable in tests.

use std::sync::{Arc, Mutex};

use chrono::{DateTime, SecondsFormat, Utc};

#[derive(Clone, Default)]
pub struct Clock {
    fixed: Option<Arc<Mutex<DateTime<Utc>>>>,
}

impl Clock {
    pub fn system() -> Self {
        Self { fixed: None }
    }

    pub fn fixed(at: DateTime<Utc>) -> Self {
        Self {
            fixed: Some(Arc::new(Mutex::new(at))),
        }
    }

    /// Microsecond precision.
    pub fn now(&self) -> DateTime<Utc> {
        match &self.fixed {
            Some(fixed) => *fixed.lock().expect("clock"),
            None => {
                let now = Utc::now();
                DateTime::from_timestamp_micros(now.timestamp_micros()).unwrap_or(now)
            }
        }
    }

    pub fn epoch_seconds(&self) -> i64 {
        self.now().timestamp()
    }
}

/// Current Unix time in whole seconds.
pub fn epoch_seconds() -> i64 {
    Utc::now().timestamp()
}

/// Current Unix time in milliseconds.
pub fn epoch_millis() -> i64 {
    Utc::now().timestamp_millis()
}

/// ISO-8601 UTC, fraction in 0/3/6/9 digits, `Z` suffix.
pub fn iso(at: &DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_uses_0_3_6_9_fraction_digits() {
        for text in [
            "2026-11-07T12:00:00Z",
            "2026-11-07T12:00:00.120Z",
            "2026-11-07T12:00:00.123456Z",
        ] {
            let at = DateTime::parse_from_rfc3339(text)
                .unwrap()
                .with_timezone(&Utc);
            assert_eq!(iso(&at), text);
        }
    }
}
