//! WebTransport (HTTP/3 over QUIC, i.e. UDP) game stream.
//!
//! Browsers cannot open raw UDP sockets; WebTransport is how a page uses UDP. The session
//! carries exactly the WebSocket stream messages:
//! - one client-opened bidirectional stream with 4-byte big-endian length-prefixed JSON,
//!   reliable and ordered, for everything that affects game state;
//! - unreliable datagrams for cursor traffic only (`cursor.update` in, `cursor.presence`
//!   out), where a lost frame is simply superseded by the next one.
//!
//! The browser authenticates with a short-lived single-use ticket obtained over HTTPS with
//! its session cookie (`POST /api/v1/game/realtime-ticket`), because WebTransport does not
//! carry the page's cookies.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use base64::Engine;
use serde_json::json;
use wtransport::endpoint::IncomingSession;
use wtransport::{Endpoint, Identity, ServerConfig};

use crate::http::Request;
use crate::store::Session;
use crate::stream::{self, Outgoing};
use crate::{AppState, sessions};

const TICKET_SECONDS: i64 = 30;
const MAX_FRAME: usize = 256 * 1024;

pub struct RealtimeConfig {
    pub port: u16,
    /// URL the browser connects to, e.g. `https://play.example.com:443/api/v1/game/wt`.
    pub url: String,
    /// SHA-256 of a self-signed certificate, for local development only.
    pub certificate_hash: Option<String>,
}

struct Ticket {
    session: Session,
    expires_at: crate::util::Instant,
}

#[derive(Default)]
pub struct Tickets {
    tickets: Mutex<HashMap<String, Ticket>>,
}

impl Tickets {
    fn issue(&self, session: Session, now: crate::util::Instant) -> String {
        let mut bytes = [0u8; 32];
        rand::fill(&mut bytes);
        let ticket = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        let mut tickets = self.tickets.lock().expect("tickets");
        tickets.retain(|_, t| t.expires_at > now);
        tickets.insert(
            ticket.clone(),
            Ticket {
                session,
                expires_at: now + chrono::Duration::seconds(TICKET_SECONDS),
            },
        );
        ticket
    }

    fn redeem(&self, ticket: &str, now: crate::util::Instant) -> Option<Session> {
        let ticket = self.tickets.lock().expect("tickets").remove(ticket)?;
        (ticket.expires_at > now && ticket.session.expires_at > now).then_some(ticket.session)
    }
}

