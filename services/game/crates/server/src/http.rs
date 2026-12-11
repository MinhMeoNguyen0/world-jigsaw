//! HTTP routes (ports of `GameCommandController`, `GameReadController` and
//! `LocalSessionController`). Paths, status codes and bodies match the Java service.

use std::net::SocketAddr;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::error::{Failure, coded};
use crate::origin::RequestView;
use crate::sessions;
use crate::store::Session;

const MAX_BODY: usize = 65_536;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/session", post(create_session))
        .route("/api/v1/session/identity", get(identity))
        .route("/api/v1/game/current", get(current))
        .route("/api/v1/game/presence", get(presence))
        .route("/api/v1/game/turns", post(begin))
        .route("/api/v1/game/turns/{turn}/summary", get(summary))
        .route("/api/v1/game/turns/{turn}/save", post(confirm))
        .route("/api/v1/game/moves/latest", get(latest_move))
        .route("/api/v1/game/moves/undo", post(undo_move))
        .route("/api/v1/game/turns/{turn}/cancel", post(cancel))
        .route("/api/v1/game/turns/{turn}/undo", post(undo))
        .route("/api/v1/game/commands/{command}", get(command))
        .route("/api/v1/game/stream", get(stream))
        .route(
            "/api/v1/game/realtime-ticket",
            post(crate::realtime::ticket),
        )
        .route("/actuator/health", get(health))
        .with_state(state)
}

/// What every handler needs to know about the request.
pub struct Request {
    pub headers: HeaderMap,
    pub peer: SocketAddr,
}

impl<S: Send + Sync> axum::extract::FromRequestParts<S> for Request {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &S,
    ) -> Result<Self, Self::Rejection> {
        let peer = ConnectInfo::<SocketAddr>::from_request_parts(parts, state)
            .await
            .map(|c| c.0)
            .unwrap_or_else(|_| SocketAddr::from(([127, 0, 0, 1], 0)));
        Ok(Self {
            headers: parts.headers.clone(),
            peer,
        })
    }
}

impl Request {
    pub fn view<'a>(&'a self, state: &AppState) -> RequestView<'a> {
        RequestView {
            headers: &self.headers,
            peer: self.peer,
            local_port: state.local_port,
            secure: false,
        }
    }
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn ok(value: Value) -> Response {
    no_store(Json(value).into_response())
}

/// A command failure as the contract `ErrorResponse` (`GameCommandErrors`).
fn failure(f: Failure) -> Response {
    if let Failure::Internal(detail) = &f {
        tracing::error!("request failed: {detail}");
    }
    let status = StatusCode::from_u16(f.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    no_store(
        (
            status,
            Json(json!({"schemaVersion": 1, "error": f.error_object(f.http_message())})),
        )
            .into_response(),
    )
}

type Reply = Result<Response, Response>;

/// The authenticated subject for a command (`GameCommandController.subject`).
async fn subject(
    state: &AppState,
    request: &Request,
    origin_required: bool,
) -> Result<Session, Response> {
    if !state
        .origin
        .allows_browser(&request.view(state), origin_required)
    {
        return Err(failure(coded("FORBIDDEN", "Origin is not allowed")));
    }
    let token = sessions::cookie(&request.headers);
    match sessions::lookup(&state.store, &state.clock, token.as_deref()).await {
        Ok(Some(session)) => Ok(session),
        Ok(None) => Err(failure(coded("UNAUTHENTICATED", "Session is required"))),
        Err(f) => Err(failure(f)),
    }
}

fn body(headers: &HeaderMap, bytes: &Bytes) -> Result<String, Response> {
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    if declared > MAX_BODY as u64 || bytes.len() > MAX_BODY {
        return Err(failure(coded("MESSAGE_TOO_LARGE", "Request is too large")));
    }
    String::from_utf8(bytes.to_vec())
        .map_err(|_| failure(Failure::BadRequest("Invalid UTF-8".into())))
}

fn path_uuid(value: &str) -> Result<String, Response> {
    if wj_rules::ids::is_uuid(value) {
        Ok(wj_rules::ids::key(value))
    } else {
        Err((
            StatusCode::BAD_REQUEST,
            Json(json!({"status": 400, "error": "Bad Request"})),
        )
            .into_response())
    }
}

fn verify_turn(turn: &str, payload: &Value) -> Result<(), Response> {
    match payload["turnId"].as_str() {
        Some(id) if wj_rules::ids::key(id) == turn => Ok(()),
        _ => Err(failure(Failure::BadRequest("Turn mismatch".into()))),
    }
}

// ---- sessions ----------------------------------------------------------------------

async fn create_session(State(state): State<AppState>, request: Request) -> Response {
    if !state.origin.allows_browser(&request.view(&state), true) {
        return failure(coded("FORBIDDEN", "Origin is not allowed"));
    }
    let token = sessions::cookie(&request.headers);
    let (session, secret) =
        match sessions::get_or_create(&state.store, &state.clock, token.as_deref()).await {
            Ok(s) => s,
            Err(f) => return failure(f),
        };
    let mut response = ok(json!({
        "schemaVersion": 1,
        "displayName": session.display_name,
        "expiresAt": crate::util::iso(&session.expires_at),
    }));
    if let Some(secret) = secret {
        let cookie = sessions::set_cookie(&secret, state.origin.public.is_some(), &state.clock);
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            response.headers_mut().insert(header::SET_COOKIE, value);
        }
    }
    response
}

