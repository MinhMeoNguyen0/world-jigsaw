export interface NormalizedPoint {
  x: number
  y: number
}

export interface DiscRegion {
  center: NormalizedPoint
  ringRadiusInSourceHeight: number
}

export interface ArtworkShapeConfiguration {
  imageUri: string
  sourceAspectRatio: number
  imageFit: 'cover'
  discRegions: readonly DiscRegion[]
  midPeakPoints: readonly {
    point: NormalizedPoint
    maxSnapDistanceInCells: number
  }[]
  mindTrickPlacement: {
    objectPieces: 'scatter' | 'solved'
    moveVertex: {
      from: NormalizedPoint
      to: NormalizedPoint
      maxSnapDistanceInCells: number
    }
  } | null
}

export const ARTWORK_SHAPES = {
  'original-landscape': {
    imageUri: 'fixture://original-landscape',
    sourceAspectRatio: 1.5,
    imageFit: 'cover',
    discRegions: [
      {
        center: { x: 0.725, y: 0.24375 },
        ringRadiusInSourceHeight: 0.24375,
      },
    ],
    midPeakPoints: [
      { point: { x: 220 / 1200, y: 405 / 800 }, maxSnapDistanceInCells: 0.75 },
      { point: { x: 690 / 1200, y: 389 / 800 }, maxSnapDistanceInCells: 0.75 },
    ],
    mindTrickPlacement: {
      objectPieces: 'scatter',
      moveVertex: {
        from: { x: 0.4, y: 1 / 6 },
        to: { x: 0.4, y: 0.0875 },
        maxSnapDistanceInCells: 0.15,
      },
    },
  },
} satisfies Record<string, ArtworkShapeConfiguration>

export type ArtworkId = keyof typeof ARTWORK_SHAPES

export function isArtworkId(value: string): value is ArtworkId {
  return Object.hasOwn(ARTWORK_SHAPES, value)
}
