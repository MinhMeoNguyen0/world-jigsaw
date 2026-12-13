import type { Piece, Point, Rect } from '@world-jigsaw/contracts'
import { digest } from './identity.ts'

const GAP = 15_000
const EDGE = 26_000
const MARGIN = 60_000
const REVIEW_VIEW = { width: 1440, height: 783 }

interface Box {
  min: Point
  max: Point
  width: number
  height: number
}

interface Choice {
  turn: number
  box: Box
}

export interface FourSidedPlacement {
  translation: Point
  rotation: number
}

export interface FourSidedLayout {
  placements: FourSidedPlacement[]
  workspace: Rect
}

interface LayoutInput {
  pieces: readonly Piece[]
  seed: string
  width: number
  height: number
}

interface PlannedLayout {
  placements: (FourSidedPlacement | undefined)[]
  workspace: Rect
  boardPixels: number
}

const point = (x: number, y: number): Point => ({ x, y })
const globalPoint = (origin: Point, local: Point): Point =>
  point(origin.x + local.x, origin.y + local.y)

function turnPoint(value: Point, turn: number): Point {
  switch (turn) {
    case 0:
      return point(value.x, value.y)
    case 1:
      return point(-value.y, value.x)
    case 2:
      return point(-value.x, -value.y)
    case 3:
      return point(value.y, -value.x)
    default:
      throw new Error('unsupported quarter turn')
  }
}

function required<T>(values: readonly (T | undefined)[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`missing layout value at ${index}`)
  return value
}

function controlPoints(piece: Piece): Point[] {
  const origin = piece.solvedPosition
  const points: Point[] = []
  for (const edge of piece.edges) {
    points.push(globalPoint(origin, edge.start))
    for (const segment of edge.segments) {
      if (segment.kind === 'cubic')
        points.push(globalPoint(origin, segment.control1), globalPoint(origin, segment.control2))
      points.push(globalPoint(origin, segment.to))
    }
  }
  return points
}

function boxForTurn(points: readonly Point[], reference: Point, turn: number): Box {
  const rotated = points.map((value) =>
    turnPoint(point(value.x - reference.x, value.y - reference.y), turn),
  )
  const xs = rotated.map((value) => value.x)
  const ys = rotated.map((value) => value.y)
  const min = point(Math.min(...xs), Math.min(...ys))
  const max = point(Math.max(...xs), Math.max(...ys))
  return { min, max, width: max.x - min.x, height: max.y - min.y }
}

function pieceBoxes(pieces: readonly Piece[]): Box[][] {
  return pieces.map((piece) => {
    const reference = globalPoint(piece.solvedPosition, piece.referencePoint)
    const points = controlPoints(piece)
    return [0, 1, 2, 3].map((turn) => boxForTurn(points, reference, turn))
  })
}

function choose(
  pieceIndex: number,
  narrow: 'width' | 'height',
  boxes: readonly Box[][],
  seed: string,
): Choice {
  const rotations = required(boxes, pieceIndex)
  const smallest = Math.min(...rotations.map((box) => box[narrow]))
  const ties = rotations.flatMap((box, turn) => (box[narrow] === smallest ? [turn] : []))
  const digestValue = digest(`${seed}:turn:${pieceIndex}`)
  const tieIndex = Number.parseInt(digestValue.slice(0, 8), 16) % ties.length
  const turn = required(ties, tieIndex)
  return { turn, box: required(rotations, turn) }
}

function bands(total: number, count: number): number[] | null {
  if (count < 1 || total < count) return null
  const smaller = Math.floor(total / count)
  const remainder = total % count
  return Array.from({ length: count }, (_, index) => smaller + Number(index < remainder))
}

function bandCandidates(pieceCount: number): [number[], number[]][] {
  const half = pieceCount / 2
  const candidates: [number[], number[]][] = []
  const seen = new Set<string>()
  for (let sideCount = 1; sideCount < half; sideCount++)
    for (let columnBands = 1; columnBands <= Math.min(5, sideCount); columnBands++)
      for (let rowBands = 1; rowBands <= Math.min(5, half - sideCount); rowBands++) {
        const columns = bands(sideCount, columnBands)
        const rows = bands(half - sideCount, rowBands)
        if (!columns || !rows) continue
        const key = `${columns.join(',')}|${rows.join(',')}`
        if (seen.has(key)) continue
        seen.add(key)
        candidates.push([columns, rows])
      }
  return candidates
}

