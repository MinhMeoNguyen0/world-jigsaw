//! Port of `AssertionIdentityTest`, plus configuration from the environment.

use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{Map, Value, json};

use super::support::*;
use crate::clock::{Clock, epoch_seconds};
use crate::identity::{self, AssertionIdentity};

const JTI: &str = "87654321-1234-1234-1234-123456789abc";
const ISSUER: &str = "local-game";

fn key() -> SigningKey {
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    SigningKey::from_bytes(&seed)
}

fn claims() -> Map<String, Value> {
    let now = epoch_seconds();
    json!({
        "schemaVersion": 1,
        "iss": ISSUER,
        "aud": "world-jigsaw-chat",
        "sub": SUBJECT,
        "jti": JTI,
        "iat": now,
        "exp": now + 120,
        "displayName": "Mira",
    })
    .as_object()
    .unwrap()
    .clone()
}

fn token(claims: &Map<String, Value>, signer: &SigningKey, key_id: &str) -> String {
    let header =
        URL_SAFE_NO_PAD.encode(json!({"alg": "EdDSA", "typ": "JWT", "kid": key_id}).to_string());
    let payload = URL_SAFE_NO_PAD.encode(Value::Object(claims.clone()).to_string());
    let input = format!("{header}.{payload}");
    let signature = signer.sign(input.as_bytes());
    format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
}

async fn server(signer: &SigningKey) -> crate::server::ChatServer {
    start(Arc::new(AssertionIdentity::new(
        signer.verifying_key(),
        "key-1".to_owned(),
        ISSUER.to_owned(),
        Clock::system(),
    )))
    .await
}

async fn send_with(port: u16, token: &str) -> u16 {
    let bearer = format!("Bearer {token}");
    http(
        port,
        "POST",
        "/api/v1/chat/messages",
        &[("authorization", &bearer)],
        message(FIXED_ID, "hello"),
    )
    .await
    .status
}

#[tokio::test]
async fn verifies_assertions_locally_and_rejects_bad_claims_and_signatures() {
    let signer = key();
    let server = server(&signer).await;
    let port = server.port();
    // Authentic, no subscribers.
    assert_eq!(
        send_with(port, &token(&claims(), &signer, "key-1")).await,
        503
    );
    let now = epoch_seconds();
    let cases: Vec<(&str, Option<Value>)> = vec![
        ("aud", Some(json!("game"))),
        ("iss", Some(json!("wrong"))),
        ("exp", Some(json!(now - 1))),
        ("iat", Some(json!(now + 20))),
        ("exp", Some(json!(now + 301))),
        ("displayName", Some(json!("evil\nname"))),
        ("schemaVersion", None),
    ];
    for (name, value) in cases {
        let mut bad = claims();
        match value {
            Some(value) => bad.insert(name.to_owned(), value),
            None => bad.remove(name),
        };
        assert_eq!(
            send_with(port, &token(&bad, &signer, "key-1")).await,
            401,
            "{name}"
        );
    }
    assert_eq!(
        send_with(port, &token(&claims(), &signer, "wrong")).await,
        401
    );
    assert_eq!(
        send_with(port, &token(&claims(), &key(), "key-1")).await,
        401
    );
}

#[tokio::test]
async fn authenticated_clients_receive_signed_display_name_without_credentials_or_history() {
    let signer = key();
    let server = server(&signer).await;
    let port = server.port();
    let bearer = token(&claims(), &signer, "key-1");
    let authorization = format!("Bearer {bearer}");
    let (one, a) = open_stream(port, &[("authorization", &authorization)]).await;
    let (two, b) = open_stream(port, &[("authorization", &authorization)]).await;
    assert_eq!((one, two), (200, 200));
    let (mut a, mut b) = (a.unwrap(), b.unwrap());
    assert_eq!(send_with(port, &bearer).await, 202);
    let (a_event, b_event) = (a.raw_event().await, b.raw_event().await);
    assert_eq!(a_event, b_event);
    let message: Value = serde_json::from_str(&a_event["data: ".len()..]).unwrap();
    assert_eq!(message["displayName"], "Mira");
    assert_eq!(message["text"], "hello");
    assert_eq!(message.as_object().unwrap().len(), 5);
    assert!(!a_event.contains(&bearer));
    assert!(!a_event.contains(SUBJECT));
}

#[test]
fn assertion_mode_reads_its_environment() {
    let signer = key();
    // X.509 SubjectPublicKeyInfo for Ed25519: a fixed 12-byte prefix and the 32-byte key.
    let mut der = vec![
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    der.extend_from_slice(signer.verifying_key().as_bytes());
    let encoded = STANDARD.encode(&der);
    let env = |key: &str| match key {
        "CHAT_IDENTITY_MODE" => Some("assertion".to_owned()),
        "CHAT_ASSERTION_PUBLIC_KEY" => Some(encoded.clone()),
        "CHAT_ASSERTION_KEY_ID" => Some("key-1".to_owned()),
        "CHAT_ASSERTION_ISSUER" => Some(ISSUER.to_owned()),
        _ => None,
    };
    assert!(identity::from_env(&env, "http").is_ok());
    let blank = |key: &str| match key {
        "CHAT_ASSERTION_KEY_ID" => Some(" \t".to_owned()),
        other => env(other),
    };
    assert!(identity::from_env(&blank, "http").is_err());
    let long = |key: &str| match key {
        "CHAT_ASSERTION_ISSUER" => Some("x".repeat(257)),
        other => env(other),
    };
    assert!(identity::from_env(&long, "http").is_err());
    let unknown = |key: &str| (key == "CHAT_IDENTITY_MODE").then(|| "cookie".to_owned());
    assert!(identity::from_env(&unknown, "http").is_err());
    for port in ["0", "65536", "+80", "123456", "x"] {
        let bad_port = |key: &str| (key == "GAME_PORT").then(|| port.to_owned());
        assert!(identity::from_env(&bad_port, "http").is_err(), "{port}");
    }
    assert!(identity::from_env(&|_: &str| None, "http").is_ok());
}
