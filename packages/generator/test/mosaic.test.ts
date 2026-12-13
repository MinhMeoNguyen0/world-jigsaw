import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { validateBoard } from '@world-jigsaw/contracts'
import type { ContourSegment, Definition, Piece, Point } from '../../contracts/v1/index.js'
import { ARTWORK_SHAPES } from '../src/artwork-shapes.ts'
import { REVIEW_VIEW } from '../src/four-sided-layout.ts'
import { generate } from '../src/generator.ts'
import { generateMosaicGeometry } from '../src/mosaic-generator.ts'

const options = {
  seed: 'review-60',
  columns: 10,
  rows: 6,
  width: 1200000,
  height: 800000,
  image: 'fixture://original-landscape',
  placedPieces: 3,
  layout: 'mosaic' as const,
  artworkId: 'original-landscape' as const,
}

const add = (left: Point, right: Point): Point => ({ x: left.x + right.x, y: left.y + right.y })
const cross = (origin: Point, first: Point, second: Point): number =>
  (first.x - origin.x) * (second.y - origin.y) - (first.y - origin.y) * (second.x - origin.x)

function required<T>(values: readonly (T | undefined)[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`missing mosaic verification value at ${index}`)
  return value
}

function globalPath(piece: Piece, edge: Piece['edges'][number]) {
  return {
    start: add(piece.solvedPosition, edge.start),
    segments: edge.segments.map((segment) =>
      segment.kind === 'line'
        ? { kind: segment.kind, to: add(piece.solvedPosition, segment.to) }
        : {
            kind: segment.kind,
            control1: add(piece.solvedPosition, segment.control1),
            control2: add(piece.solvedPosition, segment.control2),
            to: add(piece.solvedPosition, segment.to),
          },
    ),
  }
}

function reversed(start: Point, segments: ContourSegment[]) {
  const starts = [start, ...segments.map((segment) => segment.to)]
  return {
    start: starts.at(-1),
    segments: segments
      .map((segment, index) =>
        segment.kind === 'line'
          ? { kind: segment.kind, to: starts[index] }
          : {
              kind: segment.kind,
              control1: segment.control2,
              control2: segment.control1,
              to: starts[index],
            },
      )
      .reverse(),
  }
}

function flattened(piece: Piece): Point[] {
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
        for (let step = 1; step <= 12; step++) {
          const t = step / 12
          const inverse = 1 - t
          points.push({
            x:
              inverse ** 3 * from.x +
              3 * inverse ** 2 * t * control1.x +
              3 * inverse * t ** 2 * control2.x +
              t ** 3 * to.x,
            y:
              inverse ** 3 * from.y +
              3 * inverse ** 2 * t * control1.y +
              3 * inverse * t ** 2 * control2.y +
              t ** 3 * to.y,
          })
        }
      }
      from = to
    }
  }
  if (points.length > 1) {
    const first = required(points, 0)
    const last = required(points, points.length - 1)
    if (first.x === last.x && first.y === last.y) points.pop()
  }
  return points
}

function intersects(a: Point, b: Point, c: Point, d: Point): boolean {
  return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0
}

function selfCrosses(points: readonly Point[]): boolean {
  for (let first = 0; first < points.length; first++)
    for (let second = first + 2; second < points.length; second++) {
      if (first === 0 && second === points.length - 1) continue
      if (
        intersects(
          required(points, first),
          required(points, (first + 1) % points.length),
          required(points, second),
          required(points, (second + 1) % points.length),
        )
      )
        return true
    }
  return false
}

function inside(target: Point, polygon: readonly Point[]): boolean {
  let contained = false
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const currentPoint = required(polygon, index)
    const previousPoint = required(polygon, previous)
    if (
      currentPoint.y > target.y !== previousPoint.y > target.y &&
      target.x <
        ((previousPoint.x - currentPoint.x) * (target.y - currentPoint.y)) /
          (previousPoint.y - currentPoint.y) +
          currentPoint.x
    )
      contained = !contained
  }
  return contained
}

function pointInTriangle(target: Point, a: Point, b: Point, c: Point): boolean {
  const first = cross(a, b, target)
  const second = cross(b, c, target)
  const third = cross(c, a, target)
  const negative = first < -1 || second < -1 || third < -1
  const positive = first > 1 || second > 1 || third > 1
  return !(negative && positive)
}

