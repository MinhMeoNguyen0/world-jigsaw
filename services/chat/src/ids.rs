//! Identifier checks shared by the request parser and identity adapters.

/// Java `UUID.fromString(value).toString().equals(value)`: lower-case, hyphenated, 36 characters.
pub fn canonical_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, &byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_the_canonical_form() {
        assert!(canonical_uuid("12345678-1234-1234-1234-123456789abc"));
        assert!(!canonical_uuid("12345678-1234-1234-1234-123456789ABC"));
        assert!(!canonical_uuid("123456781234123412341234567890ab"));
        assert!(!canonical_uuid("{12345678-1234-1234-1234-123456789abc}"));
        assert!(!canonical_uuid("1-1-1-1-1"));
        assert!(!canonical_uuid(""));
    }
}
