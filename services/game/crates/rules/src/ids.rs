//! Identifier helpers with exact UUID formatting and ordering semantics.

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

/// Canonical UUID form: lower-case.
pub fn canonical(text: &str) -> String {
    key(text)
}

fn halves(text: &str) -> (i64, i64) {
    let hex: String = text.chars().filter(|c| *c != '-').collect();
    let value = u128::from_str_radix(&hex, 16).unwrap_or(0);
    ((value >> 64) as u64 as i64, value as u64 as i64)
}

/// Signed comparison of the most then least significant 64-bit halves, each as `i64`.
pub fn signed_uuid_cmp(a: &str, b: &str) -> Ordering {
    halves(a).cmp(&halves(b))
}

/// Case-insensitive byte order for ASCII identifiers.
pub fn case_insensitive_cmp(a: &str, b: &str) -> Ordering {
    a.bytes()
        .map(|c| c.to_ascii_lowercase())
        .cmp(b.bytes().map(|c| c.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuid_ordering_is_signed() {
        // The high bit set makes the first half negative.
        let high = "80000000-0000-4000-8000-000000000000";
        let low = "00000000-0000-4000-8000-000000000000";
        assert_eq!(signed_uuid_cmp(high, low), Ordering::Less);
        assert!(is_uuid(high));
        assert!(!is_uuid("not-a-uuid"));
    }
}
