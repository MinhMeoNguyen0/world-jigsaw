import type { ContourSegment, Edge, Piece, Point } from '@world-jigsaw/contracts'
import {
  ARTWORK_SHAPES,
  type ArtworkId,
  type ArtworkShapeConfiguration,
  type NormalizedPoint,
} from './artwork-shapes.ts'
import { digest, uuid } from './identity.ts'

export interface MosaicInput {
  seed: string
  identity: string
  puzzleId: string
  columns: number
  rows: number
  width: number
  height: number
  artworkId?: ArtworkId
}

export interface MosaicGeometry {
  pieces: Piece[]
  objectPieceIds: readonly string[]
  objectPiecesLoose: boolean
  artworkApplied: boolean
}

type UV = [number, number]
type Cell = Point[]

interface Tab {
  center: number
  side: number
  depth: number
  halfWidth: number
  halfHeight: number
  neck: number
  shoulder: number
}

interface BuiltGeometry {
  pieces: Piece[]
  objectIndexes: Set<number>
}

const point = (x: number, y: number): Point => ({ x, y })
const add = (left: Point, right: Point): Point => point(left.x + right.x, left.y + right.y)
const sub = (left: Point, right: Point): Point => point(left.x - right.x, left.y - right.y)
const cross = (origin: Point, a: Point, b: Point): number =>
  (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x)

function at<T>(values: readonly T[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`missing mosaic value at ${index}`)
  return value
}

function hashByte(key: string, byte: number): number {
  return Number.parseInt(digest(key).slice(byte * 2, byte * 2 + 2), 16)
}

function normalizedPoint(
  value: NormalizedPoint,
  configuration: ArtworkShapeConfiguration,
  width: number,
  height: number,
): Point {
  const boardAspect = width / height
  if (configuration.sourceAspectRatio >= boardAspect) {
    const drawnWidth = configuration.sourceAspectRatio * height
    return point((value.x - 0.5) * drawnWidth + width / 2, value.y * height)
  }
  const drawnHeight = width / configuration.sourceAspectRatio
  return point(value.x * width, (value.y - 0.5) * drawnHeight + height / 2)
}

function sourceHeightScale(
  configuration: ArtworkShapeConfiguration,
  width: number,
  height: number,
): number {
  return configuration.sourceAspectRatio >= width / height
    ? height
    : width / configuration.sourceAspectRatio
}

function gridSites(input: MosaicInput): Point[] {
  const cellWidth = input.width / input.columns
  const cellHeight = input.height / input.rows
  return Array.from({ length: input.columns * input.rows }, (_, index) => {
    const row = Math.floor(index / input.columns)
    const column = index % input.columns
    return point(Math.round((column + 0.5) * cellWidth), Math.round((row + 0.5) * cellHeight))
  })
}

function closestSite(sites: readonly Point[], target: Point): number {
  let closest = -1
  let distance = Infinity
  for (const [index, site] of sites.entries()) {
    const candidate = Math.hypot(site.x - target.x, site.y - target.y)
    if (candidate < distance) {
      closest = index
      distance = candidate
    }
  }
  return closest
}

function discSites(
  sites: Point[],
  configuration: ArtworkShapeConfiguration,
  input: MosaicInput,
  pinned: Set<number>,
  objectIndexes: Set<number>,
): boolean {
  const cellWidth = input.width / input.columns
  const cellHeight = input.height / input.rows
  const scale = sourceHeightScale(configuration, input.width, input.height)
  for (const disc of configuration.discRegions) {
    const center = normalizedPoint(disc.center, configuration, input.width, input.height)
    const ringRadius = disc.ringRadiusInSourceHeight * scale
    const ringExtent = ringRadius * Math.cos(Math.PI / 8)
    if (
      center.x - ringExtent <= 0 ||
      center.x + ringExtent >= input.width ||
      center.y - ringExtent <= 0 ||
      center.y + ringExtent >= input.height
    )
      return false
    const nearest = sites
      .map((site, index) => ({ index, distance: Math.hypot(site.x - center.x, site.y - center.y) }))
      .sort((left, right) => left.distance - right.distance)
      .slice(0, 9)
    if (nearest.length !== 9 || nearest.some(({ index }) => pinned.has(index))) return false
    const centerIndex = at(nearest, 0).index
    const ring = nearest.slice(1).sort((left, right) => {
      const leftSite = at(sites, left.index)
      const rightSite = at(sites, right.index)
      return (
        Math.atan2(leftSite.y - center.y, leftSite.x - center.x) -
        Math.atan2(rightSite.y - center.y, rightSite.x - center.x)
      )
    })
    sites[centerIndex] = point(Math.round(center.x), Math.round(center.y))
    pinned.add(centerIndex)
    objectIndexes.add(centerIndex)
    for (const [index, entry] of ring.entries()) {
      const angle = ((index * 45 + 22.5) * Math.PI) / 180
      sites[entry.index] = point(
        Math.round(center.x + ringRadius * Math.cos(angle)),
        Math.round(center.y + ringRadius * Math.sin(angle)),
      )
      pinned.add(entry.index)
    }
  }
  return separateSites(sites, pinned, Math.min(cellWidth, cellHeight) * 0.5, input)
}

