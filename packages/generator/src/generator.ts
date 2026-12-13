import { classicSeam } from './classic-tab.ts'
import { ARTWORK_SHAPES, isArtworkId, type ArtworkId } from './artwork-shapes.ts'
import { packFourSides } from './four-sided-layout.ts'
import { generateMosaicGeometry } from './mosaic-generator.ts'
import { ribbonJunction, ribbonSeam } from './offset-ribbon.ts'
import { canonicalJson, checksum, digest, uuid } from './identity.ts'
export { canonicalJson, checksum } from './identity.ts'
import type {
  ContourSegment,
  Definition,
  Edge,
  Group,
  Piece,
  Point,
  Snapshot,
} from '@world-jigsaw/contracts'

/** Versioned inputs: changing the algorithm requires a new generatorVersion. */
export interface Options {
  seed: string
  columns: number
  rows: number
  width: number
  height: number
  image: string
  artworkId?: ArtworkId
  definitionVersion?: number
  placedPieces?: number
  layout?:
    | 'tray'
    | 'surround'
    | 'balanced'
    | 'expanded'
    | 'compact'
    | 'offset-ribbon'
    | 'classic'
    | 'mosaic'
}
export interface GeneratedBoard {
  definition: Definition
  snapshot: Snapshot
}
const VERSION = 'world-jigsaw-grid-3'
const SURROUND_VERSION = 'world-jigsaw-grid-6'
const BALANCED_VERSION = 'world-jigsaw-grid-7'
const EXPANDED_VERSION = 'world-jigsaw-grid-8'
const COMPACT_VERSION = 'world-jigsaw-grid-9'
const point = (x: number, y: number): Point => ({ x, y })
const add = (a: Point, b: Point): Point => point(a.x + b.x, a.y + b.y)
const sub = (a: Point, b: Point): Point => point(a.x - b.x, a.y - b.y)

// Shared edge is built once in solved coordinates; its neighbor reverses the exact curve.
function seam(start: Point, end: Point, key: string, depth: number): ContourSegment[] {
  const dx = end.x - start.x,
    dy = end.y - start.y
  const sign = parseInt(digest(key).slice(0, 2), 16) % 2 ? 1 : -1
  const at = (along: number, normal: number): Point =>
    point(
      Math.round(start.x + dx * along - Math.sign(dy) * normal * sign),
      Math.round(start.y + dy * along + Math.sign(dx) * normal * sign),
    )
  // 340 permille neck width, 100 permille depth, 60 permille shoulder wave.
  return [
    {
      kind: 'cubic',
      control1: at(0.12, depth * 0.8),
      control2: at(0.25, depth * 0.8),
      to: at(0.33, 0),
    },
    {
      kind: 'cubic',
      control1: at(0.32, (depth * 4) / 3),
      control2: at(0.68, (depth * 4) / 3),
      to: at(0.67, 0),
    },
    { kind: 'cubic', control1: at(0.75, depth * 0.8), control2: at(0.88, depth * 0.8), to: end },
  ]
}
function reverse(
  start: Point,
  segments: ContourSegment[],
): { start: Point; segments: ContourSegment[] } {
  const starts = [start, ...segments.map((segment) => segment.to)]
  return {
    start: starts[starts.length - 1],
    segments: segments
      .map((segment, i) =>
        segment.kind === 'line'
          ? { kind: 'line' as const, to: starts[i] }
          : {
              kind: 'cubic' as const,
              control1: segment.control2,
              control2: segment.control1,
              to: starts[i],
            },
      )
      .reverse(),
  }
}
function localize(p: Point, origin: Point): Point {
  return sub(p, origin)
}
function localSegments(segments: ContourSegment[], origin: Point): Edge['segments'] {
  return segments.map((s) =>
    s.kind === 'line'
      ? { kind: 'line' as const, to: localize(s.to, origin) }
      : {
          kind: 'cubic' as const,
          control1: localize(s.control1, origin),
          control2: localize(s.control2, origin),
          to: localize(s.to, origin),
        },
  ) as Edge['segments']
}

