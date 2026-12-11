//! Authenticated game streams (port of `GameStream.java`). A peer is transport-agnostic:
//! it owns a bounded outgoing queue that a WebSocket or WebTransport writer drains.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Instant as Monotonic;

use serde_json::{Value, json};
use tokio::sync::{Notify, Semaphore};

use crate::AppState;
use crate::error::Failure;
use crate::game::Sink;
use crate::util::Instant;

const QUEUE: usize = 128;
const CURSOR_QUEUE: usize = 32;
const FRAMES_PER_SECOND: u32 = 120;
pub const MAX_STREAMS: usize = 100;

/// Close codes used by the Java service.
pub const POLICY_VIOLATION: u16 = 1008;
pub const TRY_AGAIN_LATER: u16 = 1013;

/// One queued outgoing frame.
#[derive(Debug, Clone)]
pub enum Outgoing {
    Text {
        text: String,
        cursor: bool,
    },
    /// Stop after everything queued so far is sent.
    Close(u16, &'static str),
}

struct PeerState {
    puzzle: Option<String>,
    cursor_enabled: bool,
    window: Monotonic,
    frames: u32,
}

pub struct Peer {
    pub id: String,
    pub subject: String,
    pub display_name: String,
    pub expires_at: Instant,
    state: Mutex<PeerState>,
    queue: Mutex<VecDeque<Outgoing>>,
    pub ready: Notify,
    pub stopped: AtomicBool,
    overloaded: AtomicBool,
    expiring: AtomicBool,
    cleaned: AtomicBool,
    peers: Weak<Peers>,
}

impl Peer {
    pub fn puzzle(&self) -> Option<String> {
        self.state.lock().expect("peer").puzzle.clone()
    }

    fn queue_len(&self) -> usize {
        self.queue.lock().expect("queue").len()
    }

    fn push(&self, item: Outgoing) -> bool {
        let mut queue = self.queue.lock().expect("queue");
        if queue.len() >= QUEUE {
            return false;
        }
        queue.push_back(item);
        drop(queue);
        self.ready.notify_one();
        true
    }

    /// Next frame for the writer, or `None` when the queue is empty.
    pub fn pop(&self) -> Option<Outgoing> {
        let item = self.queue.lock().expect("queue").pop_front();
        if item.is_none() && self.overloaded.load(Ordering::SeqCst) {
            return Some(Outgoing::Close(TRY_AGAIN_LATER, "slow consumer"));
        }
        item
    }

    /// Asks the writer to close the connection.
    pub fn close(&self, code: u16, reason: &'static str) {
        self.queue
            .lock()
            .expect("queue")
            .push_back(Outgoing::Close(code, reason));
        self.ready.notify_one();
    }

    fn allow_frame(&self) -> bool {
        let mut state = self.state.lock().expect("peer");
        if state.window.elapsed().as_secs() >= 1 {
            state.window = Monotonic::now();
            state.frames = 0;
        }
        state.frames += 1;
        state.frames <= FRAMES_PER_SECOND
    }

    fn clear_cursor(&self) {
        let puzzle = {
            let mut state = self.state.lock().expect("peer");
            let puzzle = state.cursor_enabled.then(|| state.puzzle.clone()).flatten();
            state.cursor_enabled = false;
            puzzle
        };
        if let (Some(puzzle), Some(peers)) = (puzzle, self.peers.upgrade()) {
            peers.broadcast_cursor(self, &puzzle, Value::Null);
        }
    }

    fn offer_or_slow(&self, value: &Value) {
        if !self.offer(value, &value.to_string()) {
            self.slow();
        }
    }

    fn send_error(&self, failure: &Failure, message: String) {
        self.offer_or_slow(
            &json!({"schemaVersion": 1, "type": "error", "error": failure.error_object(message)}),
        );
    }
}

impl Sink for Peer {
    fn offer(&self, value: &Value, encoded: &str) -> bool {
        if self.stopped.load(Ordering::SeqCst) || self.overloaded.load(Ordering::SeqCst) {
            return false;
        }
        match value["type"].as_str() {
            Some("subscribed" | "subscribed.v2") => {
                let next = value["snapshot"]["puzzleId"]
                    .as_str()
                    .map(wj_rules::ids::key);
                if self.puzzle().is_some_and(|p| Some(&p) != next.as_ref()) {
                    self.clear_cursor();
                }
                self.state.lock().expect("peer").puzzle = next;
            }
            Some("resyncRequired" | "puzzleChanged") => {
                self.clear_cursor();
                self.state.lock().expect("peer").puzzle = None;
            }
            _ => {}
        }
        self.push(Outgoing::Text {
            text: encoded.to_owned(),
            cursor: false,
        })
    }

