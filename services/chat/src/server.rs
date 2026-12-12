//! Loopback chat relay. No message body is persisted or replayed.
//!
//! The transport: HTTP/1.1 on 127.0.0.1, 32 request
//! handlers with 64 queued requests (the next connection is closed unanswered), every response
//! but an accepted send closes its connection, and at most 16 live streams, 3 per subject.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::{Buf, Bytes};
use futures_util::FutureExt;
use http::header::{
    CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST, ORIGIN, TRANSFER_ENCODING,
};
use http::{HeaderValue, Method, Request, Response, StatusCode};
use http_body::{Body, Frame};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::clock;
use crate::identity::{self, Identity, IdentityAdapter};
use crate::origin::{self, PublicOrigin};
use crate::request::{self, ReadError};
use crate::settings::ChatSettings;

const MAX_STREAMS: usize = 16;
const MAX_STREAMS_PER_SUBJECT: usize = 3;
const SUBSCRIBER_QUEUE: usize = 16;
const WORKERS: usize = 32;
const QUEUED_REQUESTS: usize = 64;

pub type ChatBody = UnsyncBoxBody<Bytes, Infallible>;

pub struct ChatConfig {
    pub identity: Arc<dyn IdentityAdapter>,
    pub settings: ChatSettings,
    pub public_origin: Option<PublicOrigin>,
    pub tls: Option<Arc<rustls::ServerConfig>>,
}

impl ChatConfig {
    pub fn new(identity: Arc<dyn IdentityAdapter>, settings: ChatSettings) -> Self {
        Self {
            identity,
            settings,
            public_origin: None,
            tls: None,
        }
    }
}

/// TLS for `CHAT_TRANSPORT=https`: a PEM certificate chain and a PEM private key.
pub fn tls_from_pem(cert: &str, key: &str) -> anyhow::Result<Arc<rustls::ServerConfig>> {
    use anyhow::Context;
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer};

    let certs = CertificateDer::pem_file_iter(cert)
        .and_then(Iterator::collect::<Result<Vec<_>, _>>)
        .with_context(|| format!("reading CHAT_TLS_CERT {cert}"))?;
    let key =
        PrivateKeyDer::from_pem_file(key).with_context(|| format!("reading CHAT_TLS_KEY {key}"))?;
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_no_client_auth()
    .with_single_cert(certs, key)?;
    Ok(Arc::new(config))
}

pub struct ChatServer {
    inner: Arc<Inner>,
    address: SocketAddr,
    accept: JoinHandle<()>,
}

struct Subscriber {
    id: u64,
    subject: String,
    queue: mpsc::Sender<Bytes>,
    /// Ends this stream's connection, including a write that is stalled on a slow consumer.
    terminate: CancellationToken,
}

#[derive(Default)]
struct Registry {
    next_id: u64,
    subscribers: Vec<Subscriber>,
}

pub(crate) struct Inner {
    identity: Arc<dyn IdentityAdapter>,
    settings: ChatSettings,
    public_origin: Option<PublicOrigin>,
    port: u16,
    registry: Mutex<Registry>,
    workers: Arc<Semaphore>,
    queued: AtomicUsize,
    shutdown: CancellationToken,
    /// Expiry scheduling stops at shutdown.
    expiry_open: AtomicBool,
}

/// What a handler knows about its connection.
#[derive(Clone)]
pub(crate) struct Connection {
    pub peer: Option<SocketAddr>,
    pub close: CancellationToken,
}

impl Connection {
    #[cfg(test)]
    pub(crate) fn detached() -> Self {
        Self {
            peer: None,
            close: CancellationToken::new(),
        }
    }
}

#[derive(Debug)]
struct Rejected;

impl std::fmt::Display for Rejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("chat request queue is full")
    }
}

impl std::error::Error for Rejected {}