function transformedBounds(piece: Piece, rotation: number, translation: Point) {
  const angle = (rotation * Math.PI) / 180000
  const points = piece.edges.flatMap((edge) => [
    edge.start,
    ...edge.segments.flatMap((segment) =>
      segment.kind === 'line' ? [segment.to] : [segment.control1, segment.control2, segment.to],
    ),
  ])
  const transformed = points.map((value) => {
    const world = add(piece.solvedPosition, value)
    return {
      x: Math.cos(angle) * world.x - Math.sin(angle) * world.y + translation.x,
      y: Math.sin(angle) * world.x + Math.cos(angle) * world.y + translation.y,
    }
  })
  return {
    minX: Math.min(...transformed.map((value) => value.x)),
    maxX: Math.max(...transformed.map((value) => value.x)),
    minY: Math.min(...transformed.map((value) => value.y)),
    maxY: Math.max(...transformed.map((value) => value.y)),
  }
}

function assertMosaicGeometry(definition: Definition) {
  const pieces = new Map(definition.pieces.map((piece) => [piece.pieceId, piece]))
  const outlines = new Map(definition.pieces.map((piece) => [piece.pieceId, flattened(piece)]))
  const bounds = new Map(
    [...outlines].map(([pieceId, points]) => [
      pieceId,
      {
        minX: Math.min(...points.map((value) => value.x)),
        maxX: Math.max(...points.map((value) => value.x)),
        minY: Math.min(...points.map((value) => value.y)),
        maxY: Math.max(...points.map((value) => value.y)),
      },
    ]),
  )

  for (const piece of definition.pieces) {
    const polygon = required([...outlines.values()], definition.pieces.indexOf(piece))
    assert.equal(selfCrosses(polygon), false, `${piece.pieceId} outline must not cross itself`)
    for (const edge of piece.edges) {
      if (edge.neighborPieceId === null) {
        assert.equal(edge.neighborEdgeId, null)
        continue
      }
      assert.notEqual(edge.neighborEdgeId, null)
      const neighbor = pieces.get(edge.neighborPieceId)
      assert.ok(neighbor)
      const opposite = neighbor.edges.find((candidate) => candidate.edgeId === edge.neighborEdgeId)
      assert.ok(opposite)
      assert.equal(opposite.neighborPieceId, piece.pieceId)
      assert.equal(opposite.neighborEdgeId, edge.edgeId)
      const forward = globalPath(piece, edge)
      const back = globalPath(neighbor, opposite)
      assert.deepEqual(back, reversed(forward.start, forward.segments))

      const start = forward.start
      const end = required(forward.segments, forward.segments.length - 1).to
      const ownSite = add(piece.solvedPosition, piece.referencePoint)
      const otherSite = add(neighbor.solvedPosition, neighbor.referencePoint)
      const controls = edge.segments.flatMap((segment) =>
        segment.kind === 'line'
          ? [add(piece.solvedPosition, segment.to)]
          : [
              add(piece.solvedPosition, segment.control1),
              add(piece.solvedPosition, segment.control2),
              add(piece.solvedPosition, segment.to),
            ],
      )
      assert.ok(
        controls.every(
          (value) =>
            pointInTriangle(value, start, end, ownSite) ||
            pointInTriangle(value, start, end, otherSite),
        ),
        `${piece.pieceId}:${edge.edgeId} controls must stay in an owner triangle`,
      )
    }
  }

  const width = definition.imageBounds.max.x - definition.imageBounds.min.x
  const height = definition.imageBounds.max.y - definition.imageBounds.min.y
  for (let gy = 0; gy < 320; gy++)
    for (let gx = 0; gx < 480; gx++) {
      const sample = {
        x: ((gx + 0.37) / 480) * width,
        y: ((gy + 0.61) / 320) * height,
      }
      let hits = 0
      for (const [pieceId, polygon] of outlines) {
        const box = bounds.get(pieceId)
        assert.ok(box)
        if (
          sample.x >= box.minX &&
          sample.x <= box.maxX &&
          sample.y >= box.minY &&
          sample.y <= box.maxY &&
          inside(sample, polygon)
        )
          hits++
      }
      assert.equal(hits, 1, `sample (${gx}, ${gy}) must belong to one piece`)
    }
}