function separateSites(
  sites: Point[],
  pinned: ReadonlySet<number>,
  minimum: number,
  input: MosaicInput,
): boolean {
  const cellWidth = input.width / input.columns
  const cellHeight = input.height / input.rows
  for (let pass = 0; pass < 80; pass++) {
    let moved = false
    for (let leftIndex = 0; leftIndex < sites.length; leftIndex++)
      for (let rightIndex = leftIndex + 1; rightIndex < sites.length; rightIndex++) {
        if (pinned.has(leftIndex) && pinned.has(rightIndex)) continue
        const left = at(sites, leftIndex)
        const right = at(sites, rightIndex)
        let dx = right.x - left.x
        let dy = right.y - left.y
        let distance = Math.hypot(dx, dy)
        if (distance >= minimum) continue
        if (!distance) {
          const angle =
            (hashByte(`${input.seed}:site-push:${leftIndex}:${rightIndex}`, 0) / 255) * Math.PI * 2
          dx = Math.cos(angle)
          dy = Math.sin(angle)
          distance = 1
        }
        const ux = dx / distance
        const uy = dy / distance
        const totalPush = minimum - distance + 2
        const leftPush = pinned.has(leftIndex)
          ? 0
          : pinned.has(rightIndex)
            ? totalPush
            : totalPush / 2
        const rightPush = pinned.has(rightIndex)
          ? 0
          : pinned.has(leftIndex)
            ? totalPush
            : totalPush / 2
        if (leftPush) {
          left.x = clamp(left.x - ux * leftPush, cellWidth * 0.3, input.width - cellWidth * 0.3)
          left.y = clamp(left.y - uy * leftPush, cellHeight * 0.3, input.height - cellHeight * 0.3)
        }
        if (rightPush) {
          right.x = clamp(right.x + ux * rightPush, cellWidth * 0.3, input.width - cellWidth * 0.3)
          right.y = clamp(
            right.y + uy * rightPush,
            cellHeight * 0.3,
            input.height - cellHeight * 0.3,
          )
        }
        moved = true
      }
    if (!moved) break
  }
  for (const site of sites) {
    site.x = Math.round(site.x)
    site.y = Math.round(site.y)
  }
  for (let left = 0; left < sites.length; left++)
    for (let right = left + 1; right < sites.length; right++)
      if (
        Math.hypot(at(sites, left).x - at(sites, right).x, at(sites, left).y - at(sites, right).y) <
        minimum - 1
      )
        return false
  return true
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}

function clipHalfPlane(polygon: Cell, own: Point, other: Point): Cell {
  const midpoint = point((own.x + other.x) / 2, (own.y + other.y) / 2)
  const direction = sub(other, own)
  const side = (value: Point) =>
    (value.x - midpoint.x) * direction.x + (value.y - midpoint.y) * direction.y
  const output: Cell = []
  for (let index = 0; index < polygon.length; index++) {
    const start = at(polygon, index)
    const end = at(polygon, (index + 1) % polygon.length)
    const startSide = side(start)
    const endSide = side(end)
    if (startSide <= 0) output.push(start)
    if (startSide <= 0 !== endSide <= 0) {
      const fraction = startSide / (startSide - endSide)
      output.push(
        point(start.x + (end.x - start.x) * fraction, start.y + (end.y - start.y) * fraction),
      )
    }
  }
  return output
}

function voronoiCells(sites: readonly Point[], width: number, height: number): Cell[] {
  const rectangle = [point(0, 0), point(width, 0), point(width, height), point(0, height)]
  return sites.map((site, ownIndex) => {
    let polygon = rectangle
    for (const [otherIndex, other] of sites.entries())
      if (otherIndex !== ownIndex) polygon = clipHalfPlane(polygon, site, other)
    return polygon
  })
}

