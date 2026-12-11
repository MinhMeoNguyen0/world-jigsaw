//! Turn leases, group reservations and preview overlays (port of `TurnLeaseRegistry.java`
//! and `PreviewGeneration.java`). Process-local; the coordinator serializes access.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use serde_json::{Value, json};
use wj_rules::ids::java_cmp;
use wj_rules::model::Transform;

use crate::error::{Result, coded};
use crate::util::{Clock, Instant, iso};

const LEASE_SECONDS: i64 = 30;
const MAX_TURNS: usize = 100;
const MAX_GROUPS: usize = 80;
const MAX_ACTIONS: usize = 80;
const MAX_SAFE: i64 = wj_rules::model::MAX_SAFE;

fn pinned_expiry() -> Instant {
    DateTime::parse_from_rfc3339("9999-12-31T23:59:59Z")
        .expect("constant")
        .with_timezone(&Utc)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BaseRevision {
    pub group_id: String,
    pub revision: i64,
}

/// A server-authored preview action; identifiers are lower-case canonical UUIDs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionFrame {
    pub action_id: String,
    pub kind: String,
    pub target_id: String,
    pub affected_piece_ids: Vec<String>,
    pub base_revisions: Vec<BaseRevision>,
    pub intended_transform: Transform,
}

impl ActionFrame {
    pub fn to_json(&self) -> Value {
        json!({
            "actionId": self.action_id,
            "kind": self.kind,
            "targetId": self.target_id,
            "affectedPieceIds": self.affected_piece_ids,
            "baseRevisions": self.base_revisions.iter()
                .map(|r| json!({"groupId": r.group_id, "revision": r.revision}))
                .collect::<Vec<_>>(),
            "intendedTransform": {
                "translation": {"x": self.intended_transform.translation.x, "y": self.intended_transform.translation.y},
                "rotation": self.intended_transform.rotation,
            },
        })
    }
}

#[derive(Debug, Clone)]
pub struct Preview {
    pub puzzle_id: String,
    pub turn_id: String,
    pub generation: i64,
    pub sequence: i64,
    pub action: ActionFrame,
    pub expires_at: Instant,
}

impl Preview {
    /// The `Preview` stream message.
    pub fn to_json(&self) -> Value {
        json!({
            "schemaVersion": 1,
            "type": "preview",
            "puzzleId": self.puzzle_id,
            "turnId": self.turn_id,
            "generation": self.generation,
            "sequence": self.sequence,
            "action": self.action.to_json(),
            "expiresAt": iso(&self.expires_at),
        })
    }
}

/// Latest preview per action for one turn generation.
#[derive(Debug)]
struct PreviewGeneration {
    puzzle: String,
    turn: String,
    generation: i64,
    latest: HashMap<String, Preview>,
    last_sequence: i64,
    cleared: bool,
}

impl PreviewGeneration {
    fn new(puzzle: &str, turn: &str, generation: i64) -> Self {
        Self {
            puzzle: puzzle.into(),
            turn: turn.into(),
            generation,
            latest: HashMap::new(),
            last_sequence: -1,
            cleared: false,
        }
    }

    fn publish(&mut self, sequence: i64, action: &ActionFrame, expires_at: Instant) -> bool {
        if self.cleared || !(0..=MAX_SAFE).contains(&sequence) || sequence <= self.last_sequence {
            return false;
        }
        self.last_sequence = sequence;
        self.latest.insert(
            action.action_id.clone(),
            Preview {
                puzzle_id: self.puzzle.clone(),
                turn_id: self.turn.clone(),
                generation: self.generation,
                sequence,
                action: action.clone(),
                expires_at,
            },
        );
        true
    }

    fn snapshot(&self) -> Vec<Preview> {
        let mut result: Vec<Preview> = self.latest.values().cloned().collect();
        result.sort_by_key(|p| p.sequence);
        result
    }

    fn clear(&mut self) {
        self.cleared = true;
        self.latest.clear();
    }
}

#[derive(Debug, Clone)]
pub struct Info {
    pub puzzle: String,
    pub subject: String,
    pub turn: String,
    pub generation: i64,
    pub expires_at: Instant,
    pub groups: HashSet<String>,
}

#[derive(Debug, Clone)]
pub struct Cleared {
    pub puzzle: String,
    pub turn: String,
    pub generation: i64,
    pub reason: &'static str,
}

pub struct ClearBatch {
    pub events: Vec<Cleared>,
    pub resync_required: bool,
}