impl ChatServer {
    /// Binds 127.0.0.1:`port` (0 for any free port) and starts serving.
    pub async fn start(port: u16, config: ChatConfig) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", port)).await?;
        let address = listener.local_addr()?;
        let inner = Arc::new(Inner {
            identity: config.identity,
            settings: config.settings,
            public_origin: config.public_origin,
            port: address.port(),
            registry: Mutex::new(Registry::default()),
            workers: Arc::new(Semaphore::new(WORKERS)),
            queued: AtomicUsize::new(0),
            shutdown: CancellationToken::new(),
            expiry_open: AtomicBool::new(true),
        });
        let tls = config.tls.map(tokio_rustls::TlsAcceptor::from);
        let accept = tokio::spawn(accept(inner.clone(), listener, tls));
        Ok(Self {
            inner,
            address,
            accept,
        })
    }

    pub fn port(&self) -> u16 {
        self.address.port()
    }

    /// Stops listening and closes every connection, including admitted streams.
    pub fn close(&self) {
        self.inner.close_expiry();
        self.inner.workers.close();
        self.inner.shutdown.cancel();
        self.accept.abort();
    }

    /// Admitted live streams.
    pub fn active_streams(&self) -> usize {
        self.inner
            .registry
            .lock()
            .expect("registry")
            .subscribers
            .len()
    }

    /// Requests waiting for a free handler.
    pub fn queued_requests(&self) -> usize {
        self.inner.queued.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn inner(&self) -> Arc<Inner> {
        self.inner.clone()
    }
}

impl Drop for ChatServer {
    fn drop(&mut self) {
        self.close();
    }
}

async fn accept(inner: Arc<Inner>, listener: TcpListener, tls: Option<tokio_rustls::TlsAcceptor>) {
    loop {
        let accepted = tokio::select! {
            () = inner.shutdown.cancelled() => return,
            accepted = listener.accept() => accepted,
        };
        let (tcp, peer) = match accepted {
            Ok(accepted) => accepted,
            Err(_) => {
                // Out of descriptors or a reset before accept: keep serving.
                tokio::time::sleep(Duration::from_millis(10)).await;
                continue;
            }
        };
        let inner = inner.clone();
        let tls = tls.clone();
        tokio::spawn(async move {
            match tls {
                None => serve(inner, TokioIo::new(tcp), peer).await,
                Some(acceptor) => {
                    let handshake = tokio::select! {
                        () = inner.shutdown.cancelled() => return,
                        handshake = acceptor.accept(tcp) => handshake,
                    };
                    if let Ok(stream) = handshake {
                        serve(inner, TokioIo::new(stream), peer).await;
                    }
                }
            }
        });
    }
}

async fn serve<I>(inner: Arc<Inner>, io: I, peer: SocketAddr)
where
    I: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static,
{
    let connection = Connection {
        peer: Some(peer),
        close: CancellationToken::new(),
    };
    let close = connection.close.clone();
    let shutdown = inner.shutdown.clone();
    let service = service_fn(move |request: Request<hyper::body::Incoming>| {
        let inner = inner.clone();
        let connection = connection.clone();
        async move {
            // Malformed request lines and headers are answered before any handler runs.
            if let Some(rejected) = reject_request_line(&request) {
                return Ok(rejected);
            }
            let permit = inner.admit().await.ok_or(Rejected)?;
            Ok::<_, Rejected>(inner.handle(request, connection, Some(permit)).await)
        }
    });
    let mut builder = hyper::server::conn::http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .keep_alive(true)
        .title_case_headers(true)
        .max_buf_size(64 * 1024);
    let served = builder.serve_connection(io, service);
    tokio::select! {
        _ = served => {}
        () = close.cancelled() => {}
        () = shutdown.cancelled() => {}
    }
}

/// Decrements the queued count however a queued request ends.
struct QueuedSlot<'a>(&'a AtomicUsize);

impl Drop for QueuedSlot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Releases a stream's reservation exactly once, whichever way the stream ends.
struct StreamGuard {
    inner: Arc<Inner>,
    id: u64,
    expiry: Option<tokio::task::AbortHandle>,
    _worker: Option<OwnedSemaphorePermit>,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        if let Some(expiry) = self.expiry.take() {
            expiry.abort();
        }
        let mut registry = self.inner.registry.lock().expect("registry");
        registry
            .subscribers
            .retain(|subscriber| subscriber.id != self.id);
    }
}