/// Internal: the chat service resolves a browser's session over loopback.
async fn identity(State(state): State<AppState>, request: Request) -> Response {
    if !state.origin.allows_identity_lookup(&request.view(&state)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let token = sessions::cookie(&request.headers);
    match sessions::lookup(&state.store, &state.clock, token.as_deref()).await {
        Ok(Some(s)) => ok(json!({
            "subject": s.subject,
            "displayName": s.display_name,
            "expiresAt": s.expires_at.timestamp(),
        })),
        Ok(None) => StatusCode::UNAUTHORIZED.into_response(),
        Err(f) => failure(f),
    }
}

// ---- reads -------------------------------------------------------------------------

async fn current(State(state): State<AppState>, request: Request) -> Response {
    if !state.origin.allows_browser(&request.view(&state), false) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"status": 403, "error": "Forbidden"})),
        )
            .into_response();
    }
    let token = sessions::cookie(&request.headers);
    let session = match sessions::lookup(&state.store, &state.clock, token.as_deref()).await {
        Ok(s) => s,
        Err(_) => return unavailable_writer(),
    };
    let result = state
        .game
        .lock()
        .await
        .current_game(session.as_ref().map(|s| s.subject.as_str()))
        .await;
    match result {
        Ok(value) => {
            let mut response = ok(value);
            response
                .headers_mut()
                .insert(header::VARY, HeaderValue::from_static("Cookie"));
            response
        }
        Err(Failure::Unavailable | Failure::Coded { .. }) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"schemaVersion": 1, "error": {
                "code": "PUZZLE_UNAVAILABLE",
                "message": "Today's puzzle is unavailable",
                "requestId": uuid::Uuid::new_v4().to_string(),
                "retryable": true,
            }})),
        )
            .into_response(),
        Err(_) => unavailable_writer(),
    }
}

fn unavailable_writer() -> Response {
    no_store(
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"schemaVersion": 1, "error": {
                "code": "INTERNAL_ERROR",
                "message": "Game state is temporarily unavailable",
                "requestId": uuid::Uuid::new_v4().to_string(),
                "retryable": true,
            }})),
        )
            .into_response(),
    )
}

#[derive(Deserialize)]
struct PuzzleQuery {
    #[serde(rename = "puzzleId")]
    puzzle_id: Option<String>,
}

async fn presence(
    State(state): State<AppState>,
    request: Request,
    Query(query): Query<PuzzleQuery>,
) -> Reply {
    let puzzle = path_uuid(query.puzzle_id.as_deref().unwrap_or_default())?;
    subject(&state, &request, false).await?;
    Ok(ok(json!({
        "schemaVersion": 1,
        "puzzleId": puzzle,
        "players": state.peers.connected_players(&puzzle, state.clock.now()),
    })))
}

async fn summary(
    State(state): State<AppState>,
    request: Request,
    Path(turn): Path<String>,
) -> Reply {
    let turn = path_uuid(&turn)?;
    let session = subject(&state, &request, false).await?;
    let result = state
        .game
        .lock()
        .await
        .draft_summary(&session.subject, &turn);
    result.map(ok).map_err(failure)
}