#[derive(Debug)]
struct Lease {
    puzzle: String,
    subject: String,
    id: String,
    closes_at: Instant,
    groups: HashSet<String>,
    generation: i64,
    last_sequence: i64,
    confirming: Option<String>,
    expires_at: Instant,
    previews: PreviewGeneration,
    actions: HashMap<String, ActionFrame>,
}

pub struct Leases {
    clock: Clock,
    turns: HashMap<String, Lease>,
    active_by_subject: HashMap<(String, String), String>,
    group_owners: HashMap<(String, String), String>,
    clears: Vec<Cleared>,
    clear_overflow: bool,
}

fn closed() -> crate::error::Failure {
    coded("TURN_CLOSED", "Turn is closed or fenced")
}

fn info(t: &Lease) -> Info {
    Info {
        puzzle: t.puzzle.clone(),
        subject: t.subject.clone(),
        turn: t.id.clone(),
        generation: t.generation,
        expires_at: t.expires_at,
        groups: t.groups.clone(),
    }
}

fn expiry(now: Instant, closes_at: Instant) -> Instant {
    let expiry = now + Duration::seconds(LEASE_SECONDS);
    if expiry < closes_at {
        expiry
    } else {
        closes_at
    }
}

impl Leases {
    pub fn new(clock: Clock) -> Self {
        Self {
            clock,
            turns: HashMap::new(),
            active_by_subject: HashMap::new(),
            group_owners: HashMap::new(),
            clears: Vec::new(),
            clear_overflow: false,
        }
    }

    /// Opens (or returns) the subject's lease. `reserve` supplies a durable new turn ID.
    pub async fn open<F, Fut>(
        &mut self,
        puzzle: &str,
        subject: &str,
        closes_at: Instant,
        reserve: F,
    ) -> Result<Info>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<String>>,
    {
        self.sweep();
        let now = self.clock.now();
        if now >= closes_at {
            return Err(coded("PUZZLE_CLOSED", "Puzzle is closed"));
        }
        if let Some(existing) = self.active_by_subject.get(&(puzzle.into(), subject.into())) {
            return Ok(info(&self.turns[existing]));
        }
        if self.turns.len() >= MAX_TURNS {
            return Err(coded("INVALID_ACTION", "Turn capacity reached"));
        }
        let id = reserve().await?;
        if self.turns.contains_key(&id) {
            return Err(coded("INVALID_ACTION", "Turn ID already used"));
        }
        let lease = Lease {
            puzzle: puzzle.into(),
            subject: subject.into(),
            id: id.clone(),
            closes_at,
            groups: HashSet::new(),
            generation: 0,
            last_sequence: -1,
            confirming: None,
            expires_at: expiry(now, closes_at),
            previews: PreviewGeneration::new(puzzle, &id, 0),
            actions: HashMap::new(),
        };
        let result = info(&lease);
        self.turns.insert(id.clone(), lease);
        self.active_by_subject
            .insert((puzzle.into(), subject.into()), id);
        Ok(result)
    }

    /// All group reservations are acquired together, or none are.
    pub fn acquire(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        groups: &HashSet<String>,
    ) -> Result<Info> {
        let lease = self.active(subject, turn, generation)?;
        if groups.is_empty() || groups.len() > MAX_GROUPS {
            return Err(coded("INVALID_ACTION", "Invalid group set"));
        }
        if lease.groups.union(groups).count() > MAX_GROUPS {
            return Err(coded("INVALID_ACTION", "Group capacity reached"));
        }
        let (puzzle, id) = (lease.puzzle.clone(), lease.id.clone());
        for g in groups {
            if self
                .group_owners
                .get(&(puzzle.clone(), g.clone()))
                .is_some_and(|owner| *owner != id)
            {
                return Err(coded("PIECE_BUSY", "Group is busy"));
            }
        }
        for g in groups {
            self.group_owners
                .insert((puzzle.clone(), g.clone()), id.clone());
        }
        let lease = self.turns.get_mut(&id).expect("active");
        lease.groups.extend(groups.iter().cloned());
        Ok(info(lease))
    }