    fn slow(&self) {
        if self.overloaded.swap(true, Ordering::SeqCst) {
            return;
        }
        let current = self.puzzle();
        self.clear_cursor();
        self.state.lock().expect("peer").puzzle = None;
        let mut queue = self.queue.lock().expect("queue");
        queue.clear();
        if let Some(puzzle) = current {
            let text = json!({"schemaVersion": 1, "type": "resyncRequired", "puzzleId": puzzle, "reason": "slow_consumer"});
            queue.push_back(Outgoing::Text {
                text: text.to_string(),
                cursor: false,
            });
        }
        drop(queue);
        self.ready.notify_one();
    }
}

/// All connected peers.
pub struct Peers {
    peers: Mutex<HashMap<String, Arc<Peer>>>,
    slots: Arc<Semaphore>,
}

impl Peers {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            peers: Mutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(MAX_STREAMS)),
        })
    }

    /// Registers a new peer, or `None` when all stream slots are taken.
    pub fn join(
        self: &Arc<Self>,
        subject: &str,
        display_name: &str,
        expires_at: Instant,
    ) -> Option<Arc<Peer>> {
        let permit = self.slots.clone().try_acquire_owned().ok()?;
        permit.forget();
        let peer = Arc::new(Peer {
            id: uuid::Uuid::new_v4().to_string(),
            subject: subject.into(),
            display_name: display_name.into(),
            expires_at,
            state: Mutex::new(PeerState {
                puzzle: None,
                cursor_enabled: false,
                window: Monotonic::now(),
                frames: 0,
            }),
            queue: Mutex::new(VecDeque::new()),
            ready: Notify::new(),
            stopped: AtomicBool::new(false),
            overloaded: AtomicBool::new(false),
            expiring: AtomicBool::new(false),
            cleaned: AtomicBool::new(false),
            peers: Arc::downgrade(self),
        });
        self.peers
            .lock()
            .expect("peers")
            .insert(peer.id.clone(), peer.clone());
        Some(peer)
    }

    fn snapshot(&self) -> Vec<Arc<Peer>> {
        self.peers
            .lock()
            .expect("peers")
            .values()
            .cloned()
            .collect()
    }

    /// Distinct display names of subscribed, unexpired players (`connectedPlayers`).
    pub fn connected_players(&self, puzzle: &str, now: Instant) -> Vec<Value> {
        let mut names: HashMap<String, String> = HashMap::new();
        for peer in self.snapshot() {
            if peer.puzzle().as_deref() == Some(puzzle)
                && !peer.stopped.load(Ordering::SeqCst)
                && !peer.overloaded.load(Ordering::SeqCst)
                && now < peer.expires_at
            {
                names.insert(peer.subject.clone(), peer.display_name.clone());
            }
        }
        let mut names: Vec<String> = names.into_values().collect();
        names.sort();
        names
            .into_iter()
            .map(|n| json!({"displayName": n}))
            .collect()
    }

    fn broadcast_cursor(&self, source: &Peer, puzzle: &str, position: Value) {
        let event = json!({
            "schemaVersion": 1,
            "type": "cursor.presence",
            "puzzleId": puzzle,
            "cursorId": source.id,
            "displayName": source.display_name,
            "position": position,
        });
        let text = event.to_string();
        let now = chrono::Utc::now();
        for target in self.snapshot() {
            if target.id == source.id {
                continue;
            }
            let eligible = {
                let state = target.state.lock().expect("peer");
                state.cursor_enabled && state.puzzle.as_deref() == Some(puzzle)
            };
            if eligible && now < target.expires_at && target.queue_len() < CURSOR_QUEUE {
                target.push(Outgoing::Text {
                    text: text.clone(),
                    cursor: true,
                });
            }
        }
    }

    /// Closes connections whose session expired (`expireSessions`, every second).
    pub fn expire(&self, now: Instant) {
        for peer in self.snapshot() {
            if now >= peer.expires_at && !peer.expiring.swap(true, Ordering::SeqCst) {
                peer.close(POLICY_VIOLATION, "");
            }
        }
    }

    pub fn subject_connected(&self, subject: &str) -> bool {
        self.peers
            .lock()
            .expect("peers")
            .values()
            .any(|p| p.subject == subject)
    }

    fn remove(&self, id: &str) -> Option<Arc<Peer>> {
        self.peers.lock().expect("peers").remove(id)
    }
}