impl Inner {
    fn close_expiry(&self) {
        self.expiry_open.store(false, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn close_expiry_for_test(&self) {
        self.close_expiry();
    }

    /// A handler slot: one of 32 running, else one of 64 queued, else `None`.
    async fn admit(&self) -> Option<OwnedSemaphorePermit> {
        if let Ok(permit) = self.workers.clone().try_acquire_owned() {
            return Some(permit);
        }
        if self.queued.fetch_add(1, Ordering::SeqCst) >= QUEUED_REQUESTS {
            self.queued.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        let _slot = QueuedSlot(&self.queued);
        self.workers.clone().acquire_owned().await.ok()
    }

    pub(crate) async fn handle<B>(
        self: &Arc<Self>,
        request: Request<B>,
        connection: Connection,
        worker: Option<OwnedSemaphorePermit>,
    ) -> Response<ChatBody>
    where
        B: Body + Send + Unpin + 'static,
        B::Data: Buf + Send,
    {
        std::panic::AssertUnwindSafe(self.route(request, connection, worker))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR"))
    }

    async fn route<B>(
        self: &Arc<Self>,
        request: Request<B>,
        connection: Connection,
        worker: Option<OwnedSemaphorePermit>,
    ) -> Response<ChatBody>
    where
        B: Body + Send + Unpin + 'static,
        B::Data: Buf + Send,
    {
        let (parts, body) = request.into_parts();
        let Some(path) = request_path(&parts.uri) else {
            return plain_rejection(StatusCode::BAD_REQUEST, "Bad request URI");
        };
        let method = &parts.method;
        if !self.allowed(&parts.headers, method, &path, &connection) {
            return error(StatusCode::FORBIDDEN, "FORBIDDEN");
        }
        let get_only = matches!(
            path.as_str(),
            "/actuator/health" | "/api/v1/chat/config" | "/api/v1/chat/stream"
        );
        if (get_only && method != Method::GET)
            || (path == "/api/v1/chat/messages" && method != Method::POST)
        {
            return error(StatusCode::METHOD_NOT_ALLOWED, "METHOD_NOT_ALLOWED");
        }
        if path == "/actuator/health" {
            return json_response(StatusCode::OK, &json!({"status": "UP"}), true);
        }
        if path == "/api/v1/chat/config" {
            return json_response(
                StatusCode::OK,
                &json!({
                    "schemaVersion": 1,
                    "maxGraphemes": self.settings.max_graphemes,
                    "unicodeVersion": self.settings.unicode_version,
                }),
                true,
            );
        }
        if path != "/api/v1/chat/stream" && path != "/api/v1/chat/messages" {
            return error(StatusCode::NOT_FOUND, "NOT_FOUND");
        }
        let Some(identity) = self.identity.authenticate(&parts.headers).await else {
            return error(StatusCode::UNAUTHORIZED, "UNAUTHENTICATED");
        };
        if path.ends_with("/stream") {
            return self.stream(identity, connection, worker);
        }
        self.send(body, identity).await
    }

    fn allowed(
        &self,
        headers: &http::HeaderMap,
        method: &Method,
        path: &str,
        connection: &Connection,
    ) -> bool {
        let Some(public) = &self.public_origin else {
            return origin::local_request(
                identity::first(headers, HOST).as_deref(),
                identity::first(headers, ORIGIN).as_deref(),
            );
        };
        let Some(peer) = connection.peer else {
            panic!("public origin checks need the transport peer");
        };
        if !peer.ip().to_canonical().is_loopback() {
            return false;
        }
        let hosts = identity::all(headers, HOST);
        let origins = identity::all(headers, ORIGIN);
        if path == "/actuator/health" {
            return origin::direct_loopback(&hosts, &origins, self.port);
        }
        public.allows(&hosts, &origins, method != Method::GET)
    }

    fn stream(
        self: &Arc<Self>,
        identity: Identity,
        connection: Connection,
        worker: Option<OwnedSemaphorePermit>,
    ) -> Response<ChatBody> {
        let (queue, messages) = mpsc::channel(SUBSCRIBER_QUEUE);
        let id = {
            let mut registry = self.registry.lock().expect("registry");
            // Count only the bounded active set: removal releases both limits exactly once,
            // including when slow-consumer eviction precedes the stream's own cleanup.
            let same_subject = registry
                .subscribers
                .iter()
                .filter(|subscriber| subscriber.subject == identity.subject)
                .count();
            if registry.subscribers.len() >= MAX_STREAMS || same_subject >= MAX_STREAMS_PER_SUBJECT
            {
                None
            } else {
                registry.next_id += 1;
                let id = registry.next_id;
                registry.subscribers.push(Subscriber {
                    id,
                    subject: identity.subject.clone(),
                    queue,
                    terminate: connection.close.clone(),
                });
                Some(id)
            }
        };
        let Some(id) = id else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "CHAT_UNAVAILABLE");
        };
        let mut guard = StreamGuard {
            inner: self.clone(),
            id,
            expiry: None,
            _worker: worker,
        };
        if identity.expires_at != i64::MAX {
            // Scheduling can fail during shutdown, after admission has reserved a slot.
            if !self.expiry_open.load(Ordering::SeqCst) {
                drop(guard);
                return error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR");
            }
            // max(0, expires_at * 1000 - now in milliseconds), in wrapping i64 arithmetic.
            let delay = identity
                .expires_at
                .wrapping_mul(1000)
                .wrapping_sub(clock::epoch_millis())
                .max(0);
            let terminate = connection.close.clone();
            guard.expiry = Some(
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay.unsigned_abs())).await;
                    terminate.cancel();
                })
                .abort_handle(),
            );
        }
        let state = StreamState {
            _guard: guard,
            messages,
            terminate: connection.close,
            shutdown: self.shutdown.clone(),
            expires_at: identity.expires_at,
            connected: false,
        };
        let events = futures_util::stream::unfold(state, next_event);
        Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(CACHE_CONTROL, "no-store")
            .header(CONNECTION, "close")
            .body(BodyExt::boxed_unsync(StreamBody::new(events)))
            .expect("stream response")
    }

    async fn send<B>(&self, body: B, identity: Identity) -> Response<ChatBody>
    where
        B: Body + Send + Unpin + 'static,
        B::Data: Buf + Send,
    {
        let request = match request::read(body, self.settings.max_graphemes).await {
            Ok(request) => request,
            Err(ReadError::TooLarge) => {
                return error(StatusCode::PAYLOAD_TOO_LARGE, "MESSAGE_TOO_LARGE");
            }
            Err(ReadError::Invalid) => return error(StatusCode::BAD_REQUEST, "INVALID_REQUEST"),
        };
        let event = json!({
            "schemaVersion": 1,
            "messageId": request.message_id,
            "displayName": identity.display_name,
            "text": request.text,
            "sentAt": clock::iso(&clock::Clock::system().now()),
        });
        let line = Bytes::from(format!("data: {event}\n\n"));
        let status = {
            let mut registry = self.registry.lock().expect("registry");
            if clock::epoch_millis() / 1000 >= identity.expires_at {
                StatusCode::UNAUTHORIZED
            } else if registry.subscribers.is_empty() {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                let mut offered = false;
                registry.subscribers.retain(|subscriber| {
                    match subscriber.queue.try_send(line.clone()) {
                        // A stream that is ending still owns its queue until it is removed.
                        Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => {
                            offered = true;
                            true
                        }
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            subscriber.terminate.cancel();
                            false
                        }
                    }
                });
                if offered {
                    StatusCode::ACCEPTED
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }
        };
        match status {
            StatusCode::ACCEPTED => json_response(
                status,
                &json!({"schemaVersion": 1, "messageId": request.message_id}),
                false,
            ),
            StatusCode::UNAUTHORIZED => error(status, "UNAUTHENTICATED"),
            _ => error(status, "CHAT_UNAVAILABLE"),
        }
    }
}

