//! Test clients: hyper for ordinary requests and streams, raw sockets for transport edge cases.

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http::Request;
use http::header::HOST;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

use crate::identity::{IdentityAdapter, LocalIdentity};
use crate::server::{ChatConfig, ChatServer};
use crate::settings::ChatSettings;

pub const SUBJECT: &str = "12345678-1234-1234-1234-123456789abc";
pub const OTHER: &str = "87654321-1234-1234-1234-123456789abc";
pub const FIXED_ID: &str = "00000000-0000-4000-8000-000000000700";
pub const TIMEOUT: Duration = Duration::from_secs(3);

pub fn settings() -> ChatSettings {
    ChatSettings::new(40, "15.1")
}

pub async fn start(identity: Arc<dyn IdentityAdapter>) -> ChatServer {
    ChatServer::start(0, ChatConfig::new(identity, settings()))
        .await
        .expect("start chat")
}

pub async fn local() -> ChatServer {
    start(Arc::new(LocalIdentity)).await
}

/// The UUID with all-zero high bits and `n` as its low 64 bits.
pub fn uuid(n: u64) -> String {
    format!("00000000-0000-0000-0000-{n:012x}")
}

pub fn random_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn fixture(name: &str) -> String {
    let path = format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"))
}

pub fn message(id: &str, text: &str) -> String {
    json!({"schemaVersion": 1, "messageId": id, "text": text}).to_string()
}

pub struct Reply {
    pub status: u16,
    pub body: Bytes,
}

impl Reply {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("json body")
    }

    pub fn code(&self) -> String {
        self.json()["error"]["code"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }
}

async fn connect(port: u16) -> hyper::client::conn::http1::SendRequest<Full<Bytes>> {
    let tcp = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect");
    let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
        .await
        .expect("handshake");
    tokio::spawn(connection);
    sender
}

fn build(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: impl Into<Bytes>,
) -> Request<Full<Bytes>> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, format!("127.0.0.1:{port}"));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    request.body(Full::new(body.into())).expect("request")
}

async fn exchange(port: u16, request: Request<Full<Bytes>>) -> http::Response<Incoming> {
    let mut sender = connect(port).await;
    tokio::time::timeout(TIMEOUT, sender.send_request(request))
        .await
        .expect("response in time")
        .expect("response")
}

pub async fn http(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: impl Into<Bytes>,
) -> Reply {
    let response = exchange(port, build(port, method, path, headers, body)).await;
    let status = response.status().as_u16();
    let body = tokio::time::timeout(TIMEOUT, response.into_body().collect())
        .await
        .expect("body in time")
        .expect("body")
        .to_bytes();
    Reply { status, body }
}

pub async fn get(port: u16, path: &str) -> Reply {
    http(port, "GET", path, &[], Bytes::new()).await
}

pub async fn post(port: u16, subject: &str, body: impl Into<Bytes>) -> Reply {
    http(
        port,
        "POST",
        "/api/v1/chat/messages",
        &[("x-local-subject", subject)],
        body,
    )
    .await
}

pub async fn send(port: u16, id: &str, text: &str) -> Reply {
    post(port, SUBJECT, message(id, text)).await
}

/// A live SSE stream read line by line.
pub struct Events {
    body: Incoming,
    buffer: Vec<u8>,
    ended: bool,
}

impl Events {
    /// The next line, `None` when the stream has ended.
    pub async fn line(&mut self) -> Option<String> {
        loop {
            if let Some(end) = self.buffer.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=end).collect();
                return Some(String::from_utf8(line[..end].to_vec()).expect("utf-8 line"));
            }
            if self.ended {
                return None;
            }
            match tokio::time::timeout(Duration::from_secs(10), self.body.frame())
                .await
                .expect("stream line in time")
            {
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        self.buffer.extend_from_slice(&data);
                    }
                }
                _ => self.ended = true,
            }
        }
    }

    pub async fn event(&mut self) -> Value {
        let line = self.line().await.expect("event line");
        let data = line
            .strip_prefix("data: ")
            .unwrap_or_else(|| panic!("not an event: {line}"));
        assert_eq!(self.line().await.as_deref(), Some(""));
        serde_json::from_str(data).expect("event json")
    }

    /// The raw `data:` line of the next event.
    pub async fn raw_event(&mut self) -> String {
        let line = self.line().await.expect("event line");
        assert_eq!(self.line().await.as_deref(), Some(""));
        line
    }
}