interface CanonicalCells {
  vertices: Point[]
  vertexIds: ReadonlyMap<Point, number>
  cells: Cell[]
}

function canonicalCells(cells: readonly Cell[]): CanonicalCells {
  const vertices: Point[] = []
  const vertexIds = new Map<Point, number>()
  const canonical = (candidate: Point): Point => {
    const found = vertices.find(
      (vertex) => Math.abs(vertex.x - candidate.x) <= 8 && Math.abs(vertex.y - candidate.y) <= 8,
    )
    if (found) return found
    const created = point(Math.round(candidate.x), Math.round(candidate.y))
    vertexIds.set(created, vertices.length)
    vertices.push(created)
    return created
  }
  const normalized = cells.map((cell) => {
    const result = cell
      .map(canonical)
      .filter((value, index, all) => value !== all[(index + 1) % all.length])
    return result.filter((value, index, all) => index === 0 || value !== all[index - 1])
  })
  return { vertices, vertexIds, cells: normalized }
}

function signedArea(polygon: readonly Point[]): number {
  let area = 0
  for (let index = 0; index < polygon.length; index++) {
    const current = at(polygon, index)
    const next = at(polygon, (index + 1) % polygon.length)
    area += current.x * next.y - next.x * current.y
  }
  return area / 2
}

function containsPoint(p: Point, polygon: readonly Point[]): boolean {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = at(polygon, i)
    const b = at(polygon, j)
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)
      inside = !inside
  }
  return inside
}

function validCell(cell: readonly Point[], site: Point, width: number, height: number): boolean {
  if (cell.length < 3 || cell.length > 16 || signedArea(cell) < 1) return false
  if (!containsPoint(site, cell)) return false
  let orientation = 0
  for (let index = 0; index < cell.length; index++) {
    const start = at(cell, index)
    const end = at(cell, (index + 1) % cell.length)
    if (start.x === end.x && start.y === end.y) return false
    const turn = cross(start, end, at(cell, (index + 2) % cell.length))
    if (Math.abs(turn) < 1) continue
    if (orientation && Math.sign(turn) !== orientation) return false
    orientation = Math.sign(turn)
  }
  return cell.every(
    (vertex) => vertex.x >= 0 && vertex.x <= width && vertex.y >= 0 && vertex.y <= height,
  )
}

function moveNearestVertex(
  vertices: Point[],
  target: Point,
  maxDistance: number,
  width: number,
  height: number,
): Point | null {
  if (target.x <= 0 || target.x >= width || target.y <= 0 || target.y >= height) return null
  let nearest: Point | null = null
  let distance = maxDistance
  for (const candidate of vertices) {
    if (candidate.x <= 0 || candidate.x >= width || candidate.y <= 0 || candidate.y >= height)
      continue
    const next = Math.hypot(candidate.x - target.x, candidate.y - target.y)
    if (next < distance) {
      nearest = candidate
      distance = next
    }
  }
  if (!nearest) return null
  if (
    vertices.some(
      (other) => other !== nearest && Math.hypot(other.x - target.x, other.y - target.y) < 1_000,
    )
  )
    return null
  nearest.x = Math.round(target.x)
  nearest.y = Math.round(target.y)
  return nearest
}

function pointInsideTriangle(value: Point, a: Point, b: Point, c: Point): boolean {
  const first = cross(a, b, value)
  const second = cross(b, c, value)
  const third = cross(c, a, value)
  const negative = first < -1 || second < -1 || third < -1
  const positive = first > 1 || second > 1 || third > 1
  return !(negative && positive)
}

const kappa = (angle: number): number => (4 / 3) * Math.tan(angle / 4)

function arc(cx: number, cy: number, rx: number, ry: number, from: number, to: number): UV[] {
  const sweep = to - from
  const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2)))
  const step = sweep / count
  const control = kappa(Math.abs(step))
  const direction = Math.sign(step)
  const output: UV[] = []
  for (let index = 0; index < count; index++) {
    const start = from + step * index
    const end = start + step
    output.push(
      [
        cx + rx * (Math.cos(start) - direction * control * Math.sin(start)),
        cy + ry * (Math.sin(start) + direction * control * Math.cos(start)),
      ],
      [
        cx + rx * (Math.cos(end) + direction * control * Math.sin(end)),
        cy + ry * (Math.sin(end) - direction * control * Math.cos(end)),
      ],
      [cx + rx * Math.cos(end), cy + ry * Math.sin(end)],
    )
  }
  return output
}

