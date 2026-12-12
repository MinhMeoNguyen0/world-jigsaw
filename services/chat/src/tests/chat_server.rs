//! Port of `ChatServerTest`.

use std::sync::Arc;
use std::time::Duration;

use http::HeaderMap;
use serde_json::Value;
use tokio::net::TcpSocket;
use unicode_normalization::UnicodeNormalization;

use super::support::*;
use crate::identity::Identity;
use crate::text::normalize;

#[tokio::test]
async fn live_fanout_repeated_ids_and_no_replay() {
    let server = local().await;
    let port = server.port();
    let mut a = subscribe(port, SUBJECT).await;
    let mut b = subscribe(port, OTHER).await;
    let id = random_id();
    let text = "  e\u{301} 👩‍👩‍👧‍👦  ";
    let response = send(port, &id, text).await;
    assert_eq!(response.status, 202);
    let first = a.event().await;
    let second = b.event().await;
    assert_eq!(first["text"], "\u{e9} 👩‍👩‍👧‍👦");
    assert_eq!(first["displayName"], "Keen Gecko");
    assert!(first.get("type").is_none());
    assert_eq!(first["messageId"], id.as_str());
    assert_eq!(first, second);
    assert_eq!(first["messageId"], response.json()["messageId"]);
    assert_eq!(send(port, &id, text).await.status, 202);
    assert_eq!(first["text"], a.event().await["text"]);
    assert_eq!(first["text"], b.event().await["text"]);
    assert_eq!(send(port, &id, "different").await.status, 202);
    assert_eq!(a.event().await["text"], "different");
    assert_eq!(b.event().await["text"], "different");
    drop(b);
    let mut c = subscribe(port, OTHER).await;
    assert_eq!(send(port, &random_id(), "new").await.status, 202);
    assert_eq!(c.event().await["text"], "new");
    assert_eq!(a.event().await["text"], "new");
}

#[tokio::test]
async fn health_unavailable_validation_and_repeated_sends() {
    let server = local().await;
    let port = server.port();
    assert_eq!(get(port, "/actuator/health").await.status, 200);
    assert_eq!(send(port, &random_id(), "offline").await.status, 503);
    assert_eq!(get(port, "/api/v1/chat/stream").await.status, 401);
    let _live = subscribe(port, SUBJECT).await;
    assert_eq!(send(port, &random_id(), &"x".repeat(41)).await.status, 400);
    assert_eq!(send(port, &random_id(), "\tbad").await.status, 400);
    assert_eq!(send(port, &random_id(), "\u{2003}").await.status, 400);
    assert_eq!(
        send(port, &random_id(), &"x".repeat(5000)).await.status,
        400
    );
    for _ in 0..7 {
        assert_eq!(send(port, &random_id(), &"👨‍👩‍👧‍👦".repeat(40)).await.status, 202);
    }
}

#[tokio::test]
async fn large_valid_messages_and_errors() {
    let server = local().await;
    let port = server.port();
    let mut live = subscribe(port, SUBJECT).await;
    let long_cluster = format!("a{}", "\u{301}".repeat(3000));
    assert_eq!(send(port, &random_id(), &long_cluster).await.status, 202);
    assert_eq!(
        live.event().await["text"],
        long_cluster.nfc().collect::<String>().as_str()
    );
    let body = format!("{}{}", message(&random_id(), "hello"), " ".repeat(5000));
    assert_eq!(post(port, SUBJECT, body).await.status, 202);
    assert_eq!(live.event().await["text"], "hello");
    let missing = get(port, "/no-such-route").await;
    assert_eq!(missing.status, 404);
    assert_eq!(missing.code(), "NOT_FOUND");
    let wrong_method = get(port, "/api/v1/chat/messages").await;
    assert_eq!(wrong_method.status, 405);
    let error = wrong_method.json();
    assert_eq!(error["schemaVersion"], 1);
    assert_eq!(error["error"]["code"], "METHOD_NOT_ALLOWED");
    assert_eq!(error["error"]["retryable"], false);
    assert!(crate::ids::canonical_uuid(
        error["error"]["requestId"].as_str().unwrap()
    ));
}

