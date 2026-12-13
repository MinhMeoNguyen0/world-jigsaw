import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Action, CurrentGame, Piece, Point, Transform } from '@world-jigsaw/contracts'
import {
  CanvasBoard,
  interpolateTransform,
  inverseTransformPoint,
  transformPoint,
  type CanvasScene,
} from './canvas-board.ts'
import { imageSource } from './image-source.ts'
import { t } from '../i18n/translate.ts'

const pose = (x: number, y = 0, rotation = 0): Transform => ({ translation: { x, y }, rotation })
const piece = (id: string, x: number): Piece => ({
  pieceId: id,
  solvedPosition: { x, y: 0 },
  referencePoint: { x: 50, y: 50 },
  edges: [
    {
      edgeId: id + '-top',
      neighborPieceId: null,
      neighborEdgeId: null,
      start: { x: 0, y: 0 },
      segments: [{ kind: 'line', to: { x: 100, y: 0 } }],
    },
    {
      edgeId: id + '-right',
      neighborPieceId: null,
      neighborEdgeId: null,
      start: { x: 100, y: 0 },
      segments: [{ kind: 'line', to: { x: 100, y: 100 } }],
    },
    {
      edgeId: id + '-bottom',
      neighborPieceId: null,
      neighborEdgeId: null,
      start: { x: 100, y: 100 },
      segments: [{ kind: 'line', to: { x: 0, y: 100 } }],
    },
    {
      edgeId: id + '-left',
      neighborPieceId: null,
      neighborEdgeId: null,
      start: { x: 0, y: 100 },
      segments: [{ kind: 'line', to: { x: 0, y: 0 } }],
    },
  ],
})

function game(): CurrentGame {
  return {
    schemaVersion: 1,
    day: '2026-12-02',
    serverTime: '2026-12-02T12:00:00Z',
    endsAt: '2026-12-03T00:00:00Z',
    allowance: { limit: 5, used: 0, remaining: 5 },
    ownTurn: null,
    definition: {
      schemaVersion: 1,
      puzzleId: 'puzzle',
      definitionVersion: 1,
      checksum: 'one',
      image: 'fixture://original-landscape',
      pieces: [piece('a', 0), piece('b', 120)],
      workspace: { min: { x: -100, y: -100 }, max: { x: 400, y: 300 } },
      playSurface: { min: { x: 0, y: 0 }, max: { x: 220, y: 100 } },
      imageBounds: { min: { x: 0, y: 0 }, max: { x: 220, y: 100 } },
      shape: {
        generatorVersion: 'test',
        seed: 'one',
        tabDepthPermille: 1,
        tabWidthPermille: 1,
        edgeWavePermille: 1,
      },
    },
    snapshot: {
      schemaVersion: 1,
      puzzleId: 'puzzle',
      definitionVersion: 1,
      boardVersion: 1,
      groups: [
        {
          groupId: 'group-a',
          revision: 1,
          pieceIds: ['a'],
          transform: pose(0),
          finalPosition: false,
        },
        {
          groupId: 'group-b',
          revision: 1,
          pieceIds: ['b'],
          transform: pose(0),
          finalPosition: false,
        },
      ],
    },
  }
}

function scene(current = game()): CanvasScene {
  return {
    game: current,
    previews: [],
    ownActions: [],
    ghost: null,
    cursors: {},
    overlay: false,
    selected: null,
  }
}
function action(transform: Transform): Action {
  return {
    actionId: 'action',
    kind: 'piece',
    targetId: 'a',
    affectedPieceIds: ['a'],
    baseRevisions: [{ groupId: 'group-a', revision: 1 }],
    intendedTransform: transform,
  }
}