type Curve = (u: number) => number

function knob(tab: Tab, baseline: Curve, slope: Curve): UV[] {
  const { center, depth, halfWidth, halfHeight, neck, shoulder } = tab
  const verticalCenter = depth - halfHeight
  const leftAngle = Math.PI + Math.acos(neck / halfWidth)
  const rightAngle = -Math.acos(neck / halfWidth)
  const neckY = verticalCenter + halfHeight * Math.sin(leftAngle)
  const tangentReach = neckY * 0.9
  const heading = (angle: number): UV => {
    const x = halfWidth * Math.sin(angle)
    const y = -halfHeight * Math.cos(angle)
    const length = Math.hypot(x, y)
    return [x / length, y / length]
  }
  const start = center - shoulder
  const end = center + shoulder
  const startMagnitude = Math.hypot(1, slope(start))
  const endMagnitude = Math.hypot(1, slope(end))
  const run = (shoulder - neck) * 0.95
  const into = heading(leftAngle)
  const away = heading(rightAngle)
  const points: UV[] = [
    [start + run / startMagnitude, (run * slope(start)) / startMagnitude],
    [center - neck - tangentReach * into[0], neckY - tangentReach * into[1]],
    [center - neck, neckY],
    ...arc(center, verticalCenter, halfWidth, halfHeight, leftAngle, Math.PI),
    ...arc(center, verticalCenter, halfWidth, halfHeight, Math.PI, 0),
    ...arc(center, verticalCenter, halfWidth, halfHeight, 0, rightAngle),
    [center + neck + tangentReach * away[0], neckY + tangentReach * away[1]],
    [end - run / endMagnitude, (-run * slope(end)) / endMagnitude],
    [end, 0],
  ]
  return tab.side > 0 ? points : points.map(([u, v]) => [u, -v])
}

function hermite(from: number, to: number, baseline: Curve, slope: Curve): UV[] {
  const length = (to - from) / 3
  return [
    [from + length, baseline(from) + length * slope(from)],
    [to - length, baseline(to) - length * slope(to)],
    [to, baseline(to)],
  ]
}

function triangleScale(points: readonly UV[], firstSite: UV, secondSite: UV): number {
  let scale = 1
  for (const [u, v] of points) {
    if (!v) continue
    const apex =
      v > 0
        ? firstSite[1] >= secondSite[1]
          ? firstSite
          : secondSite
        : firstSite[1] < secondSite[1]
          ? firstSite
          : secondSite
    if (apex[1] * v <= 0) return 0
    const apexDepth = Math.abs(apex[1])
    const allowed = Math.min(
      apex[0] > 0 ? (apexDepth * u) / apex[0] : Infinity,
      apex[0] < 1 ? (apexDepth * (1 - u)) / (1 - apex[0]) : Infinity,
    )
    scale = Math.min(scale, (Math.abs(allowed) / Math.abs(v)) * 0.97)
  }
  return clamp(scale, 0, 1)
}