test('mosaic artwork cuts verify object regions, shared curves, tiling, and four-sided placements', () => {
  const board = generate(options)
  const expected = readFileSync(
    new URL('../fixtures/mosaic-60.json', import.meta.url),
    'utf8',
  ).replace(/\r\n/g, '\n')
  assert.equal(`${JSON.stringify(board, null, 2)}\n`, expected)
  const direct = generateMosaicGeometry({
    seed: options.seed,
    identity: 'mosaic-test',
    puzzleId: board.definition.puzzleId,
    columns: options.columns,
    rows: options.rows,
    width: options.width,
    height: options.height,
    artworkId: options.artworkId,
  })

  assert.equal(board.definition.shape.generatorVersion, 'world-jigsaw-grid-12')
  assert.equal(board.definition.pieces.length, 60)
  assert.equal(direct.pieces.length, board.definition.pieces.length)
  assert.deepEqual(
    direct.pieces.map((piece) => piece.pieceId),
    board.definition.pieces.map((piece) => piece.pieceId),
  )
  assert.ok(direct.objectPieceIds.length >= 4)
  assert.equal(direct.artworkApplied, true)
  assert.deepEqual(validateBoard(board.definition, board.snapshot), { valid: true, errors: [] })
  assertMosaicGeometry(board.definition)

  const objectIds = new Set(direct.objectPieceIds)
  const objectPieces = board.definition.pieces.filter((piece) => objectIds.has(piece.pieceId))
  const sunId = required(direct.objectPieceIds, 0)
  const sun = board.definition.pieces.find((piece) => piece.pieceId === sunId)
  assert.ok(sun)
  assert.ok(sun.edges.length >= 8)
  assert.equal(inside({ x: 870000, y: 195000 }, flattened(sun)), true)

  const configuration = ARTWORK_SHAPES[options.artworkId]
  const snappedVertices = new Set(
    objectPieces.flatMap((piece) =>
      piece.edges.map((edge) => {
        const vertex = add(piece.solvedPosition, edge.start)
        return `${vertex.x},${vertex.y}`
      }),
    ),
  )
  for (const peak of configuration.midPeakPoints) {
    const target = {
      x: Math.round(
        (peak.point.x - 0.5) * configuration.sourceAspectRatio * options.height + options.width / 2,
      ),
      y: Math.round(peak.point.y * options.height),
    }
    assert.ok(snappedVertices.has(`${target.x},${target.y}`))
  }
  const mindTrick = configuration.mindTrickPlacement.moveVertex
  const trickTarget = {
    x: Math.round(
      (mindTrick.to.x - 0.5) * configuration.sourceAspectRatio * options.height + options.width / 2,
    ),
    y: Math.round(mindTrick.to.y * options.height),
  }
  assert.ok(snappedVertices.has(`${trickTarget.x},${trickTarget.y}`))

  const groupsByPiece = new Map(board.snapshot.groups.map((group) => [group.pieceIds[0], group]))
  for (const id of objectIds) assert.equal(groupsByPiece.get(id)?.finalPosition, false)
  assert.equal(board.snapshot.groups.filter((group) => group.finalPosition).length, 3)

  const placedBoxes = board.snapshot.groups
    .filter((group) => !group.finalPosition)
    .map((group) => {
      const pieceId = group.pieceIds[0]
      const piece = board.definition.pieces.find((candidate) => candidate.pieceId === pieceId)
      assert.ok(piece)
      return transformedBounds(piece, group.transform.rotation, group.transform.translation)
    })
  for (let index = 0; index < placedBoxes.length; index++)
    for (let otherIndex = index + 1; otherIndex < placedBoxes.length; otherIndex++) {
      const left = required(placedBoxes, index)
      const right = required(placedBoxes, otherIndex)
      assert.ok(
        left.maxX <= right.minX ||
          right.maxX <= left.minX ||
          left.maxY <= right.minY ||
          right.maxY <= left.minY,
        'loose pieces must have non-overlapping bounds',
      )
    }

  const workspace = board.definition.workspace
  const scale = Math.min(
    REVIEW_VIEW.width / (workspace.max.x - workspace.min.x),
    REVIEW_VIEW.height / (workspace.max.y - workspace.min.y),
  )
  const boardPixels = options.width * scale
  assert.ok(boardPixels >= 620 && boardPixels <= 645, `board fit was ${boardPixels}px`)
})

