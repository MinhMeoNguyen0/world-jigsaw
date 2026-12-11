//! Port of `DraftRules.java`: a player's private, uncommitted moves and joins.
//!
//! Every operation returns a new draft and leaves the original untouched, so a caller can
//! try a candidate and discard it on rejection. Ordering, charging and error messages
//! deliberately follow the Java implementation line by line.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use crate::board::Board;
use crate::ids::{is_uuid, key};
use crate::model::{Group, MAX_SAFE, Point, Rect, Snapshot, Transform};
use crate::{Error, Result};

fn fail(code: &'static str, message: &str) -> Error {
    Error::rule(code, message)
}

fn uuid(text: &str) -> Result<String> {
    if !is_uuid(text) {
        return Err(fail("INVALID_ACTION", "Invalid UUID"));
    }
    Ok(key(text))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Action {
    id: String,
    source: String,
    entered: bool,
    joined_charge: Option<bool>,
}

#[derive(Debug, Clone)]
struct DraftGroup {
    group: Group,
    sources: Vec<String>,
    actions: Vec<String>,
    children: Option<Vec<DraftGroup>>,
    before_join: HashMap<String, Action>,
    /// Insertion-ordered; re-adjusting an action moves it to the end (Java `LinkedHashMap`).
    adjustments: Vec<(String, Transform)>,
}

impl DraftGroup {
    fn new(group: Group, sources: Vec<String>, actions: Vec<String>) -> Self {
        Self {
            group,
            sources,
            actions,
            children: None,
            before_join: HashMap::new(),
            adjustments: Vec::new(),
        }
    }
}

/// A player's draft against one board base.
#[derive(Debug, Clone)]
pub struct Draft {
    pub board: Arc<Board>,
    pub base: Arc<Snapshot>,
    remaining: i64,
    generation: i64,
    groups: Vec<DraftGroup>,
    actions: Vec<Action>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Confirmation {
    pub snapshot: Snapshot,
    pub charged: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupView {
    pub group: Group,
    pub sources: Vec<String>,
    pub actions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionView {
    pub action_id: String,
    pub source_id: String,
    pub charged: bool,
    pub kind: &'static str,
    pub component: GroupView,
}

/// Search key for the join planner (`DraftRules.JoinState`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct JoinState {
    pub sources: BTreeSet<String>,
    pub first_action: String,
    pub transform: Transform,
    pub charges: Vec<(String, Option<bool>)>,
}

fn inside(p: Point, rect: &Rect) -> bool {
    rect.contains(p)
}

fn validate_transform(t: &Transform) -> Result<()> {
    const LIMIT: i64 = 1_000_000_000;
    let p = t.translation;
    if t.rotation < 0
        || t.rotation >= 360_000
        || t.rotation % 90_000 != 0
        || !(-LIMIT..=LIMIT).contains(&p.x)
        || !(-LIMIT..=LIMIT).contains(&p.y)
    {
        return Err(fail("INVALID_ACTION", "Invalid transform"));
    }
    Ok(())
}

fn check_orientation(snapshot: &Snapshot) -> Result<()> {
    if snapshot
        .groups
        .iter()
        .any(|g| g.transform.rotation % 90_000 != 0)
    {
        return Err(fail(
            "UNSUPPORTED_LEGACY_ORIENTATION",
            "Legacy orientations cannot be mutated",
        ));
    }
    Ok(())
}

fn find_group<'a>(board: &'a Snapshot, id: &str) -> Option<&'a Group> {
    board.groups.iter().find(|g| key(&g.group_id) == id)
}

fn same_group(a: &Group, b: &Group) -> bool {
    let left: HashSet<String> = a.piece_ids.iter().map(|p| key(p)).collect();
    let right: HashSet<String> = b.piece_ids.iter().map(|p| key(p)).collect();
    key(&a.group_id) == key(&b.group_id)
        && a.revision == b.revision
        && a.final_position == b.final_position
        && a.transform == b.transform
        && left == right
}

/// `DraftRules.rotateAround`: quarter-turn control about a puzzle-space pivot.
pub fn rotate_around(transform: &Transform, pivot: Point, delta: i64) -> Result<Transform> {
    if (0..360_000).contains(&transform.rotation) && transform.rotation % 90_000 != 0 {
        return Err(fail(
            "UNSUPPORTED_LEGACY_ORIENTATION",
            "Legacy orientations cannot be mutated",
        ));
    }
    validate_transform(transform)?;
    const LIMIT: i64 = 1_000_000_000;
    if !(-LIMIT..=LIMIT).contains(&pivot.x)
        || !(-LIMIT..=LIMIT).contains(&pivot.y)
        || delta % 90_000 != 0
    {
        return Err(fail("INVALID_ACTION", "Invalid pivot or turn"));
    }
    let x = transform.translation.x - pivot.x;
    let y = transform.translation.y - pivot.y;
    let turn = delta.rem_euclid(360_000);
    let (rx, ry) = match turn {
        0 => (x, y),
        90_000 => (-y, x),
        180_000 => (-x, -y),
        270_000 => (y, -x),
        _ => return Err(fail("INVALID_ACTION", "Invalid turn")),
    };
    let result = Transform::new(
        pivot.x + rx,
        pivot.y + ry,
        (transform.rotation + turn).rem_euclid(360_000),
    );
    validate_transform(&result)?;
    Ok(result)
}

impl Draft {
    /// `DraftRules.begin`.
    pub fn begin(board: Arc<Board>, snapshot: &Snapshot, remaining: i64) -> Result<Self> {
        if !(0..=5).contains(&remaining) {
            return Err(fail("INVALID_ACTION", "Invalid allowance"));
        }
        board.validate(snapshot)?;
        board.check_connected(snapshot)?;
        board.validate_contours()?;
        let groups = snapshot
            .groups
            .iter()
            .map(|g| {
                Ok(DraftGroup::new(
                    g.clone(),
                    vec![uuid(&g.group_id)?],
                    Vec::new(),
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Self {
            board,
            base: Arc::new(snapshot.clone()),
            remaining,
            generation: 0,
            groups,
            actions: Vec::new(),
        })
    }

    pub fn generation(&self) -> i64 {
        self.generation
    }

    // ---- lookups -------------------------------------------------------------------

    fn piece(&self, id: &str) -> Result<usize> {
        let k = uuid(id)?;
        self.board
            .piece_index(&k)
            .ok_or_else(|| fail("INVALID_ACTION", "Unknown piece"))
    }

    fn group(&self, id: &str) -> Result<usize> {
        self.groups
            .iter()
            .position(|g| key(&g.group.group_id) == id)
            .ok_or_else(|| fail("INVALID_ACTION", "Unknown group"))
    }

    fn action(&self, id: &str) -> Option<usize> {
        self.actions.iter().position(|a| a.id == id)
    }

    fn component(&self, action_id: &str) -> Result<usize> {
        self.groups
            .iter()
            .position(|g| g.actions.iter().any(|a| a == action_id))
            .ok_or_else(|| Error::Invalid(crate::Invalid("action without component".into())))
    }

    fn find_source(&self, id: &str) -> Option<&Group> {
        find_group(&self.base, id)
    }

    fn source(&self, id: &str) -> Result<&Group> {
        self.find_source(id)
            .ok_or_else(|| fail("INVALID_ACTION", "Unknown source"))
    }

    fn reference(&self, piece_id: &str, transform: &Transform) -> Result<Point> {
        let piece = self.board.piece(self.piece(piece_id)?);
        let p = Point {
            x: piece.solved_position.x + piece.reference_point.x,
            y: piece.solved_position.y + piece.reference_point.y,
        };
        crate::geometry::apply(transform, p)
            .ok_or_else(|| fail("INVALID_ACTION", "Invalid rotation"))
    }

    fn play(&self) -> &Rect {
        &self.board.definition.play_surface
    }

    fn check_workspace(&self, pieces: &[String], transform: &Transform) -> Result<()> {
        for p in pieces {
            if !inside(
                self.reference(p, transform)?,
                &self.board.definition.workspace,
            ) {
                return Err(fail("INVALID_ACTION", "Group outside workspace"));
            }
        }
        Ok(())
    }

    fn check_quota(&self) -> Result<()> {
        let mut count = 0;
        for a in &self.actions {
            if self.counted(a)? {
                count += 1;
            }
        }
        if count > self.remaining {
            return Err(fail("QUOTA_EXCEEDED", "Daily allowance exceeded"));
        }
        Ok(())
    }

    fn counted(&self, action: &Action) -> Result<bool> {
        if let Some(charged) = action.joined_charge {
            return Ok(charged);
        }
        let g = &self.groups[self.component(&action.id)?];
        let source = self.source(&action.source)?;
        if source.transform == g.group.transform {
            return Ok(false);
        }
        Ok(source.piece_ids.len() > 1
            || inside(
                self.reference(&source.piece_ids[0], &source.transform)?,
                self.play(),
            )
            || action.entered)
    }

    // ---- mutation helpers ----------------------------------------------------------

    fn charge_joined_movement(&mut self, gi: usize, to: &Transform) -> Result<()> {
        let from = self.groups[gi].group.transform;
        if from == *to {
            return Ok(());
        }
        let members: Vec<usize> = (0..self.actions.len())
            .filter(|&i| self.groups[gi].actions.contains(&self.actions[i].id))
            .collect();
        for &ai in &members {
            if self.actions[ai].joined_charge == Some(true) {
                continue;
            }
            let src = self.source(&self.actions[ai].source)?.clone();
            let p = &src.piece_ids[0];
            if src.piece_ids.len() == 1
                && !inside(self.reference(p, &src.transform)?, self.play())
                && !inside(self.reference(p, &from)?, self.play())
                && inside(self.reference(p, to)?, self.play())
            {
                self.actions[ai].joined_charge = Some(true);
            }
        }
        if !members
            .iter()
            .any(|&ai| self.actions[ai].joined_charge == Some(true))
        {
            let mut needs_charge = false;
            for id in &self.groups[gi].sources {
                let src = self.source(id)?;
                if src.piece_ids.len() > 1 {
                    needs_charge = true;
                }
                for p in &src.piece_ids {
                    if inside(self.reference(p, &from)?, self.play())
                        || inside(self.reference(p, to)?, self.play())
                    {
                        needs_charge = true;
                    }
                }
            }
            if needs_charge {
                let first = self.groups[gi].actions.first().cloned().ok_or_else(|| {
                    Error::Invalid(crate::Invalid("group without actions".into()))
                })?;
                let ai = self
                    .action(&first)
                    .ok_or_else(|| Error::Invalid(crate::Invalid("unknown action".into())))?;
                self.actions[ai].joined_charge = Some(true);
            }
        }
        Ok(())
    }

    fn apply_move(
        &mut self,
        gi: usize,
        action_id: &str,
        transform: &Transform,
        replay: bool,
    ) -> Result<()> {
        let pieces = self.groups[gi].group.piece_ids.clone();
        self.check_workspace(&pieces, transform)?;
        if self.groups[gi].sources.len() > 1 {
            let changed = self.groups[gi].group.transform != *transform;
            if changed {
                self.charge_joined_movement(gi, transform)?;
            }
            if changed || replay {
                let adjustments = &mut self.groups[gi].adjustments;
                adjustments.retain(|(id, _)| id != action_id);
                adjustments.push((action_id.to_owned(), *transform));
            }
        }
        self.groups[gi].group.transform = *transform;
        let ai = self
            .action(action_id)
            .ok_or_else(|| Error::Invalid(crate::Invalid("unknown action".into())))?;
        let source = self.source(&self.actions[ai].source)?.clone();
        if self.groups[gi].sources.len() == 1
            && source.piece_ids.len() == 1
            && !inside(
                self.reference(&source.piece_ids[0], &source.transform)?,
                self.play(),
            )
        {
            self.actions[ai].entered = inside(
                self.reference(&source.piece_ids[0], transform)?,
                self.play(),
            );
        }
        Ok(())
    }

    // ---- operations ----------------------------------------------------------------

    /// `DraftRules.move`.
    pub fn move_group(
        &self,
        group_id: &str,
        action_id: &str,
        transform: &Transform,
    ) -> Result<Self> {
        check_orientation(&self.base)?;
        let mut d = self.clone();
        let gi = d.group(&uuid(group_id)?)?;
        let action_key = uuid(action_id)?;
        validate_transform(transform)?;
        let existing = d.action(&action_key);
        if existing.is_some() && !d.groups[gi].actions.contains(&action_key) {
            return Err(fail("INVALID_ACTION", "Action belongs to another group"));
        }
        if existing.is_none() {
            let g = &d.groups[gi];
            if !g.actions.is_empty() || g.sources.len() != 1 {
                return Err(fail("INVALID_ACTION", "Use an existing action"));
            }
            let source = g.sources[0].clone();
            d.actions.push(Action {
                id: action_key.clone(),
                source,
                entered: false,
                joined_charge: None,
            });
            d.groups[gi].actions.push(action_key.clone());
        }
        d.apply_move(gi, &action_key, transform, false)?;
        d.check_quota()?;
        Ok(d)
    }

    /// `DraftRules.attach`: joins `moving` onto `target` as a new group `merged_id`.
    pub fn attach(&self, moving_id: &str, target_id: &str, merged_id: &str) -> Result<Self> {
        check_orientation(&self.base)?;
        let mut d = self.clone();
        let mi = d.group(&uuid(moving_id)?)?;
        let ti = d.group(&uuid(target_id)?)?;
        let merged = uuid(merged_id)?;
        if mi == ti
            || d.groups[mi].actions.is_empty()
            || d.groups.iter().any(|g| key(&g.group.group_id) == merged)
            || d.find_source(&merged).is_some()
        {
            return Err(fail("INVALID_ACTION", "Invalid attachment"));
        }
        if !d.can_attach_at(mi, ti)? {
            return Err(fail(
                "INVALID_ACTION",
                "Not adjacent or outside snap tolerance",
            ));
        }
        let (moving, target) = (d.groups[mi].clone(), d.groups[ti].clone());
        let mut members = moving.group.piece_ids.clone();
        members.extend(target.group.piece_ids.iter().cloned());
        let merged_group = Group {
            group_id: merged.clone(),
            revision: 0,
            piece_ids: members,
            transform: target.group.transform,
            final_position: false,
        };
        d.check_workspace(&merged_group.piece_ids, &merged_group.transform)?;
        let involved =
            |a: &Action| moving.actions.contains(&a.id) || target.actions.contains(&a.id);
        let before_join: HashMap<String, Action> = d
            .actions
            .iter()
            .filter(|a| involved(a))
            .map(|a| (a.id.clone(), a.clone()))
            .collect();
        let mut charges = Vec::new();
        for (i, a) in d.actions.iter().enumerate() {
            if involved(a) {
                charges.push((i, d.counted(a)?));
            }
        }
        for (i, charged) in charges {
            d.actions[i].joined_charge = Some(charged);
        }
        d.charge_joined_movement(mi, &target.group.transform)?;
        let mut sources = moving.sources.clone();
        sources.extend(target.sources.iter().cloned());
        let mut actions = moving.actions.clone();
        actions.extend(target.actions.iter().cloned());
        let children = vec![d.groups[mi].clone(), d.groups[ti].clone()];
        let (high, low) = if mi > ti { (mi, ti) } else { (ti, mi) };
        d.groups.remove(high);
        d.groups.remove(low);
        let mut joined = DraftGroup::new(merged_group, sources, actions);
        joined.children = Some(children);
        joined.before_join = before_join;
        d.groups.push(joined);
        d.check_quota()?;
        Ok(d)
    }

    fn can_attach_at(&self, mi: usize, ti: usize) -> Result<bool> {
        let (moving, target) = (&self.groups[mi].group, &self.groups[ti].group);
        for m in &moving.piece_ids {
            for t in &target.piece_ids {
                let (p, q) = (self.piece(m)?, self.piece(t)?);
                if self
                    .board
                    .can_snap(p, &moving.transform, q, &target.transform)?
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// `DraftRules.canAttach`.
    pub fn can_attach(&self, moving_id: &str, target_id: &str) -> Result<bool> {
        let mi = self.group(&uuid(moving_id)?)?;
        let ti = self.group(&uuid(target_id)?)?;
        self.can_attach_at(mi, ti)
    }

    /// `DraftRules.groupTransform`.
    pub fn group_transform(&self, group_id: &str) -> Result<Transform> {
        Ok(self.groups[self.group(&uuid(group_id)?)?].group.transform)
    }

    /// `DraftRules.joinState`.
    pub fn join_state(&self, moving_id: &str) -> Result<JoinState> {
        let g = &self.groups[self.group(&uuid(moving_id)?)?];
        Ok(JoinState {
            sources: g.sources.iter().cloned().collect(),
            first_action: g.actions.first().cloned().unwrap_or_default(),
            transform: g.group.transform,
            charges: self
                .actions
                .iter()
                .map(|a| (a.id.clone(), a.joined_charge))
                .collect(),
        })
    }

    /// `DraftRules.undo`: removes one action, splitting any joins that depended on it.
    pub fn undo(&self, action_id: &str) -> Result<Self> {
        check_orientation(&self.base)?;
        let mut d = self.clone();
        let ai = d
            .action(&uuid(action_id)?)
            .ok_or_else(|| fail("INVALID_ACTION", "Unknown action"))?;
        let a = d.actions[ai].clone();
        let mut gi = d.component(&a.id)?;
        while let Some(children) = d.groups[gi].children.clone() {
            let g = d.groups.remove(gi);
            let start = d.groups.len();
            d.groups.extend(children);
            for action in &mut d.actions {
                if let Some(previous) = g.before_join.get(&action.id) {
                    *action = previous.clone();
                }
            }
            for (id, transform) in &g.adjustments {
                if *id == a.id {
                    continue;
                }
                let child = (start..d.groups.len())
                    .find(|&i| d.groups[i].actions.contains(id))
                    .ok_or_else(|| {
                        Error::Invalid(crate::Invalid("adjustment without child".into()))
                    })?;
                d.apply_move(child, id, transform, true)?;
            }
            gi = d.component(&a.id)?;
        }
        d.groups[gi].group = d.source(&a.source)?.clone();
        d.groups[gi].actions.clear();
        d.actions.retain(|item| item.id != a.id);
        d.check_quota()?;
        d.generation += 1;
        Ok(d)
    }

    /// `DraftRules.requireSupported`.
    pub fn require_supported(&self) -> Result<()> {
        check_orientation(&self.base)
    }

    /// `DraftRules.pendingCount`: moves this draft would charge.
    pub fn pending_count(&self) -> Result<i64> {
        let mut count = 0;
        for a in &self.actions {
            if self.counted(a)? {
                count += 1;
            }
        }
        Ok(count)
    }

    /// `DraftRules.additionalMoves`.
    pub fn additional_moves(&self, action_id: &str) -> Result<i64> {
        let id = uuid(action_id)?;
        let selected = self
            .action(&id)
            .ok_or_else(|| Error::Invalid(crate::Invalid("unknown action".into())))?;
        let component = &self.groups[self.component(&self.actions[selected].id)?];
        if component.sources.len() == 1 {
            return Ok(if self.counted(&self.actions[selected])? {
                0
            } else {
                1
            });
        }
        let (mut eligible, mut charged, mut first_eligible) = (0, false, false);
        for id in &component.actions {
            let item = &self.actions[self
                .action(id)
                .ok_or_else(|| Error::Invalid(crate::Invalid("unknown action".into())))?];
            if self.counted(item)? {
                charged = true;
                continue;
            }
            let original = self.source(&item.source)?;
            let can_enter = original.piece_ids.len() == 1
                && !inside(
                    self.reference(&original.piece_ids[0], &original.transform)?,
                    self.play(),
                );
            if can_enter {
                eligible += 1;
                if Some(id) == component.actions.first() {
                    first_eligible = true;
                }
            }
        }
        Ok(eligible + i64::from(!charged && !first_eligible))
    }

    /// `DraftRules.preview`: groups this draft has moved.
    pub fn preview(&self) -> Vec<Group> {
        self.groups
            .iter()
            .filter(|g| !g.actions.is_empty())
            .map(|g| g.group.clone())
            .collect()
    }

    /// `DraftRules.groups`.
    pub fn groups(&self) -> Vec<GroupView> {
        self.groups
            .iter()
            .map(|g| GroupView {
                group: g.group.clone(),
                sources: g.sources.clone(),
                actions: g.actions.clone(),
            })
            .collect()
    }

    /// `DraftRules.actions`.
    pub fn actions(&self) -> Result<Vec<ActionView>> {
        let mut result = Vec::with_capacity(self.actions.len());
        for a in &self.actions {
            let g = &self.groups[self.component(&a.id)?];
            result.push(ActionView {
                action_id: a.id.clone(),
                source_id: a.source.clone(),
                charged: self.counted(a)?,
                kind: self.kind(a, g)?,
                component: GroupView {
                    group: g.group.clone(),
                    sources: g.sources.clone(),
                    actions: g.actions.clone(),
                },
            });
        }
        Ok(result)
    }

    fn kind(&self, action: &Action, component: &DraftGroup) -> Result<&'static str> {
        let original = self.source(&action.source)?;
        if original.piece_ids.len() > 1 {
            return Ok("group");
        }
        let piece = &original.piece_ids[0];
        let surface = self.play();
        Ok(
            if self.counted(action)?
                || inside(self.reference(piece, &original.transform)?, surface)
                || inside(self.reference(piece, &component.group.transform)?, surface)
            {
                "piece"
            } else {
                "sort"
            },
        )
    }

    /// `DraftRules.baseGroup`.
    pub fn base_group(&self, group_id: &str) -> Result<Group> {
        Ok(self.source(&uuid(group_id)?)?.clone())
    }

    /// `DraftRules.resolveGroup`: a group id, or the group that holds a piece id.
    pub fn resolve_group(&self, target_id: &str) -> Result<String> {
        let target = uuid(target_id)?;
        if self.groups.iter().any(|g| key(&g.group.group_id) == target) {
            return Ok(target);
        }
        for g in &self.groups {
            for piece in &g.group.piece_ids {
                if uuid(piece)? == target {
                    return Ok(key(&g.group.group_id));
                }
            }
        }
        Err(fail("INVALID_ACTION", "Unknown target"))
    }

    /// `DraftRules.confirm`: the snapshot that committing this draft onto `latest` yields.
    pub fn confirm(&self, latest: &Snapshot, remaining: i64) -> Result<Confirmation> {
        if !(0..=5).contains(&remaining) {
            return Err(fail("INVALID_ACTION", "Invalid allowance"));
        }
        self.board.validate(latest)?;
        self.board.check_connected(latest)?;
        check_orientation(&self.base)?;
        check_orientation(latest)?;
        if latest.board_version < self.base.board_version {
            return Err(fail("STALE_REVISION", "Older board"));
        }
        let mut changed = Vec::new();
        let mut removed = HashSet::new();
        for g in self.groups.iter().filter(|g| !g.actions.is_empty()) {
            for source in &g.sources {
                let old = self.source(source)?;
                match find_group(latest, source) {
                    Some(now) if same_group(old, now) => {}
                    _ => return Err(fail("STALE_REVISION", "Touched group changed")),
                }
            }
            if g.sources.len() > 1 || g.group.transform != self.source(&g.sources[0])?.transform {
                changed.push(g);
                removed.extend(g.sources.iter().cloned());
            }
        }
        let charged = self.pending_count()?;
        if charged > remaining {
            return Err(fail("QUOTA_EXCEEDED", "Allowance changed"));
        }
        let mut snapshot = latest.clone();
        let mut groups: Vec<Group> = latest
            .groups
            .iter()
            .filter(|g| !removed.contains(&key(&g.group_id)))
            .cloned()
            .collect();
        for g in &changed {
            let mut result = g.group.clone();
            if g.sources.len() == 1 {
                let revision = self.source(&g.sources[0])?.revision;
                if revision == MAX_SAFE {
                    return Err(fail("INVALID_ACTION", "Revision exhausted"));
                }
                result.revision = revision + 1;
            }
            let t = result.transform;
            result.final_position = t.rotation == 0 && t.translation.x == 0 && t.translation.y == 0;
            groups.push(result);
        }
        snapshot.groups = groups;
        if !changed.is_empty() {
            if latest.board_version == MAX_SAFE {
                return Err(fail("INVALID_ACTION", "Board version exhausted"));
            }
            snapshot.board_version = latest.board_version + 1;
        }
        self.board.validate(&snapshot)?;
        self.board.check_connected(&snapshot)?;
        Ok(Confirmation { snapshot, charged })
    }
}
