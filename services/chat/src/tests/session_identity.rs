//! Identity from the game's session lookup, with a stand-in game server.

use std::convert::Infallible;
use std::sync::Arc;

use bytes::Bytes;
use http::{Request, Response, StatusCode};
use http_body_util::Full;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::net::TcpListener;

use super::support::*;
use crate::identity::SessionIdentity;

const COOKIE: &str = "wj_session=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async fn game() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let service = service_fn(|request: Request<hyper::body::Incoming>| async move {
                    let valid = request.uri().path() == "/identity"
                        && request
                            .headers()
                            .get("cookie")
                            .and_then(|v| v.to_str().ok())
                            == Some(COOKIE);
                    let body = if valid {
                        json!({
                            "subject": SUBJECT,
                            "displayName": "Player12345678",
                            "expiresAt": crate::clock::epoch_seconds() + 60,
                        })
                        .to_string()
                    } else {
                        String::new()
                    };
                    let status = if valid {
                        StatusCode::OK
                    } else {
                        StatusCode::UNAUTHORIZED
                    };
                    Ok::<_, Infallible>(
                        Response::builder()
                            .status(status)
                            .body(Full::new(Bytes::from(body)))
                            .unwrap(),
                    )
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(tcp), service)
                    .await;
            });
        }
    });
    port
}

#[tokio::test]
async fn verified_cookie_controls_stream_and_sender_across_reconnects() {
    let game = game().await;
    let endpoint = format!("http://127.0.0.1:{game}/identity").parse().unwrap();
    let chat = start(Arc::new(SessionIdentity::new(endpoint))).await;
    let port = chat.port();
    let (status, _) = open_stream(port, &[("x-local-subject", SUBJECT)]).await;
    assert_eq!(status, 401);
    for _ in 0..2 {
        let (status, events) = open_stream(port, &[("cookie", COOKIE)]).await;
        assert_eq!(status, 200);
        let mut events = events.unwrap();
        let sent = http(
            port,
            "POST",
            "/api/v1/chat/messages",
            &[("cookie", COOKIE), ("x-local-subject", OTHER)],
            message(FIXED_ID, "hello"),
        )
        .await;
        assert_eq!(sent.status, 202);
        assert_eq!(events.event().await["displayName"], "Player12345678");
    }
}

#[tokio::test]
async fn duplicate_or_malformed_session_cookies_are_refused_without_a_lookup() {
    // The stand-in game would accept the cookie; the chat service never asks it.
    let game = game().await;
    let endpoint = format!("http://127.0.0.1:{game}/identity").parse().unwrap();
    let chat = start(Arc::new(SessionIdentity::new(endpoint))).await;
    let port = chat.port();
    let twice = format!("{COOKIE}; {COOKIE}");
    for cookie in [twice.as_str(), "wj_session=short", "other=1"] {
        let (status, _) = open_stream(port, &[("cookie", cookie)]).await;
        assert_eq!(status, 401, "{cookie}");
    }
    let (status, _) = open_stream(port, &[("cookie", &format!("theme=dark; {COOKIE}"))]).await;
    assert_eq!(status, 200);
}
