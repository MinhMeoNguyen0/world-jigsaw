import type { Action, CurrentGame, Group, Point, Rect, Transform } from '@world-jigsaw/contracts'
import type { LiveGameState } from './live-game.ts'
import { outline } from './piece-outline.ts'
import { imageSource } from './image-source.ts'
import { presentDisplayName } from '../identity/display-name.ts'
import { t } from '../i18n/translate.ts'

export interface CanvasScene {
  game: CurrentGame | null
  previews: readonly Action[]
  ownActions: readonly Action[]
  ghost: { ids: string[]; transform: Transform } | null
  cursors: LiveGameState['cursors']
  overlay: boolean
  selected: Group | null
}

const ANIMATION_MS = 90
const MAX_ZOOM = 7.2
const RADIAN = Math.PI / 180000
const idKey = (id: string) => id.toLowerCase()
const membersKey = (ids: readonly string[]) => ids.map(idKey).sort().join(',')
const sameItems = <T>(a: readonly T[], b: readonly T[]) =>
  a === b || (a.length === b.length && a.every((item, index) => item === b[index]))
const copyTransform = (pose: Transform): Transform => ({
  translation: { ...pose.translation },
  rotation: pose.rotation,
})
const sameTransform = (a: Transform, b: Transform) =>
  a.rotation === b.rotation &&
  a.translation.x === b.translation.x &&
  a.translation.y === b.translation.y

/** Display-only interpolation. Millidegree angles take the shorter arc; never extrapolate. */
export function interpolateTransform(from: Transform, to: Transform, progress: number): Transform {
  const amount = Math.max(0, Math.min(1, progress))
  if (amount === 1) return copyTransform(to)
  const angle = ((((to.rotation - from.rotation + 180000) % 360000) + 360000) % 360000) - 180000
  return {
    translation: {
      x: from.translation.x + (to.translation.x - from.translation.x) * amount,
      y: from.translation.y + (to.translation.y - from.translation.y) * amount,
    },
    rotation: from.rotation + angle * amount,
  }
}

export function transformPoint(point: Point, pose: Transform): Point {
  const angle = pose.rotation * RADIAN
  const c = Math.cos(angle),
    s = Math.sin(angle)
  return {
    x: point.x * c - point.y * s + pose.translation.x,
    y: point.x * s + point.y * c + pose.translation.y,
  }
}

export function inverseTransformPoint(point: Point, pose: Transform): Point {
  const angle = pose.rotation * RADIAN
  const c = Math.cos(angle),
    s = Math.sin(angle)
  const x = point.x - pose.translation.x,
    y = point.y - pose.translation.y
  return { x: x * c + y * s, y: -x * s + y * c }
}

interface Motion {
  from: Transform
  to: Transform
  started: number
}
interface Geometry {
  path: Path2D
  bounds: Rect
}
interface Layer {
  geometry: Geometry
  transform: Transform
  motion?: Motion
  group: Group | null
  ghost: boolean
  selected: boolean
}
interface Cursor {
  name: string
  motion: Motion
}

/** Retained presentation only: never changes a group, draft, ownership or allowance. */
export class CanvasBoard {
  private readonly canvas: HTMLCanvasElement
  private readonly context: CanvasRenderingContext2D
  private readonly onImageError?: (error: string | null) => void
  private readonly resizeObserver: ResizeObserver
  private readonly reducedMotion: MediaQueryList | null
  private scene: CanvasScene | null = null
  private retainedGame: CurrentGame | null = null
  private definitionKey = ''
  private pieces = new Map<string, Geometry>()
  private groups = new Map<string, Geometry>()
  private motions = new Map<string, Motion>()
  private cursors = new Map<string, Cursor>()
  private layers: Layer[] = []
  private image: HTMLImageElement | null = null
  private imageSource: string | null = null
  private imageError: string | null = null
  private imageEpoch = 0
  private imageReady = false
  private width = 1
  private height = 1
  private dpr = 1
  private baseScale = 1
  private zoomLevel = 1
  private center: Point = { x: 0, y: 0 }
  private frame: number | null = null
  private disposed = false
  private backing: OffscreenCanvas | null = null
  private backingContext: OffscreenCanvasRenderingContext2D | null = null
  private backingDirty = true
  private backingEnd = -1