function seamPoints(
  length: number,
  cellSize: number,
  key: string,
  firstSite: UV,
  secondSite: UV,
  shrink: number,
  includeTab: boolean,
): UV[] {
  const waveHash = digest(`${key}:wave`)
  const amplitude = 0.025 + (Number.parseInt(waveHash.slice(0, 2), 16) / 255) * 0.025
  const cycles = [0.75, 1.25, 1.75][hashByte(`${key}:wave-cycles`, 0) % 3]!
  const phase = Number.parseInt(waveHash.slice(4, 6), 16) / 255
  const chordStart = Math.sin(2 * Math.PI * phase)
  const chordEnd = Math.sin(2 * Math.PI * (cycles + phase))
  const baseline: Curve = (u) =>
    amplitude *
    (Math.sin(2 * Math.PI * (cycles * u + phase)) - ((1 - u) * chordStart + u * chordEnd))
  const slope: Curve = (u) =>
    amplitude *
    (2 * Math.PI * cycles * Math.cos(2 * Math.PI * (cycles * u + phase)) - (chordEnd - chordStart))
  const lengthRatio = length / cellSize
  const tabs = includeTab && lengthRatio >= 0.34 && shrink >= 0.6
  const tabHash = digest(`${key}:tab`)
  const scale = shrink * Math.min(1, 2.5 * lengthRatio)
  const halfWidth =
    ((0.105 + (Number.parseInt(tabHash.slice(8, 10), 16) / 255) * 0.02) * scale) / lengthRatio
  const neck =
    ((0.05 + (Number.parseInt(tabHash.slice(10, 12), 16) / 255) * 0.005) * scale) / lengthRatio
  const halfHeight = halfWidth * 0.88
  const depth =
    halfHeight * (1 + Math.sqrt(Math.max(0, 1 - (neck / halfWidth) ** 2))) +
    ((0.025 + (Number.parseInt(tabHash.slice(6, 8), 16) / 255) * 0.02) * scale) / lengthRatio
  const shoulder =
    halfWidth +
    ((0.018 + (Number.parseInt(tabHash.slice(12, 14), 16) / 255) * 0.02) * scale) / lengthRatio
  const tab: Tab = {
    center: 0.5,
    side: hashByte(`${key}:tab-side`, 0) % 2 ? 1 : -1,
    depth,
    halfWidth,
    halfHeight,
    neck,
    shoulder,
  }
  const points: UV[] = [[0, 0]]
  const appendBaseline = (from: number, to: number) => {
    const spans = Math.max(1, Math.ceil((to - from) / 0.3))
    for (let index = 0; index < spans; index++)
      points.push(
        ...hermite(
          from + ((to - from) * index) / spans,
          from + ((to - from) * (index + 1)) / spans,
          baseline,
          slope,
        ),
      )
  }
  if (tabs && shoulder * 2 < 0.9) {
    appendBaseline(0, tab.center - tab.shoulder)
    points.push(...knob(tab, baseline, slope).map(([u, v]): UV => [u, v + baseline(u)]))
    appendBaseline(tab.center + tab.shoulder, 1)
  } else appendBaseline(0, 1)

  const fit = triangleScale(points, firstSite, secondSite)
  if (tabs && fit < 0.9 && shrink > 0.6)
    return seamPoints(
      length,
      cellSize,
      key,
      firstSite,
      secondSite,
      shrink * Math.max(0.35, fit),
      true,
    )
  if (tabs && fit < 0.9) return seamPoints(length, cellSize, key, firstSite, secondSite, 1, false)
  return points.map(([u, v]) => [u, v * fit])
}

function organicSeam(
  start: Point,
  end: Point,
  key: string,
  siteA: Point,
  siteB: Point,
  cellSize: number,
  shrink = 1,
  includeTab = true,
): ContourSegment[] {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy)
  if (!length) throw new Error('zero-length mosaic seam')
  const axis = point(dx / length, dy / length)
  const normal = point(-axis.y, axis.x)
  const local = (value: Point): UV => [
    ((value.x - start.x) * axis.x + (value.y - start.y) * axis.y) / length,
    ((value.x - start.x) * normal.x + (value.y - start.y) * normal.y) / length,
  ]
  const firstSite = local(siteA)
  const secondSite = local(siteB)
  const points = seamPoints(length, cellSize, key, firstSite, secondSite, shrink, includeTab)
  const scale = triangleScale(points, firstSite, secondSite)
  const segments: ContourSegment[] = []
  for (let index = 1; index + 2 < points.length; index += 3) {
    const project = (value: UV): Point =>
      point(
        Math.round(start.x + axis.x * value[0] * length + normal.x * value[1] * scale * length),
        Math.round(start.y + axis.y * value[0] * length + normal.y * value[1] * scale * length),
      )
    segments.push({
      kind: 'cubic',
      control1: project(at(points, index)),
      control2: project(at(points, index + 1)),
      to: project(at(points, index + 2)),
    })
  }
  const last = segments[segments.length - 1]
  if (!last || last.kind !== 'cubic') throw new Error('mosaic seam has no cubic segments')
  last.to = end
  if (seamSelfCrosses(start, segments)) {
    if (shrink > 0.6) return organicSeam(start, end, key, siteA, siteB, cellSize, shrink * 0.7)
    return organicSeam(start, end, key, siteA, siteB, cellSize, 0.6, false)
  }
  return segments
}

function reverseSeam(start: Point, segments: readonly ContourSegment[]): ContourSegment[] {
  const starts = [start, ...segments.map((segment) => segment.to)]
  return segments
    .map((segment, index) =>
      segment.kind === 'line'
        ? { kind: 'line' as const, to: at(starts, index) }
        : {
            kind: 'cubic' as const,
            control1: segment.control2,
            control2: segment.control1,
            to: at(starts, index),
          },
    )
    .reverse()
}