export function generate(options: Options): GeneratedBoard {
  const { seed, columns, rows, width, height, image } = options
  const layout = options.layout ?? 'classic'
  const ribbon = layout === 'offset-ribbon'
  const classic = layout === 'classic'
  const mosaic = layout === 'mosaic'
  const compact = layout === 'compact' || ribbon || classic || mosaic
  const expanded = layout === 'expanded'
  const surroundLayout = layout !== 'tray'
  const generatorVersion = {
    tray: VERSION,
    surround: SURROUND_VERSION,
    balanced: BALANCED_VERSION,
    expanded: EXPANDED_VERSION,
    compact: COMPACT_VERSION,
    'offset-ribbon': 'world-jigsaw-grid-10',
    classic: 'world-jigsaw-grid-11',
    mosaic: 'world-jigsaw-grid-12',
  }[layout]
  const version = options.definitionVersion ?? (ribbon ? 2 : 1),
    placed = options.placedPieces ?? 0
  if (
    typeof seed !== 'string' ||
    seed.length < 1 ||
    seed.length > 128 ||
    Array.from(seed).some(
      (c) => c.length === 1 && c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdfff,
    )
  )
    throw new Error('seed must be 1–128 non-surrogate characters')
  if (
    typeof image !== 'string' ||
    image.length < 1 ||
    image.length > 2048 ||
    Array.from(image).some(
      (c) => c.length === 1 && c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdfff,
    )
  )
    throw new Error('image must be 1–2048 non-surrogate characters')
  if (
    ![columns, rows, width, height, version, placed].every(Number.isSafeInteger) ||
    columns < 1 ||
    rows < 1 ||
    columns * rows > 80 ||
    width < columns * 1000 ||
    height < rows * 1000 ||
    width > 10000000 ||
    height > 10000000 ||
    version < 0 ||
    placed < 0 ||
    placed > columns * rows
  )
    throw new Error('invalid grid, dimensions, definition version or placed count')
  if (
    options.artworkId !== undefined &&
    (typeof options.artworkId !== 'string' || !isArtworkId(options.artworkId) || !mosaic)
  )
    throw new Error('artworkId must name a configured artwork and use the mosaic layout')
  if (
    options.artworkId !== undefined &&
    options.image !== ARTWORK_SHAPES[options.artworkId].imageUri
  )
    throw new Error(
      `artworkId ${options.artworkId} requires image ${ARTWORK_SHAPES[options.artworkId].imageUri}`,
    )
  const identity = canonicalJson({
    generatorVersion,
    seed,
    columns,
    rows,
    width,
    height,
    image,
    version,
    ...(mosaic ? { artworkId: options.artworkId ?? null } : {}),
  })
  const puzzleId = uuid(`puzzle:${identity}`)
  const pieceId = (r: number, c: number) => uuid(`${puzzleId}:piece:${r}:${c}`)
  let mosaicGeometry = mosaic
    ? generateMosaicGeometry({
        seed,
        identity,
        puzzleId,
        columns,
        rows,
        width,
        height,
        artworkId: options.artworkId,
      })
    : null
  const xs = Array.from({ length: columns + 1 }, (_, c) => Math.round((width * c) / columns))
  const ys = Array.from({ length: rows + 1 }, (_, r) => Math.round((height * r) / rows))
  const cellSize = Math.min(width / columns, height / rows)
  const depth = Math.round(cellSize * 0.1)
  const jitter = Math.min(cellSize * 0.1, (cellSize - 1000) / 2)
  const corners = ys.map((y, r) =>
    xs.map((x, c) =>
      ribbon
        ? ribbonJunction(
            `${identity}:corner:${r}:${c}`,
            x,
            y,
            c > 0 && c < columns ? jitter : 0,
            r > 0 && r < rows ? jitter : 0,
          )
        : point(x, y),
    ),
  )
  const center = (r: number, c: number) =>
    point(xs[c] + Math.round((xs[c + 1] - xs[c]) / 2), ys[r] + Math.round((ys[r + 1] - ys[r]) / 2))
  const shared = new Map<string, ContourSegment[]>()
  let maxRadius = 0
  let pieces: Piece[] = mosaicGeometry?.pieces ?? []
  for (let r = 0; !mosaic && r < rows; r++)
    for (let c = 0; c < columns; c++) {
      const origin = point(xs[c], ys[r])
      const reference = center(r, c)
      const specs: [string, Point, Point, number, number, string, boolean][] = [
        ['top', corners[r][c], corners[r][c + 1], r - 1, c, 'bottom', false],
        ['right', corners[r][c + 1], corners[r + 1][c + 1], r, c + 1, 'left', false],
        ['bottom', corners[r + 1][c], corners[r + 1][c + 1], r + 1, c, 'top', true],
        ['left', corners[r][c], corners[r + 1][c], r, c - 1, 'right', true],
      ]
      const edges = specs.map(([edgeId, start, end, nr, nc, neighborEdgeId, backwards]) => {
        const inside = nr >= 0 && nr < rows && nc >= 0 && nc < columns
        const key = `${identity}:${edgeId === 'top' || edgeId === 'bottom' ? `h:${edgeId === 'top' ? r : r + 1}:${c}` : `v:${r}:${edgeId === 'left' ? c : c + 1}`}`
        let segments = shared.get(key)
        if (!segments) {
          segments = !inside
            ? [{ kind: 'line', to: end }]
            : classic
              ? classicSeam(start, end, key, [reference, center(nr, nc)])
              : ribbon
                ? ribbonSeam(start, end, key, [reference, center(nr, nc)])
                : seam(start, end, key, depth)
          if (inside) shared.set(key, segments)
        }
        if (ribbon || classic) {
          // At any quarter turn the entire cubic fits within this control hull.
          for (const segment of segments) {
            const hull =
              segment.kind === 'line'
                ? [start, segment.to]
                : [start, segment.control1, segment.control2, segment.to]
            for (const p of hull)
              maxRadius = Math.max(
                maxRadius,
                Math.abs(p.x - reference.x),
                Math.abs(p.y - reference.y),
              )
          }
        }
        const path = backwards ? reverse(start, segments) : { start, segments }
        return {
          edgeId,
          neighborPieceId: inside ? pieceId(nr, nc) : null,
          neighborEdgeId: inside ? neighborEdgeId : null,
          start: localize(path.start, origin),
          segments: localSegments(path.segments, origin),
        }
      }) as Piece['edges']
      pieces.push({
        pieceId: pieceId(r, c),
        solvedPosition: origin,
        edges,
        referencePoint: sub(reference, origin),
      })
    }
  const margin = Math.max(width, height, 100000)
  const trayStep = Math.ceil(Math.max(width / columns, height / rows) * 2.5)
  const trayColumns = Math.ceil(Math.sqrt(pieces.length))
  const trayRows = Math.ceil(pieces.length / trayColumns)
  const trayX = width + margin
  // The new layout is authored once in the snapshot, so every client sees the same positions.
  const surround: Point[] = []
  const step = Math.ceil(
    Math.max(
      Math.max(width / columns, height / rows) * (compact ? 1.55 : 1.8),
      // Two centers may jitter towards each other by a total of 12% of a step.
      (2 * maxRadius + 2) / 0.88,
    ),
  )
  // Classic boards keep only a narrow working margin around the image.
  const marginX = Math.round(width * (classic || mosaic ? 0.04 : expanded ? 0.65 : 0.35)),
    marginY = Math.round(height * (classic || mosaic ? 0.04 : expanded ? 0.65 : 0.3666666667))
  const halfX = Math.ceil((width / 2 + marginX) / step),
    halfY = Math.max(
      Math.ceil((height / 2 + marginY) / step),
      layout === 'balanced' || expanded ? halfX : 0,
    )
  if (classic) {
    const spacing = Math.ceil(Math.max(width / columns, height / rows) * 1.35)
    for (let i = 0; i < pieces.length; i++) {
      const slot = Math.floor(i / 2),
        row = slot % rows,
        column = Math.floor(slot / rows)
      surround.push(
        point(
          Math.round(i % 2 === 0 ? -spacing * (column + 0.75) : width + spacing * (column + 0.75)),
          Math.round(height / 2 + (((row + 0.5 - rows / 2) * height) / rows) * 1.24),
        ),
      )
    }
  }
  let ring = 1
  while (!mosaic && surround.length < pieces.length) {
    const x = halfX + ring,
      y = halfY + ring
    const top: Point[] = [],
      right: Point[] = [],
      bottom: Point[] = [],
      left: Point[] = []
    for (let dx = -x; dx < x; dx++) top.push(point(dx, -y))
    for (let dy = -y; dy < y; dy++) right.push(point(x, dy))
    for (let dx = x; dx > -x; dx--) bottom.push(point(dx, y))
    for (let dy = y; dy > -y; dy--) left.push(point(-x, dy))
    const sides = [top, right, bottom, left]
    for (const side of sides)
      side.sort((a, b) =>
        digest(`${identity}:scatter:${a.x}:${a.y}`).localeCompare(
          digest(`${identity}:scatter:${b.x}:${b.y}`),
        ),
      )
    for (let i = 0; i < Math.max(top.length, right.length, bottom.length, left.length); i++)
      for (const side of sides)
        if (side[i] && surround.length < pieces.length) {
          const hash = digest(`${identity}:offset:${side[i].x}:${side[i].y}`)
          const jitter = (offset: number) =>
            (parseInt(hash.slice(offset, offset + 8), 16) / 0xffffffff - 0.5) * step * 0.12
          surround.push(
            point(
              Math.round(width / 2 + side[i].x * step + jitter(0)),
              Math.round(height / 2 + side[i].y * step + jitter(8)),
            ),
          )
        }
    ring++
  }
  const workspacePadding = classic ? Math.ceil(maxRadius + cellSize * 0.12) : step
  let fourSidedLayout: ReturnType<typeof packFourSides> | null = null
  if (mosaic) {
    try {
      fourSidedLayout = packFourSides({ pieces, seed, width, height })
    } catch (error) {
      if (!mosaicGeometry?.artworkApplied || !options.artworkId) throw error
      mosaicGeometry = generateMosaicGeometry({
        seed,
        identity,
        puzzleId,
        columns,
        rows,
        width,
        height,
      })
      pieces = mosaicGeometry.pieces
      fourSidedLayout = packFourSides({ pieces, seed, width, height })
    }
  }
  const workspace =
    fourSidedLayout?.workspace ??
    (surroundLayout
      ? {
          min: point(
            Math.min(0, ...surround.map((p) => p.x)) - workspacePadding,
            Math.min(0, ...surround.map((p) => p.y)) - workspacePadding,
          ),
          max: point(
            Math.max(width, ...surround.map((p) => p.x)) + workspacePadding,
            Math.max(height, ...surround.map((p) => p.y)) + workspacePadding,
          ),
        }
      : {
          min: point(-margin, -margin),
          max: point(
            trayX + (trayColumns + 1) * trayStep,
            Math.max(height + margin, (trayRows + 1) * trayStep),
          ),
        })
  const base: Omit<Definition, 'checksum'> = {
    schemaVersion: 1,
    puzzleId,
    definitionVersion: version,
    image,
    pieces: pieces as Definition['pieces'],
    imageBounds: { min: point(0, 0), max: point(width, height) },
    playSurface: surroundLayout
      ? { min: point(-marginX, -marginY), max: point(width + marginX, height + marginY) }
      : { min: point(0, 0), max: point(width, height) },
    workspace,
    shape: {
      generatorVersion,
      seed,
      tabDepthPermille: mosaic ? 230 : ribbon ? 235 : 100,
      tabWidthPermille: mosaic ? 230 : ribbon ? 325 : 340,
      edgeWavePermille: mosaic ? 40 : ribbon ? 80 : 60,
    },
  }
  const definition: Definition = { ...base, checksum: checksum(base) }
  const looseObjectPieces = new Set(mosaicGeometry?.objectPieceIds ?? [])
  let initiallyPlaced = 0
  const groups: Group[] = pieces.map((piece, i) => {
    const packed = fourSidedLayout?.placements[i]
    const angle =
      packed?.rotation ??
      (parseInt(digest(`${identity}:rotation:${i}`).slice(0, 8), 16) % 4) * 90000
    const rad = (angle * Math.PI) / 180000
    const ref = add(piece.solvedPosition, piece.referencePoint)
    const translation =
      packed?.translation ??
      (() => {
        const target = surroundLayout
          ? surround[i]
          : point(
              trayX + ((i % trayColumns) + 1) * trayStep,
              (Math.floor(i / trayColumns) + 1) * trayStep,
            )
        if (!target) throw new Error(`missing placement for piece ${i}`)
        return point(
          Math.round(target.x - (Math.cos(rad) * ref.x - Math.sin(rad) * ref.y)),
          Math.round(target.y - (Math.sin(rad) * ref.x + Math.cos(rad) * ref.y)),
        )
      })()
    const isPlaced =
      (!mosaicGeometry?.objectPiecesLoose || !looseObjectPieces.has(piece.pieceId)) &&
      initiallyPlaced < placed
    if (isPlaced) initiallyPlaced++
    return {
      groupId: uuid(`${puzzleId}:group:${i}`),
      revision: 0,
      pieceIds: [piece.pieceId],
      transform: isPlaced
        ? { translation: point(0, 0), rotation: 0 }
        : { translation, rotation: angle },
      finalPosition: isPlaced,
    }
  })
  return {
    definition,
    snapshot: {
      schemaVersion: 1,
      puzzleId,
      definitionVersion: version,
      boardVersion: 0,
      groups: groups as Snapshot['groups'],
    },
  }
}
