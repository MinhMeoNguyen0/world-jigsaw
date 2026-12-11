//! A validated puzzle definition with precomputed lookups (port of `BoardValidator.java`
//! plus the per-piece parts of `LocalGeometry.java`).

use std::collections::{HashMap, HashSet};

use sha2::{Digest, Sha256};

use crate::geometry;
use crate::ids::key;
use crate::model::{Definition, Piece, Point, Snapshot, Transform};

/// Invalid board data (`IllegalArgumentException` in the Java service).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct Invalid(pub String);

fn require(valid: bool, message: &str) -> Result<(), Invalid> {
    if valid {
        Ok(())
    } else {
        Err(Invalid(message.into()))
    }
}

/// Immutable per-definition data shared by every draft of a puzzle.
#[derive(Debug)]
pub struct Board {
    pub definition: Definition,
    index: HashMap<String, usize>,
    /// `min(width, height)` of each piece contour, or the contour error.
    scales: Vec<Result<i64, String>>,
    /// Reciprocal adjacency, by (moving piece index, target piece index).
    adjacent: HashSet<(usize, usize)>,
}

impl Board {
    pub fn new(definition: Definition) -> Self {
        let index: HashMap<String, usize> = definition
            .pieces
            .iter()
            .enumerate()
            .map(|(i, p)| (key(&p.piece_id), i))
            .collect();
        let scales = definition
            .pieces
            .iter()
            .map(|p| geometry::contour(p).map(|points| geometry::scale(&points)))
            .collect();
        let mut adjacent = HashSet::new();
        for (mi, moving) in definition.pieces.iter().enumerate() {
            for edge in &moving.edges {
                let Some(neighbor) = edge.neighbor_piece_id.as_deref() else {
                    continue;
                };
                let Some(&ti) = index.get(&key(neighbor)) else {
                    continue;
                };
                let target = &definition.pieces[ti];
                let reciprocal = target.edges.iter().any(|back| {
                    back.neighbor_piece_id
                        .as_deref()
                        .is_some_and(|id| key(id) == key(&moving.piece_id))
                        && edge.neighbor_edge_id.as_deref() == Some(back.edge_id.as_str())
                        && back.neighbor_edge_id.as_deref() == Some(edge.edge_id.as_str())
                });
                if reciprocal {
                    adjacent.insert((mi, ti));
                }
            }
        }
        Self {
            definition,
            index,
            scales,
            adjacent,
        }
    }

    pub fn piece_index(&self, id: &str) -> Option<usize> {
        self.index.get(&key(id)).copied()
    }

    pub fn piece(&self, index: usize) -> &Piece {
        &self.definition.pieces[index]
    }

    /// `LocalGeometry.validateContours`.
    pub fn validate_contours(&self) -> Result<(), Invalid> {
        for scale in &self.scales {
            match scale {
                Err(message) => return Err(Invalid(message.clone())),
                Ok(s) if *s < 1000 => return Err(Invalid("unsupported piece size".into())),
                Ok(_) => {}
            }
        }
        Ok(())
    }

    fn scale(&self, piece: usize) -> Result<i64, Invalid> {
        self.scales[piece].clone().map_err(Invalid)
    }

