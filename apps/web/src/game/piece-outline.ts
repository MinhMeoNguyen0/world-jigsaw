/* eslint-disable @typescript-eslint/restrict-template-expressions -- SVG path coordinates are numeric. */
import type { Edge, Piece, Point } from '@world-jigsaw/contracts'

// Style the generator's three-cubic grid seam in solved coordinates. Both sides use
// the same center, signed lift and width; walking backwards reverses every cubic.
function roundedTab(edge: Edge, base: Point): string | null {
  const [first, cap, last] = edge.segments
  if (
    !edge.neighborPieceId ||
    edge.segments.length !== 3 ||
    first.kind !== 'cubic' ||
    cap?.kind !== 'cubic' ||
    last?.kind !== 'cubic'
  )
    return null

  const horizontal = edge.start.y === last.to.y
  if (horizontal === (edge.start.x === last.to.x)) return null
  const along = horizontal ? 'x' : 'y'
  const across = horizontal ? 'y' : 'x'
  const span = last.to[along] - edge.start[along]
  const center = base[along] + (last.to[along] + edge.start[along]) / 2
  const baseline = base[across] + edge.start[across]
  const width = cap.to[along] - first.to[along]
  const lift = cap.control1[across] - edge.start[across]
  if (!lift || cap.control2[across] !== cap.control1[across]) return null
  const halfWidth = Math.sign(width) * Math.min(Math.abs(width) / 2, Math.abs(lift) * 1.3)
  const wave = ((first.control1[across] + last.control2[across]) / 2 - edge.start[across]) * 0.2
  const at = (offset: number, height: number) => {
    const u = Math.round(center + offset)
    const v = Math.round(baseline + height)
    return horizontal ? `${u} ${v}` : `${v} ${u}`
  }
  const neck = halfWidth * 0.23
  const head = halfWidth * 0.46
  return (
    ` C ${at(-span * 0.32, wave)} ${at(-head, -wave)} ${at(-neck, lift * 0.1)}` +
    ` C ${at(-neck * 0.45, lift * 0.24)} ${at(-head, lift * 0.35)} ${at(-head, lift * 0.62)}` +
    ` C ${at(-head, lift * 1.12)} ${at(head, lift * 1.12)} ${at(head, lift * 0.62)}` +
    ` C ${at(head, lift * 0.35)} ${at(neck * 0.45, lift * 0.24)} ${at(neck, lift * 0.1)}` +
    ` C ${at(head, -wave)} ${at(span * 0.32, wave)} ${at(span / 2, 0)}`
  )
}

export function outline(piece: Piece, gridTabs: boolean): string {
  const base = piece.solvedPosition
  const absolute = (p: Point) => `${base.x + p.x} ${base.y + p.y}`
  let path = `M ${absolute(piece.edges[0].start)}`
  for (const edge of piece.edges) {
    const tab = gridTabs && roundedTab(edge, base)
    if (tab) {
      path += tab
      continue
    }
    for (const segment of edge.segments) {
      path +=
        segment.kind === 'line'
          ? ` L ${absolute(segment.to)}`
          : ` C ${absolute(segment.control1)} ${absolute(segment.control2)} ${absolute(segment.to)}`
    }
  }
  return `${path} Z`
}