test('cover-cropped artwork coordinates shape the owned fixture and preserve safe grid fallback', () => {
  const cropped = generate({
    ...options,
    width: 1160000,
    height: 800000,
    placedPieces: 0,
  })
  assert.deepEqual(validateBoard(cropped.definition, cropped.snapshot), { valid: true, errors: [] })

  const croppedGeometry = generateMosaicGeometry({
    seed: 'review-60',
    identity: 'cover-crop-test',
    puzzleId: cropped.definition.puzzleId,
    columns: 10,
    rows: 6,
    width: 1160000,
    height: 800000,
    artworkId: 'original-landscape',
  })
  assert.equal(croppedGeometry.artworkApplied, true)
  const croppedObjectIds = new Set(croppedGeometry.objectPieceIds)
  const croppedObjects = cropped.definition.pieces.filter((piece) =>
    croppedObjectIds.has(piece.pieceId),
  )
  const pointKeys = new Set(
    croppedObjects.flatMap((piece) =>
      piece.edges.map((edge) => {
        const vertex = add(piece.solvedPosition, edge.start)
        return `${vertex.x},${vertex.y}`
      }),
    ),
  )
  for (const peak of ARTWORK_SHAPES['original-landscape'].midPeakPoints) {
    const expected = {
      x: Math.round((peak.point.x - 0.5) * 1200000 + 1160000 / 2),
      y: Math.round(peak.point.y * 800000),
    }
    assert.ok(pointKeys.has(`${expected.x},${expected.y}`))
  }

  const unsafe = generate({ ...options, width: 1080000, placedPieces: 0 })
  assert.deepEqual(validateBoard(unsafe.definition, unsafe.snapshot), { valid: true, errors: [] })
  const fallback = generateMosaicGeometry({
    seed: 'review-60',
    identity: 'unsafe-object-test',
    puzzleId: unsafe.definition.puzzleId,
    columns: 10,
    rows: 6,
    width: 1080000,
    height: 800000,
    artworkId: 'original-landscape',
  })
  assert.equal(fallback.artworkApplied, false)
  assert.equal(fallback.objectPieceIds.length, 0)
  assert.equal(fallback.pieces.length, 60)
})

test('mosaic placed count honors every loose piece and rejects more', () => {
  const probe = generate({ ...options, placedPieces: 0 })
  const geometry = generateMosaicGeometry({
    seed: options.seed,
    identity: 'mosaic-test',
    puzzleId: probe.definition.puzzleId,
    columns: options.columns,
    rows: options.rows,
    width: options.width,
    height: options.height,
    artworkId: options.artworkId,
  })
  const loose = probe.definition.pieces.length - geometry.objectPieceIds.length
  const full = generate({ ...options, placedPieces: loose })
  assert.equal(full.snapshot.groups.filter((group) => group.finalPosition).length, loose)
  assert.throws(() => generate({ ...options, placedPieces: loose + 1 }), /placed count exceeds/)
})

test('artwork shape configuration cannot be paired with another image', () => {
  assert.throws(
    () => generate({ ...options, image: 'fixture://hoi-an-generated' }),
    /requires image fixture:\/\/original-landscape/,
  )
})

test('CLI exposes the mosaic layout with its owned artwork configuration', () => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  const output = execFileSync(
    process.execPath,
    [
      cli,
      '--seed',
      options.seed,
      '--columns',
      String(options.columns),
      '--rows',
      String(options.rows),
      '--width',
      String(options.width),
      '--height',
      String(options.height),
      '--image',
      options.image,
      '--placed-pieces',
      String(options.placedPieces),
      '--layout',
      'mosaic',
      '--artwork-id',
      options.artworkId,
    ],
    { encoding: 'utf8' },
  )
  const board = JSON.parse(output)
  assert.equal(board.definition.shape.generatorVersion, 'world-jigsaw-grid-12')
  assert.equal(board.definition.pieces.length, 60)
  assert.deepEqual(validateBoard(board.definition, board.snapshot), { valid: true, errors: [] })
})
