import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Independent arithmetic for shared snap vectors; the game server uses sampled contour bounds.
const fixture = JSON.parse(
  readFileSync(new URL('../v1/fixtures/local-geometry-v1.json', import.meta.url)),
)
const rotate = ({ x, y }, angle) => {
  switch (angle) {
    case 0:
      return { x, y }
    case 90000:
      return { x: -y, y: x }
    case 180000:
      return { x: -x, y: -y }
    case 270000:
      return { x: y, y: -x }
    default:
      throw new Error('not a quarter turn')
  }
}
const point = (p, transform) => {
  const r = rotate(p, transform.rotation)
  return { x: r.x + transform.translation.x, y: r.y + transform.translation.y }
}
test('local geometry square snap vectors use reciprocal neighbors and inclusive displacement', () => {
  for (const example of fixture.snapCases) {
    const moving = fixture.pieces[example.moving],
      target = fixture.pieces[example.target]
    const adjacent = moving.edges.some(
      (edge) =>
        edge.neighborPieceId === target.pieceId &&
        target.edges.some(
          (back) =>
            back.edgeId === edge.neighborEdgeId &&
            back.neighborPieceId === moving.pieceId &&
            back.neighborEdgeId === edge.edgeId,
        ),
    )
    const reference = {
      x: moving.solvedPosition.x + moving.referencePoint.x,
      y: moving.solvedPosition.y + moving.referencePoint.y,
    }
    const a = point(reference, example.movingTransform),
      b = point(reference, example.targetTransform)
    const allowed =
      adjacent &&
      example.movingTransform.rotation === example.targetTransform.rotation &&
      Math.hypot(a.x - b.x, a.y - b.y) <= 5000
    assert.equal(allowed, example.allowed, example.name)
  }
})
