import { createHash } from 'node:crypto'
import type { ContourSegment, Point } from '@world-jigsaw/contracts'

// Independent streams keep each vertex and each seam stable across traversal orders.
function samples(key: string) {
  const bytes = createHash('sha256').update(key).digest()
  let offset = 0
  return (low: number, high: number) =>
    low + ((high - low) * bytes.readUInt16BE(2 * offset++)) / 65535
}

export function ribbonJunction(
  key: string,
  x: number,
  y: number,
  jitterX: number,
  jitterY: number,
): Point {
  const sample = samples(key)
  return {
    x: x + Math.round(sample(-jitterX, jitterX)),
    y: y + Math.round(sample(-jitterY, jitterY)),
  }
}

type Anchor = [
  u: number,
  v: number,
  tangentU: number,
  tangentV: number,
  incoming: number,
  outgoing: number,
]
type Coordinates = [number, number]

// The study's eight cubic spans, in percent of a seam, from unequal shoulders
// through vertical necks and cheeks to a horizontal tangent at the crown.
function profile(key: string): Coordinates[][] {
  const sample = samples(key)
  const sign = sample(0, 1) < 0.5 ? -1 : 1
  const center = sample(0, 1) < 0.5 ? sample(31, 39) : sample(61, 69)
  const width = sample(30, 35),
    depth = sample(21, 26),
    neck = width * sample(0.49, 0.61)
  const lean = sample(1.8, 3.5) * (sample(0, 1) < 0.5 ? -1 : 1)
  const left = center - neck / 2,
    right = center + neck / 2
  const low = sample(-8, -4.5),
    high = sample(-1.5, 2)
  const anchors: Anchor[] = [
    [0, 0, 1, low / 22, 0, left * 0.24],
    [left * 0.55, low, 1, 0, left * 0.2, left * 0.21],
    [left, depth * 0.21, 0, 1, depth * 0.28, depth * 0.15],
    [center + lean - width / 2, depth * 0.64, 0, 1, depth * 0.22, depth * 0.23],
    [center + lean, depth, 1, 0, width * 0.25, width * 0.25],
    [center + lean + width / 2, depth * 0.61, 0, -1, depth * 0.24, depth * 0.23],
    [right, depth * 0.21, 0, -1, depth * 0.15, depth * 0.27],
    [right + (100 - right) * 0.45, high, 1, 0, (100 - right) * 0.2, (100 - right) * 0.2],
    [100, 0, 1, -high / 22, (100 - right) * 0.24, 0],
  ]
  return anchors.slice(1).map(([u, v, tu, tv, incoming], i) => {
    const [x, y, tx, ty, , outgoing] = anchors[i]
    return [
      [x + outgoing * tx, sign * (y + outgoing * ty)],
      [u - incoming * tu, sign * (v - incoming * tv)],
      [u, sign * v],
    ]
  })
}

export function ribbonSeam(
  start: Point,
  end: Point,
  key: string,
  centers: Point[],
): ContourSegment[] {
  const dx = end.x - start.x,
    dy = end.y - start.y
  const squareLength = dx * dx + dy * dy
  // Divide each cell into four triangles meeting at its reference point.
  // Keeping each control hull on its side of the diagonals prevents cuts from
  // intersecting, including on the generator's extreme rectangular grids.
  const limits = centers.map((p) => {
    const x = p.x - start.x,
      y = p.y - start.y
    return {
      u: (100 * (dx * x + dy * y)) / squareLength,
      v: (100 * (dx * y - dy * x)) / squareLength,
    }
  })
  let bestScale = 0
  let best: Coordinates[][] = []
  for (let attempt = 0; attempt < 32; attempt++) {
    const curves = profile(`${key}:profile:${attempt}`)
    let scale = 1
    for (const curve of curves)
      for (const [u, v] of curve) {
        if (v === 0) continue
        const apex = limits[v * limits[0].v > 0 ? 0 : 1]
        const rise = (apex.v / v) * 0.98
        if (apex.u > 0) scale = Math.min(scale, (rise * u) / apex.u)
        if (apex.u < 100) scale = Math.min(scale, (rise * (100 - u)) / (100 - apex.u))
      }
    if (scale > bestScale) {
      best = curves
      bestScale = scale
    }
    if (scale === 1) break
  }
  const project = ([u, v]: Coordinates): Point => ({
    x: Math.round(start.x + (dx * u - dy * v * bestScale) / 100),
    y: Math.round(start.y + (dy * u + dx * v * bestScale) / 100),
  })
  return best.map(([a, b, to]) => ({
    kind: 'cubic',
    control1: project(a),
    control2: project(b),
    to: project(to),
  }))
}
