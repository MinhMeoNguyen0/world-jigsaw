import { createHash } from 'node:crypto'
import type { ContourSegment, Point } from '@world-jigsaw/contracts'

type Coordinate = readonly [number, number]

export function classicSeam(
  start: Point,
  end: Point,
  key: string,
  centers: Point[],
): ContourSegment[] {
  const bytes = createHash('sha256').update(key).digest()
  const sign = bytes[0] % 2 ? 1 : -1
  const center = 0.46 + (bytes[1] / 255) * 0.08
  const neck = 0.045 + (bytes[2] / 255) * 0.012
  const head = 0.115 + (bytes[3] / 255) * 0.018
  const depth = 0.16 + (bytes[4] / 255) * 0.025
  const curves: Coordinate[][] = [
    [
      [0.15, 0],
      [center - neck, -0.025],
      [center - neck, 0.025],
    ],
    [
      [center - neck, 0.055],
      [center - head, depth * 0.35],
      [center - head, depth * 0.65],
    ],
    [
      [center - head, depth],
      [center - head * 0.55, depth],
      [center, depth],
    ],
    [
      [center + head * 0.55, depth],
      [center + head, depth],
      [center + head, depth * 0.65],
    ],
    [
      [center + head, depth * 0.35],
      [center + neck, 0.055],
      [center + neck, 0.025],
    ],
    [
      [center + neck, -0.025],
      [0.85, 0],
      [1, 0],
    ],
  ]
  const dx = end.x - start.x,
    dy = end.y - start.y
  const length2 = dx * dx + dy * dy
  const limits = centers.map((p) => ({
    u: (dx * (p.x - start.x) + dy * (p.y - start.y)) / length2,
    v: (dx * (p.y - start.y) - dy * (p.x - start.x)) / length2,
  }))
  let scale = 1
  for (const curve of curves)
    for (const [u, normal] of curve) {
      const v = normal * sign
      if (!v) continue
      const apex = limits[v * limits[0].v > 0 ? 0 : 1]
      const rise = (apex.v / v) * 0.97
      if (apex.u > 0) scale = Math.min(scale, (rise * u) / apex.u)
      if (apex.u < 1) scale = Math.min(scale, (rise * (1 - u)) / (1 - apex.u))
    }
  const project = ([u, v]: Coordinate): Point => ({
    x: Math.round(start.x + dx * u - dy * v * sign * scale),
    y: Math.round(start.y + dy * u + dx * v * sign * scale),
  })
  return curves.map(([a, b, to]) => ({
    kind: 'cubic',
    control1: project(a),
    control2: project(b),
    to: project(to),
  }))
}
