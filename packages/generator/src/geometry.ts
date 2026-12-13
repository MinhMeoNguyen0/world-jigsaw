import type { ContourSegment, Point } from '@world-jigsaw/contracts'

export const point = (x: number, y: number): Point => ({ x, y })
export const add = (left: Point, right: Point): Point => point(left.x + right.x, left.y + right.y)
export const sub = (left: Point, right: Point): Point => point(left.x - right.x, left.y - right.y)

export function reverseContour(
  start: Point,
  segments: readonly ContourSegment[],
): { start: Point; segments: ContourSegment[] } {
  const starts = [start, ...segments.map((segment) => segment.to)]
  return {
    start: starts[starts.length - 1],
    segments: segments
      .map((segment, index) =>
        segment.kind === 'line'
          ? { kind: 'line' as const, to: starts[index] }
          : {
              kind: 'cubic' as const,
              control1: segment.control2,
              control2: segment.control1,
              to: starts[index],
            },
      )
      .reverse(),
  }
}