async fn command(
    State(state): State<AppState>,
    request: Request,
    Path(command): Path<String>,
    Query(query): Query<PuzzleQuery>,
) -> Reply {
    let command = path_uuid(&command)?;
    let puzzle = query.puzzle_id.as_deref().map(path_uuid).transpose()?;
    let session = subject(&state, &request, false).await?;
    let mut game = state.game.lock().await;
    if let Some(known) = game
        .command_status(&session.subject, &command)
        .await
        .map_err(failure)?
    {
        return Ok(ok(known));
    }
    let puzzle = match puzzle {
        Some(p) => p,
        None => {
            let current = game
                .current_game(Some(&session.subject))
                .await
                .map_err(failure)?;
            current["snapshot"]["puzzleId"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        }
    };
    Ok(ok(json!({
        "schemaVersion": 1,
        "puzzleId": puzzle,
        "commandId": command,
        "outcome": "unknown",
        "boardVersion": null,
        "allowance": null,
        "error": null,
    })))
}

// ---- commands ----------------------------------------------------------------------

async fn begin(State(state): State<AppState>, request: Request, bytes: Bytes) -> Reply {
    let session = subject(&state, &request, true).await?;
    let raw = body(&request.headers, &bytes)?;
    let payload = state.wire.parse("BeginTurn", &raw).map_err(failure)?;
    let result = state
        .game
        .lock()
        .await
        .begin(&session.subject, &payload)
        .await;
    result.map(ok).map_err(failure)
}

async fn confirm(
    State(state): State<AppState>,
    request: Request,
    Path(turn): Path<String>,
    bytes: Bytes,
) -> Reply {
    let turn = path_uuid(&turn)?;
    let session = subject(&state, &request, true).await?;
    let raw = body(&request.headers, &bytes)?;
    let payload = state
        .wire
        .parse("ConfirmV2", &raw)
        .or_else(|_| state.wire.parse("Confirm", &raw))
        .map_err(failure)?;
    verify_turn(&turn, &payload)?;
    let result = state
        .game
        .lock()
        .await
        .confirm(&session.subject, &payload)
        .await;
    result.map(ok).map_err(failure)
}

async fn cancel(
    State(state): State<AppState>,
    request: Request,
    Path(turn): Path<String>,
    bytes: Bytes,
) -> Reply {
    let turn = path_uuid(&turn)?;
    let session = subject(&state, &request, true).await?;
    let raw = body(&request.headers, &bytes)?;
    let payload = state.wire.parse("Cancel", &raw).map_err(failure)?;
    verify_turn(&turn, &payload)?;
    let result = state
        .game
        .lock()
        .await
        .cancel(&session.subject, &payload)
        .await;
    result.map(ok).map_err(failure)
}

async fn latest_move(
    State(state): State<AppState>,
    request: Request,
    Query(query): Query<PuzzleQuery>,
) -> Reply {
    let puzzle = path_uuid(query.puzzle_id.as_deref().unwrap_or_default())?;
    let session = subject(&state, &request, false).await?;
    let result = state
        .game
        .lock()
        .await
        .latest_move(&session.subject, &puzzle)
        .await;
    result.map(ok).map_err(failure)
}

async fn undo_move(State(state): State<AppState>, request: Request, bytes: Bytes) -> Reply {
    let session = subject(&state, &request, true).await?;
    let raw = body(&request.headers, &bytes)?;
    let payload = state.wire.parse("UndoMove", &raw).map_err(failure)?;
    let result = state
        .game
        .lock()
        .await
        .undo_move(&session.subject, &payload)
        .await;
    result.map(ok).map_err(failure)
}

async fn undo(
    State(state): State<AppState>,
    request: Request,
    Path(turn): Path<String>,
    bytes: Bytes,
) -> Reply {
    let turn = path_uuid(&turn)?;
    let session = subject(&state, &request, true).await?;
    let raw = body(&request.headers, &bytes)?;
    let payload = state.wire.parse("UndoV2", &raw).map_err(failure)?;
    verify_turn(&turn, &payload)?;
    let result = state
        .game
        .lock()
        .await
        .undo(&session.subject, &payload)
        .await;
    result.map(ok).map_err(failure)
}

// ---- stream and health -------------------------------------------------------------

async fn stream(
    State(state): State<AppState>,
    request: Request,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !state.origin.allows_browser(&request.view(&state), true) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let token = sessions::cookie(&request.headers);
    let session = match sessions::lookup(&state.store, &state.clock, token.as_deref()).await {
        Ok(Some(s)) => s,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    upgrade
        .max_message_size(MAX_BODY * 4)
        .max_frame_size(MAX_BODY * 4)
        .on_upgrade(move |socket| crate::stream::run_websocket(state, socket, session))
}

async fn health(State(state): State<AppState>) -> Response {
    if state.store.healthy().await {
        Json(json!({"status": "UP"})).into_response()
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"status": "DOWN"})),
        )
            .into_response()
    }
}