/// Opens a stream and returns its status and, for 200, its events after `: connected`.
pub async fn open_stream(port: u16, headers: &[(&str, &str)]) -> (u16, Option<Events>) {
    let response = exchange(
        port,
        build(port, "GET", "/api/v1/chat/stream", headers, Bytes::new()),
    )
    .await;
    let status = response.status().as_u16();
    if status != 200 {
        return (status, None);
    }
    let mut events = Events {
        body: response.into_body(),
        buffer: Vec::new(),
        ended: false,
    };
    assert_eq!(events.line().await.as_deref(), Some(": connected"));
    assert_eq!(events.line().await.as_deref(), Some(""));
    (status, Some(events))
}

pub async fn subscribe(port: u16, subject: &str) -> Events {
    let (status, events) = open_stream(port, &[("x-local-subject", subject)]).await;
    assert_eq!(status, 200);
    events.expect("events")
}

/// A raw HTTP/1.1 connection for framing tests that write requests byte by byte.
pub struct Raw {
    pub reader: BufReader<TcpStream>,
}

impl Raw {
    pub async fn connect(port: u16) -> Self {
        let tcp = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect");
        Self {
            reader: BufReader::new(tcp),
        }
    }

    pub async fn write(&mut self, bytes: impl AsRef<[u8]>) {
        let stream = self.reader.get_mut();
        stream.write_all(bytes.as_ref()).await.expect("write");
        stream.flush().await.expect("flush");
    }

    /// The next line without its CRLF, `None` at end of stream.
    pub async fn line(&mut self) -> Option<String> {
        let mut line = String::new();
        let read = tokio::time::timeout(TIMEOUT, self.reader.read_line(&mut line))
            .await
            .expect("line in time")
            .ok()?;
        if read == 0 {
            return None;
        }
        Some(line.trim_end_matches(['\r', '\n']).to_owned())
    }

    /// Asserts the status and that the response announces `Connection: close`.
    pub async fn assert_status(&mut self, expected: u16) {
        let status = self.line().await.expect("status line");
        assert!(
            status.starts_with(&format!("HTTP/1.1 {expected} ")),
            "{status}"
        );
        let mut closes = false;
        while let Some(header) = self.line().await {
            if header.is_empty() {
                break;
            }
            if header.eq_ignore_ascii_case("Connection: close") {
                closes = true;
            }
        }
        assert!(
            closes,
            "An early response must advertise connection closure"
        );
    }

    /// Reads until the server closes the connection.
    pub async fn assert_closed(&mut self) {
        let mut sink = Vec::new();
        let closed = tokio::time::timeout(TIMEOUT, self.reader.read_to_end(&mut sink)).await;
        assert!(closed.is_ok(), "the server kept the connection open");
    }

    /// Reads one byte; `None` when the server closed or reset the connection.
    pub async fn read_byte(&mut self) -> Option<u8> {
        let mut byte = [0u8; 1];
        match tokio::time::timeout(TIMEOUT, self.reader.read(&mut byte))
            .await
            .expect("read in time")
        {
            Ok(1) => Some(byte[0]),
            _ => None,
        }
    }
}

/// Polls `condition` every 10 ms for up to 5 s.
pub async fn eventually(mut condition: impl FnMut() -> bool) -> bool {
    for _ in 0..500 {
        if condition() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    condition()
}
