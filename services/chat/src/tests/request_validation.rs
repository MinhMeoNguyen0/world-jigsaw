//! Port of `ChatRequestValidationTest`.

use std::time::Duration;

use bytes::Bytes;
use http_body_util::Full;
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use super::support::*;
use crate::request::{self, ChatRequest, ReadError};
use crate::unicode;

async fn read(body: impl Into<Bytes>) -> Result<ChatRequest, ReadError> {
    request::read(Full::new(body.into()), 40).await
}

fn body(text: &str) -> String {
    json!({"schemaVersion": 1, "messageId": FIXED_ID, "text": text}).to_string()
}

#[tokio::test]
async fn rejects_invalid_values_before_reading_their_unbounded_remainder() {
    let server = local().await;
    let prefixes = [
        format!(r#"{{"messageId":"{}"#, "a".repeat(40)),
        r#"{"unknown": ["#.to_owned(),
        format!(r#"{{"{}"#, "z".repeat(20)),
        format!(r#"{{"text":"{}"#, "x".repeat(1024)),
        format!(r#"{{"text":"a{}{}"#, "\u{301}".repeat(511), "x".repeat(40)),
        format!(
            r#"{{"text":"a{}{}"#,
            "\\u0301".repeat(511),
            "\\u0061".repeat(40)
        ),
        format!(r#"{{"text":"a{}{}"#, "\u{301}".repeat(511), "🙂".repeat(40)),
        format!(
            r#"{{"text":"a{}{}中"#,
            "\u{301}".repeat(511),
            " ".repeat(39)
        ),
        format!(
            r#"{{"text":"a{}{}{}"#,
            "\u{301}".repeat(511),
            " ".repeat(40),
            "\u{301}"
        ),
        format!(r#"{{"text":"{}{}"#, "a".repeat(39), "\u{200B}\u{301}"),
        format!(r#"{{"text":"{}{}"#, "a".repeat(39), "\u{200B}\u{200D}"),
        format!(r#"{{"text":"{}{}"#, "a".repeat(39), "\u{200B}\u{903}"),
        format!(r#"{{"text":"{}{}"#, "a".repeat(39), "\\u200B\\u0301"),
        r#"{"schemaVersion":2"#.to_owned(),
    ];
    for prefix in prefixes {
        let mut raw = Raw::connect(server.port()).await;
        raw.write(format!(
            "POST /api/v1/chat/messages HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             X-Local-Subject: {SUBJECT}\r\nContent-Length: 134217728\r\n\r\n{prefix}"
        ))
        .await;
        let status = raw.line().await;
        assert!(status.is_some(), "{prefix}");
        let status = status.unwrap();
        assert!(status.starts_with("HTTP/1.1 400 "), "{status}");
    }
}

#[tokio::test]
async fn request_parser_follows_unicode_fixtures() {
    let fixture: Value = serde_json::from_str(&fixture("chat-wire-proposal.json")).unwrap();
    for vector in fixture["unicodeFixtures"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        let result = read(body(vector["input"].as_str().unwrap())).await;
        if vector["valid"].as_bool().unwrap() {
            assert_eq!(
                result.map(|r| r.text).ok().as_deref(),
                vector["normalized"].as_str(),
                "{name}"
            );
        } else {
            assert!(result.is_err(), "{name}");
        }
    }
}

#[tokio::test]
async fn incremental_validation_matches_unicode151_boundary_fixtures() {
    let mut cases = 0;
    for line in fixture("GraphemeBreakTest-15.1.0.txt").lines() {
        let spec = line.split('#').next().unwrap().trim();
        if spec.is_empty() {
            continue;
        }
        let sample: Vec<u32> = spec
            .split_whitespace()
            .filter(|token| !matches!(*token, "÷" | "×"))
            .map(|hex| u32::from_str_radix(hex, 16).unwrap())
            .collect();
        if sample
            .iter()
            .any(|&cp| unicode::control(cp) || unicode::white_space(cp))
        {
            continue;
        }
        let text: String = "a".repeat(39)
            + &sample
                .iter()
                .map(|&cp| char::from_u32(cp).unwrap())
                .collect::<String>();
        // Java counted with ICU's BreakIterator; the counter matches it on the conformance file.
        let clusters = crate::grapheme::count(&text);
        let result = read(body(&text)).await;
        if clusters <= 40 {
            assert_eq!(
                result.map(|r| r.text).ok(),
                Some(text.nfc().collect::<String>()),
                "{spec}"
            );
        } else {
            assert!(result.is_err(), "{spec}");
        }
        cases += 1;
    }
    assert!(cases > 500);
}

#[tokio::test]
async fn long_valid_clusters_are_processed_promptly() {
    let texts = [
        "\u{1100}".repeat(10000),
        "\u{600}".repeat(10000) + "a",
        "👩\u{200D}".repeat(3000) + "👩",
        "क्".repeat(5000) + "क",
    ];
    let check = async {
        for text in &texts {
            assert_eq!(read(body(text)).await.unwrap().text, *text);
        }
    };
    tokio::time::timeout(Duration::from_secs(12), check)
        .await
        .expect("long clusters in time");
}

#[tokio::test]
async fn decodes_escapes_and_preserves_long_clusters_at_the_limit() {
    let long_text = format!("{}a{}", "x".repeat(39), "\u{301}".repeat(10000));
    let request = format!(r#"{{"text":"{long_text}","schemaVersion":1,"messageId":"{FIXED_ID}"}}"#);
    let parsed = read(request.clone()).await.unwrap();
    assert_eq!(parsed.message_id, FIXED_ID);
    assert_eq!(parsed.text, long_text.nfc().collect::<String>());
    let too_long = request.replace(&"x".repeat(39), &"x".repeat(40));
    assert!(read(too_long).await.is_err());
    let trimmed = format!(
        r#"{{"text":"{}ok{}","schemaVersion":1,"messageId":"{FIXED_ID}"}}"#,
        " ".repeat(10000),
        " ".repeat(10000)
    );
    assert_eq!(read(trimmed).await.unwrap().text, "ok");
}
