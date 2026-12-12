//! World Jigsaw chat relay: live, unsaved messages between players of the shared puzzle.

pub mod clock;
pub mod grapheme;
pub mod identity;
pub mod ids;
pub mod json;
pub mod names;
pub mod origin;
pub mod request;
pub mod server;
pub mod settings;
pub mod text;
pub mod unicode;

#[cfg(test)]
mod tests;
