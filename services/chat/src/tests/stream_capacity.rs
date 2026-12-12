//! Port of `ChatStreamCapacityTest`: controlled transport failures exercise admission and
//! cleanup without timing TCP buffers.

use std::sync::Arc;

use http::HeaderMap;

use super::direct::{Exchange, NORMAL, Options, assert_status, fake, open};
use super::support::*;
use crate::identity::{Identity, IdentityAdapter, IdentityFuture, LocalIdentity};
use crate::server::ChatServer;

/// The local adapter, with `X-Test-Expiry` overriding the expiry.
struct Expiring;

impl IdentityAdapter for Expiring {
    fn authenticate<'a>(&'a self, headers: &'a HeaderMap) -> IdentityFuture<'a> {
        Box::pin(async move {
            let identity = LocalIdentity.authenticate(headers).await?;
            Some(match headers.get("x-test-expiry") {
                None => identity,
                Some(expiry) => Identity {
                    expires_at: expiry.to_str().ok()?.parse().ok()?,
                    ..identity
                },
            })
        })
    }
}

async fn server() -> ChatServer {
    start(Arc::new(Expiring)).await
}

fn expiring(subject: &str, expiry: i64) -> http::Request<http_body_util::Full<bytes::Bytes>> {
    fake(
        "GET",
        "/api/v1/chat/stream",
        subject,
        &[("x-test-expiry", expiry.to_string())],
    )
}

async fn assert_global_capacity_after_three_streams(server: &ChatServer, held: &mut Vec<Exchange>) {
    for i in 0..13 {
        held.push(open(server, &uuid(i + 1)).await);
    }
    assert_status(server, &uuid(100), 503).await;
}

#[tokio::test]
async fn concurrent_admissions_share_subject_limit_and_keep_global_limit() {
    let server = server().await;
    let attempts =
        futures_util::future::join_all((0..12).map(|_| super::direct::stream(&server, SUBJECT)))
            .await;
    let mut held = Vec::new();
    let mut admitted = 0;
    for exchange in attempts {
        if exchange.status == 200 {
            admitted += 1;
        } else {
            assert_eq!(exchange.status, 503);
        }
        held.push(exchange);
    }
    assert_eq!(admitted, 3);
    assert_global_capacity_after_three_streams(&server, &mut held).await;
}

#[tokio::test]
async fn disconnect_releases_exactly_one_reservation() {
    let server = server().await;
    let mut first = open(&server, SUBJECT).await;
    let mut held = vec![open(&server, SUBJECT).await, open(&server, SUBJECT).await];
    first.disconnect();
    first.finished().await;
    held.push(open(&server, SUBJECT).await);
    assert_status(&server, SUBJECT, 503).await;
    assert_global_capacity_after_three_streams(&server, &mut held).await;
}

#[tokio::test]
async fn failed_response_headers_release_reservation() {
    let server = server().await;
    let mut held = vec![open(&server, SUBJECT).await, open(&server, SUBJECT).await];
    let request = fake("GET", "/api/v1/chat/stream", SUBJECT, &[]);
    let failed = Exchange::handle(
        &server,
        request,
        Options {
            fail_headers: true,
            ignore_interrupts: false,
        },
    )
    .await;
    assert_eq!(failed.status, 200);
    held.push(open(&server, SUBJECT).await);
    assert_status(&server, SUBJECT, 503).await;
    assert_global_capacity_after_three_streams(&server, &mut held).await;
}

#[tokio::test]
async fn failed_expiry_scheduling_releases_reservation() {
    let server = server().await;
    let mut held = vec![open(&server, SUBJECT).await, open(&server, SUBJECT).await];
    // Reproduce the shutdown race after admission but before its expiry task is installed.
    server.inner().close_expiry_for_test();
    let failed = Exchange::handle(
        &server,
        expiring(SUBJECT, crate::clock::epoch_seconds() + 60),
        NORMAL,
    )
    .await;
    assert_eq!(failed.status, 500);
    held.push(open(&server, SUBJECT).await);
    assert_status(&server, SUBJECT, 503).await;
    assert_global_capacity_after_three_streams(&server, &mut held).await;
}

#[tokio::test]
async fn expiry_releases_subject_and_global_reservations() {
    let server = server().await;
    let expiry = crate::clock::epoch_seconds() + 2;
    let mut expiring_streams = Vec::new();
    for _ in 0..3 {
        let exchange = Exchange::handle(&server, expiring(SUBJECT, expiry), NORMAL).await;
        assert_eq!(exchange.status, 200);
        expiring_streams.push(exchange);
    }
    for exchange in &mut expiring_streams {
        exchange.finished().await;
        assert!(exchange.terminated());
    }
    let mut held = Vec::new();
    for _ in 0..3 {
        held.push(open(&server, SUBJECT).await);
    }
    assert_status(&server, SUBJECT, 503).await;
    assert_global_capacity_after_three_streams(&server, &mut held).await;
}

#[tokio::test]
async fn slow_consumer_cleanup_cannot_release_replacement_reservations() {
    let server = server().await;
    let mut evicted = Vec::new();
    for _ in 0..3 {
        let request = fake("GET", "/api/v1/chat/stream", SUBJECT, &[]);
        let exchange = Exchange::handle(
            &server,
            request,
            Options {
                fail_headers: false,
                ignore_interrupts: true,
            },
        )
        .await;
        assert_eq!(exchange.status, 200);
        evicted.push(exchange);
    }
    // Their transport writes remain stalled even after eviction terminates them.
    for i in 0..17 {
        let request = fake("POST", "/api/v1/chat/messages", SUBJECT, &[]);
        let message = Exchange::handle(&server, request, NORMAL).await;
        assert_eq!(message.status, if i < 16 { 202 } else { 503 });
    }
    let mut held = Vec::new();
    for _ in 0..3 {
        held.push(open(&server, SUBJECT).await);
    }
    for exchange in &mut evicted {
        assert!(exchange.terminated());
        exchange.disconnect();
        exchange.finished().await;
    }
    assert_status(&server, SUBJECT, 503).await;
    assert_global_capacity_after_three_streams(&server, &mut held).await;
}
