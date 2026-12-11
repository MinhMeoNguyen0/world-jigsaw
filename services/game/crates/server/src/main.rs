//! World Jigsaw game server.
//!
//! Drop-in replacement for the Java game backend: the same HTTP routes, WebSocket stream
//! and internal identity endpoint, plus a WebTransport (UDP) stream for browsers that
//! support it.
//!
//! Configuration (environment):
//! - `SERVER_ADDRESS` / `SERVER_PORT`: HTTP listener (default `127.0.0.1:8080`).
//! - `DATABASE_URL`, or `SPRING_DATASOURCE_URL` (`jdbc:postgresql://…`) with
//!   `SPRING_DATASOURCE_USERNAME` / `SPRING_DATASOURCE_PASSWORD`.
//! - `WJ_PUBLIC_ORIGIN`: the public HTTPS origin, when served behind the gateway.
//! - `WORLDJIGSAW_SCHEDULE_DIRECTORY`: absolute directory of `YYYY-MM-DD.json` boards.
//! - `WJ_WEBTRANSPORT_PORT`: enables WebTransport on this UDP port; with
//!   `WJ_WEBTRANSPORT_URL` (browser URL), `WJ_WEBTRANSPORT_BIND` (default
//!   `127.0.0.1`), and `WJ_WEBTRANSPORT_CERT` / `WJ_WEBTRANSPORT_KEY` PEM files (a
//!   self-signed development certificate is generated otherwise).
//!
//! Arguments: `--game-import-day=YYYY-MM-DD --game-import-file=PATH` imports a board at
//! startup and keeps serving.

mod error;
mod game;
mod http;
mod leases;
mod names;
mod origin;
mod realtime;
mod sessions;
mod store;
mod stream;
mod util;
mod wire;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use chrono::NaiveDate;
use sqlx::postgres::PgConnectOptions;
use tokio::sync::Mutex;

use crate::game::Game;
use crate::origin::{OriginPolicy, PublicOrigin};
use crate::store::Store;
use crate::util::Clock;

#[derive(Clone)]
pub struct AppState {
    pub game: Arc<Mutex<Game>>,
    pub store: Store,
    pub wire: Arc<wire::Wire>,
    pub clock: Clock,
    pub origin: OriginPolicy,
    pub peers: Arc<stream::Peers>,
    pub local_port: u16,
    pub realtime: Option<Arc<realtime::RealtimeConfig>>,
    pub tickets: Arc<realtime::Tickets>,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Accepts `DATABASE_URL` or the Spring JDBC variables used by the existing deployments.
fn database() -> anyhow::Result<PgConnectOptions> {
    if let Some(url) = env("DATABASE_URL") {
        return url.parse().context("DATABASE_URL");
    }
    let jdbc = env("SPRING_DATASOURCE_URL")
        .unwrap_or_else(|| "jdbc:postgresql://localhost:5432/worldjigsaw".into());
    let url = jdbc.strip_prefix("jdbc:").unwrap_or(&jdbc);
    let mut options: PgConnectOptions = url.parse().context("SPRING_DATASOURCE_URL")?;
    options = options
        .username(&env("SPRING_DATASOURCE_USERNAME").unwrap_or_else(|| "worldjigsaw".into()));
    options = options
        .password(&env("SPRING_DATASOURCE_PASSWORD").unwrap_or_else(|| "worldjigsaw".into()));
    Ok(options)
}

/// `--name=value` or `--name value`.
fn argument(args: &[String], name: &str) -> anyhow::Result<Option<String>> {
    let flag = format!("--{name}");
    let mut found = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if let Some(value) = args[i].strip_prefix(&format!("{flag}=")) {
            found.push(value.to_owned());
        } else if args[i] == flag {
            found.push(args.get(i + 1).cloned().unwrap_or_default());
            i += 1;
        }
        i += 1;
    }
    match found.len() {
        0 => Ok(None),
        1 => Ok(found.pop()),
        _ => anyhow::bail!("Supply one --game-import-file and one --game-import-day"),
    }
}

async fn import_file(
    state: &AppState,
    day: NaiveDate,
    path: &std::path::Path,
) -> anyhow::Result<()> {
    let text = tokio::fs::read_to_string(path)
        .await
        .with_context(|| format!("read {}", path.display()))?;
    let board = wire::read_unbounded(&text).map_err(|e| anyhow::anyhow!("{e}"))?;
    if !state.wire.matches("Definition", &board["definition"]) {
        anyhow::bail!("invalid definition shape");
    }
    if !state.wire.matches("Snapshot", &board["snapshot"]) {
        anyhow::bail!("invalid snapshot shape");
    }
    state
        .game
        .lock()
        .await
        .import(day, &board["definition"], &board["snapshot"])
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))
}