#[tokio::test]
async fn limits_complete_utf8_body_at_65536_bytes() {
    let server = local().await;
    let port = server.port();
    let mut live = subscribe(port, SUBJECT).await;
    let text = format!("🙂{}", "\u{301}".repeat(1000));
    let body = message(&random_id(), &text);
    let exact = format!("{body}{}", " ".repeat(65536 - body.len()));
    for candidate in [exact.clone(), format!("{exact} ")] {
        let response = post(port, SUBJECT, candidate.clone()).await;
        let expected = if candidate.len() == exact.len() {
            202
        } else {
            413
        };
        assert_eq!(response.status, expected);
        if response.status == 413 {
            assert_eq!(response.code(), "MESSAGE_TOO_LARGE");
        }
    }
    assert_eq!(live.event().await["text"], text.as_str());
}

#[tokio::test]
async fn proposed_wire_message_and_malformed_json() {
    let fixtures: Value = serde_json::from_str(&fixture("chat-wire-proposal.json")).unwrap();
    let fixtures = &fixtures["wireFixtures"];
    let server = local().await;
    let port = server.port();
    let mut live = subscribe(port, SUBJECT).await;
    let post_body = fixtures["post"].to_string();
    let response = post(port, SUBJECT, post_body.clone()).await;
    assert_eq!(response.status, 202);
    assert_eq!(response.json(), fixtures["accepted"]);
    let message = live.event().await;
    assert_eq!(message.as_object().unwrap().len(), 5);
    assert_eq!(message["schemaVersion"], fixtures["sse"]["schemaVersion"]);
    assert_eq!(message["messageId"], fixtures["sse"]["messageId"]);
    assert_eq!(message["text"], fixtures["sse"]["text"]);
    assert_eq!(message["displayName"], "Keen Gecko");
    assert!(chrono::DateTime::parse_from_rfc3339(message["sentAt"].as_str().unwrap()).is_ok());
    let duplicate_keys =
        format!(r#"{{"schemaVersion":1,"messageId":"{FIXED_ID}","text":"a","text":"b"}}"#);
    let invalid = post(port, SUBJECT, duplicate_keys).await;
    assert_eq!(invalid.status, 400);
    assert_eq!(invalid.code(), "INVALID_REQUEST");
    assert_eq!(post(port, SUBJECT, vec![0xc3u8, 0x28]).await.status, 400);
    for suffix in [b" {}".to_vec(), vec![0xc3, 0x28]] {
        let mut bytes = post_body.clone().into_bytes();
        bytes.extend_from_slice(&suffix);
        assert_eq!(post(port, SUBJECT, bytes).await.status, 400);
    }
}

#[tokio::test]
async fn one_identity_cannot_occupy_all_stream_slots() {
    let server = local().await;
    let port = server.port();
    let mut streams = Vec::new();
    for _ in 0..3 {
        streams.push(subscribe(port, SUBJECT).await);
    }
    let (status, _) = open_stream(port, &[("x-local-subject", SUBJECT)]).await;
    assert_eq!(status, 503);
    let refused = http(
        port,
        "GET",
        "/api/v1/chat/stream",
        &[("x-local-subject", SUBJECT)],
        "",
    )
    .await;
    assert_eq!(refused.code(), "CHAT_UNAVAILABLE");
    streams.push(subscribe(port, OTHER).await);
    assert_eq!(send(port, &random_id(), "available").await.status, 202);
    for stream in &mut streams {
        assert_eq!(stream.event().await["text"], "available");
    }
}

#[tokio::test]
async fn shutdown_closes_admitted_streams() {
    let server = local().await;
    let mut stream = subscribe(server.port(), SUBJECT).await;
    server.close();
    let closed = tokio::time::timeout(Duration::from_secs(3), stream.line()).await;
    assert_eq!(closed.expect("stream closed in time"), None);
}

#[tokio::test]
async fn stalled_streams_are_evicted_and_release_workers() {
    let server = local().await;
    let port = server.port();
    let mut stalled = Vec::new();
    for i in 0..16 {
        let socket = TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(1024).unwrap();
        let tcp = socket.connect(([127, 0, 0, 1], port).into()).await.unwrap();
        let mut raw = Raw {
            reader: tokio::io::BufReader::new(tcp),
        };
        raw.write(format!(
            "GET /api/v1/chat/stream HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Local-Subject: {}\r\n\r\n",
            uuid(i + 1)
        ))
        .await;
        assert!(raw.line().await.unwrap().contains("200"));
        while !raw.line().await.unwrap().is_empty() {}
        stalled.push(raw);
    }
    let large = format!("a{}", "\u{301}".repeat(30000));
    let mut status = 202;
    let mut sent = 0;
    while sent < 80 && status == 202 {
        status = send(port, &random_id(), &large).await.status;
        sent += 1;
    }
    assert_eq!(status, 503);
    let mut replacements = Vec::new();
    for i in 0..16 {
        replacements.push(subscribe(port, &uuid(i + 1)).await);
    }
    assert_eq!(send(port, &random_id(), "available").await.status, 202);
    assert_eq!(replacements[0].event().await["text"], "available");
}

#[tokio::test]
async fn stream_closes_when_identity_expires() {
    let expires = crate::clock::epoch_seconds() + 2;
    let short_lived = start(Arc::new(move |_: &HeaderMap| {
        Some(Identity {
            subject: SUBJECT.to_owned(),
            display_name: "Player".to_owned(),
            expires_at: expires,
        })
    }))
    .await;
    let (status, events) = open_stream(short_lived.port(), &[]).await;
    assert_eq!(status, 200);
    let mut events = events.unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(5), events.line()).await;
    assert_eq!(closed.expect("stream closed in time"), None);
}