/// `POST /api/v1/game/realtime-ticket`. A 404 tells the client to use the WebSocket.
pub async fn ticket(State(state): State<AppState>, request: Request) -> Response {
    let Some(config) = state.realtime.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !state.origin.allows_browser(&request.view(&state), true) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let token = sessions::cookie(&request.headers);
    let session = match sessions::lookup(&state.store, &state.clock, token.as_deref()).await {
        Ok(Some(s)) => s,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let ticket = state.tickets.issue(session, state.clock.now());
    let mut body = json!({"schemaVersion": 1, "url": config.url, "ticket": ticket});
    if let Some(hash) = &config.certificate_hash {
        body["serverCertificateHashes"] = json!([{"algorithm": "sha-256", "value": hash}]);
    }
    let mut response = Json(body).into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

/// Builds the QUIC identity: PEM files in production, a short-lived self-signed
/// certificate otherwise (browsers accept it only through `serverCertificateHashes`).
pub async fn identity(
    cert: Option<&str>,
    key: Option<&str>,
) -> anyhow::Result<(Identity, Option<String>)> {
    if let (Some(cert), Some(key)) = (cert, key) {
        return Ok((Identity::load_pemfiles(cert, key).await?, None));
    }
    let identity = Identity::self_signed_builder()
        .subject_alt_names(["localhost", "127.0.0.1", "::1"])
        .from_now_utc()
        .validity_days(13)
        .build()?;
    let hash = identity.certificate_chain().as_slice()[0].hash();
    let encoded = base64::engine::general_purpose::STANDARD.encode(hash.as_ref());
    Ok((identity, Some(encoded)))
}

/// Accepts WebTransport sessions forever.
pub async fn serve(
    state: AppState,
    identity: Identity,
    bind: std::net::SocketAddr,
) -> anyhow::Result<()> {
    let config = ServerConfig::builder()
        .with_bind_address(bind)
        .with_identity(identity)
        .keep_alive_interval(Some(Duration::from_secs(3)))
        .max_idle_timeout(Some(Duration::from_secs(15)))?
        .build();
    let endpoint = Endpoint::server(config)?;
    tracing::info!("WebTransport listening on udp://{bind}");
    loop {
        let incoming = endpoint.accept().await;
        let state = state.clone();
        tokio::spawn(async move {
            if let Err(e) = handle(state, incoming).await {
                tracing::debug!("webtransport session ended: {e}");
            }
        });
    }
}

fn is_cursor_datagram(wire: &crate::wire::Wire, text: &str) -> bool {
    wire.parse_stream(text)
        .is_ok_and(|payload| payload["type"] == "cursor.update")
}

fn query_ticket(path: &str) -> Option<&str> {
    let (route, query) = path.split_once('?')?;
    if route != "/api/v1/game/wt" {
        return None;
    }
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix("ticket="))
}

async fn handle(state: AppState, incoming: IncomingSession) -> anyhow::Result<()> {
    let request = incoming.await?;
    let now = state.clock.now();
    let session = query_ticket(request.path()).and_then(|t| state.tickets.redeem(t, now));
    let Some(session) = session else {
        request.forbidden().await;
        return Ok(());
    };
    let connection = request.accept().await?;
    let Some(peer) = state
        .peers
        .join(&session.subject, &session.display_name, session.expires_at)
    else {
        connection.close(1013u32.into(), b"capacity");
        return Ok(());
    };
    let opened = tokio::time::timeout(Duration::from_secs(10), connection.accept_bi()).await;
    let Ok(Ok((mut send, mut recv))) = opened else {
        stream::cleanup(&state, &peer).await;
        return Ok(());
    };

    let writer_peer = peer.clone();
    let writer_connection = connection.clone();
    let writer = async move {
        loop {
            match writer_peer.pop() {
                Some(Outgoing::Text { text, cursor }) => {
                    let bytes = text.into_bytes();
                    let fits = writer_connection
                        .max_datagram_size()
                        .is_some_and(|max| bytes.len() <= max);
                    if cursor && fits {
                        let _ = writer_connection.send_datagram(bytes);
                        continue;
                    }
                    let mut frame = Vec::with_capacity(4 + bytes.len());
                    frame.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
                    frame.extend_from_slice(&bytes);
                    if send.write_all(&frame).await.is_err() {
                        break;
                    }
                }
                Some(Outgoing::Close(code, reason)) => {
                    writer_connection.close(u32::from(code).into(), reason.as_bytes());
                    break;
                }
                None => {
                    if writer_peer
                        .stopped
                        .load(std::sync::atomic::Ordering::SeqCst)
                    {
                        break;
                    }
                    writer_peer.ready.notified().await;
                }
            }
        }
    };

    let reader_state = state.clone();
    let reader_peer = peer.clone();
    let reader = async move {
        let mut buffer = Vec::new();
        let mut chunk = vec![0u8; 16 * 1024];
        loop {
            let Ok(Some(read)) = recv.read(&mut chunk).await else {
                break;
            };
            buffer.extend_from_slice(&chunk[..read]);
            while buffer.len() >= 4 {
                let length =
                    u32::from_be_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]) as usize;
                if length > MAX_FRAME {
                    reader_peer.close(stream::POLICY_VIOLATION, "frame too large");
                    return;
                }
                if buffer.len() < 4 + length {
                    break;
                }
                let frame: Vec<u8> = buffer.drain(..4 + length).skip(4).collect();
                match String::from_utf8(frame) {
                    Ok(text) => stream::receive(&reader_state, &reader_peer, &text).await,
                    Err(_) => reader_peer.close(1007, "invalid UTF-8"),
                }
            }
        }
    };

    let datagram_state = state.clone();
    let datagram_peer = peer.clone();
    let datagram_connection = connection.clone();
    let datagrams = async move {
        while let Ok(datagram) = datagram_connection.receive_datagram().await {
            if let Ok(text) = std::str::from_utf8(&datagram)
                && is_cursor_datagram(&datagram_state.wire, text)
            {
                stream::receive(&datagram_state, &datagram_peer, text).await;
            }
        }
    };

    tokio::select! {
        _ = writer => {}
        _ = reader => {}
        _ = datagrams => {}
        _ = connection.closed() => {}
    }
    stream::cleanup(&state, &peer).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn datagrams_carry_only_cursor_updates() {
        let wire = crate::wire::Wire::new().unwrap();
        let puzzle = "11111111-1111-4111-8111-111111111111";
        let turn = "22222222-2222-4222-8222-222222222222";
        let cursor = json!({"schemaVersion": 1, "type": "cursor.update", "puzzleId": puzzle, "position": null});
        let heartbeat = json!({"schemaVersion": 1, "type": "heartbeat", "puzzleId": puzzle, "turnId": turn, "generation": 0});
        assert!(is_cursor_datagram(&wire, &cursor.to_string()));
        assert!(!is_cursor_datagram(&wire, &heartbeat.to_string()));
        assert!(!is_cursor_datagram(&wire, "not json"));
    }

    #[test]
    fn ticket_query() {
        assert_eq!(query_ticket("/api/v1/game/wt?ticket=abc"), Some("abc"));
        assert_eq!(query_ticket("/other?ticket=abc"), None);
    }
}
