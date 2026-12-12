//! Responses sent before the request body has been read.

use std::time::Duration;

use super::support::*;

struct Req {
    method: &'static str,
    path: &'static str,
    host: &'static str,
    subject: Option<String>,
    body: String,
    status: u16,
}

fn req(
    method: &'static str,
    path: &'static str,
    host: &'static str,
    subject: Option<&str>,
    body: &str,
    status: u16,
) -> Req {
    Req {
        method,
        path,
        host,
        subject: subject.map(str::to_owned),
        body: body.to_owned(),
        status,
    }
}

async fn write(raw: &mut Raw, request: &Req, framing: &str, prefix: &str) {
    let subject = request
        .subject
        .as_ref()
        .map(|s| format!("X-Local-Subject: {s}\r\n"))
        .unwrap_or_default();
    raw.write(format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\n{subject}{framing}\r\n{prefix}",
        request.method, request.path, request.host
    ))
    .await;
}

async fn open(port: u16, request: &Req, chunked: bool) -> Raw {
    let mut raw = Raw::connect(port).await;
    let framing = if chunked {
        "Transfer-Encoding: chunked\r\n"
    } else {
        "Content-Length: 134217728\r\n"
    };
    let prefix = if chunked {
        format!("10000\r\n{}", request.body)
    } else {
        request.body.clone()
    };
    write(&mut raw, request, framing, &prefix).await;
    raw
}

async fn open_stream(port: u16, request: &Req) -> Raw {
    let mut raw = Raw::connect(port).await;
    write(&mut raw, request, "", "").await;
    raw
}

fn health() -> Req {
    req("GET", "/actuator/health", "127.0.0.1", None, "", 200)
}

#[tokio::test]
async fn unfinished_bodies_do_not_hold_workers_after_responses() {
    let requests = [
        req(
            "POST",
            "/api/v1/chat/messages",
            "127.0.0.1",
            Some(SUBJECT),
            &format!(r#"{{"text":"{}"#, "x".repeat(41)),
            400,
        ),
        req("POST", "/api/v1/chat/messages", "127.0.0.1", None, "", 401),
        req(
            "GET",
            "/api/v1/chat/messages",
            "127.0.0.1",
            Some(SUBJECT),
            "",
            405,
        ),
        req("GET", "/missing", "127.0.0.1", Some(SUBJECT), "", 404),
        req(
            "POST",
            "/api/v1/chat/messages",
            "example.com",
            Some(SUBJECT),
            "",
            403,
        ),
        health(),
        req("GET", "/api/v1/chat/config", "127.0.0.1", None, "", 200),
    ];
    let server = local().await;
    let port = server.port();
    let mut held = Vec::new();
    for i in 0..7 {
        for request in &requests {
            let mut raw = open(port, request, i % 2 == 0).await;
            raw.assert_status(request.status).await;
            held.push(raw);
        }
    }
    let mut probe = open(port, &health(), false).await;
    probe.assert_status(200).await;
    for raw in &mut held {
        raw.assert_closed().await;
    }
}

#[tokio::test]
async fn full_stream_rejections_do_not_hold_workers() {
    let server = local().await;
    let port = server.port();
    let mut held = Vec::new();
    for i in 0..16 {
        let request = Req {
            subject: Some(uuid(i + 1)),
            ..req("GET", "/api/v1/chat/stream", "127.0.0.1", None, "", 200)
        };
        let mut raw = open_stream(port, &request).await;
        raw.assert_status(200).await;
        held.push(raw);
    }
    let stream = req(
        "GET",
        "/api/v1/chat/stream",
        "127.0.0.1",
        Some(SUBJECT),
        "",
        200,
    );
    for i in 0..24 {
        let mut raw = open(port, &stream, i % 2 == 0).await;
        raw.assert_status(503).await;
        held.push(raw);
    }
    let mut probe = open(port, &health(), false).await;
    probe.assert_status(200).await;
}

#[tokio::test]
async fn slow_valid_uploads_remain_connected() {
    let server = local().await;
    let port = server.port();
    let body = format!(r#"{{"schemaVersion":1,"messageId":"{FIXED_ID}","text":"hi"}}"#);
    let request = req(
        "POST",
        "/api/v1/chat/messages",
        "127.0.0.1",
        Some(SUBJECT),
        "",
        0,
    );
    let mut fixed = Raw::connect(port).await;
    let mut chunked = Raw::connect(port).await;
    write(
        &mut fixed,
        &request,
        &format!("Content-Length: {}\r\n", body.len()),
        "{",
    )
    .await;
    write(
        &mut chunked,
        &request,
        "Transfer-Encoding: chunked\r\n",
        "1\r\n{\r\n",
    )
    .await;
    tokio::time::sleep(Duration::from_secs(7)).await;
    fixed.write(&body[1..]).await;
    let remainder = &body[1..];
    chunked
        .write(format!("{:x}\r\n{remainder}\r\n0\r\n\r\n", remainder.len()))
        .await;
    fixed.assert_status(503).await;
    chunked.assert_status(503).await;
}

#[tokio::test]
async fn oversized_chunked_upload_is_rejected_without_waiting_for_end() {
    let server = local().await;
    let body = format!(r#"{{"schemaVersion":1,"messageId":"{FIXED_ID}","text":"hi"}}"#);
    let payload = format!("{body}{}", " ".repeat(65537 - body.len()));
    let mut raw = Raw::connect(server.port()).await;
    let request = req(
        "POST",
        "/api/v1/chat/messages",
        "127.0.0.1",
        Some(SUBJECT),
        "",
        0,
    );
    write(
        &mut raw,
        &request,
        "Transfer-Encoding: chunked\r\n",
        &format!("{:x}\r\n{payload}\r\n", payload.len()),
    )
    .await;
    raw.assert_status(413).await;
}