function groups(
  indexes: readonly number[],
  sizes: readonly number[],
  narrow: 'width' | 'height',
  choices: readonly (Choice | undefined)[],
): number[][] | null {
  const sorted = [...indexes].sort((left, right) => {
    const leftChoice = choices[left]
    const rightChoice = choices[right]
    if (!leftChoice || !rightChoice) throw new Error('missing chosen piece orientation')
    return rightChoice.box[narrow] - leftChoice.box[narrow]
  })
  const result: number[][] = []
  let offset = 0
  for (const size of sizes) {
    const group = sorted.slice(offset, offset + size)
    if (group.length !== size) return null
    result.push(group)
    offset += size
  }
  return offset === sorted.length ? result : null
}

function workspaceFor(
  placements: readonly (FourSidedPlacement | undefined)[],
  choices: readonly (Choice | undefined)[],
  pieces: readonly Piece[],
  width: number,
  height: number,
): Rect | null {
  const xs = [0, width]
  const ys = [0, height]
  for (let index = 0; index < pieces.length; index++) {
    const placement = placements[index]
    const choice = choices[index]
    if (!placement || !choice) continue
    const piece = pieces[index]
    if (!piece) return null
    const reference = globalPoint(piece.solvedPosition, piece.referencePoint)
    const transformedReference = turnPoint(reference, placement.rotation / 90_000)
    const target = point(
      transformedReference.x + placement.translation.x,
      transformedReference.y + placement.translation.y,
    )
    xs.push(target.x + choice.box.min.x, target.x + choice.box.max.x)
    ys.push(target.y + choice.box.min.y, target.y + choice.box.max.y)
  }
  return {
    min: point(Math.round(Math.min(...xs)) - MARGIN, Math.round(Math.min(...ys)) - MARGIN),
    max: point(Math.round(Math.max(...xs)) + MARGIN, Math.round(Math.max(...ys)) + MARGIN),
  }
}

function placementsDoNotOverlap(
  placements: readonly (FourSidedPlacement | undefined)[],
  choices: readonly (Choice | undefined)[],
  pieces: readonly Piece[],
): boolean {
  const placedBoxes = placements.flatMap((placement, index) => {
    const choice = choices[index]
    const piece = pieces[index]
    if (!placement || !choice || !piece) return []
    const reference = globalPoint(piece.solvedPosition, piece.referencePoint)
    const target = point(
      turnPoint(reference, placement.rotation / 90_000).x + placement.translation.x,
      turnPoint(reference, placement.rotation / 90_000).y + placement.translation.y,
    )
    return [
      {
        minX: target.x + choice.box.min.x,
        minY: target.y + choice.box.min.y,
        maxX: target.x + choice.box.max.x,
        maxY: target.y + choice.box.max.y,
      },
    ]
  })
  return placedBoxes.every((left, index) =>
    placedBoxes
      .slice(index + 1)
      .every(
        (right) =>
          left.maxX <= right.minX ||
          right.maxX <= left.minX ||
          left.maxY <= right.minY ||
          right.maxY <= left.minY,
      ),
  )
}

function completePlacements(
  placements: readonly (FourSidedPlacement | undefined)[],
): FourSidedPlacement[] | null {
  const complete: FourSidedPlacement[] = []
  for (const placement of placements) {
    if (!placement) return null
    complete.push(placement)
  }
  return complete
}

function score(width: number, height: number, workspace: Rect): number {
  const workspaceWidth = workspace.max.x - workspace.min.x
  const workspaceHeight = workspace.max.y - workspace.min.y
  const scale = Math.min(REVIEW_VIEW.width / workspaceWidth, REVIEW_VIEW.height / workspaceHeight)
  return width * scale
}