    /// Releases newly acquired groups that no accepted action references.
    pub fn release_unused(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        groups: &HashSet<String>,
    ) -> Result<Info> {
        let lease = self.active(subject, turn, generation)?;
        if !groups.is_subset(&lease.groups) {
            return Err(coded("INVALID_ACTION", "Group is not reserved"));
        }
        for action in lease.actions.values() {
            if action
                .base_revisions
                .iter()
                .any(|r| groups.contains(&r.group_id))
            {
                return Err(coded("INVALID_ACTION", "Group is still in use"));
            }
        }
        let (puzzle, id) = (lease.puzzle.clone(), lease.id.clone());
        let lease = self.turns.get_mut(&id).expect("active");
        for g in groups {
            lease.groups.remove(g);
            self.group_owners.remove(&(puzzle.clone(), g.clone()));
        }
        Ok(info(lease))
    }

    /// Installs a complete server-authored preview update.
    pub fn publish_batch(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        actions: &[ActionFrame],
    ) -> Result<Vec<Preview>> {
        let lease = self.active(subject, turn, generation)?;
        if actions.is_empty()
            || actions.len() > MAX_ACTIONS
            || lease.last_sequence > MAX_SAFE - actions.len() as i64
        {
            return Err(coded("INVALID_ACTION", "Invalid preview batch"));
        }
        let mut all: HashSet<String> = lease.actions.keys().cloned().collect();
        let mut supplied = HashSet::new();
        for action in actions {
            if !supplied.insert(action.action_id.clone())
                || action.base_revisions.is_empty()
                || action
                    .base_revisions
                    .iter()
                    .any(|r| !lease.groups.contains(&r.group_id))
            {
                return Err(coded("INVALID_ACTION", "Invalid preview reservation"));
            }
            all.insert(action.action_id.clone());
        }
        if all.len() > MAX_ACTIONS {
            return Err(coded("INVALID_ACTION", "Action capacity reached"));
        }
        let id = lease.id.clone();
        let lease = self.turns.get_mut(&id).expect("active");
        for action in actions {
            lease.last_sequence += 1;
            let expires_at = lease.expires_at;
            if !lease
                .previews
                .publish(lease.last_sequence, action, expires_at)
            {
                return Err(crate::error::Failure::Internal(
                    "Preview sequence invariant".into(),
                ));
            }
            lease
                .actions
                .insert(action.action_id.clone(), action.clone());
        }
        Ok(lease
            .previews
            .snapshot()
            .into_iter()
            .filter(|p| supplied.contains(&p.action.action_id))
            .collect())
    }

    pub fn info(&mut self, subject: &str, turn: &str, generation: i64) -> Result<Info> {
        self.active(subject, turn, generation).map(info)
    }

    pub fn lookup_info(&mut self, subject: &str, turn: &str) -> Result<Info> {
        self.sweep();
        match self.turns.get(turn) {
            Some(t) if t.subject == subject => Ok(info(t)),
            _ => Err(coded("TURN_CLOSED", "Turn is closed")),
        }
    }

    pub fn heartbeat(&mut self, subject: &str, turn: &str, generation: i64) -> Result<Info> {
        let id = self.active(subject, turn, generation)?.id.clone();
        let now = self.clock.now();
        let lease = self.turns.get_mut(&id).expect("active");
        lease.expires_at = expiry(now, lease.closes_at);
        Ok(info(lease))
    }

    /// Fences the generation after an undo and republishes exactly the surviving actions.
    pub fn fence_undo_at(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        survivors: &[ActionFrame],
        accepted_at: Instant,
    ) -> Result<Info> {
        let lease = self.active_at(subject, turn, generation, accepted_at)?;
        let kept = validate_survivors(lease, generation, survivors)?;
        let (puzzle, id) = (lease.puzzle.clone(), lease.id.clone());
        let lease = self.turns.get_mut(&id).expect("active");
        lease.previews.clear();
        let clear = Cleared {
            puzzle: puzzle.clone(),
            turn: id.clone(),
            generation: lease.generation,
            reason: "undone",
        };
        let dropped: Vec<String> = lease
            .groups
            .iter()
            .filter(|g| !kept.contains(*g))
            .cloned()
            .collect();
        for g in &dropped {
            lease.groups.remove(g);
        }
        lease.generation += 1;
        lease.previews = PreviewGeneration::new(&puzzle, &id, lease.generation);
        lease.actions.clear();
        let mut sequence = 0;
        for action in survivors {
            let expires_at = lease.expires_at;
            lease.previews.publish(sequence, action, expires_at);
            sequence += 1;
            lease
                .actions
                .insert(action.action_id.clone(), action.clone());
        }
        lease.last_sequence = sequence - 1;
        let result = info(lease);
        for g in dropped {
            self.group_owners.remove(&(puzzle.clone(), g));
        }
        self.record_clear(clear);
        Ok(result)
    }