/// Handles one inbound text frame (`handleTextMessage`).
pub async fn receive(state: &AppState, peer: &Arc<Peer>, text: &str) {
    if state.clock.now() >= peer.expires_at || !peer.allow_frame() {
        peer.close(POLICY_VIOLATION, "");
        return;
    }
    let payload = match state.wire.parse_stream(text) {
        Ok(p) => p,
        Err(_) => {
            peer.send_error(
                &Failure::BadRequest(String::new()),
                "Invalid message".into(),
            );
            return;
        }
    };
    let kind = payload["type"].as_str().unwrap_or_default().to_owned();
    let puzzle = wj_rules::ids::key(payload["puzzleId"].as_str().unwrap_or_default());
    if kind == "subscribe" || kind == "subscribe.v2" {
        let cursor = payload["afterBoardVersion"].as_i64();
        let sink: Arc<dyn Sink> = peer.clone();
        let result = state
            .game
            .lock()
            .await
            .subscribe(
                &peer.id,
                &peer.subject,
                &puzzle,
                cursor,
                sink,
                kind == "subscribe.v2",
                payload["includeTurnBase"].as_bool().unwrap_or(false),
                payload["includeDraftUpdates"].as_bool().unwrap_or(false),
            )
            .await;
        if let Err(failure) = result {
            peer.send_error(&failure, failure.stream_message());
        }
        return;
    }
    if peer.puzzle().as_deref() != Some(puzzle.as_str()) {
        peer.send_error(
            &Failure::BadRequest(String::new()),
            "Subscribe before sending game messages".into(),
        );
        return;
    }
    match kind.as_str() {
        "cursor.update" => {
            peer.state.lock().expect("peer").cursor_enabled = true;
            if let Some(peers) = peer.peers.upgrade() {
                peers.broadcast_cursor(peer, &puzzle, payload["position"].clone());
            }
        }
        "heartbeat" => {
            let result = state
                .game
                .lock()
                .await
                .heartbeat_message(&peer.subject, &payload);
            match result {
                Ok(info) => peer.offer_or_slow(&json!({
                    "schemaVersion": 1,
                    "type": "leaseRenewed",
                    "puzzleId": info.puzzle,
                    "turnId": info.turn,
                    "generation": info.generation,
                    "expiresAt": crate::util::iso(&info.expires_at),
                })),
                Err(failure) => peer.send_error(&failure, failure.stream_message()),
            }
        }
        _ => {
            let result = state
                .game
                .lock()
                .await
                .preview(&peer.subject, &payload, &peer.id)
                .await;
            if let Err(failure) = result {
                peer.offer_or_slow(&json!({
                    "schemaVersion": 1,
                    "type": "preview.rejected",
                    "puzzleId": puzzle,
                    "turnId": payload["turnId"],
                    "generation": payload["generation"],
                    "sequence": payload["sequence"],
                    "actionId": payload["action"]["actionId"],
                    "error": failure.error_object(failure.stream_message()),
                }));
            }
        }
    }
}

/// Releases a peer once, whichever side closed first (`cleanup`).
pub async fn cleanup(state: &AppState, peer: &Arc<Peer>) {
    if peer.cleaned.swap(true, Ordering::SeqCst) {
        return;
    }
    state.peers.remove(&peer.id);
    peer.clear_cursor();
    peer.stopped.store(true, Ordering::SeqCst);
    state.peers.slots.add_permits(1);
    let mut game = state.game.lock().await;
    game.unsubscribe(&peer.id);
    if !state.peers.subject_connected(&peer.subject) {
        game.disconnected(&peer.subject);
    }
}

// ---- WebSocket transport -------------------------------------------------------------

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::{SinkExt, StreamExt};

/// Drives one accepted WebSocket until either side closes.
pub async fn run_websocket(state: AppState, socket: WebSocket, session: crate::store::Session) {
    let (mut sender, mut receiver) = socket.split();
    let Some(peer) = state
        .peers
        .join(&session.subject, &session.display_name, session.expires_at)
    else {
        let _ = sender
            .send(Message::Close(Some(CloseFrame {
                code: TRY_AGAIN_LATER,
                reason: "capacity".into(),
            })))
            .await;
        return;
    };
    let writer_peer = peer.clone();
    let mut writer = tokio::spawn(async move {
        loop {
            match writer_peer.pop() {
                Some(Outgoing::Text { text, .. }) => {
                    if sender.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Some(Outgoing::Close(code, reason)) => {
                    let _ = sender
                        .send(Message::Close(Some(CloseFrame {
                            code,
                            reason: reason.into(),
                        })))
                        .await;
                    break;
                }
                None => {
                    if writer_peer.stopped.load(Ordering::SeqCst) {
                        break;
                    }
                    writer_peer.ready.notified().await;
                }
            }
        }
    });
    let mut writer_done = false;
    loop {
        tokio::select! {
            _ = &mut writer => {
                writer_done = true;
                break;
            }
            message = receiver.next() => match message {
                Some(Ok(Message::Text(text))) => receive(&state, &peer, text.as_str()).await,
                Some(Ok(Message::Binary(_))) => {
                    peer.close(1003, "Binary messages not supported");
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
            },
        }
    }
    cleanup(&state, &peer).await;
    peer.ready.notify_one();
    if !writer_done {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(1), writer).await;
    }
}