function planEven(
  indexes: readonly number[],
  columns: readonly number[],
  rows: readonly number[],
  input: LayoutInput,
  boxes: readonly Box[][],
): PlannedLayout | null {
  const sideCount = 2 * columns.reduce((sum, value) => sum + value, 0)
  if (sideCount + 2 * rows.reduce((sum, value) => sum + value, 0) !== indexes.length) return null

  const ordered = [...indexes].sort((left, right) => {
    const leftBox = required(required(boxes, left), 0)
    const rightBox = required(required(boxes, right), 0)
    const areaDelta = rightBox.width * rightBox.height - leftBox.width * leftBox.height
    return areaDelta || left - right
  })
  const choices: (Choice | undefined)[] = Array.from({ length: input.pieces.length })
  const sidePieces: number[][] = [[], []]
  for (const [at, index] of ordered.slice(0, sideCount).entries()) {
    choices[index] = choose(index, 'width', boxes, input.seed)
    required(sidePieces, at % 2).push(index)
  }
  const rowPieces: number[][] = [[], []]
  for (const [at, index] of ordered.slice(sideCount).entries()) {
    choices[index] = choose(index, 'height', boxes, input.seed)
    required(rowPieces, at % 2).push(index)
  }

  const placements: (FourSidedPlacement | undefined)[] = Array.from({ length: input.pieces.length })
  const columnFrames: { width: number; from: number; to: number }[][] = [[], []]
  for (const [side, indexesOnSide] of sidePieces.entries()) {
    const sideGroups = groups(indexesOnSide, columns, 'width', choices)
    if (!sideGroups) return null
    let cursor = EDGE
    for (const group of sideGroups) {
      const groupChoices = group.map((index) => required(choices, index))
      const columnWidth = Math.max(...groupChoices.map((choice) => choice.box.width))
      const columnHeight =
        groupChoices.reduce((sum, choice) => sum + choice.box.height, 0) + GAP * (group.length - 1)
      let y = input.height / 2 - columnHeight / 2
      const near = cursor
      const far = cursor + columnWidth
      for (const index of group) {
        const choice = required(choices, index)
        const left = side === 0 ? -far : input.width + near
        const center = left + columnWidth / 2
        const target = point(center - choice.box.min.x - choice.box.width / 2, y - choice.box.min.y)
        placements[index] = placementForReference(
          required(input.pieces, index),
          choice.turn,
          target,
        )
        y += choice.box.height + GAP
      }
      required(columnFrames, side).push({
        width: far,
        from: input.height / 2 - columnHeight / 2 - GAP,
        to: input.height / 2 + columnHeight / 2 + GAP,
      })
      cursor = far + GAP
    }
  }

  for (const [side, indexesOnSide] of rowPieces.entries()) {
    const rowGroups = groups(indexesOnSide, rows, 'height', choices)
    if (!rowGroups) return null
    let cursor = EDGE
    for (const group of rowGroups) {
      const groupChoices = group.map((index) => required(choices, index))
      const rowHeight = Math.max(...groupChoices.map((choice) => choice.box.height))
      const rowWidth =
        groupChoices.reduce((sum, choice) => sum + choice.box.width, 0) + GAP * (group.length - 1)
      const from = cursor
      const to = cursor + rowHeight
      const shared = columnFrames.some((frames) =>
        frames.some((frame) => frame.from < to && frame.to > from),
      )
      const reach = Math.max(
        0,
        ...columnFrames.flatMap((frames) => frames.map((frame) => frame.width)),
      )
      const allowed = input.width + 2 * (shared ? EDGE - GAP : reach - GAP)
      if (rowWidth > allowed) return null

      let x = input.width / 2 - rowWidth / 2
      for (const index of group) {
        const choice = required(choices, index)
        const y = side === 0 ? -to : input.height + from
        const target = point(x - choice.box.min.x, y - choice.box.min.y)
        placements[index] = placementForReference(
          required(input.pieces, index),
          choice.turn,
          target,
        )
        x += choice.box.width + GAP
      }
      cursor = to + GAP
    }
  }

  if (!placementsDoNotOverlap(placements, choices, input.pieces)) return null
  if (indexes.some((index) => placements[index] === undefined)) return null
  const workspace = workspaceFor(placements, choices, input.pieces, input.width, input.height)
  if (!workspace) return null
  return {
    placements,
    workspace,
    boardPixels: score(input.width, input.height, workspace),
  }
}

function placementForReference(piece: Piece, turn: number, target: Point): FourSidedPlacement {
  const reference = globalPoint(piece.solvedPosition, piece.referencePoint)
  const transformed = turnPoint(reference, turn)
  return {
    translation: point(Math.round(target.x - transformed.x), Math.round(target.y - transformed.y)),
    rotation: turn * 90_000,
  }
}