// The test pieces are rectangles. This stand-in lets the tests exercise picking
// transforms and ownership/layer order without depending on a native canvas.
class TestPath {
  shapes: { min: Point; max: Point }[] = []
  constructor(path?: string) {
    if (!path) return
    const values = path.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
    const xs = values.filter((_, i) => i % 2 === 0),
      ys = values.filter((_, i) => i % 2 === 1)
    this.shapes.push({
      min: { x: Math.min(...xs), y: Math.min(...ys) },
      max: { x: Math.max(...xs), y: Math.max(...ys) },
    })
  }
  addPath(path: TestPath) {
    this.shapes.push(...path.shapes)
  }
  contains(x: number, y: number, padding = 0) {
    return this.shapes.some(
      ({ min, max }) =>
        x >= min.x - padding &&
        x <= max.x + padding &&
        y >= min.y - padding &&
        y <= max.y + padding,
    )
  }
}

const boards: CanvasBoard[] = []
afterEach(() => {
  for (const board of boards.splice(0)) board.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function harness(cache = false) {
  let now = 0,
    nextFrame = 0
  let rect = { left: 20, top: 30, width: 1000, height: 800, right: 1020, bottom: 830 }
  const frames = new Map<number, FrameRequestCallback>()
  const resizeCallbacks: (() => void)[] = []
  const images: TestImage[] = []
  class TestImage {
    naturalWidth = 0
    naturalHeight = 0
    src = ''
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor() {
      images.push(this)
    }
    ready() {
      this.naturalWidth = 440
      this.naturalHeight = 200
      this.onload?.()
    }
  }
  const context = {
    lineWidth: 0,
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    roundRect: vi.fn(),
    rect: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    clip: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn(),
    drawImage: vi.fn(),
    isPointInPath: (path: TestPath, x: number, y: number) => path.contains(x, y),
    isPointInStroke: (path: TestPath, x: number, y: number) =>
      path.contains(x, y, context.lineWidth / 2),
  }
  const backingContexts: (typeof context)[] = []
  const backings: { width: number; height: number }[] = []
  if (cache)
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        width: number
        height: number
        constructor(width: number, height: number) {
          this.width = width
          this.height = height
          backings.push(this)
        }
        getContext() {
          const target = Object.fromEntries(
            Object.entries(context).map(([key, value]) => [
              key,
              typeof value === 'function' ? vi.fn() : value,
            ]),
          ) as unknown as typeof context
          backingContexts.push(target)
          return target
        }
      },
    )
  const canvas = {
    width: 300,
    height: 150,
    getContext: () => context,
    getBoundingClientRect: () => rect,
  }
  vi.stubGlobal('window', {
    devicePixelRatio: 3,
    location: { origin: 'http://localhost' },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback)
      }
      observe() {
        /* Canvas size is supplied by the harness. */
      }
      disconnect() {
        /* No observer retained after the test. */
      }
    },
  )
  vi.stubGlobal('Image', TestImage)
  vi.stubGlobal('Path2D', TestPath)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const imageError = vi.fn()
  const board = new CanvasBoard(canvas as unknown as HTMLCanvasElement, imageError)
  boards.push(board)
  return {
    board,
    canvas,
    context,
    frames,
    images,
    imageError,
    backingContexts,
    backings,
    setTime(value: number) {
      now = value
    },
    frame(value: number) {
      now = value
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback(value)
    },
    resize(width: number, height: number) {
      rect = { ...rect, width, height, right: rect.left + width, bottom: rect.top + height }
      for (const callback of resizeCallbacks) callback()
    },
  }
}

describe('display transform math', () => {
  it('crosses zero by the shortest angle and arrives at the exact authoritative pose', () => {
    const from = pose(0, 0, 350000),
      to = pose(100, -40, 10000)
    expect(interpolateTransform(from, to, 0.5)).toEqual(pose(50, -20, 360000))
    expect(interpolateTransform(from, to, 1)).toEqual(to)
    expect(interpolateTransform(from, to, 5)).toEqual(to)
    expect(interpolateTransform(from, to, -1)).toEqual(from)
    expect(from).toEqual(pose(0, 0, 350000))
    expect(to).toEqual(pose(100, -40, 10000))
  })

  it.each([0, 90000, 180000, 270000, -90000, 350000])(
    'inverts rotated/transformed points at %s',
    (rotation) => {
      const point = { x: -12345, y: 87654 },
        transform = pose(1400, -2900, rotation)
      const restored = inverseTransformPoint(transformPoint(point, transform), transform)
      expect(restored.x).toBeCloseTo(point.x, 8)
      expect(restored.y).toBeCloseTo(point.y, 8)
    },
  )
})

