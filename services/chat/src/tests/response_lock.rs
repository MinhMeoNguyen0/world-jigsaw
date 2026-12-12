//! Port of `ChatResponseLockTest`: a response whose write is blocked holds no lock that other
//! requests need.

use std::sync::Arc;

use http::HeaderMap;

use super::direct::{Exchange, NORMAL, fake};
use super::support::*;
use crate::identity::{Identity, LocalIdentity};

async fn with_blocked_response(
    server: &crate::server::ChatServer,
    request: http::Request<http_body_util::Full<bytes::Bytes>>,
    expected: u16,
) -> Exchange {
    let blocked = Exchange::handle(server, request, NORMAL).await;
    assert_eq!(blocked.status, expected);
    blocked
}

#[tokio::test]
async fn unavailable_send_response_does_not_block_subscriptions() {
    let server = start(Arc::new(LocalIdentity)).await;
    let request = fake("POST", "/api/v1/chat/messages", SUBJECT, &[]);
    let _blocked = with_blocked_response(&server, request, 503).await;
    let _stream = subscribe(server.port(), SUBJECT).await;
    assert_eq!(send(server.port(), &random_id(), "hello").await.status, 202);
}

#[tokio::test]
async fn accepted_send_response_does_not_block_other_sends() {
    let server = local().await;
    let _stream = subscribe(server.port(), SUBJECT).await;
    let request = fake("POST", "/api/v1/chat/messages", SUBJECT, &[]);
    let _blocked = with_blocked_response(&server, request, 202).await;
    assert_eq!(send(server.port(), &random_id(), "hello").await.status, 202);
}

#[tokio::test]
async fn expired_send_response_does_not_block_other_sends() {
    let server = start(Arc::new(|headers: &HeaderMap| {
        Some(Identity {
            subject: SUBJECT.to_owned(),
            display_name: "Player".to_owned(),
            expires_at: if headers.contains_key("x-test-expired") {
                0
            } else {
                i64::MAX
            },
        })
    }))
    .await;
    let _stream = subscribe(server.port(), SUBJECT).await;
    let request = fake(
        "POST",
        "/api/v1/chat/messages",
        SUBJECT,
        &[("x-test-expired", "yes".to_owned())],
    );
    let _blocked = with_blocked_response(&server, request, 401).await;
    assert_eq!(send(server.port(), &random_id(), "hello").await.status, 202);
}

#[tokio::test]
async fn full_stream_response_does_not_block_sends() {
    let server = local().await;
    let mut streams = Vec::new();
    for i in 0..16 {
        streams.push(subscribe(server.port(), &uuid(i + 1)).await);
    }
    let request = fake("GET", "/api/v1/chat/stream", SUBJECT, &[]);
    let _blocked = with_blocked_response(&server, request, 503).await;
    assert_eq!(send(server.port(), &random_id(), "hello").await.status, 202);
}