struct StreamState {
    /// Released when the stream ends or its response is dropped.
    _guard: StreamGuard,
    messages: mpsc::Receiver<Bytes>,
    terminate: CancellationToken,
    shutdown: CancellationToken,
    expires_at: i64,
    connected: bool,
}

type Event = Result<Frame<Bytes>, Infallible>;

async fn next_event(mut state: StreamState) -> Option<(Event, StreamState)> {
    if !state.connected {
        state.connected = true;
        return Some((
            Ok(Frame::data(Bytes::from_static(b": connected\n\n"))),
            state,
        ));
    }
    let seconds_left = state.expires_at.wrapping_sub(clock::epoch_seconds());
    if seconds_left <= 0 {
        return None;
    }
    let wait = Duration::from_secs(seconds_left.min(5).unsigned_abs());
    let item = tokio::select! {
        biased;
        () = state.terminate.cancelled() => return None,
        () = state.shutdown.cancelled() => return None,
        message = state.messages.recv() => Some(message?),
        () = tokio::time::sleep(wait) => None,
    };
    if clock::epoch_seconds() >= state.expires_at {
        return None;
    }
    let frame = item.unwrap_or_else(|| Bytes::from_static(b": heartbeat\n\n"));
    Some((Ok(Frame::data(frame)), state))
}