    /// `LocalGeometry.snapToleranceUpperBound` over the selected pieces.
    pub fn snap_tolerance_upper_bound<'a>(
        &self,
        selected: impl IntoIterator<Item = &'a str>,
    ) -> Result<f64, Invalid> {
        let wanted: HashSet<String> = selected.into_iter().map(key).collect();
        let mut max_scale = 0f64;
        for (i, piece) in self.definition.pieces.iter().enumerate() {
            if !wanted.contains(&key(&piece.piece_id)) {
                continue;
            }
            max_scale = max_scale.max(self.scale(i)? as f64);
        }
        Ok((max_scale / 20.0).floor())
    }

    /// `LocalGeometry.canSnap`: matching reciprocal neighbours with equal quarter-turn
    /// orientation whose reference points lie within 5% of the smaller piece scale.
    pub fn can_snap(
        &self,
        moving: usize,
        moving_transform: &Transform,
        target: usize,
        target_transform: &Transform,
    ) -> Result<bool, Invalid> {
        check_transform(moving_transform)?;
        check_transform(target_transform)?;
        if !self.adjacent.contains(&(moving, target))
            || moving_transform.rotation != target_transform.rotation
        {
            return Ok(false);
        }
        let scale = self.scale(moving)?.min(self.scale(target)?);
        if scale < 1000 {
            return Err(Invalid("unsupported piece size".into()));
        }
        let piece = self.piece(moving);
        let reference = Point {
            x: piece.solved_position.x + piece.reference_point.x,
            y: piece.solved_position.y + piece.reference_point.y,
        };
        let from = geometry::apply(moving_transform, reference).expect("checked rotation");
        let to = geometry::apply(target_transform, reference).expect("checked rotation");
        let distance = ((from.x - to.x) as f64).hypot((from.y - to.y) as f64);
        Ok(distance <= (scale as f64 / 20.0).floor())
    }

    /// `BoardValidator.validate` minus the JSON-schema shape check, which the wire layer
    /// performs before deserializing.
    pub fn validate(&self, snapshot: &Snapshot) -> Result<(), Invalid> {
        let d = &self.definition;
        require(
            key(&d.puzzle_id) == key(&snapshot.puzzle_id),
            "puzzle mismatch",
        )?;
        require(
            d.definition_version == snapshot.definition_version,
            "version mismatch",
        )?;
        verify_checksum(d)?;
        let workspace = d.workspace;
        for r in [d.image_bounds, d.play_surface, d.workspace] {
            for (min, max, wmin, wmax) in [
                (r.min.x, r.max.x, workspace.min.x, workspace.max.x),
                (r.min.y, r.max.y, workspace.min.y, workspace.max.y),
            ] {
                require(min < max, "invalid bounds")?;
                require(min >= wmin && max <= wmax, "bounds outside workspace")?;
            }
        }
        let mut seen_pieces = HashSet::new();
        for piece in &d.pieces {
            require(seen_pieces.insert(key(&piece.piece_id)), "duplicate piece")?;
            let count = piece.edges.len();
            for (i, edge) in piece.edges.iter().enumerate() {
                let next = &piece.edges[(i + 1) % count];
                let last = edge.segments.last().map(|s| s.to());
                require(last == Some(next.start), "piece contour is not closed")?;
            }
            let mut edges = HashSet::new();
            for edge in &piece.edges {
                require(edges.insert(edge.edge_id.as_str()), "duplicate edge")?;
                require(
                    edge.neighbor_piece_id.is_none() == edge.neighbor_edge_id.is_none(),
                    "incomplete adjacency",
                )?;
            }
        }
        for piece in &d.pieces {
            for edge in &piece.edges {
                let Some(neighbor) = edge.neighbor_piece_id.as_deref() else {
                    continue;
                };
                let other = self.piece_index(neighbor).map(|i| &d.pieces[i]);
                require(
                    other.is_some_and(|o| !std::ptr::eq(o, piece)),
                    "unknown adjacent piece",
                )?;
                let other = other.expect("checked");
                let back = other
                    .edges
                    .iter()
                    .rfind(|c| edge.neighbor_edge_id.as_deref() == Some(c.edge_id.as_str()));
                require(
                    back.is_some_and(|b| {
                        b.neighbor_piece_id
                            .as_deref()
                            .is_some_and(|id| key(id) == key(&piece.piece_id))
                            && b.neighbor_edge_id.as_deref() == Some(edge.edge_id.as_str())
                    }),
                    "non-reciprocal adjacency",
                )?;
                require(
                    reversed_geometry(piece, edge, other, back.expect("checked")),
                    "adjacent geometry mismatch",
                )?;
            }
        }
        let mut groups = HashSet::new();
        let mut seen = HashSet::new();
        for group in &snapshot.groups {
            require(groups.insert(key(&group.group_id)), "duplicate group")?;
            for piece in &group.piece_ids {
                let id = key(piece);
                require(
                    self.index.contains_key(&id) && seen.insert(id),
                    "invalid piece membership",
                )?;
            }
        }
        require(seen.len() == d.pieces.len(), "missing piece membership")
    }

    /// `DraftRules.checkConnected`: every group's pieces form one adjacency component.
    pub fn check_connected(&self, snapshot: &Snapshot) -> Result<(), crate::RuleError> {
        for group in &snapshot.groups {
            let mut unseen: HashSet<String> = group.piece_ids.iter().map(|p| key(p)).collect();
            let Some(first) = group.piece_ids.first().map(|p| key(p)) else {
                continue;
            };
            unseen.remove(&first);
            let mut queue = vec![first];
            while let Some(current) = queue.pop() {
                let Some(i) = self.piece_index(&current) else {
                    continue;
                };
                for edge in &self.definition.pieces[i].edges {
                    if let Some(next) = edge.neighbor_piece_id.as_deref() {
                        let next = key(next);
                        if unseen.remove(&next) {
                            queue.push(next);
                        }
                    }
                }
            }
            if !unseen.is_empty() {
                return Err(crate::RuleError::new(
                    "INVALID_ACTION",
                    "Disconnected group",
                ));
            }
        }
        Ok(())
    }
}