#[test]
fn pinned_unicode_examples() {
    assert_eq!(
        normalize("\u{2003}e\u{301}\u{2003}").as_deref(),
        Some("\u{e9}")
    );
    assert_eq!(normalize(&"🇺🇸".repeat(40)), Some("🇺🇸".repeat(40)));
    assert_eq!(normalize(&"🇺🇸".repeat(41)), None);
    assert_eq!(normalize(&"क्ष".repeat(40)), Some("क्ष".repeat(40)));
    assert_eq!(normalize(&"क्ष".repeat(41)), None);
    assert_eq!(normalize("hello\n"), None);
}

#[tokio::test]
async fn lone_surrogates_are_rejected() {
    // Java's normalize("\ud800") case: Rust strings cannot hold one, so check the wire form.
    let body = format!(r#"{{"schemaVersion":1,"messageId":"{FIXED_ID}","text":"\ud800"}}"#);
    let parsed = crate::request::read(http_body_util::Full::new(bytes::Bytes::from(body)), 40);
    assert!(parsed.await.is_err());
}

/// The replies the JDK server sent itself for request lines and headers it refused, as the
/// differential run against the Java build recorded them.
#[tokio::test]
async fn refused_request_lines_get_the_jdk_server_replies() {
    let server = local().await;
    let cases: [(&str, u16, &str); 7] = [
        (
            "GET //actuator/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            400,
            "<h1>400 Bad Request</h1>Bad request URI",
        ),
        (
            "GET /a|b HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            400,
            "<h1>400 Bad Request</h1>Bad request URI",
        ),
        (
            "GET /api/v1/chat/config HTTP/1.1\r\n\r\n",
            400,
            "<h1>400 Bad Request</h1>Missing Host header",
        ),
        (
            "GET /api/v1/chat/config HTTP/1.1\r\nHost: localhost\r\nHost: localhost\r\n\r\n",
            400,
            "<h1>400 Bad Request</h1>Multiple Host headers",
        ),
        (
            "GET /api/v1/chat/config HTTP/1.1\r\nHost: localhost,localhost\r\n\r\n",
            400,
            "<h1>400 Bad Request</h1>Multiple Host header values",
        ),
        (
            "POST /api/v1/chat/messages HTTP/1.1\r\nHost: 127.0.0.1\r\n\
             Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n",
            501,
            "<h1>501 Not Implemented</h1>Unsupported Transfer-Encoding value",
        ),
        (
            "OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            404,
            "<h1>404 Not Found</h1>No context found for request",
        ),
    ];
    for (request, status, body) in cases {
        let mut raw = Raw::connect(server.port()).await;
        raw.write(request).await;
        raw.assert_status(status).await;
        let mut rest = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut raw.reader, &mut rest)
            .await
            .unwrap();
        assert_eq!(String::from_utf8(rest).unwrap(), body, "{request}");
    }
    // HTTP/1.0 needs no Host header there, so the request reaches the local Host rule.
    let mut raw = Raw::connect(server.port()).await;
    raw.write("GET /actuator/health HTTP/1.0\r\n\r\n").await;
    assert!(raw.line().await.unwrap().contains(" 403 "));
}