function seamSelfCrosses(start: Point, segments: readonly ContourSegment[]): boolean {
  const points = [start]
  let from = start
  for (const segment of segments) {
    const to = segment.to
    if (segment.kind === 'line') points.push(to)
    else {
      for (let step = 1; step <= 12; step++) {
        const t = step / 12
        const inverse = 1 - t
        points.push(
          point(
            inverse ** 3 * from.x +
              3 * inverse ** 2 * t * segment.control1.x +
              3 * inverse * t ** 2 * segment.control2.x +
              t ** 3 * to.x,
            inverse ** 3 * from.y +
              3 * inverse ** 2 * t * segment.control1.y +
              3 * inverse * t ** 2 * segment.control2.y +
              t ** 3 * to.y,
          ),
        )
      }
    }
    from = to
  }
  for (let first = 0; first + 1 < points.length; first++)
    for (let second = first + 2; second + 1 < points.length; second++)
      if (
        properIntersection(
          at(points, first),
          at(points, first + 1),
          at(points, second),
          at(points, second + 1),
        )
      )
        return true
  return false
}

function hasDirectedEdge(cell: readonly Point[], start: Point, end: Point): boolean {
  return cell.some(
    (vertex, index) => vertex === start && at(cell, (index + 1) % cell.length) === end,
  )
}

function locateNeighbor(cells: readonly Cell[], own: number, start: Point, end: Point): number {
  return cells.findIndex((cell, index) => index !== own && hasDirectedEdge(cell, end, start))
}

function localizeSegments(segments: readonly ContourSegment[], origin: Point): Edge['segments'] {
  const local = segments.map((segment) =>
    segment.kind === 'line'
      ? { kind: 'line' as const, to: sub(segment.to, origin) }
      : {
          kind: 'cubic' as const,
          control1: sub(segment.control1, origin),
          control2: sub(segment.control2, origin),
          to: sub(segment.to, origin),
        },
  )
  if (!local.length) throw new Error('mosaic edge has no segments')
  return local as Edge['segments']
}

function buildPieces(
  input: MosaicInput,
  sites: readonly Point[],
  cells: readonly Cell[],
  vertexIds: ReadonlyMap<Point, number>,
  objectIndexes: Set<number>,
): BuiltGeometry {
  const cellSize = Math.max(input.width / input.columns, input.height / input.rows)
  const pieceIds = sites.map((_, index) => uuid(`${input.puzzleId}:piece:${index}`))
  const seams = new Map<string, ContourSegment[]>()
  const pieces = cells.map((cell, own) => {
    const origin = at(cell, 0)
    const edges: Edge[] = cell.map((start, edgeIndex) => {
      const end = at(cell, (edgeIndex + 1) % cell.length)
      const neighbor = locateNeighbor(cells, own, start, end)
      let segments: ContourSegment[]
      let neighborEdgeId: string | null = null
      if (neighbor < 0) segments = [{ kind: 'line', to: end }]
      else {
        const startId = vertexIds.get(start)
        const endId = vertexIds.get(end)
        if (startId === undefined || endId === undefined)
          throw new Error('unknown canonical seam vertex')
        const key = [startId, endId].sort((left, right) => left - right).join('|')
        const forward = own < neighbor
        let shared = seams.get(key)
        if (!shared) {
          shared = organicSeam(
            forward ? start : end,
            forward ? end : start,
            `${input.identity}:seam:${key}`,
            at(sites, forward ? own : neighbor),
            at(sites, forward ? neighbor : own),
            cellSize,
          )
          seams.set(key, shared)
        }
        segments = forward ? shared : reverseSeam(end, shared)
        const reverseEdgeIndex = at(cells, neighbor).indexOf(end)
        if (reverseEdgeIndex < 0) throw new Error('missing reciprocal mosaic edge')
        neighborEdgeId = `e${reverseEdgeIndex}`
      }
      return {
        edgeId: `e${edgeIndex}`,
        neighborPieceId: neighbor < 0 ? null : at(pieceIds, neighbor),
        neighborEdgeId,
        start: sub(start, origin),
        segments: localizeSegments(segments, origin),
      }
    })
    if (edges.length < 3 || edges.length > 16)
      throw new Error('mosaic cell edge count outside contract')
    return {
      pieceId: at(pieceIds, own),
      solvedPosition: origin,
      edges: edges as Piece['edges'],
      referencePoint: sub(at(sites, own), origin),
    }
  })
  return { pieces, objectIndexes }
}