/// Imports today's and tomorrow's staged boards (`ScheduledBoardImport`, every minute).
async fn import_schedule(state: &AppState, directory: &std::path::Path) {
    let today = state.clock.now().date_naive();
    let tomorrow = today.succ_opt().unwrap_or(today);
    let existing = match state.store.imported_days(today, tomorrow).await {
        Ok(days) => days,
        Err(e) => {
            tracing::error!("schedule lookup failed: {e}");
            return;
        }
    };
    for day in [today, tomorrow] {
        let file = directory.join(format!("{day}.json"));
        if existing.contains(&day) || !file.is_file() {
            continue;
        }
        match import_file(state, day, &file).await {
            Ok(()) => tracing::info!("Imported scheduled board for {day}"),
            Err(e) => tracing::error!("Failed to import scheduled board for {day}: {e}"),
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let import_day = argument(&args, "game-import-day")?;
    let import_path = argument(&args, "game-import-file")?;
    if import_day.is_some() != import_path.is_some() {
        anyhow::bail!("Supply one --game-import-file and one --game-import-day");
    }

    let clock = Clock::system();
    let (store, _writer) = Store::connect(database()?)
        .await
        .context("connect to the game database")?;
    let address: std::net::IpAddr = env("SERVER_ADDRESS")
        .unwrap_or_else(|| "127.0.0.1".into())
        .parse()?;
    let port: u16 = env("SERVER_PORT")
        .map(|p| p.parse())
        .transpose()?
        .unwrap_or(8080);

    let (realtime, identity) = match env("WJ_WEBTRANSPORT_PORT") {
        Some(wt_port) => {
            let wt_port: u16 = wt_port.parse().context("WJ_WEBTRANSPORT_PORT")?;
            let (identity, hash) = realtime::identity(
                env("WJ_WEBTRANSPORT_CERT").as_deref(),
                env("WJ_WEBTRANSPORT_KEY").as_deref(),
            )
            .await?;
            let url = env("WJ_WEBTRANSPORT_URL")
                .unwrap_or_else(|| format!("https://127.0.0.1:{wt_port}/api/v1/game/wt"));
            (
                Some(Arc::new(realtime::RealtimeConfig {
                    port: wt_port,
                    url,
                    certificate_hash: hash,
                })),
                Some(identity),
            )
        }
        None => (None, None),
    };

    let state = AppState {
        game: Arc::new(Mutex::new(Game::new(clock.clone(), store.clone()))),
        store,
        wire: Arc::new(wire::Wire::new()?),
        clock,
        origin: OriginPolicy {
            public: PublicOrigin::from_env(env("WJ_PUBLIC_ORIGIN"))?,
        },
        peers: stream::Peers::new(),
        local_port: port,
        realtime,
        tickets: Arc::default(),
    };

    if let (Some(day), Some(path)) = (import_day, import_path) {
        let day: NaiveDate = day.parse().context("--game-import-day")?;
        import_file(&state, day, &PathBuf::from(path)).await?;
        tracing::info!("Imported board for {day}");
    }

    // Lease expiry, rollover and session expiry, once per second.
    let ticker = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            ticker.game.lock().await.tick().await;
            ticker.peers.expire(ticker.clock.now());
        }
    });

    if let Some(directory) = env("WORLDJIGSAW_SCHEDULE_DIRECTORY") {
        let directory = PathBuf::from(directory);
        anyhow::ensure!(directory.is_absolute(), "Expected absolute schedule path");
        let scheduler = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            loop {
                interval.tick().await;
                import_schedule(&scheduler, &directory).await;
            }
        });
    }

    if let (Some(config), Some(identity)) = (state.realtime.clone(), identity) {
        let bind: std::net::IpAddr = env("WJ_WEBTRANSPORT_BIND")
            .unwrap_or_else(|| "127.0.0.1".into())
            .parse()?;
        let wt_state = state.clone();
        tokio::spawn(async move {
            if let Err(e) =
                realtime::serve(wt_state, identity, SocketAddr::new(bind, config.port)).await
            {
                tracing::error!("WebTransport stopped: {e}");
            }
        });
    }

    let listener = tokio::net::TcpListener::bind(SocketAddr::new(address, port)).await?;
    tracing::info!("HTTP listening on http://{address}:{port}");
    let app = http::router(state);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}
