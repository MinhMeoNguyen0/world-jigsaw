//! The authoritative game coordinator (port of `GameCoordinator.java`).
//!
//! One instance owns every live turn, draft, lease and subscription. Callers serialize
//! access through a single async mutex, exactly like the Java `synchronized` methods, so
//! each request sees and produces one consistent state. Unlike the Java version, the live
//! board and allowances are kept in memory: this process is the only writer (advisory
//! lock), so a confirm commits to Postgres first and then updates memory.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use chrono::{Duration, NaiveDate};
use serde_json::{Value, json};
use wj_rules::ids::{case_insensitive_cmp, java_cmp, key};
use wj_rules::model::{Definition, Snapshot, Transform};
use wj_rules::{ActionView, Board, Draft, GroupView, JoinState};

use crate::error::{Failure, Result, coded};
use crate::leases::{ActionFrame, BaseRevision, Info, Leases, Preview};
use crate::store::{BoardChange, CommandRecord, Ledger, MoveUndo, Receipt, Store};
use crate::util::{Clock, Instant, canonical, iso, uuid_text};

const MAX_JOIN_STATES: usize = 256;
const MAX_SAFE: i64 = wj_rules::model::MAX_SAFE;

/// A subscriber's outgoing queue.
pub trait Sink: Send + Sync {
    /// Queues a message; `false` when the peer is closed or its queue is full.
    fn offer(&self, message: &Value, encoded: &str) -> bool;
    /// Marks the peer as too slow; it is sent `resyncRequired` and closed.
    fn slow(&self);
}

pub type SinkRef = Arc<dyn Sink>;

fn offer(sink: &SinkRef, message: &Value) -> bool {
    sink.offer(message, &message.to_string())
}

struct Subscriber {
    subject: String,
    puzzle: String,
    sink: SinkRef,
    v2: bool,
    draft_updates: bool,
}

struct Turn {
    subject: String,
    puzzle: String,
    id: String,
    board: Arc<Board>,
    draft: Draft,
    used_actions: HashSet<String>,
    last_submission_id: Option<String>,
    generation: i64,
    revision: i64,
    draft_revision: i64,
    last_client_sequence: i64,
    board_version: i64,
}

/// Today's board as served to clients.
pub struct LiveBoard {
    pub puzzle_id: String,
    pub day: NaiveDate,
    pub definition: Value,
    pub board: Arc<Board>,
    pub closes_at: Instant,
    pub snapshot: Snapshot,
}

struct Current {
    live: Arc<LiveBoard>,
    used: Option<i64>,
}

impl Current {
    fn remaining(&self) -> i64 {
        5 - self.used.unwrap_or(0)
    }
}

/// Result of an accepted preview.
pub struct Changed {
    pub previews: Vec<Preview>,
    pub pending: i64,
}

fn turn_closed() -> Failure {
    coded("TURN_CLOSED", "Turn is closed or fenced")
}

fn conflict() -> Failure {
    coded(
        "COMMAND_CONFLICT",
        "Request ID was already used with different content",
    )
}

fn field(payload: &Value, name: &str) -> Result<String> {
    uuid_text(&payload[name]).ok_or_else(|| Failure::BadRequest(format!("Invalid {name}")))
}

fn long(payload: &Value, name: &str) -> i64 {
    payload[name].as_i64().unwrap_or_default()
}

/// Normalizes a snapshot the way a database round trip does in the Java service:
/// lower-case identifiers, groups ordered by ID and pieces ordered within each group.
pub fn normalize(mut snapshot: Snapshot) -> Snapshot {
    snapshot.puzzle_id = key(&snapshot.puzzle_id);
    for g in &mut snapshot.groups {
        g.group_id = key(&g.group_id);
        for p in &mut g.piece_ids {
            *p = key(p);
        }
        g.piece_ids.sort();
    }
    snapshot.groups.sort_by(|a, b| a.group_id.cmp(&b.group_id));
    snapshot
}

/// Groups in `before` that `after` removes or changes, and groups in `after` that are new or changed.
fn group_diff(
    before: &[wj_rules::model::Group],
    after: &[wj_rules::model::Group],
) -> (Vec<wj_rules::model::Group>, Vec<wj_rules::model::Group>) {
    let old: HashMap<&str, &wj_rules::model::Group> =
        before.iter().map(|g| (g.group_id.as_str(), g)).collect();
    let new: HashMap<&str, &wj_rules::model::Group> =
        after.iter().map(|g| (g.group_id.as_str(), g)).collect();
    let removed = before
        .iter()
        .filter(|g| new.get(g.group_id.as_str()).is_none_or(|n| **n != **g))
        .cloned()
        .collect();
    let added = after
        .iter()
        .filter(|g| old.get(g.group_id.as_str()).is_none_or(|o| **o != **g))
        .cloned()
        .collect();
    (removed, added)
}

fn to_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("serializable")
}

fn allowance_json(used: i64) -> Value {
    json!({"limit": 5, "used": used, "remaining": 5 - used})
}

fn read_action(item: &Value) -> Result<ActionFrame> {
    let transform: Transform = serde_json::from_value(item["intendedTransform"].clone())
        .map_err(|_| Failure::BadRequest("Invalid transform".into()))?;
    let ids = |name: &str| -> Result<Vec<String>> {
        item[name]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|v| uuid_text(v).ok_or_else(|| Failure::BadRequest("Invalid UUID".into())))
                    .collect()
            })
            .unwrap_or_else(|| Ok(Vec::new()))
    };
    let revisions = item["baseRevisions"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|r| {
                    Ok(BaseRevision {
                        group_id: uuid_text(&r["groupId"])
                            .ok_or_else(|| Failure::BadRequest("Invalid UUID".into()))?,
                        revision: r["revision"].as_i64().unwrap_or_default(),
                    })
                })
                .collect::<Result<Vec<_>>>()
        })
        .unwrap_or_else(|| Ok(Vec::new()))?;
    Ok(ActionFrame {
        action_id: field(item, "actionId")?,
        kind: item["kind"].as_str().unwrap_or_default().to_owned(),
        target_id: field(item, "targetId")?,
        affected_piece_ids: ids("affectedPieceIds")?,
        base_revisions: revisions,
        intended_transform: transform,
    })
}

fn equivalent(a: Option<&ActionFrame>, b: &ActionFrame) -> bool {
    let Some(a) = a else { return false };
    let set = |v: &[String]| v.iter().cloned().collect::<HashSet<_>>();
    let revs = |v: &[BaseRevision]| v.iter().cloned().collect::<HashSet<_>>();
    a.action_id == b.action_id
        && a.target_id == b.target_id
        && a.intended_transform == b.intended_transform
        && a.affected_piece_ids.len() == b.affected_piece_ids.len()
        && set(&a.affected_piece_ids) == set(&b.affected_piece_ids)
        && a.base_revisions.len() == b.base_revisions.len()
        && revs(&a.base_revisions) == revs(&b.base_revisions)
}