/// The percent-decoded path of a request target with valid URI characters and escapes; `None`
/// when the target is answered with `400 Bad Request` before any handler runs.
fn request_path(uri: &http::Uri) -> Option<String> {
    let path = uri.path();
    let escaped_ok = |text: &str, extra: &[u8]| {
        let bytes = text.as_bytes();
        let mut index = 0;
        while index < bytes.len() {
            let byte = bytes[index];
            if byte == b'%' {
                let valid = bytes.len() > index + 2
                    && bytes[index + 1].is_ascii_hexdigit()
                    && bytes[index + 2].is_ascii_hexdigit();
                if !valid {
                    return false;
                }
                index += 3;
                continue;
            }
            let allowed = byte.is_ascii_alphanumeric()
                || b"-_.!~*'();:@&=+$,/".contains(&byte)
                || extra.contains(&byte)
                || byte >= 0x80;
            if !allowed {
                return false;
            }
            index += 1;
        }
        true
    };
    if !escaped_ok(path, b"") || !uri.query().is_none_or(|query| escaped_ok(query, b"?[]")) {
        return None;
    }
    Some(
        percent_encoding::percent_decode_str(path)
            .decode_utf8_lossy()
            .into_owned(),
    )
}

/// Checks on a request line and its headers, in order, with the plain reply for the first that
/// fails.
fn reject_request_line<B>(request: &Request<B>) -> Option<Response<ChatBody>> {
    let uri = request.uri();
    if uri.scheme().is_none() && uri.path().starts_with("//") {
        return Some(plain_rejection(StatusCode::BAD_REQUEST, "Bad request URI"));
    }
    let Some(path) = request_path(uri) else {
        return Some(plain_rejection(StatusCode::BAD_REQUEST, "Bad request URI"));
    };
    // hyper refuses malformed framing itself; these combinations it accepts and are refused here.
    let headers = request.headers();
    let lengths = headers.get_all(CONTENT_LENGTH).iter().count();
    let encodings: Vec<_> = headers.get_all(TRANSFER_ENCODING).iter().collect();
    if lengths > 0 && (!encodings.is_empty() || lengths > 1) {
        return Some(plain_rejection(
            StatusCode::BAD_REQUEST,
            "Conflicting or malformed headers detected",
        ));
    }
    if let Some(first) = encodings.first()
        && (encodings.len() > 1 || !first.as_bytes().eq_ignore_ascii_case(b"chunked"))
    {
        return Some(plain_rejection(
            StatusCode::NOT_IMPLEMENTED,
            "Unsupported Transfer-Encoding value",
        ));
    }
    let hosts: Vec<_> = headers.get_all(HOST).iter().collect();
    match hosts.as_slice() {
        [] if request.version() != http::Version::HTTP_10 => {
            return Some(plain_rejection(
                StatusCode::BAD_REQUEST,
                "Missing Host header",
            ));
        }
        [] => {}
        [host] => {
            if host.as_bytes().contains(&b',') {
                return Some(plain_rejection(
                    StatusCode::BAD_REQUEST,
                    "Multiple Host header values",
                ));
            }
        }
        _ => {
            return Some(plain_rejection(
                StatusCode::BAD_REQUEST,
                "Multiple Host headers",
            ));
        }
    }
    // The only context is "/".
    if !path.starts_with('/') {
        return Some(plain_rejection(
            StatusCode::NOT_FOUND,
            "No context found for request",
        ));
    }
    None
}

/// A text/html reply, then the connection closes.
fn plain_rejection(status: StatusCode, message: &str) -> Response<ChatBody> {
    let reason = status.canonical_reason().unwrap_or("");
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "text/html")
        .header(CONNECTION, "close")
        .body(full(Bytes::from(format!(
            "<h1>{} {reason}</h1>{message}",
            status.as_u16()
        ))))
        .expect("rejection response")
}

fn full(bytes: Bytes) -> ChatBody {
    BodyExt::boxed_unsync(Full::new(bytes))
}

fn json_response(status: StatusCode, value: &serde_json::Value, close: bool) -> Response<ChatBody> {
    let mut response = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header(CACHE_CONTROL, "no-store")
        .body(full(Bytes::from(value.to_string())))
        .expect("json response");
    if close {
        // Early responses can leave the request body unread, so the connection cannot be reused.
        response
            .headers_mut()
            .insert(CONNECTION, HeaderValue::from_static("close"));
    }
    response
}

fn error(status: StatusCode, code: &str) -> Response<ChatBody> {
    json_response(
        status,
        &json!({
            "schemaVersion": 1,
            "error": {
                "code": code,
                "message": code,
                "requestId": uuid::Uuid::new_v4().to_string(),
                "retryable": status == StatusCode::SERVICE_UNAVAILABLE
                    || status == StatusCode::INTERNAL_SERVER_ERROR,
            },
        }),
        true,
    )
}