describe('CanvasBoard', () => {
  it('does not schedule a frame for unchanged visual state, including repeated cursor presence', () => {
    const h = harness(),
      state = scene()
    const cursor = {
      cursorId: 'peer',
      puzzleId: 'puzzle',
      displayName: 'Peer',
      position: { x: 10, y: 20 },
      schemaVersion: 1 as const,
      type: 'cursor.presence' as const,
    }
    h.board.setScene({ ...state, cursors: { peer: cursor } })
    h.frame(100)
    expect(h.frames.size).toBe(0)
    h.context.clearRect.mockClear()
    for (let i = 0; i < 20; i++) {
      h.board.setScene({ ...state, previews: [], ownActions: [], cursors: { peer: { ...cursor } } })
      h.frame(200 + i)
    }
    expect(h.context.clearRect).not.toHaveBeenCalled()
    h.board.setScene({ ...state, cursors: { peer: { ...cursor, displayName: 'Renamed' } } })
    h.frame(230)
    expect(h.context.clearRect).toHaveBeenCalledOnce()
    h.board.setScene(state)
    h.frame(240)
    expect(h.context.clearRect).toHaveBeenCalledTimes(2)
  })

  it('draws cursor labels from readable name words only', () => {
    const h = harness(),
      state = scene()
    const cursor = {
      cursorId: 'peer',
      puzzleId: 'puzzle',
      displayName: 'Calm Otter 392bc041',
      position: { x: 10, y: 20 },
      schemaVersion: 1 as const,
      type: 'cursor.presence' as const,
    }
    h.board.setScene({ ...state, cursors: { peer: cursor } })
    h.frame(100)
    expect(h.context.fillText).toHaveBeenCalledWith('Calm Otter', 20, 24, 160)
    const labels = h.context.fillText.mock.calls.map((call: unknown[]) => call[0])
    expect(labels).not.toContain('Calm Otter 392bc041')
    h.board.setScene({
      ...state,
      cursors: {
        peer: { ...cursor, displayName: '00000000-0000-4000-8000-000000000002' },
      },
    })
    h.frame(200)
    const names = h.context.fillText.mock.calls.map((call: unknown[]) => call[0])
    expect(names).not.toContain('00000000-0000-4000-8000-000000000002')
    expect(names.at(-1)).toBe(t('presence.unnamed'))
  })

  it('reuses the stationary picture while a local ghost moves and releases it on destroy', () => {
    const h = harness(true),
      state = scene()
    const held = (x: number) => ({ ...state, ghost: { ids: ['a'], transform: pose(x) } })
    h.board.setScene(held(100))
    h.images[0]?.ready()
    h.frame(0)
    const target = h.backingContexts[0]
    expect(target?.fill).toHaveBeenCalledTimes(2) // table and stationary b
    expect(h.context.fill).toHaveBeenCalledOnce() // moving a
    for (let x = 110; x <= 200; x += 10) {
      h.board.setScene(held(x))
      h.frame(x)
    }
    expect(target?.fill).toHaveBeenCalledTimes(2)
    expect(h.context.fill).toHaveBeenCalledTimes(11)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([200, 0])
    expect(h.backings).toHaveLength(1)
    expect(h.backings[0]).toMatchObject({ width: 2000, height: 1600 })
    h.board.destroy()
    expect(h.backings[0]).toMatchObject({ width: 1, height: 1 })
  })

  it('keeps layers above an interpolating peer live, then caches the settled pose in order', () => {
    const h = harness(true),
      state = scene()
    const upper: Action = {
      ...action(pose(20)),
      actionId: 'upper',
      targetId: 'b',
      affectedPieceIds: ['b'],
    }
    h.board.setScene(state)
    h.frame(0)
    h.board.setScene({ ...state, previews: [action(pose(100)), upper], ownActions: [upper] })
    h.frame(45)
    expect(h.context.translate.mock.calls.slice(-2)).toEqual([
      [50, 0],
      [20, 0],
    ])
    h.context.translate.mockClear()
    h.frame(90)
    expect(h.context.translate).not.toHaveBeenCalled()
    expect(h.backingContexts[0]?.translate.mock.calls.slice(-2)).toEqual([
      [100, 0],
      [20, 0],
    ])
    expect(h.frames.size).toBe(0)
    const screen = h.board.worldToScreen({ x: 150, y: 50 })
    expect(h.board.hitTest(screen.x, screen.y)?.groupId).toBe('b')
  })

  it('refreshes cached pixels for camera, selection, image, overlay and recovery changes', () => {
    const h = harness(true),
      state = scene()
    h.board.setScene(state)
    h.frame(0)
    const target = h.backingContexts[0]
    const before = () => target?.clearRect.mock.calls.length ?? 0
    const redraw = (update: () => void) => {
      const count = before()
      update()
      h.frame(100)
      expect(before()).toBe(count + 1)
    }
    redraw(() => h.images[0]?.ready())
    redraw(() => {
      h.board.setScene({ ...state, overlay: true })
    })
    redraw(() => {
      h.board.setScene({
        ...state,
        overlay: true,
        selected: state.game?.snapshot.groups[0] ?? null,
      })
    })
    redraw(() => {
      h.board.zoomBy(2)
    })
    redraw(() => {
      h.board.panBy(20, 30)
    })
    redraw(() => {
      h.resize(600, 400)
    })
    expect(h.backings[0]).toMatchObject({ width: 1200, height: 800 })
    h.board.setScene({ ...state, game: null })
    h.frame(110)
    expect(h.board.hitTest(100, 100)).toBeNull()
    redraw(() => {
      h.board.setScene({ ...state, game: structuredClone(state.game) })
    })
    const changed = game()
    changed.definition.image = '/other.png'
    redraw(() => {
      h.board.setScene(scene(changed))
    })
    redraw(() => h.images[1]?.ready())
  })

  it('keeps local motion immediate across retained scenes and restores picking after drop', () => {
    const h = harness(),
      state = scene()
    h.board.setScene({ ...state, ghost: { ids: ['a'], transform: pose(100) } })
    h.frame(0)
    for (let x = 110; x <= 200; x += 10) {
      h.board.setScene({ ...state, ghost: { ids: ['a'], transform: pose(x) } })
      h.frame(x)
      expect(h.context.translate.mock.calls.at(-1)).toEqual([x, 0])
      const screen = h.board.worldToScreen({ x: x + 50, y: 50 })
      expect(h.board.hitTest(screen.x, screen.y)).toBeNull()
    }
    const dropped = action(pose(200))
    h.board.setScene({ ...state, ownActions: [dropped], previews: [dropped] })
    h.frame(210)
    const screen = h.board.worldToScreen({ x: 250, y: 50 })
    expect(h.board.hitTest(screen.x, screen.y)?.groupId).toBe('a')
    h.board.setScene(state)
    h.frame(220)
    const original = h.board.worldToScreen({ x: 50, y: 50 })
    expect(h.board.hitTest(original.x, original.y)?.groupId).toBe('group-a')
  })

  it('fits the workspace, keeps CSS/world conversion independent of DPR and anchors zoom', () => {
    const { board, canvas } = harness()
    board.setScene(scene())
    expect(canvas.width).toBe(2000)
    expect(canvas.height).toBe(1600)
    expect(board.scale).toBe(2)
    const anchor = { x: 175, y: 125 },
      before = board.worldToScreen(anchor)
    board.zoomBy(2, anchor)
    expect(board.worldToScreen(anchor)).toEqual(before)
    const world = board.screenToWorld(before.x, before.y)
    expect(world.x).toBeCloseTo(anchor.x)
    expect(world.y).toBeCloseTo(anchor.y)
    board.panBy(1e9, 1e9)
    expect(board.screenToWorld(20, 30)).toEqual({ x: -100, y: -100 })
    board.zoomBy(1e9)
    expect(board.zoom).toBe(7.2)
    board.fit()
    expect(board.zoom).toBe(1)
    expect(board.screenToWorld(20, 30)).toEqual({ x: -100, y: -100 })
  })

  it('animates remote poses between packets, finishes after 90 ms, and never changes source state', () => {
    const h = harness(),
      current = game(),
      state = scene(current)
    const original = JSON.stringify(current)
    h.board.setScene(state)
    h.frame(0)
    const remote = action(pose(100))
    h.board.setScene({ ...state, previews: [remote] })
    h.frame(45)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([50, 0])
    h.board.setScene({ ...state, previews: [remote] })
    h.frame(90)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([100, 0])
    expect(h.frames.size).toBe(0)
    expect(JSON.stringify(current)).toBe(original)
    expect(remote.intendedTransform).toEqual(pose(100))
  })

  it('selects own staged poses immediately, while remote top layers block selection underneath', () => {
    const h = harness(),
      state = scene(),
      preview = action(pose(100))
    h.board.setScene(state)
    h.frame(0)
    h.board.setScene({ ...state, previews: [preview], ownActions: [preview] })
    h.frame(0)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([100, 0])
    const screen = h.board.worldToScreen({ x: 150, y: 50 })
    expect(h.board.hitTest(screen.x, screen.y)?.groupId).toBe('a')
    h.board.setScene({ ...state, previews: [preview] })
    h.frame(90)
    expect(h.board.hitTest(screen.x, screen.y)).toBeNull()
    h.board.setScene(state)
    h.frame(100)
    expect(h.board.hitTest(screen.x, screen.y)?.groupId).toBe('group-b')
    expect(h.frames.size).toBe(0)
  })

  it('draws a local ghost immediately and excludes canonical/preview copies of its pieces', () => {
    const h = harness(),
      state = scene(),
      remote = action(pose(100))
    h.board.setScene({ ...state, previews: [remote], ghost: { ids: ['a'], transform: pose(200) } })
    h.frame(0)
    expect(h.context.clip).toHaveBeenCalledTimes(2)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([200, 0])
    expect(h.frames.size).toBe(0)
  })

  it('keeps a placed piece still while the next local preview awaits acknowledgement', () => {
    const h = harness(),
      state = scene(),
      placed = action(pose(100))
    h.board.setScene(state)
    h.frame(0)
    h.board.setScene({ ...state, previews: [placed], ownActions: [placed] })
    h.frame(0)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([100, 0])

    // Draft proof is temporarily unavailable while a new preview is in flight.
    h.board.setScene({ ...state, previews: [placed], ownActions: [] })
    h.frame(0)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([100, 0])
    expect(h.frames.size).toBe(0)
    const screen = h.board.worldToScreen({ x: 150, y: 50 })
    expect(h.board.hitTest(screen.x, screen.y)).toBeNull()

    h.board.setScene({ ...state, previews: [placed], ownActions: [placed] })
    h.frame(1)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([100, 0])
    expect(h.board.hitTest(screen.x, screen.y)?.groupId).toBe('a')
  })

  it('animates a peer takeover from the displayed placement instead of the original board', () => {
    const h = harness(),
      state = scene(),
      placed = action(pose(100))
    h.board.setScene({ ...state, previews: [placed], ownActions: [placed] })
    h.frame(0)

    h.board.setScene({ ...state, previews: [action(pose(200))] })
    h.frame(0)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([100, 0])
    h.frame(45)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([150, 0])
    h.frame(90)
    expect(h.context.translate.mock.calls.at(-1)).toEqual([200, 0])
    expect(h.frames.size).toBe(0)
  })

  it.each(['missing', 'older'] as const)(
    'keeps the dropped position when its acknowledgement arrives before a %s preview echo',
    (echo) => {
      const h = harness(),
        state = scene(),
        accepted = action(pose(200)),
        previews = echo === 'older' ? [action(pose(100))] : []
      h.board.setScene({ ...state, previews, ghost: { ids: ['a'], transform: pose(200) } })
      h.frame(0)
      expect(h.context.translate.mock.calls.at(-1)).toEqual([200, 0])

      h.board.setScene({ ...state, previews, ownActions: [accepted] })
      h.frame(0)
      expect(h.context.translate.mock.calls.at(-1)).toEqual([200, 0])
      const screen = h.board.worldToScreen({ x: 250, y: 50 })
      expect(h.board.hitTest(screen.x, screen.y)?.groupId).toBe('a')
      expect(h.frames.size).toBe(0)

      h.board.setScene({ ...state, previews: [accepted], ownActions: [accepted] })
      h.frame(1)
      expect(h.context.translate.mock.calls.at(-1)).toEqual([200, 0])
    },
  )

  it('retains the rendered scene/camera on handoff, blocks picking, and ignores hidden zero-size resize', () => {
    const h = harness(),
      state = scene()
    h.board.setScene(state)
    h.images[0]?.ready()
    h.frame(0)
    h.board.zoomBy(2)
    const scale = h.board.scale
    h.context.drawImage.mockClear()
    h.board.setScene({ ...state, game: null })
    h.resize(0, 0)
    h.frame(10)
    expect(h.context.drawImage).toHaveBeenCalledTimes(2)
    expect(h.board.scale).toBe(scale)
    expect(h.canvas.width).toBe(2000)
    const screen = h.board.worldToScreen({ x: 50, y: 50 })
    expect(h.board.hitTest(screen.x, screen.y)).toBeNull()
    h.resize(1000, 800)
    h.board.setScene({ ...state, game: structuredClone(state.game) })
    expect(h.images).toHaveLength(1)
    expect(h.board.zoom).toBe(2)
    const changed = game()
    changed.definition.checksum = 'new-shape'
    changed.definition.definitionVersion++
    changed.snapshot.definitionVersion++
    h.board.setScene(scene(changed))
    expect(h.board.zoom).toBe(1)
  })

  it('rejects stale image completion and cleans up animation/loads on destroy', () => {
    const h = harness(),
      state = scene()
    h.board.setScene(state)
    const oldLoad = h.images[0]?.onload
    const changed = game()
    changed.definition.image = '/other.png'
    h.board.setScene(scene(changed))
    oldLoad?.()
    h.frame(0)
    expect(h.context.drawImage).not.toHaveBeenCalled()
    h.images[1]?.ready()
    h.frame(10)
    expect(h.context.drawImage).toHaveBeenCalled()
    h.board.setScene({ ...state, previews: [action(pose(200))] })
    h.board.destroy()
    expect(h.frames.size).toBe(0)
    expect(h.images.at(-1)?.onload).toBeNull()
  })
})

describe('standalone imageSource', () => {
  it('preserves approved fixture/static image mappings', () => {
    expect(imageSource('fixture://hoi-an-generated', 'http://localhost')).toBe('/sao-beach.jpg')
    expect(imageSource('fixture://original-landscape', 'http://localhost')).toBe(
      '/original-landscape.svg',
    )
    expect(imageSource('http://localhost/art/a.webp', 'http://localhost')).toBe('/art/a.webp')
  })
  it.each([
    'https://example.com/a.png',
    '//example.com/a.png',
    '/api/v1/a.png',
    '/a/../secret.png',
    '/a/%2e%2e/secret.png',
    '/a.png?token=1',
    '/a.png#fragment',
    'data:image/png,x',
  ])('rejects %s', (source) => {
    expect(imageSource(source, 'http://localhost')).toBeNull()
  })
})
