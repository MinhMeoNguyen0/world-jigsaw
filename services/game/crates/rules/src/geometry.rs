//! Port of `LocalGeometry.java`: piece contours, contour validity and the snap test.
//!
//! Rotations are clockwise quarter turns in millidegrees. All contour arithmetic is
//! integral; only the final distance test uses `f64`, as in Java (`Math.hypot`).

use crate::model::{Piece, Point, Transform};

pub const SUBDIVISIONS: i64 = 32;
const MAX_POINTS: usize = 4096;

/// Applies a quarter-turn transform; `None` for any other rotation.
pub fn apply(transform: &Transform, p: Point) -> Option<Point> {
    let (x, y) = (transform.translation.x, transform.translation.y);
    Some(match transform.rotation {
        0 => Point {
            x: p.x + x,
            y: p.y + y,
        },
        90_000 => Point {
            x: -p.y + x,
            y: p.x + y,
        },
        180_000 => Point {
            x: -p.x + x,
            y: -p.y + y,
        },
        270_000 => Point {
            x: p.y + x,
            y: -p.x + y,
        },
        _ => return None,
    })
}

fn add(a: Point, b: Point) -> Point {
    Point {
        x: a.x + b.x,
        y: a.y + b.y,
    }
}

fn cubic(a: Point, b: Point, c: Point, d: Point, i: i64) -> Point {
    let n = SUBDIVISIONS;
    let j = n - i;
    let denominator = n * n * n;
    let axis = |a: i64, b: i64, c: i64, d: i64| {
        (a * j * j * j + 3 * b * j * j * i + 3 * c * j * i * i + d * i * i * i + denominator / 2)
            .div_euclid(denominator)
    };
    Point {
        x: axis(a.x, b.x, c.x, d.x),
        y: axis(a.y, b.y, c.y, d.y),
    }
}

/// The closed contour of a piece in solved position (identity transform), in puzzle space.
pub fn contour(piece: &Piece) -> Result<Vec<Point>, String> {
    let origin = piece.solved_position;
    let mut points = Vec::new();
    let mut first: Option<Point> = None;
    let mut previous: Option<Point> = None;
    for edge in &piece.edges {
        let start = edge.start;
        if previous.is_some_and(|p| p != start) {
            return Err("open contour".into());
        }
        if first.is_none() {
            first = Some(start);
            points.push(add(origin, start));
        }
        let mut current = start;
        for segment in &edge.segments {
            match segment {
                crate::model::Segment::Line { to } => points.push(add(origin, *to)),
                crate::model::Segment::Cubic {
                    control1,
                    control2,
                    to,
                } => {
                    for i in 1..=SUBDIVISIONS {
                        points.push(add(origin, cubic(current, *control1, *control2, *to, i)));
                    }
                }
            }
            if points.len() > MAX_POINTS {
                return Err("unsupported contour complexity".into());
            }
            current = segment.to();
        }
        previous = Some(current);
    }
    if first.is_none() || first != previous || points.len() < 4 {
        return Err("invalid contour".into());
    }
    if !valid_ring(&points) {
        return Err("invalid contour polygon".into());
    }
    Ok(points)
}

/// `min(width, height)` of the contour envelope; invariant under quarter turns.
pub fn scale(points: &[Point]) -> i64 {
    let (mut min_x, mut max_x, mut min_y, mut max_y) = (i64::MAX, i64::MIN, i64::MAX, i64::MIN);
    for p in points {
        min_x = min_x.min(p.x);
        max_x = max_x.max(p.x);
        min_y = min_y.min(p.y);
        max_y = max_y.max(p.y);
    }
    (max_x - min_x).min(max_y - min_y)
}

fn orient(a: Point, b: Point, c: Point) -> i128 {
    let v = (b.x - a.x) as i128 * (c.y - a.y) as i128 - (b.y - a.y) as i128 * (c.x - a.x) as i128;
    v.signum()
}

fn on_segment(a: Point, b: Point, p: Point) -> bool {
    p.x >= a.x.min(b.x) && p.x <= a.x.max(b.x) && p.y >= a.y.min(b.y) && p.y <= a.y.max(b.y)
}

fn intersects(a: Point, b: Point, c: Point, d: Point) -> bool {
    let (o1, o2, o3, o4) = (
        orient(a, b, c),
        orient(a, b, d),
        orient(c, d, a),
        orient(c, d, b),
    );
    if o1 != o2 && o3 != o4 {
        return true;
    }
    (o1 == 0 && on_segment(a, b, c))
        || (o2 == 0 && on_segment(a, b, d))
        || (o3 == 0 && on_segment(c, d, a))
        || (o4 == 0 && on_segment(c, d, b))
}

/// A simple, non-degenerate closed ring (JTS `IsValidOp` for a hole-free polygon):
/// consecutive duplicates are ignored, segments may only meet their ring neighbours at
/// the shared vertex, and the enclosed area must be non-zero.
pub fn valid_ring(raw: &[Point]) -> bool {
    let mut ring: Vec<Point> = Vec::with_capacity(raw.len());
    for p in raw {
        if ring.last() != Some(p) {
            ring.push(*p);
        }
    }
    if ring.first() != ring.last() || ring.len() < 4 {
        return false;
    }
    let area2: i128 = ring
        .windows(2)
        .map(|w| w[0].x as i128 * w[1].y as i128 - w[1].x as i128 * w[0].y as i128)
        .sum();
    if area2 == 0 {
        return false;
    }
    let n = ring.len() - 1; // segments
    let bounds: Vec<(i64, i64, i64, i64)> = (0..n)
        .map(|i| {
            let (a, b) = (ring[i], ring[i + 1]);
            (a.x.min(b.x), a.x.max(b.x), a.y.min(b.y), a.y.max(b.y))
        })
        .collect();
    for i in 0..n {
        let (a, b) = (ring[i], ring[i + 1]);
        for j in i + 1..n {
            let (c, d) = (ring[j], ring[j + 1]);
            let (bi, bj) = (bounds[i], bounds[j]);
            if bi.1 < bj.0 || bj.1 < bi.0 || bi.3 < bj.2 || bj.3 < bi.2 {
                continue;
            }
            let adjacent_next = j == i + 1;
            let adjacent_wrap = i == 0 && j == n - 1;
            if adjacent_next || adjacent_wrap {
                // Shared vertex is allowed; collinear overlap (a spike) is not.
                let (shared, p, q) = if adjacent_next { (b, a, d) } else { (a, b, c) };
                if orient(shared, p, q) == 0 {
                    let dot = (p.x - shared.x) as i128 * (q.x - shared.x) as i128
                        + (p.y - shared.y) as i128 * (q.y - shared.y) as i128;
                    if dot > 0 {
                        return false;
                    }
                }
                continue;
            }
            if intersects(a, b, c, d) {
                return false;
            }
        }
    }
    true
}