function controlsInsideOwnerTriangles(pieces: readonly Piece[], sites: readonly Point[]): boolean {
  const byId = new Map(pieces.map((piece, index) => [piece.pieceId, index]))
  for (const [pieceIndex, piece] of pieces.entries())
    for (const edge of piece.edges) {
      if (!edge.neighborPieceId) continue
      const neighborIndex = byId.get(edge.neighborPieceId)
      if (neighborIndex === undefined) return false
      const start = add(piece.solvedPosition, edge.start)
      const lastSegment = edge.segments[edge.segments.length - 1]
      if (!lastSegment) return false
      const end = add(piece.solvedPosition, lastSegment.to)
      const ownSite = at(sites, pieceIndex)
      const otherSite = at(sites, neighborIndex)
      for (const segment of edge.segments) {
        const points =
          segment.kind === 'line'
            ? [add(piece.solvedPosition, segment.to)]
            : [
                add(piece.solvedPosition, segment.control1),
                add(piece.solvedPosition, segment.control2),
                add(piece.solvedPosition, segment.to),
              ]
        if (
          points.some(
            (value) =>
              !pointInsideTriangle(value, start, end, ownSite) &&
              !pointInsideTriangle(value, start, end, otherSite),
          )
        )
          return false
      }
    }
  return true
}

function samePoint(left: Point, right: Point): boolean {
  return left.x === right.x && left.y === right.y
}

function sharedSeamsMatch(pieces: readonly Piece[]): boolean {
  const byId = new Map(pieces.map((piece) => [piece.pieceId, piece]))
  for (const piece of pieces)
    for (const edge of piece.edges) {
      if (edge.neighborPieceId === null) {
        if (edge.neighborEdgeId !== null) return false
        continue
      }
      if (edge.neighborEdgeId === null) return false
      const neighbor = byId.get(edge.neighborPieceId)
      const opposite = neighbor?.edges.find((candidate) => candidate.edgeId === edge.neighborEdgeId)
      if (
        !neighbor ||
        !opposite ||
        opposite.neighborPieceId !== piece.pieceId ||
        opposite.neighborEdgeId !== edge.edgeId ||
        edge.segments.length !== opposite.segments.length
      )
        return false
      const ownStarts = [
        add(piece.solvedPosition, edge.start),
        ...edge.segments.map((segment) => add(piece.solvedPosition, segment.to)),
      ]
      const oppositeStarts = [
        add(neighbor.solvedPosition, opposite.start),
        ...opposite.segments.map((segment) => add(neighbor.solvedPosition, segment.to)),
      ]
      if (!samePoint(at(ownStarts, 0), at(oppositeStarts, oppositeStarts.length - 1))) return false
      for (const [index, segment] of edge.segments.entries()) {
        const reversedIndex = edge.segments.length - index - 1
        const reversed = at(opposite.segments, reversedIndex)
        if (!samePoint(add(piece.solvedPosition, segment.to), at(oppositeStarts, reversedIndex)))
          return false
        if (!samePoint(at(ownStarts, index), add(neighbor.solvedPosition, reversed.to)))
          return false
        if (segment.kind !== reversed.kind) return false
        if (
          segment.kind === 'cubic' &&
          (reversed.kind !== 'cubic' ||
            !samePoint(
              add(piece.solvedPosition, segment.control1),
              add(neighbor.solvedPosition, reversed.control2),
            ) ||
            !samePoint(
              add(piece.solvedPosition, segment.control2),
              add(neighbor.solvedPosition, reversed.control1),
            ))
        )
          return false
      }
    }
  return true
}

function flattenedPiece(piece: Piece, samplesPerCurve = 12): Point[] {
  const points: Point[] = []
  for (const edge of piece.edges) {
    let from = add(piece.solvedPosition, edge.start)
    if (!points.length) points.push(from)
    for (const segment of edge.segments) {
      const to = add(piece.solvedPosition, segment.to)
      if (segment.kind === 'line') points.push(to)
      else {
        const control1 = add(piece.solvedPosition, segment.control1)
        const control2 = add(piece.solvedPosition, segment.control2)
        for (let step = 1; step <= samplesPerCurve; step++) {
          const t = step / samplesPerCurve
          const inverse = 1 - t
          points.push(
            point(
              inverse ** 3 * from.x +
                3 * inverse ** 2 * t * control1.x +
                3 * inverse * t ** 2 * control2.x +
                t ** 3 * to.x,
              inverse ** 3 * from.y +
                3 * inverse ** 2 * t * control1.y +
                3 * inverse * t ** 2 * control2.y +
                t ** 3 * to.y,
            ),
          )
        }
      }
      from = to
    }
  }
  if (points.length > 1 && samePoint(at(points, 0), at(points, points.length - 1))) points.pop()
  return points
}