function extraTopPiece(
  index: number,
  layout: PlannedLayout,
  input: LayoutInput,
  boxes: readonly Box[][],
): PlannedLayout | null {
  const choice = choose(index, 'height', boxes, input.seed)
  const top = layout.workspace.min.y + MARGIN
  const target = point(
    input.width / 2 - choice.box.min.x - choice.box.width / 2,
    top - GAP - choice.box.height - choice.box.min.y,
  )
  const placements = [...layout.placements]
  placements[index] = placementForReference(required(input.pieces, index), choice.turn, target)
  const choices: (Choice | undefined)[] = Array.from({ length: input.pieces.length })
  for (const [pieceIndex, placement] of placements.entries()) {
    if (pieceIndex === index) choices[pieceIndex] = choice
    else {
      const existing = required(layout.placements, pieceIndex)
      const turn = existing.rotation / 90_000
      choices[pieceIndex] = { turn, box: required(required(boxes, pieceIndex), turn) }
    }
  }
  const workspace = workspaceFor(placements, choices, input.pieces, input.width, input.height)
  const complete = completePlacements(placements)
  if (!workspace || !complete || !placementsDoNotOverlap(placements, choices, input.pieces))
    return null
  return {
    placements: complete,
    workspace,
    boardPixels: score(input.width, input.height, workspace),
  }
}

function smallLayout(input: LayoutInput, boxes: readonly Box[][]): PlannedLayout {
  const placements: FourSidedPlacement[] = []
  const choices: Choice[] = []
  for (const [index, piece] of input.pieces.entries()) {
    const narrow = index === 1 || index === 2 ? 'width' : 'height'
    const choice = choose(index, narrow, boxes, input.seed)
    choices.push(choice)
    const target =
      index === 0
        ? point(input.width / 2, -GAP - choice.box.height - choice.box.min.y)
        : index === 1
          ? point(-GAP - choice.box.width - choice.box.min.x, input.height / 2)
          : index === 2
            ? point(input.width + GAP - choice.box.min.x, input.height / 2)
            : point(input.width / 2, input.height + GAP - choice.box.min.y)
    placements.push(placementForReference(piece, choice.turn, target))
  }
  const workspace = workspaceFor(placements, choices, input.pieces, input.width, input.height)
  if (!workspace || !placementsDoNotOverlap(placements, choices, input.pieces))
    throw new Error('could not place small four-sided layout')
  return { placements, workspace, boardPixels: score(input.width, input.height, workspace) }
}

export function packFourSides(input: LayoutInput): FourSidedLayout {
  const boxes = pieceBoxes(input.pieces)
  if (input.pieces.length < 4) {
    const layout = smallLayout(input, boxes)
    const placements = completePlacements(layout.placements)
    if (!placements) throw new Error('could not complete small four-sided layout')
    return { placements, workspace: layout.workspace }
  }

  const pieceCount = input.pieces.length
  const evenCount = pieceCount - (pieceCount % 2)
  const order = input.pieces
    .map((_, index) => index)
    .sort((left, right) => {
      const leftBox = required(required(boxes, left), 0)
      const rightBox = required(required(boxes, right), 0)
      const areaDelta = rightBox.width * rightBox.height - leftBox.width * leftBox.height
      return areaDelta || left - right
    })
  const pairedIndexes = order.slice(0, evenCount)
  const extraIndex = order[evenCount]
  let best: PlannedLayout | null = null
  for (const [columns, rows] of bandCandidates(evenCount)) {
    const candidate = planEven(pairedIndexes, columns, rows, input, boxes)
    if (!candidate) continue
    const complete =
      extraIndex === undefined ? candidate : extraTopPiece(extraIndex, candidate, input, boxes)
    if (complete && (!best || complete.boardPixels > best.boardPixels)) best = complete
  }
  if (!best) throw new Error(`could not pack ${pieceCount} pieces around all four sides`)
  const placements = completePlacements(best.placements)
  if (!placements) throw new Error(`could not complete ${pieceCount}-piece four-sided layout`)
  return { placements, workspace: best.workspace }
}