  constructor(canvas: HTMLCanvasElement, onImageError?: (error: string | null) => void) {
    this.canvas = canvas
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas 2D context unavailable')
    this.context = context
    if (typeof OffscreenCanvas === 'function') {
      this.backing = new OffscreenCanvas(1, 1)
      this.backingContext = this.backing.getContext('2d')
    }
    this.onImageError = onImageError
    this.reducedMotion =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    this.reducedMotion?.addEventListener('change', this.invalidate)
    this.resizeObserver = new ResizeObserver(this.resize)
    this.resizeObserver.observe(canvas)
    window.addEventListener('resize', this.resize)
    this.resize()
  }

  get zoom(): number {
    return this.zoomLevel
  }
  /** CSS pixels per world unit, independent of device pixel ratio. */
  get scale(): number {
    return this.baseScale * this.zoomLevel
  }

  setScene(scene: CanvasScene): void {
    if (this.disposed) return
    const previousGame = this.retainedGame
    const previousScene = this.scene
    this.scene = scene
    const overlayChanged = previousScene?.overlay !== scene.overlay
    if (overlayChanged) this.backingDirty = true
    // A connection handoff may briefly have no game. Retain the picture, but hitTest
    // remains disabled until a new authoritative scene arrives.
    if (!scene.game) {
      if (overlayChanged) this.invalidate()
      return
    }
    const game = scene.game
    const definition = game.definition
    const key = JSON.stringify([
      idKey(definition.puzzleId),
      definition.definitionVersion,
      definition.checksum,
    ])
    const changed = key !== this.definitionKey
    this.retainedGame = game
    if (changed) {
      this.definitionKey = key
      this.pieces.clear()
      this.groups.clear()
      this.motions.clear()
      this.cursors.clear()
      const gridTabs = /^world-jigsaw-grid-[3-9]$/.test(definition.shape.generatorVersion)
      for (const piece of definition.pieces) {
        const points = piece.edges.flatMap((edge) => [
          edge.start,
          ...edge.segments.flatMap((segment) =>
            segment.kind === 'line'
              ? [segment.to]
              : [segment.control1, segment.control2, segment.to],
          ),
        ])
        const xs = points.map((point) => point.x + piece.solvedPosition.x)
        const ys = points.map((point) => point.y + piece.solvedPosition.y)
        // Control-point bounds are conservative; allow a margin for styled tabs.
        const pad =
          Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 0.15
        this.pieces.set(idKey(piece.pieceId), {
          path: new Path2D(outline(piece, gridTabs)),
          bounds: {
            min: { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad },
            max: { x: Math.max(...xs) + pad, y: Math.max(...ys) + pad },
          },
        })
      }
      this.fit()
      if (this.width < 700) this.zoomBy(1.9)
    }
    const previousImageSource = this.imageSource
    this.loadImage(definition.image)
    const now = performance.now()
    // Immutable game/draft branches survive cursor and local ghost movement. Only
    // membership, preview or selection changes require rebuilding every layer.
    const layersChanged =
      changed ||
      !previousScene ||
      previousScene.game?.snapshot !== game.snapshot ||
      !sameItems(previousScene.previews, scene.previews) ||
      !sameItems(previousScene.ownActions, scene.ownActions) ||
      !sameItems(previousScene.ghost?.ids ?? [], scene.ghost?.ids ?? []) ||
      idKey(previousScene.selected?.groupId ?? '') !== idKey(scene.selected?.groupId ?? '')
    let pictureChanged = layersChanged || overlayChanged || previousImageSource !== this.imageSource
    if (layersChanged) {
      this.backingDirty = true
      const own = new Map(scene.ownActions.map((action) => [idKey(action.actionId), action]))
      const previews = [
        ...scene.previews.filter((action) => !own.has(idKey(action.actionId))),
        ...scene.ownActions,
      ]
      const ghostIds = new Set(scene.ghost?.ids.map(idKey) ?? [])
      const owners = new Map<string, string>()
      for (const action of previews)
        for (const id of action.affectedPieceIds) owners.set(idKey(id), idKey(action.actionId))
      const layers: Layer[] = []
      for (const group of game.snapshot.groups) {
        const ids = group.pieceIds.filter(
          (id) => !owners.has(idKey(id)) && !ghostIds.has(idKey(id)),
        )
        if (!ids.length) continue
        layers.push({
          geometry: this.geometry(ids),
          transform: group.transform,
          group,
          ghost: false,
          selected: idKey(scene.selected?.groupId ?? '') === idKey(group.groupId),
        })
      }
      const activeMotions = new Map<string, Motion>()
      for (const action of previews) {
        const actionId = idKey(action.actionId)
        const ids = action.affectedPieceIds.filter(
          (id) => !ghostIds.has(idKey(id)) && owners.get(idKey(id)) === actionId,
        )
        if (!ids.length) continue
        const mine = own.get(actionId)
        const group: Group | null = mine
          ? {
              groupId: mine.targetId,
              revision: 0,
              pieceIds: mine.affectedPieceIds,
              transform: action.intendedTransform,
              finalPosition: false,
            }
          : null
        const motionKey = JSON.stringify([actionId, membersKey(ids), action.baseRevisions])
        let motion: Motion
        if (mine) {
          motion = this.retarget(undefined, action.intendedTransform, now)
        } else {
          const previous = this.motions.get(motionKey)
          const source =
            !changed &&
            previousGame?.snapshot.groups.find(
              (candidate) => membersKey(candidate.pieceIds) === membersKey(ids),
            )
          motion = this.retarget(
            previous,
            action.intendedTransform,
            now,
            source ? source.transform : undefined,
          )
        }
        activeMotions.set(motionKey, motion)
        layers.push({
          geometry: this.geometry(ids),
          transform: action.intendedTransform,
          motion,
          group,
          ghost: false,
          selected: !!group && idKey(scene.selected?.groupId ?? '') === idKey(group.groupId),
        })
      }
      if (scene.ghost?.ids.length)
        layers.push({
          geometry: this.geometry(scene.ghost.ids),
          transform: scene.ghost.transform,
          group: null,
          ghost: true,
          selected: false,
        })
      this.motions = activeMotions
      this.layers = layers
    } else if (scene.ghost?.ids.length) {
      const ghost = this.layers.at(-1)
      if (ghost?.ghost && !sameTransform(ghost.transform, scene.ghost.transform)) {
        ghost.transform = scene.ghost.transform
        pictureChanged = true
      }
    }
    const cursors = new Map<string, Cursor>()
    for (const cursor of Object.values(scene.cursors)) {
      if (!cursor.position || idKey(cursor.puzzleId) !== idKey(game.snapshot.puzzleId)) continue
      const previous = this.cursors.get(cursor.cursorId)
      const motion = this.retarget(
        previous?.motion,
        { translation: cursor.position, rotation: 0 },
        now,
      )
      const name = presentDisplayName(cursor.displayName) || t('presence.unnamed')
      if (previous?.name !== name || previous.motion !== motion) pictureChanged = true
      cursors.set(cursor.cursorId, { name, motion })
    }
    if (cursors.size !== this.cursors.size) pictureChanged = true
    this.cursors = cursors
    if (pictureChanged) this.invalidate()
  }