    pub fn validate_undo_at(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        survivors: &[ActionFrame],
        accepted_at: Instant,
    ) -> Result<()> {
        let lease = self.active_at(subject, turn, generation, accepted_at)?;
        validate_survivors(lease, generation, survivors).map(|_| ())
    }

    /// Pins previews while a confirmation is being admitted (after sampling the time).
    pub fn pin_confirm(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        command: &str,
        admitted_at: Instant,
    ) -> Result<Info> {
        let lease = match self.turns.get_mut(turn) {
            Some(t)
                if t.subject == subject
                    && t.generation == generation
                    && t.confirming.as_deref().is_none_or(|c| c == command) =>
            {
                t
            }
            _ => return Err(closed()),
        };
        if admitted_at >= lease.expires_at || admitted_at >= lease.closes_at {
            return Err(coded("TURN_CLOSED", "Turn was not live at admission"));
        }
        if lease.confirming.is_some() {
            return Ok(info(lease));
        }
        let active = lease.previews.snapshot();
        if lease.last_sequence > MAX_SAFE - 2 * active.len() as i64 {
            return Err(coded("INVALID_ACTION", "Preview sequence exhausted"));
        }
        for preview in active {
            lease.last_sequence += 1;
            if !lease
                .previews
                .publish(lease.last_sequence, &preview.action, pinned_expiry())
            {
                return Err(crate::error::Failure::Internal(
                    "Preview sequence invariant".into(),
                ));
            }
        }
        lease.confirming = Some(command.into());
        Ok(info(lease))
    }

    pub fn confirming(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
    ) -> Result<Option<String>> {
        self.sweep();
        match self.turns.get(turn) {
            Some(t) if t.subject == subject && t.generation == generation => {
                Ok(t.confirming.clone())
            }
            _ => Err(closed()),
        }
    }

    pub fn finish_confirm(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        command: &str,
        confirmed: bool,
    ) -> Result<()> {
        self.sweep();
        match self.turns.get(turn) {
            Some(t)
                if t.subject == subject
                    && t.generation == generation
                    && t.confirming.as_deref() == Some(command) => {}
            _ => return Err(coded("TURN_CLOSED", "Unknown confirmation")),
        }
        self.retire(turn, if confirmed { "confirmed" } else { "rejected" });
        Ok(())
    }

    /// Releases the pin after a failed admission and republishes the live previews.
    pub fn unpin_confirm(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        command: &str,
    ) -> Result<Vec<Preview>> {
        match self.turns.get_mut(turn) {
            Some(t)
                if t.subject == subject
                    && t.generation == generation
                    && t.confirming.as_deref() == Some(command) =>
            {
                t.confirming = None;
            }
            _ => return Err(coded("TURN_CLOSED", "Unknown confirmation")),
        }
        self.sweep();
        let Some(lease) = self.turns.get_mut(turn) else {
            return Ok(Vec::new());
        };
        for preview in lease.previews.snapshot() {
            lease.last_sequence += 1;
            let expires_at = lease.expires_at;
            if !lease
                .previews
                .publish(lease.last_sequence, &preview.action, expires_at)
            {
                return Err(crate::error::Failure::Internal(
                    "Preview sequence invariant".into(),
                ));
            }
        }
        Ok(lease.previews.snapshot())
    }

    pub fn clear_at(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        reason: &'static str,
        accepted_at: Instant,
    ) -> Result<()> {
        self.active_at(subject, turn, generation, accepted_at)?;
        if !matches!(reason, "canceled" | "confirmed" | "rejected") {
            return Err(coded("INVALID_ACTION", "Invalid clear reason"));
        }
        self.retire(turn, reason);
        Ok(())
    }

    pub fn clear(
        &mut self,
        subject: &str,
        turn: &str,
        generation: i64,
        reason: &'static str,
    ) -> Result<()> {
        let now = self.clock.now();
        self.clear_at(subject, turn, generation, reason, now)
    }

    /// Latest frames of every turn of a puzzle, by turn (Java UUID order) then sequence.
    pub fn previews(&mut self, puzzle: &str) -> Vec<Preview> {
        self.sweep();
        let mut result = Vec::new();
        for t in self.turns.values().filter(|t| t.puzzle == puzzle) {
            for mut p in t.previews.snapshot() {
                p.expires_at = if t.confirming.is_none() {
                    t.expires_at
                } else {
                    pinned_expiry()
                };
                result.push(p);
            }
        }
        result.sort_by(|a, b| match java_cmp(&a.turn_id, &b.turn_id) {
            Ordering::Equal => a.sequence.cmp(&b.sequence),
            other => other,
        });
        result
    }

