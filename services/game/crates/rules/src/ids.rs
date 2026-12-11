//! Identifier helpers that reproduce the Java backend's UUID semantics exactly.

use std::cmp::Ordering;

/// `true` for the 8-4-4-4-12 hexadecimal form, case-insensitive.
pub fn is_uuid(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(i, b)| match i {
        8 | 13 | 18 | 23 => *b == b'-',
        _ => b.is_ascii_hexdigit(),
    })
}

/// Lower-case key used for every identity comparison.
pub fn key(text: &str) -> String {
    text.to_ascii_lowercase()
}

/// Java `UUID.toString()` form: lower-case, canonical.
pub fn canonical(text: &str) -> String {
    key(text)
}

fn halves(text: &str) -> (i64, i64) {
    let hex: String = text.chars().filter(|c| *c != '-').collect();
    let value = u128::from_str_radix(&hex, 16).unwrap_or(0);
    ((value >> 64) as u64 as i64, value as u64 as i64)
}

/// Java's `UUID.compareTo`: signed comparison of the most then least significant halves.
pub fn java_cmp(a: &str, b: &str) -> Ordering {
    halves(a).cmp(&halves(b))
}

/// Java's `String.CASE_INSENSITIVE_ORDER` for ASCII identifiers.
pub fn case_insensitive_cmp(a: &str, b: &str) -> Ordering {
    a.bytes()
        .map(|c| c.to_ascii_lowercase())
        .cmp(b.bytes().map(|c| c.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn java_ordering_is_signed() {
        // The high bit set makes the first half negative in Java.
        let high = "80000000-0000-4000-8000-000000000000";
        let low = "00000000-0000-4000-8000-000000000000";
        assert_eq!(java_cmp(high, low), Ordering::Less);
        assert!(is_uuid(high));
        assert!(!is_uuid("not-a-uuid"));
    }
}
