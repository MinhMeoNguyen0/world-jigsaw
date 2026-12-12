//! Drives the request handler directly, without a transport: a response that is held unread
//! stands for a transport write that is blocked.

use bytes::Bytes;
use http::Request;
use http_body_util::{BodyExt, Full};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::server::{ChatServer, Connection, request_path};

pub fn fake(
    method: &str,
    path: &str,
    subject: &str,
    headers: &[(&str, String)],
) -> Request<Full<Bytes>> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1")
        .header("x-local-subject", subject);
    for (name, value) in headers {
        request = request.header(*name, value.as_str());
    }
    let body = format!(
        r#"{{"schemaVersion":1,"messageId":"{}","text":"hello"}}"#,
        uuid::Uuid::new_v4()
    );
    request
        .body(Full::new(Bytes::from(body)))
        .expect("fake request")
}

/// A handled exchange whose stream body is read only as far as its first write.
pub struct Exchange {
    pub status: u16,
    connection: Connection,
    disconnect: Option<oneshot::Sender<()>>,
    pub task: Option<JoinHandle<()>>,
}

pub struct Options {
    /// Drop the response before any write, as a failed header write does.
    pub fail_headers: bool,
    /// Keep the stalled write after eviction or expiry terminates the stream.
    pub ignore_interrupts: bool,
}

pub const NORMAL: Options = Options {
    fail_headers: false,
    ignore_interrupts: false,
};

impl Exchange {
    pub async fn handle(
        server: &ChatServer,
        request: Request<Full<Bytes>>,
        options: Options,
    ) -> Self {
        let connection = Connection::detached();
        let path = request_path(request.uri()).expect("valid request path");
        let response = server
            .inner()
            .handle(request, path, connection.clone(), None)
            .await;
        let status = response.status().as_u16();
        let (disconnect, disconnected) = oneshot::channel::<()>();
        let mut exchange = Self {
            status,
            connection: connection.clone(),
            disconnect: Some(disconnect),
            task: None,
        };
        if options.fail_headers {
            drop(response);
            return exchange;
        }
        let mut body = response.into_body();
        if status == 200 {
            // The first write (`: connected`) starts, then stalls until disconnect.
            let first = body.frame().await;
            assert!(first.is_some(), "stream wrote nothing");
        }
        let terminate = connection.close.clone();
        let ignore = options.ignore_interrupts;
        exchange.task = Some(tokio::spawn(async move {
            if ignore {
                let _ = disconnected.await;
            } else {
                tokio::select! {
                    _ = disconnected => {}
                    () = terminate.cancelled() => {}
                }
            }
            drop(body);
        }));
        exchange
    }

    pub fn disconnect(&mut self) {
        if let Some(disconnect) = self.disconnect.take() {
            let _ = disconnect.send(());
        }
    }

    pub async fn finished(&mut self) {
        if let Some(task) = self.task.take() {
            tokio::time::timeout(std::time::Duration::from_secs(4), task)
                .await
                .expect("exchange finished in time")
                .expect("exchange task");
        }
    }

    pub fn terminated(&self) -> bool {
        self.connection.close.is_cancelled()
    }
}

pub async fn stream(server: &ChatServer, subject: &str) -> Exchange {
    Exchange::handle(
        server,
        fake("GET", "/api/v1/chat/stream", subject, &[]),
        NORMAL,
    )
    .await
}

pub async fn open(server: &ChatServer, subject: &str) -> Exchange {
    let exchange = stream(server, subject).await;
    assert_eq!(exchange.status, 200);
    exchange
}

pub async fn assert_status(server: &ChatServer, subject: &str, status: u16) {
    assert_eq!(stream(server, subject).await.status, status);
}
