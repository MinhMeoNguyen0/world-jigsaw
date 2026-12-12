//! `wj-chat`: configuration from the environment, then the loopback relay.

use std::sync::Arc;

use anyhow::{Context, bail};
use wj_chat::identity;
use wj_chat::origin::PublicOrigin;
use wj_chat::server::{ChatConfig, ChatServer, tls_from_pem};
use wj_chat::settings::ChatSettings;

/// Optional sign, ASCII decimal digits, `i32` range.
fn parse_int(text: &str) -> Option<i32> {
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn tls_config(env: &dyn Fn(&str) -> Option<String>) -> anyhow::Result<Arc<rustls::ServerConfig>> {
    let cert = env("CHAT_TLS_CERT").context("CHAT_TRANSPORT=https requires CHAT_TLS_CERT")?;
    let key = env("CHAT_TLS_KEY").context("CHAT_TRANSPORT=https requires CHAT_TLS_KEY")?;
    tls_from_pem(&cert, &key)
}

async fn run() -> anyhow::Result<()> {
    let env = |key: &str| std::env::var(key).ok();
    let public_origin = PublicOrigin::from_env(env("WJ_PUBLIC_ORIGIN").as_deref())?;
    if public_origin.is_some()
        && env("CHAT_IDENTITY_MODE").unwrap_or_else(|| "session".to_owned()) != "session"
    {
        bail!("Public chat requires session identity");
    }
    let port = env("CHAT_PORT").unwrap_or_else(|| "8081".to_owned());
    let port = parse_int(&port).with_context(|| format!("Invalid CHAT_PORT {port}"))?;
    let port = u16::try_from(port).map_err(|_| anyhow::anyhow!("port out of range:{port}"))?;
    let scheme = env("CHAT_TRANSPORT").unwrap_or_else(|| "http".to_owned());
    let tls = match scheme.as_str() {
        "https" => Some(tls_config(&env)?),
        "http" => None,
        _ => bail!("Invalid CHAT_TRANSPORT"),
    };
    let identity = identity::from_env(&env, &scheme)?;
    let settings = ChatSettings::from_env(&env).await?;
    let server = ChatServer::start(
        port,
        ChatConfig {
            identity,
            settings,
            public_origin,
            tls,
        },
    )
    .await?;
    println!("Local chat listening on 127.0.0.1:{}", server.port());

    let status = shutdown_signal().await?;
    server.close();
    std::process::exit(status);
}

/// Waits for a shutdown signal and returns the exit status for it: 128 plus the signal number.
#[cfg(unix)]
async fn shutdown_signal() -> std::io::Result<i32> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    Ok(tokio::select! {
        _ = terminate.recv() => 143,
        _ = interrupt.recv() => 130,
    })
}

/// Waits for Ctrl+C and returns the exit status an interrupt gets on Unix.
#[cfg(not(unix))]
async fn shutdown_signal() -> std::io::Result<i32> {
    tokio::signal::ctrl_c().await?;
    Ok(130)
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("Error: {error:#}");
        std::process::exit(1);
    }
}
