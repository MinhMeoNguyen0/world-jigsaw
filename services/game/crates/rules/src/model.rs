//! Typed mirror of the v1 board contract (`packages/contracts/v1/schema.json`).
//!
//! Field names and nullability match the schema exactly, so serializing a value that was
//! read from the wire reproduces the same JSON members (required for the checksum).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Point {
    pub x: i64,
    pub y: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Transform {
    pub translation: Point,
    pub rotation: i64,
}

impl Transform {
    pub const fn new(x: i64, y: i64, rotation: i64) -> Self {
        Self {
            translation: Point { x, y },
            rotation,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Segment {
    Line {
        to: Point,
    },
    Cubic {
        control1: Point,
        control2: Point,
        to: Point,
    },
}

impl Segment {
    pub fn to(&self) -> Point {
        match self {
            Segment::Line { to } | Segment::Cubic { to, .. } => *to,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    pub edge_id: String,
    pub neighbor_piece_id: Option<String>,
    pub neighbor_edge_id: Option<String>,
    pub start: Point,
    pub segments: Vec<Segment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Piece {
    pub piece_id: String,
    pub solved_position: Point,
    pub edges: Vec<Edge>,
    pub reference_point: Point,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rect {
    pub min: Point,
    pub max: Point,
}

impl Rect {
    /// Half-open containment, as used by the Java and TypeScript rules.
    pub fn contains(&self, p: Point) -> bool {
        p.x >= self.min.x && p.x < self.max.x && p.y >= self.min.y && p.y < self.max.y
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShapeParameters {
    pub generator_version: String,
    pub seed: String,
    pub tab_depth_permille: i64,
    pub tab_width_permille: i64,
    pub edge_wave_permille: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub schema_version: i64,
    pub puzzle_id: String,
    pub definition_version: i64,
    pub checksum: String,
    pub image: String,
    pub pieces: Vec<Piece>,
    pub image_bounds: Rect,
    pub play_surface: Rect,
    pub workspace: Rect,
    pub shape: ShapeParameters,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub group_id: String,
    pub revision: i64,
    pub piece_ids: Vec<String>,
    pub transform: Transform,
    pub final_position: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub schema_version: i64,
    pub puzzle_id: String,
    pub definition_version: i64,
    pub board_version: i64,
    pub groups: Vec<Group>,
}

/// Largest integer that JSON clients can represent exactly (`Number.MAX_SAFE_INTEGER`).
pub const MAX_SAFE: i64 = 9_007_199_254_740_991;
