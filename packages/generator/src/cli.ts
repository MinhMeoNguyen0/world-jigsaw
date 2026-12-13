import { generate, type Options } from './generator.ts'
import { isArtworkId } from './artwork-shapes.ts'

const layouts: NonNullable<Options['layout']>[] = [
  'tray',
  'surround',
  'balanced',
  'expanded',
  'compact',
  'offset-ribbon',
  'classic',
  'mosaic',
]
function isLayout(value: string): value is NonNullable<Options['layout']> {
  return layouts.some((candidate) => candidate === value)
}
const usage =
  'Usage: node src/cli.ts --seed TEXT --columns N --rows N --width N --height N --image URI [--definition-version N] [--placed-pieces N] [--layout tray|surround|balanced|expanded|compact|offset-ribbon|classic|mosaic] [--artwork-id original-landscape]'
try {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage)
    process.exit(0)
  }
  const allowed = new Set([
    'seed',
    'columns',
    'rows',
    'width',
    'height',
    'image',
    'definition-version',
    'placed-pieces',
    'layout',
    'artwork-id',
  ])
  const values: Record<string, string> = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : ''
    if (
      !allowed.has(key) ||
      Object.hasOwn(values, key) ||
      args[i + 1] === undefined ||
      args[i + 1].startsWith('--')
    )
      throw new Error(`invalid or repeated argument: ${args[i]}`)
    values[key] = args[i + 1]
  }
  const number = (key: string, fallback?: number) => {
    if (values[key] === undefined && fallback !== undefined) return fallback
    if (!/^(0|[1-9][0-9]*)$/.test(values[key] ?? ''))
      throw new Error(`${key} must be a nonnegative integer`)
    return Number(values[key])
  }
  const layout = values.layout
  if (layout !== undefined && !isLayout(layout))
    throw new Error(
      'layout must be tray, surround, balanced, expanded, compact, offset-ribbon, classic or mosaic',
    )
  const artworkId = values['artwork-id']
  if (artworkId !== undefined && !isArtworkId(artworkId))
    throw new Error('artwork-id must be a configured artwork')
  if (artworkId !== undefined && layout !== 'mosaic')
    throw new Error('artwork-id requires --layout mosaic')
  const board = generate({
    seed: values.seed,
    columns: number('columns'),
    rows: number('rows'),
    width: number('width'),
    height: number('height'),
    image: values.image,
    definitionVersion:
      values['definition-version'] === undefined ? undefined : number('definition-version'),
    placedPieces: number('placed-pieces', 0),
    layout,
    artworkId,
  })
  process.stdout.write(`${JSON.stringify(board, null, 2)}\n`)
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n${usage}`)
  process.exitCode = 1
}
