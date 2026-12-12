//! Chat text normalization (the Java service's `ChatServer.normalize`).

use unicode_normalization::UnicodeNormalization;

use crate::{grapheme, unicode};

/// Default grapheme limit for display names.
pub const MAX_GRAPHEMES: usize = 40;

/// NFC, trimmed of White_Space, 1 to `max_graphemes` extended grapheme clusters, no controls.
/// `None` when the input is not acceptable chat text.
pub fn normalize_with(input: &str, max_graphemes: usize) -> Option<String> {
    if input.chars().any(|ch| unicode::control(ch as u32)) {
        return None;
    }
    let value: String = input.nfc().collect();
    let value = value.trim_matches(|ch: char| unicode::white_space(ch as u32));
    let count = grapheme::count(value);
    if count == 0 || count > max_graphemes {
        return None;
    }
    Some(value.to_owned())
}

pub fn normalize(input: &str) -> Option<String> {
    normalize_with(input, MAX_GRAPHEMES)
}

/// Java `String.length()`: UTF-16 code units.
pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

#[cfg(test)]
mod tests {
    #[test]
    fn normalization_data_is_unicode_15_1() {
        assert_eq!(unicode_normalization::UNICODE_VERSION, (15, 1, 0));
    }
}