/// Server-authored action frames for every action in a draft (`serverActions`).
fn server_actions(draft: &Draft) -> Result<Vec<ActionFrame>> {
    let mut frames = Vec::new();
    for action in draft.actions()? {
        let group = &action.component.group;
        let mut pieces: Vec<String> = group.piece_ids.iter().map(|p| key(p)).collect();
        pieces.sort_by(|a, b| java_cmp(a, b));
        let mut sources = action.component.sources.clone();
        sources.sort();
        let revisions = sources
            .iter()
            .map(|id| {
                Ok(BaseRevision {
                    group_id: id.clone(),
                    revision: draft.base_group(id)?.revision,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let target = if pieces.len() == 1 {
            pieces[0].clone()
        } else {
            key(&group.group_id)
        };
        frames.push(ActionFrame {
            action_id: action.action_id.clone(),
            kind: action.kind.to_owned(),
            target_id: target,
            affected_piece_ids: pieces,
            base_revisions: revisions,
            intended_transform: group.transform,
        });
    }
    Ok(frames)
}

fn members(group: &GroupView) -> HashSet<String> {
    group.group.piece_ids.iter().map(|p| key(p)).collect()
}

fn connected_selection(selected: &[GroupView], definition: &Definition) -> bool {
    if selected.len() <= 1 {
        return true;
    }
    let mut owners = HashMap::new();
    for (i, g) in selected.iter().enumerate() {
        for p in members(g) {
            owners.insert(p, i);
        }
    }
    let mut neighbors: Vec<HashSet<usize>> = vec![HashSet::new(); selected.len()];
    for piece in &definition.pieces {
        let Some(&owner) = owners.get(&key(&piece.piece_id)) else {
            continue;
        };
        for edge in &piece.edges {
            let Some(n) = edge.neighbor_piece_id.as_deref() else {
                continue;
            };
            if let Some(&neighbor) = owners.get(&key(n))
                && neighbor != owner
            {
                neighbors[owner].insert(neighbor);
                neighbors[neighbor].insert(owner);
            }
        }
    }
    let mut reached = HashSet::from([0usize]);
    let mut pending = vec![0usize];
    let mut i = 0;
    while i < pending.len() {
        for &n in &neighbors[pending[i]] {
            if reached.insert(n) {
                pending.push(n);
            }
        }
        i += 1;
    }
    reached.len() == selected.len()
}

fn remaining_transforms_connected(
    draft: &Draft,
    remaining: &[String],
    max_tolerance: f64,
) -> Result<bool> {
    let transforms = remaining
        .iter()
        .map(|id| draft.group_transform(id))
        .collect::<wj_rules::Result<Vec<_>>>()?;
    let mut reached = HashSet::from([0usize]);
    let mut pending = vec![0usize];
    let mut i = 0;
    while i < pending.len() {
        let from = transforms[pending[i]];
        for (j, to) in transforms.iter().enumerate() {
            if reached.contains(&j) || from.rotation != to.rotation {
                continue;
            }
            let dx = (from.translation.x - to.translation.x) as f64;
            let dy = (from.translation.y - to.translation.y) as f64;
            if dx.hypot(dy) <= max_tolerance && reached.insert(j) {
                pending.push(j);
            }
        }
        i += 1;
    }
    Ok(reached.len() == remaining.len())
}

/// Validates the canonical result of a draft against the current board (`validateDraft`).
fn validate_draft(draft: &Draft, current: &Current) -> wj_rules::Result<()> {
    draft
        .confirm(&current.live.snapshot, current.remaining())
        .map(|_| ())
}

/// Depth-first search for an order of joins that reaches every target (`attachmentOrder`).
fn attachment_order(
    draft: &Draft,
    moving: &str,
    remaining: &[String],
    current: &Current,
    visited: &mut HashSet<JoinState>,
    max_tolerance: f64,
) -> Result<Option<Vec<String>>> {
    let state = draft.join_state(moving)?;
    if !visited.insert(state) {
        return Ok(None);
    }
    if visited.len() > MAX_JOIN_STATES {
        return Err(coded(
            "INTERNAL_ERROR",
            "Join search limit reached; retry with fewer groups",
        ));
    }
    if remaining.is_empty() {
        return match validate_draft(draft, current) {
            Ok(()) => Ok(Some(Vec::new())),
            Err(wj_rules::Error::Rule(_)) => Ok(None),
            Err(e) => Err(e.into()),
        };
    }
    if !remaining_transforms_connected(draft, remaining, max_tolerance)? {
        return Ok(None);
    }
    for target in remaining {
        if !draft.can_attach(moving, target)? {
            continue;
        }
        let merged = uuid::Uuid::new_v4().to_string();
        let next = match draft.attach(moving, target, &merged) {
            Ok(next) => next,
            Err(wj_rules::Error::Rule(_)) => continue,
            Err(e) => return Err(e.into()),
        };
        let rest: Vec<String> = remaining.iter().filter(|t| *t != target).cloned().collect();
        if let Some(mut order) =
            attachment_order(&next, &merged, &rest, current, visited, max_tolerance)?
        {
            order.insert(0, target.clone());
            return Ok(Some(order));
        }
    }
    Ok(None)
}

pub struct Game {
    clock: Clock,
    store: Store,
    leases: Leases,
    turns: HashMap<String, Turn>,
    subscribers: BTreeMap<String, Subscriber>,
    seen_subjects: HashSet<String>,
    current_day: NaiveDate,
    live: Option<Arc<LiveBoard>>,
    allowances: HashMap<String, i64>,
}

impl Game {
    pub fn new(clock: Clock, store: Store) -> Self {
        let current_day = clock.now().date_naive();
        Self {
            leases: Leases::new(clock.clone()),
            clock,
            store,
            turns: HashMap::new(),
            subscribers: BTreeMap::new(),
            seen_subjects: HashSet::new(),
            current_day,
            live: None,
            allowances: HashMap::new(),
        }
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    // ---- board access ------------------------------------------------------------

    /// Today's board, loading it from storage when the day changes or after an import.
    async fn live(&mut self) -> Result<Arc<LiveBoard>> {
        let day = self.clock.now().date_naive();
        if let Some(live) = &self.live
            && live.day == day
        {
            return Ok(live.clone());
        }
        let stored = self
            .store
            .board_for_day(day)
            .await?
            .ok_or(Failure::Unavailable)?;
        let definition: Definition = serde_json::from_value(stored.definition.clone())
            .map_err(|e| Failure::Internal(format!("invalid saved definition: {e}")))?;
        let snapshot: Snapshot = serde_json::from_value(stored.snapshot)
            .map_err(|e| Failure::Internal(format!("invalid saved snapshot: {e}")))?;
        let live = Arc::new(LiveBoard {
            puzzle_id: key(&stored.puzzle_id),
            day: stored.day,
            definition: stored.definition,
            board: Arc::new(Board::new(definition)),
            closes_at: stored.closes_at,
            snapshot: normalize(snapshot),
        });
        self.allowances.clear();
        self.live = Some(live.clone());
        Ok(live)
    }

    /// Forgets the cached board, e.g. after an administrative import.
    pub fn reload(&mut self) {
        self.live = None;
    }

    async fn used(&mut self, puzzle: &str, subject: &str) -> Result<i64> {
        if let Some(used) = self.allowances.get(subject) {
            return Ok(*used);
        }
        let used = self.store.allowance_used(puzzle, subject).await?;
        self.allowances.insert(subject.to_owned(), used);
        Ok(used)
    }

    async fn current_for(&mut self, subject: Option<&str>) -> Result<Current> {
        let live = self.live().await?;
        let used = match subject {
            Some(s) => Some(self.used(&live.puzzle_id.clone(), s).await?),
            None => None,
        };
        Ok(Current { live, used })
    }

    async fn current(&mut self, subject: &str, puzzle: &str) -> Result<Current> {
        let current = self.current_for(Some(subject)).await?;
        if current.live.puzzle_id != key(puzzle) {
            return Err(coded("PUZZLE_UNAVAILABLE", "Puzzle is unavailable"));
        }
        Ok(current)
    }

    fn current_json(&self, current: &Current, own_turn: Value) -> Value {
        let now = self.clock.now();
        json!({
            "schemaVersion": 1,
            "day": now.date_naive().to_string(),
            "serverTime": iso(&now),
            "endsAt": iso(&current.live.closes_at),
            "definition": current.live.definition,
            "snapshot": to_json(&current.live.snapshot),
            "allowance": current.used.map(allowance_json).unwrap_or(Value::Null),
            "ownTurn": own_turn,
        })
    }

    /// `GET /api/v1/game/current`, including the caller's own live turn.
    pub async fn current_game(&mut self, subject: Option<&str>) -> Result<Value> {
        self.drain_lease_clears();
        let current = self.current_for(subject).await?;
        let own = match subject {
            Some(s) => self.own_turn(s, &current.live.puzzle_id),
            None => Value::Null,
        };
        Ok(self.current_json(&current, own))
    }

    fn own_turn(&mut self, subject: &str, puzzle: &str) -> Value {
        let candidate = self
            .turns
            .values()
            .find(|t| t.subject == subject && t.puzzle == puzzle)
            .map(|t| t.id.clone());
        let Some(id) = candidate else {
            return Value::Null;
        };
        match self.leases.lookup_info(subject, &id) {
            Ok(info) => self.started_json(&id, &info),
            Err(_) => {
                self.drain_lease_clears();
                Value::Null
            }
        }
    }

    fn started_json(&self, turn_id: &str, info: &Info) -> Value {
        let turn = &self.turns[turn_id];
        json!({
            "schemaVersion": 1,
            "puzzleId": turn.puzzle,
            "turnId": turn.id,
            "turnRevision": turn.revision,
            "generation": turn.generation,
            "expiresAt": iso(&info.expires_at),
            "boardVersion": turn.board_version,
        })
    }

    // ---- turns ---------------------------------------------------------------------

    fn turn(&self, subject: &str, turn_id: &str, generation: i64) -> Result<&Turn> {
        match self.turns.get(turn_id) {
            Some(t) if t.subject == subject && t.generation == generation => Ok(t),
            _ => Err(turn_closed()),
        }
    }

    async fn open_turn(&mut self, subject: &str, puzzle: &str) -> Result<String> {
        self.drain_lease_clears();
        let current = self.current(subject, puzzle).await?;
        let store = self.store.clone();
        let (p, s) = (puzzle.to_owned(), subject.to_owned());
        let info = self
            .leases
            .open(puzzle, subject, current.live.closes_at, || async move {
                store.reserve_turn(&p, &s).await
            })
            .await?;
        if !self.turns.contains_key(&info.turn) {
            let draft = Draft::begin(
                current.live.board.clone(),
                &current.live.snapshot,
                current.remaining(),
            )?;
            self.turns.insert(
                info.turn.clone(),
                Turn {
                    subject: subject.into(),
                    puzzle: puzzle.into(),
                    id: info.turn.clone(),
                    board: current.live.board.clone(),
                    draft,
                    used_actions: HashSet::new(),
                    last_submission_id: None,
                    generation: 0,
                    revision: 0,
                    draft_revision: 0,
                    last_client_sequence: -1,
                    board_version: current.live.snapshot.board_version,
                },
            );
            self.invalidate_identity(subject, puzzle, None, false);
        }
        Ok(info.turn)
    }

    /// `POST /api/v1/game/turns`.
    pub async fn begin(&mut self, subject: &str, payload: &Value) -> Result<Value> {
        self.drain_lease_clears();
        let puzzle = field(payload, "puzzleId")?;
        let request = field(payload, "requestId")?;
        let canonical = canonical(payload);
        match self
            .store
            .request(subject, &request, "begin", &canonical)
            .await?
        {
            Some(Receipt::Conflict) => return Err(conflict()),
            Some(Receipt::Found(result)) => return Ok(result),
            None => {}
        }
        let turn_id = self.open_turn(subject, &puzzle).await?;
        let info = self.leases.lookup_info(subject, &turn_id)?;
        let result = self.started_json(&turn_id, &info);
        match self
            .store
            .record_request(subject, &puzzle, &request, "begin", &canonical, &result)
            .await?
        {
            Receipt::Conflict => Err(conflict()),
            Receipt::Found(saved) => Ok(saved),
        }
    }

    /// `GET /api/v1/game/turns/{id}/summary`.
    pub fn draft_summary(&mut self, subject: &str, turn_id: &str) -> Result<Value> {
        self.drain_lease_clears();
        let turn = match self.turns.get(turn_id) {
            Some(t) if t.subject == subject => t,
            _ => return Err(coded("TURN_CLOSED", "Turn is closed")),
        };
        let (id, generation) = (turn.id.clone(), turn.generation);
        self.leases.info(subject, &id, generation)?;
        let turn = &self.turns[turn_id];
        let mut charged = Vec::new();
        let mut costs = Vec::new();
        for action in turn.draft.actions()? {
            if action.charged {
                charged.push(Value::String(action.action_id.clone()));
            }
            costs.push(json!({
                "actionId": action.action_id,
                "additionalMoves": turn.draft.additional_moves(&action.action_id)?,
            }));
        }
        Ok(json!({
            "schemaVersion": 1,
            "puzzleId": turn.puzzle,
            "turnId": turn.id,
            "generation": turn.generation,
            "draftRevision": turn.draft_revision,
            "pendingMoves": turn.draft.pending_count()?,
            "chargedActionIds": charged,
            "movementCosts": costs,
        }))
    }

    /// A `preview.submit` from a stream.
    pub async fn preview(
        &mut self,
        subject: &str,
        payload: &Value,
        stream: &str,
    ) -> Result<Changed> {
        self.drain_lease_clears();
        let turn_id = field(payload, "turnId")?;
        let puzzle = field(payload, "puzzleId")?;
        let generation = long(payload, "generation");
        if self.turn(subject, &turn_id, generation)?.puzzle != puzzle {
            return Err(coded("TURN_CLOSED", "Puzzle does not match the turn"));
        }
        let submission = if payload.get("submissionId").is_some() {
            Some(field(payload, "submissionId")?)
        } else {
            None
        };
        let sequence = long(payload, "sequence");
        let changed = self
            .preview_inner(
                subject,
                &turn_id,
                generation,
                sequence,
                &read_action(&payload["action"])?,
                Some(stream),
            )
            .await?;
        let turn = self.turns.get_mut(&turn_id).expect("accepted");
        turn.last_submission_id = submission;
        self.publish_previews(&turn_id, Some(stream), &changed);
        let draft_revision = self.turns[&turn_id].draft_revision;
        if let Some(sender) = self.subscribers.get(stream)
            && sender.v2
            && sender.subject == subject
        {
            let receipt = json!({
                "schemaVersion": 1,
                "type": "preview.accepted",
                "puzzleId": puzzle,
                "turnId": turn_id,
                "generation": generation,
                "sequence": sequence,
                "actionId": payload["action"]["actionId"].as_str().unwrap_or_default(),
                "draftRevision": draft_revision,
                "actions": changed.previews.iter().map(|p| p.action.to_json()).collect::<Vec<_>>(),
            });
            if !offer(&sender.sink, &receipt) {
                sender.sink.slow();
                self.subscribers.remove(stream);
            }
        }
        Ok(changed)
    }

    async fn preview_inner(
        &mut self,
        subject: &str,
        turn_id: &str,
        generation: i64,
        client_sequence: i64,
        request: &ActionFrame,
        stream: Option<&str>,
    ) -> Result<Changed> {
        self.drain_lease_clears();
        let turn = self.turn(subject, turn_id, generation)?;
        if turn.draft_revision == MAX_SAFE {
            return Err(coded("INVALID_ACTION", "Draft revision exhausted"));
        }
        if !(0..=MAX_SAFE).contains(&client_sequence)
            || client_sequence <= turn.last_client_sequence
        {
            return Err(coded("INVALID_ACTION", "Stale preview sequence"));
        }
        let present: HashSet<String> = turn
            .draft
            .actions()?
            .into_iter()
            .map(|a: ActionView| a.action_id)
            .collect();
        if !present.contains(&request.action_id) && turn.used_actions.contains(&request.action_id) {
            return Err(coded("INVALID_ACTION", "Action ID was already used"));
        }
        let moving = turn.draft.resolve_group(&request.target_id)?;
        let requested: HashSet<String> = request.affected_piece_ids.iter().cloned().collect();
        if requested.len() != request.affected_piece_ids.len() || requested.is_empty() {
            return Err(coded("INVALID_ACTION", "Invalid membership"));
        }
        let mut selected = Vec::new();
        let mut actual = HashSet::new();
        for group in turn.draft.groups() {
            let m = members(&group);
            if m.iter().any(|p| requested.contains(p)) {
                if !m.is_subset(&requested) {
                    return Err(coded("INVALID_ACTION", "Partial group membership"));
                }
                actual.extend(m);
                selected.push(group);
            }
        }
        if actual != requested || !selected.iter().any(|g| key(&g.group.group_id) == moving) {
            return Err(coded("INVALID_ACTION", "Invalid membership"));
        }
        if !connected_selection(&selected, &turn.board.definition) {
            return Err(coded("INVALID_ACTION", "Cannot join disconnected groups"));
        }
        let mut expected: HashMap<String, i64> = HashMap::new();
        for group in &selected {
            for source in &group.sources {
                expected.insert(source.clone(), turn.draft.base_group(source)?.revision);
            }
        }
        let mut supplied: HashMap<String, i64> = HashMap::new();
        for base in &request.base_revisions {
            if supplied
                .insert(base.group_id.clone(), base.revision)
                .is_some()
            {
                return Err(coded("INVALID_ACTION", "Duplicate revision"));
            }
        }
        if expected != supplied {
            return Err(coded("STALE_REVISION", "Invalid source revisions"));
        }
        let before = self.leases.info(subject, turn_id, generation)?;
        let sources: HashSet<String> = expected.keys().cloned().collect();
        self.leases
            .acquire(subject, turn_id, generation, &sources)?;
        let added: HashSet<String> = sources.difference(&before.groups).cloned().collect();
        let attempt = self
            .apply_preview(
                subject,
                turn_id,
                generation,
                client_sequence,
                request,
                &moving,
                &selected,
                &actual,
                stream,
            )
            .await;
        if attempt.is_err() {
            if !added.is_empty() {
                let _ = self
                    .leases
                    .release_unused(subject, turn_id, generation, &added);
            }
            self.drain_lease_clears();
        }
        attempt
    }

    #[allow(clippy::too_many_arguments)]
    async fn apply_preview(
        &mut self,
        subject: &str,
        turn_id: &str,
        generation: i64,
        client_sequence: i64,
        request: &ActionFrame,
        moving: &str,
        selected: &[GroupView],
        actual: &HashSet<String>,
        stream: Option<&str>,
    ) -> Result<Changed> {
        let (puzzle, board) = {
            let t = &self.turns[turn_id];
            (t.puzzle.clone(), t.board.clone())
        };
        let mut candidate = self.turns[turn_id].draft.move_group(
            moving,
            &request.action_id,
            &request.intended_transform,
        )?;
        let current = self.current(subject, &puzzle).await?;
        validate_draft(&candidate, &current)?;
        let mut targets: Vec<String> = selected
            .iter()
            .map(|g| g.group.group_id.clone())
            .filter(|id| key(id) != moving)
            .collect();
        targets.sort_by(|a, b| case_insensitive_cmp(a, b));
        let order = if targets.is_empty() {
            Some(Vec::new())
        } else {
            let tolerance = board.snap_tolerance_upper_bound(actual.iter().map(String::as_str))?;
            attachment_order(
                &candidate,
                moving,
                &targets,
                &current,
                &mut HashSet::new(),
                tolerance,
            )?
        };
        let order = order.ok_or_else(|| coded("INVALID_ACTION", "Cannot join selected groups"))?;
        let mut current_group = moving.to_owned();
        for target in &order {
            let merged = uuid::Uuid::new_v4().to_string();
            candidate = candidate.attach(&current_group, target, &merged)?;
            current_group = merged;
        }
        if !order.is_empty() {
            validate_draft(&candidate, &current)?;
        }
        let frames = server_actions(&candidate)?;
        let published = self
            .leases
            .publish_batch(subject, turn_id, generation, &frames)?;
        let pending = candidate.pending_count()?;
        let turn = self.turns.get_mut(turn_id).expect("live");
        turn.draft = candidate;
        turn.used_actions.insert(request.action_id.clone());
        turn.last_client_sequence = client_sequence;
        turn.last_submission_id = None;
        turn.draft_revision += 1;
        self.invalidate_identity(subject, &puzzle, stream, true);
        Ok(Changed {
            previews: published,
            pending,
        })
    }

    /// A stream `heartbeat`.
    pub fn heartbeat_message(&mut self, subject: &str, payload: &Value) -> Result<Info> {
        self.drain_lease_clears();
        let turn_id = field(payload, "turnId")?;
        let puzzle = field(payload, "puzzleId")?;
        let generation = long(payload, "generation");
        if self.turn(subject, &turn_id, generation)?.puzzle != puzzle {
            return Err(coded("TURN_CLOSED", "Puzzle does not match the turn"));
        }
        self.heartbeat(subject, &turn_id, generation)
    }

    fn heartbeat(&mut self, subject: &str, turn_id: &str, generation: i64) -> Result<Info> {
        self.drain_lease_clears();
        self.turn(subject, turn_id, generation)?;
        let info = self.leases.heartbeat(subject, turn_id, generation)?;
        let draft = &self.turns[turn_id].draft;
        if !draft.actions()?.is_empty() {
            let frames = server_actions(draft)?;
            for p in self
                .leases
                .publish_batch(subject, turn_id, generation, &frames)?
            {
                self.emit(&p.to_json());
            }
        }
        Ok(info)
    }

    /// The last stream of a subject closed: extend its active draft's grace period.
    pub fn disconnected(&mut self, subject: &str) {
        self.drain_lease_clears();
        let turns: Vec<(String, i64)> = self
            .turns
            .values()
            .filter(|t| t.subject == subject)
            .map(|t| (t.id.clone(), t.generation))
            .collect();
        for (id, generation) in turns {
            if self.heartbeat(subject, &id, generation).is_err() {
                self.drain_lease_clears();
            }
        }
    }

    // ---- subscriptions -------------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    pub async fn subscribe(
        &mut self,
        stream: &str,
        subject: &str,
        puzzle: &str,
        cursor: Option<i64>,
        sink: SinkRef,
        v2: bool,
        include_turn_base: bool,
        include_draft_updates: bool,
    ) -> Result<()> {
        self.drain_lease_clears();
        let current = if v2 {
            self.current_for(Some(subject)).await?
        } else {
            self.current(subject, puzzle).await?
        };
        if current.live.puzzle_id != key(puzzle) {
            return Err(coded("PUZZLE_UNAVAILABLE", "Puzzle is unavailable"));
        }
        let snapshot = &current.live.snapshot;
        let reason = match cursor {
            Some(_) if !self.seen_subjects.contains(subject) => Some("restart"),
            Some(c) if c != snapshot.board_version => Some("history_expired"),
            _ => None,
        };
        if let Some(reason) = reason {
            let message = json!({"schemaVersion": 1, "type": "resyncRequired", "puzzleId": key(puzzle), "reason": reason});
            self.subscribers.remove(stream);
            if !offer(&sink, &message) {
                sink.slow();
            }
            self.remember(subject);
            return Ok(());
        }
        let previews: Vec<Value> = self
            .leases
            .previews(&current.live.puzzle_id)
            .iter()
            .map(Preview::to_json)
            .collect();
        let mut reply = json!({
            "schemaVersion": 1,
            "type": if v2 { "subscribed.v2" } else { "subscribed" },
            "snapshot": to_json(snapshot),
            "watermark": snapshot.board_version,
            "previews": previews,
        });
        if v2 {
            let own = self.own_turn(subject, &current.live.puzzle_id);
            let object = reply.as_object_mut().expect("object");
            object.insert(
                "allowance".into(),
                current.used.map(allowance_json).unwrap_or(Value::Null),
            );
            object.insert("ownTurn".into(), own.clone());
            let mut actions = Vec::new();
            let mut next_sequence = 0;
            object.insert("draftRevision".into(), Value::Null);
            if !own.is_null() {
                let turn_id = own["turnId"].as_str().unwrap_or_default().to_owned();
                let turn = self
                    .turns
                    .get(&turn_id)
                    .ok_or_else(|| coded("TURN_CLOSED", "Turn is closed"))?;
                if include_turn_base {
                    object.insert("turnBase".into(), to_json(turn.draft.base.as_ref()));
                }
                next_sequence = (turn.last_client_sequence + 1).min(MAX_SAFE);
                object.insert("draftRevision".into(), json!(turn.draft_revision));
                if let Some(s) = &turn.last_submission_id {
                    object.insert("lastSubmissionId".into(), json!(s));
                }
                let puzzle_id = current.live.puzzle_id.clone();
                for p in self.leases.previews(&puzzle_id) {
                    if p.turn_id == turn_id {
                        actions.push(p.action.to_json());
                    }
                }
            }
            let object = reply.as_object_mut().expect("object");
            object.insert("actions".into(), Value::Array(actions));
            object.insert("nextSequence".into(), json!(next_sequence));
        }
        if !offer(&sink, &reply) {
            self.subscribers.remove(stream);
            sink.slow();
            return Ok(());
        }
        self.subscribers.insert(
            stream.to_owned(),
            Subscriber {
                subject: subject.into(),
                puzzle: key(puzzle),
                sink,
                v2,
                draft_updates: v2 && include_draft_updates,
            },
        );
        self.remember(subject);
        Ok(())
    }

    fn remember(&mut self, subject: &str) {
        if self.seen_subjects.len() < 10_000 {
            self.seen_subjects.insert(subject.to_owned());
        }
    }

    pub fn unsubscribe(&mut self, stream: &str) {
        self.subscribers.remove(stream);
    }

    // ---- confirm, cancel, undo -------------------------------------------------------

    fn rejection(puzzle: &str, command: &str, code: &str, message: &str) -> Value {
        json!({
            "schemaVersion": 1,
            "puzzleId": puzzle,
            "commandId": command,
            "outcome": "rejected",
            "boardVersion": null,
            "allowance": null,
            "error": {
                "code": code,
                "message": message,
                "requestId": uuid::Uuid::new_v4().to_string(),
                "retryable": false,
            },
        })
    }

    async fn board_for(&mut self, puzzle: &str) -> Result<Arc<LiveBoard>> {
        if let Ok(live) = self.live().await
            && live.puzzle_id == puzzle
        {
            return Ok(live);
        }
        let stored = self
            .store
            .board(puzzle)
            .await?
            .ok_or_else(|| Failure::BadRequest("unknown puzzle".into()))?;
        let definition: Definition = serde_json::from_value(stored.definition.clone())
            .map_err(|e| Failure::Internal(e.to_string()))?;
        let snapshot: Snapshot = serde_json::from_value(stored.snapshot)
            .map_err(|e| Failure::Internal(e.to_string()))?;
        Ok(Arc::new(LiveBoard {
            puzzle_id: key(&stored.puzzle_id),
            day: stored.day,
            definition: stored.definition,
            board: Arc::new(Board::new(definition)),
            closes_at: stored.closes_at,
            snapshot: normalize(snapshot),
        }))
    }

    /// `POST /api/v1/game/turns/{id}/save`.
    pub async fn save(&mut self, subject: &str, payload: &Value) -> Result<Value> {
        self.drain_lease_clears();
        let puzzle = field(payload, "puzzleId")?;
        let turn_id = field(payload, "turnId")?;
        let command = field(payload, "commandId")?;
        let canonical = canonical(payload);
        match self.store.command(subject, &command, &canonical).await? {
            Some(Receipt::Conflict) => {
                return Ok(Self::rejection(
                    &puzzle,
                    &command,
                    "COMMAND_CONFLICT",
                    "Command ID was already used with different content",
                ));
            }
            Some(Receipt::Found(result)) => return Ok(result),
            None => {}
        }
        let generation = long(payload, "generation");
        if !self.turns.contains_key(&turn_id)
            && self.store.owns_turn(subject, &puzzle, &turn_id).await?
        {
            // An expired or restarted turn: record a durable rejection for this command.
            return self
                .journal(subject, &puzzle, &command, &turn_id, &canonical, None)
                .await
                .map(|(r, _)| r);
        }
        let turn = self.turn(subject, &turn_id, generation)?;
        if turn.puzzle != puzzle
            || long(payload, "turnRevision") != turn.revision
            || (payload.get("draftRevision").is_some()
                && long(payload, "draftRevision") != turn.draft_revision)
        {
            return Err(coded("TURN_CLOSED", "Turn revision changed"));
        }
        turn.draft.require_supported()?;
        let expected: HashMap<String, ActionFrame> = server_actions(&turn.draft)?
            .into_iter()
            .map(|a| (a.action_id.clone(), a))
            .collect();
        let submitted = payload["actions"].as_array().cloned().unwrap_or_default();
        if submitted.len() != expected.len() || expected.is_empty() {
            return Err(coded("INVALID_ACTION", "Confirm does not match the draft"));
        }
        let mut seen = HashSet::new();
        for item in &submitted {
            let action = read_action(item)?;
            if !seen.insert(action.action_id.clone())
                || !equivalent(expected.get(&action.action_id), &action)
            {
                return Err(coded("INVALID_ACTION", "Confirm does not match the draft"));
            }
        }
        if self
            .leases
            .confirming(subject, &turn_id, generation)?
            .is_some()
        {
            return Err(coded("TURN_CLOSED", "Confirm is processing"));
        }
        let (result, pinned) = match self
            .journal(
                subject,
                &puzzle,
                &command,
                &turn_id,
                &canonical,
                Some(generation),
            )
            .await
        {
            Ok(done) => done,
            Err(failure) => {
                if self
                    .leases
                    .confirming(subject, &turn_id, generation)
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some(command.as_str())
                {
                    self.unpin_confirm(subject, &turn_id, generation, &command);
                }
                return Err(failure);
            }
        };
        if pinned {
            let confirmed = result["outcome"] == "confirmed";
            let _ = self
                .leases
                .finish_confirm(subject, &turn_id, generation, &command, confirmed);
            self.drain_lease_clears();
        } else {
            let _ = self.leases.clear(subject, &turn_id, generation, "rejected");
            self.drain_lease_clears();
        }
        Ok(result)
    }

    /// The durable confirm transaction (`ConfirmationJournal.confirm`). With a generation,
    /// the turn's draft is planned onto the latest board; without one the turn is closed.
    /// Returns the result and whether the turn's previews were pinned at admission.
    async fn journal(
        &mut self,
        subject: &str,
        puzzle: &str,
        command: &str,
        turn_id: &str,
        canonical: &str,
        generation: Option<i64>,
    ) -> Result<(Value, bool)> {
        let board = self.board_for(puzzle).await?;
        fn save<'a>(
            subject: &'a str,
            puzzle: &'a str,
            command: &'a str,
            turn: &'a str,
            canonical: &'a str,
            result: &'a Value,
        ) -> CommandRecord<'a> {
            CommandRecord {
                subject,
                puzzle,
                command,
                turn: Some(turn),
                canonical,
                result,
            }
        }
        let admitted_at = self.clock.now();
        if admitted_at >= board.closes_at {
            let result = Self::rejection(puzzle, command, "PUZZLE_CLOSED", "Puzzle is closed");
            self.store
                .save_command(&save(subject, puzzle, command, turn_id, canonical, &result))
                .await?;
            return Ok((result, false));
        }
        let mut pinned = false;
        if let Some(generation) = generation {
            self.leases
                .pin_confirm(subject, turn_id, generation, command, admitted_at)?;
            pinned = true;
            for p in self.leases.previews(puzzle) {
                if p.turn_id == turn_id {
                    self.emit(&p.to_json());
                }
            }
        }
        if board
            .snapshot
            .groups
            .iter()
            .any(|g| g.transform.rotation % 90_000 != 0)
        {
            let result = Self::rejection(
                puzzle,
                command,
                "INVALID_ACTION",
                "UNSUPPORTED_LEGACY_ORIENTATION",
            );
            self.store
                .save_command(&save(subject, puzzle, command, turn_id, canonical, &result))
                .await?;
            return Ok((result, pinned));
        }
        let used = if board.puzzle_id
            == self
                .live
                .as_ref()
                .map(|l| l.puzzle_id.clone())
                .unwrap_or_default()
        {
            self.used(puzzle, subject).await?
        } else {
            self.store.allowance_used(puzzle, subject).await?
        };
        let plan = match generation {
            None => Err(wj_rules::Error::rule("TURN_CLOSED", "Turn is closed")),
            Some(_) => self.turns[turn_id].draft.confirm(&board.snapshot, 5 - used),
        };
        let plan = match plan {
            Ok(plan) => plan,
            Err(wj_rules::Error::Rule(rule)) => {
                let code = if rule.code == "UNSUPPORTED_LEGACY_ORIENTATION" {
                    "INVALID_ACTION"
                } else {
                    rule.code
                };
                let result = Self::rejection(puzzle, command, code, &rule.message);
                self.store
                    .save_command(&save(subject, puzzle, command, turn_id, canonical, &result))
                    .await?;
                return Ok((result, pinned));
            }
            Err(invalid) => return Err(invalid.into()),
        };
        if plan.charged < 0 || plan.charged > 5 - used {
            return Err(Failure::Internal("invalid trusted plan".into()));
        }
        board.board.validate(&plan.snapshot)?;
        board.board.validate_contours()?;
        let next = normalize(plan.snapshot.clone());
        let version = board.snapshot.board_version;
        let changed = next.groups != board.snapshot.groups;
        if (changed && (version == MAX_SAFE || next.board_version != version + 1))
            || (!changed && (next.board_version != version || plan.charged != 0))
        {
            return Err(Failure::Internal(
                "invalid board version or no-op charge".into(),
            ));
        }
        let new_used = used + plan.charged;
        let result = json!({
            "schemaVersion": 1,
            "puzzleId": puzzle,
            "commandId": command,
            "outcome": "confirmed",
            "boardVersion": next.board_version,
            "allowance": allowance_json(new_used),
            "error": null,
        });
        let event = changed.then(|| {
            json!({
                "schemaVersion": 1,
                "type": "boardChanged",
                "puzzleId": puzzle,
                "boardVersion": next.board_version,
                "eventId": uuid::Uuid::new_v4().to_string(),
                "commandId": command,
                "removedGroupIds": board.snapshot.groups.iter().map(|g| g.group_id.clone()).collect::<Vec<_>>(),
                "groups": to_json(&plan.snapshot.groups),
            })
        });
        let snapshot_json = to_json(&next);
        let change = event.as_ref().map(|event| BoardChange {
            board_version: next.board_version,
            snapshot: &snapshot_json,
            event,
        });
        // Undo restores the groups this move removed and removes the groups it added.
        let (removed, added) = group_diff(&board.snapshot.groups, &next.groups);
        let (before, after) = (to_json(&removed), to_json(&added));
        let entry = MoveUndo {
            subject,
            command,
            definition_version: board.snapshot.definition_version,
            board_version: next.board_version,
            before: &before,
            after: &after,
            charged: plan.charged,
        };
        let ledger = if changed {
            Ledger::Move(entry)
        } else {
            Ledger::None
        };
        self.store
            .commit_board(
                &save(subject, puzzle, command, turn_id, canonical, &result),
                change.as_ref(),
                new_used,
                ledger,
            )
            .await?;
        if self.live.as_ref().is_some_and(|l| l.puzzle_id == puzzle) {
            self.allowances.insert(subject.to_owned(), new_used);
            if changed {
                let live = self.live.as_ref().expect("live");
                self.live = Some(Arc::new(LiveBoard {
                    puzzle_id: live.puzzle_id.clone(),
                    day: live.day,
                    definition: live.definition.clone(),
                    board: live.board.clone(),
                    closes_at: live.closes_at,
                    snapshot: next,
                }));
            }
        }
        if let Some(event) = event {
            self.emit(&event);
        }
        Ok((result, pinned))
    }

    /// `GET /api/v1/game/moves/latest`: the subject's newest undoable move on today's puzzle.
    pub async fn latest_move(&mut self, subject: &str, puzzle: &str) -> Result<Value> {
        self.drain_lease_clears();
        let live = self.live().await?;
        if live.puzzle_id != puzzle {
            return Err(coded("PUZZLE_UNAVAILABLE", "Puzzle is unavailable"));
        }
        let latest = self.store.latest_undo(subject, puzzle).await?;
        let command = latest.filter(|row| !row.undone).map(|row| row.command);
        Ok(json!({"schemaVersion": 1, "puzzleId": puzzle, "commandId": command}))
    }

    /// `POST /api/v1/game/moves/undo`: reverts the subject's newest saved move when nothing it
    /// touched has changed since, and refunds its charge. Port of `ConfirmationJournal.undoMove`.
    pub async fn undo_move(&mut self, subject: &str, payload: &Value) -> Result<Value> {
        self.drain_lease_clears();
        let puzzle = field(payload, "puzzleId")?;
        let command = field(payload, "commandId")?;
        let target = field(payload, "targetCommandId")?;
        let canonical = canonical(payload);
        match self.store.command(subject, &command, &canonical).await? {
            Some(Receipt::Conflict) => {
                return Ok(Self::rejection(
                    &puzzle,
                    &command,
                    "COMMAND_CONFLICT",
                    "Command ID was already used with different content",
                ));
            }
            Some(Receipt::Found(result)) => return Ok(result),
            None => {}
        }
        let board = self.board_for(&puzzle).await?;
        if self.clock.now() >= board.closes_at {
            let result = Self::rejection(&puzzle, &command, "PUZZLE_CLOSED", "Puzzle is closed");
            self.store
                .save_command(&CommandRecord {
                    subject,
                    puzzle: &puzzle,
                    command: &command,
                    turn: None,
                    canonical: &canonical,
                    result: &result,
                })
                .await?;
            return Ok(result);
        }
        let stale = |message: &str| Self::rejection(&puzzle, &command, "STALE_REVISION", message);
        let Some(row) = self
            .store
            .latest_undo(subject, &puzzle)
            .await?
            .filter(|row| row.command == target && !row.undone)
        else {
            return Ok(stale("Only your latest saved move can be undone"));
        };
        if row.definition_version != board.snapshot.definition_version {
            return Ok(stale("Puzzle shape changed after this move"));
        }
        let current: HashMap<&str, &wj_rules::model::Group> = board
            .snapshot
            .groups
            .iter()
            .map(|g| (g.group_id.as_str(), g))
            .collect();
        let before: Vec<wj_rules::model::Group> = serde_json::from_value(row.before.clone())
            .map_err(|e| Failure::Internal(e.to_string()))?;
        let after: Vec<wj_rules::model::Group> = serde_json::from_value(row.after.clone())
            .map_err(|e| Failure::Internal(e.to_string()))?;
        // Undo is allowed while the moved pieces still sit where the move left them, or have
        // been returned to where they were before it. Any other change by another player
        // refuses it. Revisions are ignored: returning a piece bumps its revision.
        let origin: HashMap<&str, &wj_rules::model::Group> =
            before.iter().map(|g| (g.group_id.as_str(), g)).collect();
        let same_place = |a: &wj_rules::model::Group, b: &wj_rules::model::Group| {
            a.piece_ids == b.piece_ids
                && a.transform == b.transform
                && a.final_position == b.final_position
        };
        let mut touched: HashSet<String> = HashSet::new();
        for group in &after {
            touched.insert(group.group_id.clone());
            let Some(now) = current.get(group.group_id.as_str()) else {
                return Ok(stale("These pieces changed after your move"));
            };
            let at_move = same_place(now, group);
            let at_origin = origin
                .get(group.group_id.as_str())
                .is_some_and(|b| same_place(now, b));
            if !at_move && !at_origin {
                return Ok(stale("These pieces changed after your move"));
            }
        }
        self.leases.require_unreserved(&puzzle, &touched)?;
        let version = board.snapshot.board_version;
        if version == MAX_SAFE {
            return Err(coded("INVALID_ACTION", "Board revision exhausted"));
        }
        let mut groups: Vec<wj_rules::model::Group> = board
            .snapshot
            .groups
            .iter()
            .filter(|g| !touched.contains(&g.group_id))
            .cloned()
            .collect();
        for group in before {
            let mut restored = group.clone();
            if touched.contains(&group.group_id) {
                let revision = current
                    .get(group.group_id.as_str())
                    .map_or(0, |c| c.revision);
                if revision == MAX_SAFE {
                    return Err(coded("INVALID_ACTION", "Group revision exhausted"));
                }
                restored.revision = revision + 1;
            } else {
                restored.group_id = uuid::Uuid::new_v4().to_string();
                restored.revision = 0;
            }
            groups.push(restored);
        }
        let used = if self.live().await?.puzzle_id == puzzle {
            self.used(&puzzle, subject).await?
        } else {
            self.store.allowance_used(&puzzle, subject).await?
        };
        let new_used = used - row.charged;
        if new_used < 0 {
            return Err(Failure::Internal("undo refund exceeds allowance".into()));
        }
        let next = normalize(Snapshot {
            schema_version: board.snapshot.schema_version,
            puzzle_id: board.snapshot.puzzle_id.clone(),
            definition_version: board.snapshot.definition_version,
            board_version: version + 1,
            groups,
        });
        board.board.validate(&next)?;
        board.board.validate_contours()?;
        let result = json!({
            "schemaVersion": 1,
            "puzzleId": puzzle,
            "commandId": command,
            "outcome": "confirmed",
            "boardVersion": next.board_version,
            "allowance": allowance_json(new_used),
            "error": null,
        });
        let (removed, added) = group_diff(&board.snapshot.groups, &next.groups);
        let event = json!({
            "schemaVersion": 1,
            "type": "boardChanged",
            "puzzleId": puzzle,
            "boardVersion": next.board_version,
            "eventId": uuid::Uuid::new_v4().to_string(),
            "commandId": command,
            "removedGroupIds": removed.iter().map(|g| g.group_id.clone()).collect::<Vec<_>>(),
            "groups": to_json(&added),
        });
        let snapshot_json = to_json(&next);
        self.store
            .commit_board(
                &CommandRecord {
                    subject,
                    puzzle: &puzzle,
                    command: &command,
                    turn: None,
                    canonical: &canonical,
                    result: &result,
                },
                Some(&BoardChange {
                    board_version: next.board_version,
                    snapshot: &snapshot_json,
                    event: &event,
                }),
                new_used,
                Ledger::Undo(&target),
            )
            .await?;
        if self.live.as_ref().is_some_and(|l| l.puzzle_id == puzzle) {
            self.allowances.insert(subject.to_owned(), new_used);
            let live = self.live.as_ref().expect("live");
            self.live = Some(Arc::new(LiveBoard {
                puzzle_id: live.puzzle_id.clone(),
                day: live.day,
                definition: live.definition.clone(),
                board: live.board.clone(),
                closes_at: live.closes_at,
                snapshot: next,
            }));
        }
        self.emit(&event);
        Ok(result)
    }

    fn unpin_confirm(&mut self, subject: &str, turn: &str, generation: i64, command: &str) {
        if let Ok(previews) = self
            .leases
            .unpin_confirm(subject, turn, generation, command)
        {
            for p in previews {
                self.emit(&p.to_json());
            }
        }
        self.drain_lease_clears();
    }

    /// `GET /api/v1/game/commands/{id}`: a retained confirm result.
    pub async fn command_status(&mut self, subject: &str, command: &str) -> Result<Option<Value>> {
        self.drain_lease_clears();
        self.store.command_result(subject, command).await
    }

    /// `POST /api/v1/game/turns/{id}/cancel`.
    pub async fn cancel(&mut self, subject: &str, payload: &Value) -> Result<Value> {
        self.drain_lease_clears();
        let puzzle = field(payload, "puzzleId")?;
        let turn_id = field(payload, "turnId")?;
        let request = field(payload, "requestId")?;
        let canonical = canonical(payload);
        match self
            .store
            .request(subject, &request, "cancel", &canonical)
            .await?
        {
            Some(Receipt::Conflict) => return Err(conflict()),
            Some(Receipt::Found(result)) => return Ok(result),
            None => {}
        }
        if !self.store.owns_turn(subject, &puzzle, &turn_id).await? {
            return Err(coded("TURN_CLOSED", "Unknown turn"));
        }
        let confirmed = self.store.confirmed_for_turn(subject, &turn_id).await?;
        let live_turn = match self.turns.get(&turn_id) {
            Some(t) => {
                if t.subject != subject
                    || t.puzzle != puzzle
                    || t.generation != long(payload, "generation")
                    || t.revision != long(payload, "turnRevision")
                {
                    return Err(coded("TURN_CLOSED", "Turn revision changed"));
                }
                let generation = t.generation;
                self.leases.confirming(subject, &turn_id, generation)?;
                Some(generation)
            }
            None => None,
        };
        let outcome = if confirmed.is_some() {
            "confirmed"
        } else if live_turn.is_some() {
            "canceled"
        } else {
            "already_canceled"
        };
        let (board_version, allowance) = match &confirmed {
            Some(c) => (c["boardVersion"].clone(), c["allowance"].clone()),
            None => {
                let board = self
                    .board_for(&puzzle)
                    .await
                    .map_err(|_| coded("PUZZLE_UNAVAILABLE", "Puzzle is unavailable"))?;
                let used = self.store.allowance_used(&puzzle, subject).await?;
                (json!(board.snapshot.board_version), allowance_json(used))
            }
        };
        let result = json!({
            "schemaVersion": 1,
            "puzzleId": puzzle,
            "turnId": turn_id,
            "requestId": request,
            "outcome": outcome,
            "boardVersion": board_version,
            "allowance": allowance,
            "commandId": confirmed.as_ref().map(|c| c["commandId"].clone()).unwrap_or(Value::Null),
        });
        let accepted_at = self.clock.now();
        if let Some(generation) = live_turn {
            self.leases.info(subject, &turn_id, generation)?;
        }
        let saved = match self
            .store
            .record_request(subject, &puzzle, &request, "cancel", &canonical, &result)
            .await?
        {
            Receipt::Conflict => return Err(conflict()),
            Receipt::Found(saved) => saved,
        };
        if let Some(generation) = live_turn {
            if confirmed.is_none() {
                self.leases
                    .clear_at(subject, &turn_id, generation, "canceled", accepted_at)?;
            } else {
                self.force_resync_all("gap");
                self.leases
                    .clear_at(subject, &turn_id, generation, "confirmed", accepted_at)?;
            }
            self.drain_lease_clears();
        }
        Ok(saved)
    }

    /// `POST /api/v1/game/turns/{id}/undo`.
    pub async fn undo(&mut self, subject: &str, payload: &Value) -> Result<Value> {
        self.drain_lease_clears();
        let draft_revision = payload["draftRevision"]
            .as_i64()
            .filter(|r| (0..=MAX_SAFE).contains(r))
            .ok_or_else(|| Failure::BadRequest("Invalid draft revision".into()))?;
        let puzzle = field(payload, "puzzleId")?;
        let turn_id = field(payload, "turnId")?;
        let request = field(payload, "requestId")?;
        let action_id = field(payload, "actionId")?;
        let canonical = canonical(payload);
        match self
            .store
            .request(subject, &request, "undo", &canonical)
            .await?
        {
            Some(Receipt::Conflict) => return Err(conflict()),
            Some(Receipt::Found(result)) => return Ok(result),
            None => {}
        }
        let generation = long(payload, "generation");
        let turn = self.turn(subject, &turn_id, generation)?;
        if turn.puzzle != puzzle || turn.revision != long(payload, "turnRevision") {
            return Err(coded("TURN_CLOSED", "Turn revision changed"));
        }
        if turn.draft_revision != draft_revision {
            return Err(coded("STALE_REVISION", "Draft revision changed"));
        }
        let accepted_at = self.clock.now();
        self.leases.info(subject, &turn_id, generation)?;
        let turn = &self.turns[&turn_id];
        let updated = turn.draft.undo(&action_id)?;
        let survivors = server_actions(&updated)?;
        let revision = turn.revision;
        self.leases
            .validate_undo_at(subject, &turn_id, generation, &survivors, accepted_at)?;
        let current = self.current(subject, &puzzle).await?;
        validate_draft(&updated, &current)?;
        if revision == MAX_SAFE || draft_revision == MAX_SAFE || generation == MAX_SAFE {
            return Err(coded("INVALID_ACTION", "Turn revision exhausted"));
        }
        let result = json!({
            "schemaVersion": 1,
            "puzzleId": puzzle,
            "turnId": turn_id,
            "requestId": request,
            "turnRevision": revision + 1,
            "generation": generation + 1,
            "actionId": action_id,
            "actions": survivors.iter().map(ActionFrame::to_json).collect::<Vec<_>>(),
        });
        let saved = match self
            .store
            .record_request(subject, &puzzle, &request, "undo", &canonical, &result)
            .await?
        {
            Receipt::Conflict => return Err(conflict()),
            Receipt::Found(saved) => saved,
        };
        let info =
            self.leases
                .fence_undo_at(subject, &turn_id, generation, &survivors, accepted_at)?;
        let turn = self.turns.get_mut(&turn_id).expect("live");
        turn.draft = updated;
        turn.generation = info.generation;
        turn.revision += 1;
        turn.draft_revision += 1;
        turn.last_client_sequence = -1;
        turn.last_submission_id = None;
        self.invalidate_identity(subject, &puzzle, None, false);
        self.drain_lease_clears();
        for p in self.leases.previews(&puzzle) {
            if p.turn_id == turn_id {
                self.emit(&p.to_json());
            }
        }
        self.drain_lease_clears();
        Ok(saved)
    }

    // ---- maintenance -------------------------------------------------------------------

    /// Once per second: lease expiry and UTC-day rollover.
    pub async fn tick(&mut self) {
        self.drain_lease_clears();
        let day = self.clock.now().date_naive();
        if day == self.current_day {
            return;
        }
        let mut changed =
            json!({"schemaVersion": 1, "type": "puzzleChanged", "day": day.to_string()});
        match self.live().await {
            Ok(live) => {
                changed["puzzleId"] = json!(live.puzzle_id);
                changed["available"] = json!(true);
            }
            Err(_) => {
                changed["puzzleId"] = Value::Null;
                changed["available"] = json!(false);
            }
        }
        self.emit(&changed);
        self.subscribers.clear();
        self.current_day = day;
    }

    fn drain_lease_clears(&mut self) {
        let batch = self.leases.drain_clears();
        if batch.resync_required {
            self.force_resync_all("gap");
            let active = self.leases.active_turns();
            self.turns.retain(|id, _| active.contains(id));
        }
        for clear in batch.events {
            if let Some(t) = self.turns.get(&clear.turn) {
                let (subject, puzzle) = (t.subject.clone(), t.puzzle.clone());
                self.invalidate_identity(&subject, &puzzle, None, false);
            }
            if clear.reason != "undone" {
                self.turns.remove(&clear.turn);
            }
            self.emit(&json!({
                "schemaVersion": 1,
                "type": "previewCleared",
                "puzzleId": clear.puzzle,
                "turnId": clear.turn,
                "generation": clear.generation,
                "reason": clear.reason,
            }));
        }
    }

    /// Other streams of the same player lose their edit proof and must resubscribe.
    fn invalidate_identity(
        &mut self,
        subject: &str,
        puzzle: &str,
        except: Option<&str>,
        preserve_draft_updates: bool,
    ) {
        let doomed: Vec<String> = self
            .subscribers
            .iter()
            .filter(|(id, s)| {
                s.v2 && !(preserve_draft_updates && s.draft_updates)
                    && s.subject == subject
                    && s.puzzle == puzzle
                    && Some(id.as_str()) != except
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in doomed {
            let s = self.subscribers.remove(&id).expect("listed");
            let event = json!({"schemaVersion": 1, "type": "resyncRequired", "puzzleId": puzzle, "reason": "gap"});
            if !offer(&s.sink, &event) {
                s.sink.slow();
            }
        }
    }

    /// Sends `draft.updated` to the player's other streams, then the previews to everyone.
    fn publish_previews(&mut self, turn_id: &str, except: Option<&str>, changed: &Changed) {
        let turn = &self.turns[turn_id];
        let mut encoded: Option<(Value, String)> = None;
        let mut slow = Vec::new();
        for (id, s) in &self.subscribers {
            if !s.draft_updates
                || s.subject != turn.subject
                || s.puzzle != turn.puzzle
                || Some(id.as_str()) == except
            {
                continue;
            }
            let (event, text) = encoded.get_or_insert_with(|| {
                let mut event = json!({
                    "schemaVersion": 1,
                    "type": "draft.updated",
                    "puzzleId": turn.puzzle,
                    "turnId": turn.id,
                    "generation": turn.generation,
                    "turnRevision": turn.revision,
                    "draftRevision": turn.draft_revision,
                    "nextSequence": (turn.last_client_sequence + 1).min(MAX_SAFE),
                    "actions": changed.previews.iter().map(|p| p.action.to_json()).collect::<Vec<_>>(),
                });
                if let Some(submission) = &turn.last_submission_id {
                    event["lastSubmissionId"] = json!(submission);
                }
                let text = event.to_string();
                (event, text)
            });
            if !s.sink.offer(event, text) {
                s.sink.slow();
                slow.push(id.clone());
            }
        }
        for id in slow {
            self.subscribers.remove(&id);
        }
        for p in &changed.previews {
            self.emit(&p.to_json());
        }
    }

    fn force_resync_all(&mut self, reason: &str) {
        for s in self.subscribers.values() {
            let message = json!({"schemaVersion": 1, "type": "resyncRequired", "puzzleId": s.puzzle, "reason": reason});
            if !offer(&s.sink, &message) {
                s.sink.slow();
            }
        }
        self.subscribers.clear();
    }

    fn emit(&mut self, event: &Value) {
        let lifecycle = event["type"] == "puzzleChanged";
        let puzzle = event["puzzleId"].as_str().map(key);
        let mut encoded: Option<String> = None;
        let mut slow = Vec::new();
        for (id, s) in &self.subscribers {
            if lifecycle || Some(&s.puzzle) == puzzle.as_ref() {
                let text = encoded.get_or_insert_with(|| event.to_string());
                if !s.sink.offer(event, text) {
                    s.sink.slow();
                    slow.push(id.clone());
                }
            }
        }
        for id in slow {
            self.subscribers.remove(&id);
        }
    }

    /// Imports a board for `day` (administrative CLI and schedule directory).
    pub async fn import(
        &mut self,
        day: NaiveDate,
        definition: &Value,
        snapshot: &Value,
    ) -> Result<()> {
        let typed_definition: Definition = serde_json::from_value(definition.clone())
            .map_err(|e| Failure::BadRequest(format!("invalid definition shape: {e}")))?;
        let typed_snapshot: Snapshot = serde_json::from_value(snapshot.clone())
            .map_err(|e| Failure::BadRequest(format!("invalid snapshot shape: {e}")))?;
        Board::new(typed_definition).validate(&typed_snapshot)?;
        let closes_at = (day + Duration::days(1))
            .and_hms_opt(0, 0, 0)
            .expect("midnight")
            .and_utc();
        let normalized = to_json(&normalize(typed_snapshot));
        self.store
            .import_board(day, closes_at, definition, &normalized)
            .await?;
        self.reload();
        Ok(())
    }

    pub fn clock(&self) -> &Clock {
        &self.clock
    }
}
#[cfg(test)]
mod parity;