function properIntersection(a: Point, b: Point, c: Point, d: Point): boolean {
  const abC = cross(a, b, c)
  const abD = cross(a, b, d)
  const cdA = cross(c, d, a)
  const cdB = cross(c, d, b)
  return abC * abD < 0 && cdA * cdB < 0
}

function outlineSelfCrosses(points: readonly Point[]): boolean {
  for (let first = 0; first < points.length; first++)
    for (let second = first + 2; second < points.length; second++) {
      if (first === 0 && second === points.length - 1) continue
      if (
        properIntersection(
          at(points, first),
          at(points, (first + 1) % points.length),
          at(points, second),
          at(points, (second + 1) % points.length),
        )
      )
        return true
    }
  return false
}

function shapesDoNotSelfCross(pieces: readonly Piece[]): boolean {
  return pieces.every((piece) => !outlineSelfCrosses(flattenedPiece(piece)))
}

function cellAreasTileImage(cells: readonly Cell[], width: number, height: number): boolean {
  const area = cells.reduce((sum, cell) => sum + signedArea(cell), 0)
  return Math.abs(area - width * height) <= 1
}

function buildWithArtwork(
  input: MosaicInput,
  configuration?: ArtworkShapeConfiguration,
): BuiltGeometry | null {
  const sites = gridSites(input)
  const pinned = new Set<number>()
  const objectIndexes = new Set<number>()
  if (configuration && !discSites(sites, configuration, input, pinned, objectIndexes)) return null
  if (
    configuration &&
    !pinned.size &&
    !separateSites(
      sites,
      pinned,
      Math.min(input.width / input.columns, input.height / input.rows) * 0.5,
      input,
    )
  )
    return null

  const canonical = canonicalCells(voronoiCells(sites, input.width, input.height))
  if (configuration) {
    const scale = sourceHeightScale(configuration, input.width, input.height)
    for (const peak of configuration.midPeakPoints) {
      const target = normalizedPoint(peak.point, configuration, input.width, input.height)
      const moved = moveNearestVertex(
        canonical.vertices,
        target,
        peak.maxSnapDistanceInCells *
          Math.min(input.width / input.columns, input.height / input.rows),
        input.width,
        input.height,
      )
      if (!moved) return null
      objectIndexes.add(closestSite(sites, moved))
    }
    const mindTrick = configuration.mindTrickPlacement?.moveVertex
    if (mindTrick) {
      const from = normalizedPoint(mindTrick.from, configuration, input.width, input.height)
      const target = normalizedPoint(mindTrick.to, configuration, input.width, input.height)
      const moved = moveNearestVertex(
        canonical.vertices,
        from,
        mindTrick.maxSnapDistanceInCells *
          Math.min(input.width / input.columns, input.height / input.rows),
        input.width,
        input.height,
      )
      if (!moved) return null
      moved.x = Math.round(target.x)
      moved.y = Math.round(target.y)
      objectIndexes.add(closestSite(sites, moved))
    }
    if (!scale) return null
  }

  if (
    !canonical.cells.every((cell, index) =>
      validCell(cell, at(sites, index), input.width, input.height),
    ) ||
    !cellAreasTileImage(canonical.cells, input.width, input.height)
  )
    return null
  const geometry = buildPieces(input, sites, canonical.cells, canonical.vertexIds, objectIndexes)
  if (
    !controlsInsideOwnerTriangles(geometry.pieces, sites) ||
    !sharedSeamsMatch(geometry.pieces) ||
    !shapesDoNotSelfCross(geometry.pieces)
  )
    return null
  return geometry
}

export function generateMosaicGeometry(input: MosaicInput): MosaicGeometry {
  const configuration = input.artworkId ? ARTWORK_SHAPES[input.artworkId] : undefined
  const shaped = buildWithArtwork(input, configuration)
  if (shaped && configuration) {
    return {
      pieces: shaped.pieces,
      objectPieceIds: [...shaped.objectIndexes].map((index) => at(shaped.pieces, index).pieceId),
      objectPiecesLoose: configuration.mindTrickPlacement?.objectPieces === 'scatter',
      artworkApplied: true,
    }
  }
  const grid = configuration ? buildWithArtwork(input) : shaped
  if (!grid) throw new Error('could not create a valid mosaic grid')
  return {
    pieces: grid.pieces,
    objectPieceIds: [],
    objectPiecesLoose: false,
    artworkApplied: false,
  }
}
