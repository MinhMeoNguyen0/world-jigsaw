import assert from 'node:assert/strict'
import test from 'node:test'
import { generate } from '../src/generator.ts'

test('rendered seam depths match the declared shape settings in both axes and directions', () => {
  const directions = new Set<string>()
  for (const dimensions of [
    { columns: 10, rows: 6, width: 1200000, height: 800000 },
    { columns: 3, rows: 4, width: 4001, height: 5003 },
  ]) {
    const { definition } = generate({
      ...dimensions,
      layout: 'compact',
      seed: 'depth-test',
      image: 'fixture://test',
    })
    const cellSize = Math.min(
      dimensions.width / dimensions.columns,
      dimensions.height / dimensions.rows,
    )
    for (const piece of definition.pieces) {
      for (const edge of piece.edges) {
        if (edge.neighborPieceId === null) continue
        const axis = edge.edgeId === 'top' || edge.edgeId === 'bottom' ? 'y' : 'x'
        const baseline = edge.start[axis]
        let start = edge.start
        for (const [index, segment] of edge.segments.entries()) {
          assert.equal(segment.kind, 'cubic')
          if (segment.kind !== 'cubic') throw new Error('expected cubic seam')
          const midpoint =
            (start[axis] +
              3 * segment.control1[axis] +
              3 * segment.control2[axis] +
              segment.to[axis]) /
            8
          const offset = midpoint - baseline
          const permille =
            index === 1 ? definition.shape.tabDepthPermille : definition.shape.edgeWavePermille
          assert.ok(
            Math.abs(Math.abs(offset) - (cellSize * permille) / 1000) <= 1,
            `${edge.edgeId} segment ${index}: ${offset}`,
          )
          directions.add(`${axis}:${Math.sign(offset)}`)
          start = segment.to
        }
      }
    }
  }
  assert.deepEqual([...directions].sort(), ['x:-1', 'x:1', 'y:-1', 'y:1'])
})

test('offset ribbon preserves the study profile and straight frame on a daily board', () => {
  const { definition } = generate({
    columns: 10,
    rows: 6,
    width: 1200000,
    height: 800000,
    seed: 'ribbon-proof',
    image: 'fixture://original-landscape',
  })
  assert.equal(definition.definitionVersion, 2)
  const offsets = new Set<string>(),
    signs = new Set<number>()
  let skew = 0,
    seams = 0
  for (const piece of definition.pieces)
    for (const edge of piece.edges) {
      if (!edge.neighborPieceId) {
        assert.deepEqual(
          edge.segments.map((s) => s.kind),
          ['line'],
        )
        continue
      }
      if (edge.edgeId !== 'top' && edge.edgeId !== 'right') continue
      seams++
      assert.deepEqual(
        edge.segments.map((s) => s.kind),
        Array(8).fill('cubic'),
      )
      const points = edge.segments.map((s) => s.to)
      const dx = points[7].x - edge.start.x,
        dy = points[7].y - edge.start.y
      if (dx && dy) skew++
      const uv = points.map((p) => {
        const x = p.x - edge.start.x,
          y = p.y - edge.start.y
        return {
          u: (dx * x + dy * y) / (dx * dx + dy * dy),
          v: (dx * y - dy * x) / (dx * dx + dy * dy),
        }
      })
      const center = (uv[1].u + uv[5].u) / 2
      const width = uv[4].u - uv[2].u
      const neck = (uv[5].u - uv[1].u) / width
      assert.ok((center >= 0.309 && center <= 0.391) || (center >= 0.609 && center <= 0.691))
      offsets.add(center < 0.5 ? 'early' : 'late')
      assert.ok(width >= 0.299 && width <= 0.351)
      assert.ok(neck >= 0.489 && neck <= 0.611)
      assert.ok(Math.abs(uv[3].v) >= 0.2 && Math.abs(uv[3].v) <= 0.261)
      signs.add(Math.sign(uv[3].v))
    }
  assert.equal(seams, 104)
  assert.ok(skew > 90)
  assert.equal(offsets.size, 2)
  assert.equal(signs.size, 2)
})