  screenToWorld(clientX: number, clientY: number): Point {
    const rect = this.canvas.getBoundingClientRect()
    return {
      x: this.center.x + (clientX - rect.left - this.width / 2) / this.scale,
      y: this.center.y + (clientY - rect.top - this.height / 2) / this.scale,
    }
  }

  worldToScreen(point: Point): Point {
    const rect = this.canvas.getBoundingClientRect()
    return {
      x: rect.left + this.width / 2 + (point.x - this.center.x) * this.scale,
      y: rect.top + this.height / 2 + (point.y - this.center.y) * this.scale,
    }
  }

  hitTest(clientX: number, clientY: number, touchPadding = 0): Group | null {
    if (this.disposed || !this.scene?.game) return null
    const rect = this.canvas.getBoundingClientRect()
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom)
      return null
    const world = this.screenToWorld(clientX, clientY)
    const context = this.context,
      now = performance.now()
    context.save()
    context.setTransform(1, 0, 0, 1, 0, 0)
    try {
      // Exact silhouettes win over padded touch candidates. A remote top layer
      // blocks picking through it, even though it has no selectable group.
      for (const padding of touchPadding > 0 ? [0, touchPadding / this.scale] : [0]) {
        for (let i = this.layers.length - 1; i >= 0; i--) {
          const layer = this.layers[i]
          if (!layer) continue
          const point = inverseTransformPoint(world, this.pose(layer, now))
          const bounds = layer.geometry.bounds
          if (
            point.x < bounds.min.x - padding ||
            point.x > bounds.max.x + padding ||
            point.y < bounds.min.y - padding ||
            point.y > bounds.max.y + padding
          )
            continue
          context.lineWidth = padding * 2
          if (
            context.isPointInPath(layer.geometry.path, point.x, point.y) ||
            (padding > 0 && context.isPointInStroke(layer.geometry.path, point.x, point.y))
          )
            return layer.group
        }
      }
      return null
    } finally {
      context.restore()
    }
  }

  fit(): void {
    const workspace = this.retainedGame?.definition.workspace
    this.zoomLevel = 1
    if (workspace)
      this.center = {
        x: (workspace.min.x + workspace.max.x) / 2,
        y: (workspace.min.y + workspace.max.y) / 2,
      }
    this.measureScale()
    this.backingDirty = true
    this.invalidate()
  }

  /** focus is a world-space point, usually returned by screenToWorld. */
  zoomBy(factor: number, focus?: Point): void {
    if (!(factor > 0) || !Number.isFinite(factor)) return
    const anchor = focus ?? this.center
    const before = this.scale
    this.zoomLevel = Math.max(1, Math.min(MAX_ZOOM, this.zoomLevel * factor))
    const ratio = before / this.scale
    this.center = {
      x: anchor.x - (anchor.x - this.center.x) * ratio,
      y: anchor.y - (anchor.y - this.center.y) * ratio,
    }
    this.clampCamera()
    this.backingDirty = true
    this.invalidate()
  }

  panBy(screenDx: number, screenDy: number): void {
    if (!Number.isFinite(screenDx) || !Number.isFinite(screenDy)) return
    this.center = {
      x: this.center.x - screenDx / this.scale,
      y: this.center.y - screenDy / this.scale,
    }
    this.clampCamera()
    this.backingDirty = true
    this.invalidate()
  }

  destroy(): void {
    this.disposed = true
    if (this.frame !== null) cancelAnimationFrame(this.frame)
    this.frame = null
    this.resizeObserver.disconnect()
    window.removeEventListener('resize', this.resize)
    this.reducedMotion?.removeEventListener('change', this.invalidate)
    this.imageEpoch++
    if (this.image) {
      this.image.onload = null
      this.image.onerror = null
    }
    this.image = null
    if (this.backing) this.backing.width = this.backing.height = 1
    this.backing = null
    this.backingContext = null
    this.layers = []
    this.pieces.clear()
    this.groups.clear()
    this.motions.clear()
    this.cursors.clear()
  }

  private readonly resize = (): void => {
    if (this.disposed) return
    const rect = this.canvas.getBoundingClientRect()
    // Hidden tabs/containers must not destroy a valid backing surface or camera.
    if (rect.width <= 0 || rect.height <= 0) return
    this.width = rect.width
    this.height = rect.height
    this.dpr = Math.min(2, window.devicePixelRatio || 1)
    const width = Math.max(1, Math.round(this.width * this.dpr))
    const height = Math.max(1, Math.round(this.height * this.dpr))
    if (this.canvas.width !== width) this.canvas.width = width
    if (this.canvas.height !== height) this.canvas.height = height
    this.measureScale()
    this.clampCamera()
    this.backingDirty = true
    this.invalidate()
  }

  private measureScale(): void {
    const workspace = this.retainedGame?.definition.workspace
    if (workspace)
      this.baseScale = Math.max(
        Number.EPSILON,
        Math.min(
          this.width / Math.max(1, workspace.max.x - workspace.min.x),
          this.height / Math.max(1, workspace.max.y - workspace.min.y),
        ),
      )
  }

  private clampCamera(): void {
    const workspace = this.retainedGame?.definition.workspace
    if (!workspace) return
    const clamp = (value: number, min: number, max: number, half: number) =>
      half * 2 >= max - min ? (min + max) / 2 : Math.max(min + half, Math.min(max - half, value))
    this.center.x = clamp(
      this.center.x,
      workspace.min.x,
      workspace.max.x,
      this.width / this.scale / 2,
    )
    this.center.y = clamp(
      this.center.y,
      workspace.min.y,
      workspace.max.y,
      this.height / this.scale / 2,
    )
  }

  private geometry(ids: readonly string[]): Geometry {
    const key = membersKey(ids)
    const cached = this.groups.get(key)
    if (cached) return cached
    const path = new Path2D()
    const bounds: Rect = { min: { x: Infinity, y: Infinity }, max: { x: -Infinity, y: -Infinity } }
    for (const id of ids) {
      const piece = this.pieces.get(idKey(id))
      if (!piece) continue
      path.addPath(piece.path)
      bounds.min.x = Math.min(bounds.min.x, piece.bounds.min.x)
      bounds.min.y = Math.min(bounds.min.y, piece.bounds.min.y)
      bounds.max.x = Math.max(bounds.max.x, piece.bounds.max.x)
      bounds.max.y = Math.max(bounds.max.y, piece.bounds.max.y)
    }
    const geometry = { path, bounds }
    // A room can create many temporary membership combinations over its lifetime.
    if (this.groups.size >= 256) this.groups.clear()
    this.groups.set(key, geometry)
    return geometry
  }

  private loadImage(value: string): void {
    const source = imageSource(value, window.location.origin)
    if (source === this.imageSource && (this.image || !source)) {
      if (!source) this.reportImageError(t('game.imageUnavailable'))
      return
    }
    this.imageSource = source
    this.imageReady = false
    this.backingDirty = true
    const epoch = ++this.imageEpoch
    if (this.image) {
      this.image.onload = null
      this.image.onerror = null
    }
    this.image = null
    this.reportImageError(source ? null : t('game.imageUnavailable'))
    if (!source) return
    const image = new Image()
    this.image = image
    image.onload = () => {
      if (this.disposed || epoch !== this.imageEpoch) return
      this.imageReady = image.naturalWidth > 0 && image.naturalHeight > 0
      this.reportImageError(this.imageReady ? null : t('game.imageUnavailable'))
      this.backingDirty = true
      this.invalidate()
    }
    image.onerror = () => {
      if (this.disposed || epoch !== this.imageEpoch) return
      this.imageReady = false
      this.reportImageError(t('game.imageUnavailable'))
      this.backingDirty = true
      this.invalidate()
    }
    image.src = source
  }

  private reportImageError(error: string | null): void {
    if (error === this.imageError) return
    this.imageError = error
    this.onImageError?.(error)
  }

  private sample(motion: Motion, now: number): Transform {
    return this.reducedMotion?.matches || now - motion.started >= ANIMATION_MS
      ? motion.to
      : interpolateTransform(motion.from, motion.to, (now - motion.started) / ANIMATION_MS)
  }

  private retarget(
    previous: Motion | undefined,
    to: Transform,
    now: number,
    initial?: Transform,
  ): Motion {
    if (previous && sameTransform(previous.to, to)) return previous
    const from = previous ? this.sample(previous, now) : (initial ?? to)
    return {
      from: copyTransform(from),
      to: copyTransform(to),
      started: sameTransform(from, to) ? now - ANIMATION_MS : now,
    }
  }

  private pose(layer: Layer, now: number): Transform {
    return layer.motion ? this.sample(layer.motion, now) : layer.transform
  }

  private readonly invalidate = (): void => {
    if (!this.disposed && this.frame === null) this.frame = requestAnimationFrame(this.draw)
  }

  private drawArtwork(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): void {
    if (!this.imageReady || !this.image || !this.retainedGame) return
    const bounds = this.retainedGame.definition.imageBounds
    const width = bounds.max.x - bounds.min.x,
      height = bounds.max.y - bounds.min.y
    // Crop in destination coordinates. Source-rectangle drawImage can sample the
    // wrong region of a viewBox-only SVG because its natural and rendered sizes differ.
    const scale = Math.max(width / this.image.naturalWidth, height / this.image.naturalHeight)
    const drawWidth = this.image.naturalWidth * scale,
      drawHeight = this.image.naturalHeight * scale
    context.save()
    context.beginPath()
    context.rect(bounds.min.x, bounds.min.y, width, height)
    context.clip()
    context.drawImage(
      this.image,
      bounds.min.x + (width - drawWidth) / 2,
      bounds.min.y + (height - drawHeight) / 2,
      drawWidth,
      drawHeight,
    )
    context.restore()
  }

  private worldTransform(
    context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  ): void {
    context.setTransform(
      this.dpr * this.scale,
      0,
      0,
      this.dpr * this.scale,
      this.dpr * (this.width / 2 - this.center.x * this.scale),
      this.dpr * (this.height / 2 - this.center.y * this.scale),
    )
  }

  private drawTable(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): void {
    const game = this.retainedGame
    if (!game) return
    const play = game.definition.playSurface
    context.beginPath()
    context.roundRect(
      play.min.x,
      play.min.y,
      play.max.x - play.min.x,
      play.max.y - play.min.y,
      16000,
    )
    context.fillStyle = '#344b4c'
    context.fill()
    context.strokeStyle = '#72827a'
    context.lineWidth = 1 / this.scale
    context.stroke()
    if (this.scene?.overlay) {
      context.save()
      context.globalAlpha = 0.22
      this.drawArtwork(context)
      context.restore()
    }
  }

  private readonly draw = (now: number): void => {
    this.frame = null
    if (this.disposed) return
    const context = this.context
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.clearRect(0, 0, this.canvas.width, this.canvas.height)
    if (!this.retainedGame) return
    // Only cache the stationary prefix: a moving lower layer must still remain
    // below every later layer. One viewport-sized raster is reused, never one per frame.
    const firstMoving = this.layers.findIndex(
      (layer) =>
        layer.ghost ||
        (layer.motion && !this.reducedMotion?.matches && now - layer.motion.started < ANIMATION_MS),
    )
    const end = firstMoving < 0 ? this.layers.length : firstMoving
    let start = 0
    if (this.backing && this.backingContext) {
      const backing = this.backing,
        target = this.backingContext
      if (backing.width !== this.canvas.width || backing.height !== this.canvas.height) {
        backing.width = this.canvas.width
        backing.height = this.canvas.height
        this.backingDirty = true
      }
      if (this.backingDirty || end !== this.backingEnd) {
        target.setTransform(1, 0, 0, 1, 0, 0)
        target.clearRect(0, 0, backing.width, backing.height)
        this.worldTransform(target)
        this.drawTable(target)
        for (let index = 0; index < end; index++) {
          const layer = this.layers[index]
          if (layer) this.drawLayer(layer, now, target)
        }
        this.backingDirty = false
        this.backingEnd = end
      }
      context.drawImage(backing, 0, 0)
      start = end
    }
    this.worldTransform(context)
    if (!this.backingContext) this.drawTable(context)
    for (let index = start; index < this.layers.length; index++) {
      const layer = this.layers[index]
      if (layer) this.drawLayer(layer, now, context)
    }
    for (const cursor of this.cursors.values()) this.drawCursor(cursor, now)
    const active =
      !this.reducedMotion?.matches &&
      ([...this.motions.values()].some((motion) => now - motion.started < ANIMATION_MS) ||
        [...this.cursors.values()].some((cursor) => now - cursor.motion.started < ANIMATION_MS))
    if (active) this.invalidate()
  }

  private drawLayer(
    layer: Layer,
    now: number,
    context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  ): void {
    const pose = this.pose(layer, now)
    const bounds = layer.geometry.bounds
    const corners = [
      bounds.min,
      bounds.max,
      { x: bounds.min.x, y: bounds.max.y },
      { x: bounds.max.x, y: bounds.min.y },
    ].map((point) => transformPoint(point, pose))
    const xs = corners.map((point) => (point.x - this.center.x) * this.scale + this.width / 2)
    const ys = corners.map((point) => (point.y - this.center.y) * this.scale + this.height / 2)
    if (
      Math.max(...xs) < -24 ||
      Math.min(...xs) > this.width + 24 ||
      Math.max(...ys) < -24 ||
      Math.min(...ys) > this.height + 24
    )
      return
    context.save()
    context.translate(pose.translation.x, pose.translation.y)
    context.rotate(pose.rotation * RADIAN)
    context.globalAlpha = layer.ghost ? 0.84 : 1
    context.shadowColor = '#081c24a0'
    context.shadowOffsetY = (layer.ghost ? 6 : 3) * this.dpr
    context.shadowBlur = (layer.ghost ? 7 : 3) * this.dpr
    context.fillStyle = this.imageReady ? '#e6dfd3' : '#999'
    context.fill(layer.geometry.path)
    context.shadowColor = 'transparent'
    context.save()
    context.clip(layer.geometry.path)
    this.drawArtwork(context)
    context.restore()
    context.lineJoin = 'round'
    context.lineWidth = (layer.selected ? 1.8 : 0.8) / this.scale
    context.strokeStyle = layer.selected ? '#f4c986' : '#f5ebd5'
    context.stroke(layer.geometry.path)
    context.restore()
  }

  private drawCursor(cursor: Cursor, now: number): void {
    const context = this.context,
      point = this.sample(cursor.motion, now).translation
    context.save()
    context.translate(point.x, point.y)
    context.scale(1 / this.scale, 1 / this.scale)
    context.beginPath()
    context.moveTo(0, 0)
    for (const [x, y] of [
      [0, 23],
      [6, 17],
      [11, 27],
      [15, 25],
      [10, 15],
      [19, 15],
    ] as const)
      context.lineTo(x, y)
    context.closePath()
    context.fillStyle = '#ae563d'
    context.strokeStyle = 'white'
    context.lineWidth = 2
    context.fill()
    context.stroke()
    context.font = '12px "DM Sans", sans-serif'
    context.lineWidth = 3
    context.strokeText(cursor.name, 20, 24, 160)
    context.fillStyle = '#49372f'
    context.fillText(cursor.name, 20, 24, 160)
    context.restore()
  }
}