fn check_transform(t: &Transform) -> Result<(), Invalid> {
    const LIMIT: i64 = 1_000_000_000;
    let p = t.translation;
    if t.rotation < 0
        || t.rotation >= 360_000
        || t.rotation % 90_000 != 0
        || !(-LIMIT..=LIMIT).contains(&p.x)
        || !(-LIMIT..=LIMIT).contains(&p.y)
    {
        return Err(Invalid("unsupported transform".into()));
    }
    Ok(())
}

fn same_point(x: Point, a: &Piece, y: Point, b: &Piece) -> bool {
    x.x + a.solved_position.x == y.x + b.solved_position.x
        && x.y + a.solved_position.y == y.y + b.solved_position.y
}

fn reversed_geometry(
    a: &Piece,
    edge: &crate::model::Edge,
    b: &Piece,
    back: &crate::model::Edge,
) -> bool {
    use crate::model::Segment;
    let (xs, ys) = (&edge.segments, &back.segments);
    if xs.len() != ys.len() {
        return false;
    }
    for i in 0..xs.len() {
        let j = ys.len() - 1 - i;
        let (x, y) = (&xs[i], &ys[j]);
        let start_a = if i == 0 { edge.start } else { xs[i - 1].to() };
        let start_b = if j == 0 { back.start } else { ys[j - 1].to() };
        let same_kind = matches!(
            (x, y),
            (Segment::Line { .. }, Segment::Line { .. })
                | (Segment::Cubic { .. }, Segment::Cubic { .. })
        );
        if !same_kind || !same_point(start_a, a, y.to(), b) || !same_point(x.to(), a, start_b, b) {
            return false;
        }
        if let (
            Segment::Cubic {
                control1: c1,
                control2: c2,
                ..
            },
            Segment::Cubic {
                control1: d1,
                control2: d2,
                ..
            },
        ) = (x, y)
            && (!same_point(*c1, a, *d2, b) || !same_point(*c2, a, *d1, b))
        {
            return false;
        }
    }
    true
}

/// `sha256:` over the RFC 8785 canonical JSON of the definition without its checksum.
pub fn definition_checksum(definition: &Definition) -> Result<String, Invalid> {
    let mut value = serde_json::to_value(definition).map_err(|e| Invalid(e.to_string()))?;
    if let Some(object) = value.as_object_mut() {
        object.remove("checksum");
    }
    let canonical = serde_json_canonicalizer::to_vec(&value)
        .map_err(|_| Invalid("invalid canonical definition".into()))?;
    Ok(format!("sha256:{}", hex::encode(Sha256::digest(canonical))))
}

fn verify_checksum(definition: &Definition) -> Result<(), Invalid> {
    require(
        definition_checksum(definition)? == definition.checksum,
        "checksum mismatch",
    )
}
