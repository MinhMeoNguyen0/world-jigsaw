//! Wall clock.

use chrono::{DateTime, SecondsFormat, Utc};

/// The current time, truncated to microsecond precision.
pub fn now() -> DateTime<Utc> {
    let now = Utc::now();
    DateTime::from_timestamp_micros(now.timestamp_micros()).unwrap_or(now)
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