    pub fn active_turns(&mut self) -> HashSet<String> {
        self.sweep();
        self.turns.keys().cloned().collect()
    }

    pub fn drain_clears(&mut self) -> ClearBatch {
        self.sweep();
        let batch = ClearBatch {
            events: std::mem::take(&mut self.clears),
            resync_required: self.clear_overflow,
        };
        self.clear_overflow = false;
        batch
    }

    fn record_clear(&mut self, clear: Cleared) {
        if self.clears.len() < 1024 {
            self.clears.push(clear);
        } else {
            self.clear_overflow = true;
        }
    }

    fn active_at(
        &self,
        subject: &str,
        id: &str,
        generation: i64,
        accepted_at: Instant,
    ) -> Result<&Lease> {
        match self.turns.get(id) {
            Some(t)
                if t.subject == subject
                    && t.generation == generation
                    && t.confirming.is_none()
                    && accepted_at < t.expires_at
                    && accepted_at < t.closes_at =>
            {
                Ok(t)
            }
            _ => Err(closed()),
        }
    }

    fn active(&mut self, subject: &str, id: &str, generation: i64) -> Result<&Lease> {
        self.sweep();
        let lease = match self.turns.get(id) {
            Some(t) if t.subject == subject && t.generation == generation => t,
            _ => return Err(closed()),
        };
        if lease.confirming.is_some() {
            return Err(coded("TURN_CLOSED", "Confirm is processing"));
        }
        Ok(lease)
    }

    /// Rejects a move undo while any live turn reserves one of these groups (`requireUnreserved`).
    pub fn require_unreserved(&mut self, puzzle: &str, groups: &HashSet<String>) -> Result<()> {
        self.sweep();
        if groups.iter().any(|g| {
            self.group_owners
                .contains_key(&(puzzle.to_owned(), g.clone()))
        }) {
            return Err(coded("PIECE_BUSY", "Someone is moving these pieces"));
        }
        Ok(())
    }

    fn sweep(&mut self) {
        let now = self.clock.now();
        let mut retired = Vec::new();
        for t in self.turns.values() {
            if t.confirming.is_some() {
                continue;
            }
            if now >= t.closes_at {
                retired.push((t.id.clone(), "rollover"));
            } else if now >= t.expires_at {
                retired.push((t.id.clone(), "expired"));
            }
        }
        for (id, reason) in retired {
            self.retire(&id, reason);
        }
    }

    fn retire(&mut self, id: &str, reason: &'static str) {
        let Some(mut lease) = self.turns.remove(id) else {
            return;
        };
        lease.previews.clear();
        self.active_by_subject
            .remove(&(lease.puzzle.clone(), lease.subject.clone()));
        for g in &lease.groups {
            self.group_owners.remove(&(lease.puzzle.clone(), g.clone()));
        }
        self.record_clear(Cleared {
            puzzle: lease.puzzle,
            turn: lease.id,
            generation: lease.generation,
            reason,
        });
    }
}

fn validate_survivors(
    lease: &Lease,
    generation: i64,
    survivors: &[ActionFrame],
) -> Result<HashSet<String>> {
    if generation == MAX_SAFE || survivors.len() > MAX_ACTIONS {
        return Err(coded("INVALID_ACTION", "Generation exhausted"));
    }
    let (mut ids, mut kept) = (HashSet::new(), HashSet::new());
    for action in survivors {
        let previous = lease.actions.get(&action.action_id);
        let invalid = !ids.insert(action.action_id.clone())
            || match previous {
                None => true,
                Some(prev) => {
                    action != prev
                        && (prev.base_revisions.len() < 2
                            || !action
                                .base_revisions
                                .iter()
                                .all(|r| prev.base_revisions.contains(r))
                            || !action
                                .affected_piece_ids
                                .iter()
                                .all(|p| prev.affected_piece_ids.contains(p)))
                }
            }
            || action.base_revisions.is_empty();
        if invalid {
            return Err(coded("INVALID_ACTION", "Invalid surviving actions"));
        }
        for r in &action.base_revisions {
            if !lease.groups.contains(&r.group_id) {
                return Err(coded("INVALID_ACTION", "Unreserved group"));
            }
            kept.insert(r.group_id.clone());
        }
    }
    Ok(kept)
}
