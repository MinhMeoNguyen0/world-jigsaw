//! Deterministic anonymous display names (port of `AnimalNames.forSubject`).
//!
//! The name depends only on the subject ID: the first two bytes of
//! SHA-256("world-jigsaw-public-name-v1:" + subject) select an adjective and an animal.

use sha2::{Digest, Sha256};

const ADJECTIVES: [&str; 32] = [
    "Brave",
    "Bright",
    "Calm",
    "Clever",
    "Cozy",
    "Curious",
    "Daring",
    "Gentle",
    "Happy",
    "Kind",
    "Lively",
    "Lucky",
    "Merry",
    "Nimble",
    "Patient",
    "Playful",
    "Quiet",
    "Quick",
    "Sunny",
    "Swift",
    "Thoughtful",
    "Tiny",
    "Warm",
    "Wise",
    "Agile",
    "Bold",
    "Cheerful",
    "Friendly",
    "Jolly",
    "Keen",
    "Peaceful",
    "Steady",
];
const ANIMALS: [&str; 32] = [
    "Badger", "Bear", "Beaver", "Bison", "Crane", "Deer", "Dolphin", "Dove", "Falcon", "Finch",
    "Fox", "Gecko", "Heron", "Koala", "Lark", "Lemur", "Lynx", "Marten", "Otter", "Owl", "Panda",
    "Penguin", "Puffin", "Rabbit", "Robin", "Seal", "Sparrow", "Squirrel", "Swan", "Tiger",
    "Turtle", "Wren",
];

/// The base public name for a subject ID (lower-case canonical UUID text).
pub fn for_subject(subject: &str) -> String {
    let digest = Sha256::digest(format!("world-jigsaw-public-name-v1:{subject}").as_bytes());
    format!(
        "{} {}",
        ADJECTIVES[usize::from(digest[0]) % ADJECTIVES.len()],
        ANIMALS[usize::from(digest[1]) % ANIMALS.len()]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_independent_oracle() {
        // Oracle: Python `hashlib.sha256(b"world-jigsaw-public-name-v1:" + subject)`; first two
        // bytes index the word lists. Computed outside this crate, so a wrong prefix or index
        // order would fail here.
        assert_eq!(
            for_subject("12345678-1234-4234-8234-123456789abc"),
            "Brave Bear"
        );
    }

    #[test]
    fn name_is_two_words_and_stable() {
        let name = for_subject("12345678-1234-4234-8234-123456789abc");
        assert_eq!(name.split(' ').count(), 2);
        assert_eq!(name, for_subject("12345678-1234-4234-8234-123456789abc"));
    }
}
