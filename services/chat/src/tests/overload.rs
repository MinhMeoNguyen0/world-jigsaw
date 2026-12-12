//! Request handler and queue limits under overload.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use http::HeaderMap;
use tokio::sync::Semaphore;

use super::support::*;
use crate::identity::{Identity, IdentityAdapter, IdentityFuture};

/// Holds every request in authentication until released.
struct Stalled {
    entered: AtomicUsize,
    release: Semaphore,
}

impl IdentityAdapter for Stalled {
    fn authenticate<'a>(&'a self, _: &'a HeaderMap) -> IdentityFuture<'a> {
        Box::pin(async move {
            self.entered.fetch_add(1, Ordering::SeqCst);
            let _ = self.release.acquire().await;
            Some(Identity {
                subject: SUBJECT.to_owned(),
                display_name: "Player".to_owned(),
                expires_at: i64::MAX,
            })
        })
    }
}

async fn request(port: u16, path: &str) -> Raw {
    let mut raw = Raw::connect(port).await;
    let method = if path.ends_with("stream") {
        "GET"
    } else {
        "POST"
    };
    raw.write(format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n"
    ))
    .await;
    raw
}

#[tokio::test]
async fn excess_connections_are_rejected_and_dispatcher_recovers() {
    let stalled = Arc::new(Stalled {
        entered: AtomicUsize::new(0),
        release: Semaphore::new(0),
    });
    let server = start(stalled.clone()).await;
    let port = server.port();
    let mut sockets = Vec::new();
    for _ in 0..32 {
        sockets.push(request(port, "/api/v1/chat/messages").await);
    }
    assert!(eventually(|| stalled.entered.load(Ordering::SeqCst) == 32).await);
    for _ in 0..64 {
        sockets.push(request(port, "/api/v1/chat/messages").await);
    }
    assert!(eventually(|| server.queued_requests() == 64).await);
    assert_eq!(server.queued_requests(), 64);
    let mut excess = request(port, "/api/v1/chat/stream").await;
    assert_eq!(excess.read_byte().await, None);
    stalled.release.add_permits(1000);
    assert!(eventually(|| server.queued_requests() == 0).await);
    assert_eq!(get(port, "/actuator/health").await.status, 200);
}
