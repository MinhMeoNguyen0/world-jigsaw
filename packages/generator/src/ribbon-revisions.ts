import { readFileSync } from 'node:fs'
import { checksum, generate } from './generator.ts'
import type { Definition } from '@world-jigsaw/contracts'

// Input is the operator's read-only export of still-open grid-9 definitions.
// Only cut coordinates cross between editions. Identity, adjacency, reference
// points, the play surface and the workspace belong to the issued puzzle.
function revision(issued: Definition, rollback: boolean) {
  const options = {
    columns: new Set(issued.pieces.map((p) => p.solvedPosition.x)).size,
    rows: new Set(issued.pieces.map((p) => p.solvedPosition.y)).size,
    width: issued.imageBounds.max.x,
    height: issued.imageBounds.max.y,
    seed: issued.shape.seed,
    image: issued.image,
  }
  const original = generate({
    ...options,
    layout: 'compact',
    definitionVersion: issued.definitionVersion,
  }).definition
  const { checksum: originalChecksum, ...base } = issued
  if (original.checksum !== originalChecksum || checksum(base) !== originalChecksum)
    throw new Error(`Unrecognized issued grid-9 definition: ${issued.puzzleId}`)

  const ribbon = generate({ ...options, layout: 'offset-ribbon' }).definition
  const pieces = issued.pieces.map((piece, i) => ({
    ...piece,
    edges: piece.edges.map((edge, j) => {
      const { start, segments } = ribbon.pieces[i].edges[j]
      return { ...edge, start, segments }
    }),
  })) as Definition['pieces']
  const next = {
    ...base,
    pieces,
    shape: ribbon.shape,
    definitionVersion: base.definitionVersion + 1,
  }
  const ribbonChecksum = checksum(next)
  if (rollback) {
    const previousCut = { ...base, definitionVersion: next.definitionVersion + 1 }
    return { from: ribbonChecksum, definition: { ...previousCut, checksum: checksum(previousCut) } }
  }
  return { from: originalChecksum, definition: { ...next, checksum: ribbonChecksum } }
}

const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && args[0] !== '--rollback'))
  throw new Error('Usage: node ribbon-revisions.ts [--rollback] < issued-definitions.json')
const issued: Definition[] = JSON.parse(readFileSync(0, 'utf8'))
process.stdout.write(
  JSON.stringify(issued.map((d) => revision(d, args[0] === '--rollback'))) + '\n',
)
