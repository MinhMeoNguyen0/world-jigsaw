import { validate, type PresenceSnapshot } from '@world-jigsaw/contracts'
import { createBoardController } from './game/board-controller.ts'
import { CanvasBoard } from './game/canvas-board.ts'
import { displayInitials, presentDisplayName } from './identity/display-name.ts'
import { imageSource } from './game/image-source.ts'
import { mountChat } from './chat/chat-view.ts'
import { t, type MessageKey } from './i18n/translate.ts'
import './app.css'

const find = (id: string): HTMLElement => {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing application element: ${id}`)
  return node
}
for (const node of document.querySelectorAll<HTMLElement>('[data-i18n]'))
  node.textContent = t(node.dataset.i18n as MessageKey)
for (const node of document.querySelectorAll<HTMLElement>('[data-i18n-label]')) {
  const label = t(node.dataset.i18nLabel as MessageKey)
  node.setAttribute('aria-label', label)
  if (node instanceof HTMLButtonElement) node.title = label
}
const app = find('app')
const canvas = find('board') as HTMLCanvasElement
const buttonIds = [
  'rotate',
  'zoom-in',
  'zoom-out',
  'fit',
  'pieces-left',
  'puzzle-center',
  'pieces-right',
  'undo',
  'reconnect',
  'retry-summary',
  'preparing-retry',
  'retry-save',
  'resolve-command',
] as const
const textIds = [
  'caption',
  'tally',
  'progress',
  'countdown',
  'picture-label',
  'reference-caption',
  'feedback-text',
  'remaining',
  'save-status',
  'self-name',
  'online',
  'hold-hint',
] as const
const buttons = Object.fromEntries(
  buttonIds.map((id) => [id, find(id) as HTMLButtonElement]),
) as Record<(typeof buttonIds)[number], HTMLButtonElement>
const text = Object.fromEntries(textIds.map((id) => [id, find(id)])) as Record<
  (typeof textIds)[number],
  HTMLElement
>
const setText = (id: (typeof textIds)[number], value: string) => {
  if (text[id].textContent !== value) text[id].textContent = value
}
const feedback = find('feedback')
const counts = find('move-counts')
const dots = [...find('dots').children]
const preparing = find('preparing')
const reference = find('reference')
const referenceImage = find('reference-image') as HTMLImageElement
const pictureButton = find('picture') as HTMLButtonElement
const referenceButton = find('reference-toggle') as HTMLButtonElement
const recoveryControls = find('recovery-controls')
const players = find('players')
const avatars = find('avatars')
let overlay = true
let referenceOpen = false
let imageError: string | null = null
const renderer = new CanvasBoard(canvas, (error: string | null) => {
  imageError = error
  queueMicrotask(render)
})
const controller = createBoardController({
  screenToWorld: (x, y) => renderer.screenToWorld(x, y),
})
const chat = mountChat()
let countKey = ''
let lastCounts: { saved: number; pending: number } | null = null
let deadline = 0
let timeKey = ''
let presenceKey: string | null = null
let presenceAbort: AbortController | null = null
let lastPresence = ''
let disposed = false
type Gesture =
  | { kind: 'hold'; pointerId: number; input: 'mouse' | 'direct' }
  | { kind: 'pan'; pointerId: number; x: number; y: number }
let gesture: Gesture | null = null
let interactionPuzzle: string | null = null
let edgeFrame: number | null = null
let edgePointer: PointerEvent | null = null
let edgeTime = 0
function panAtEdge(now: number) {
  edgeFrame = null
  if (gesture?.kind !== 'hold' || gesture.input !== 'direct' || !edgePointer || renderer.zoom <= 1)
    return
  const bounds = canvas.getBoundingClientRect()
  const speed = (position: number, start: number, end: number) =>
    position < start + 36
      ? Math.min(1, (start + 36 - position) / 36)
      : position > end - 36
        ? -Math.min(1, (position - end + 36) / 36)
        : 0
  const x = speed(edgePointer.clientX, bounds.left, bounds.right)
  const y = speed(edgePointer.clientY, bounds.top, bounds.bottom)
  if (!x && !y) return
  const distance = Math.min(32, now - edgeTime) * 0.22
  edgeTime = now
  renderer.panBy(x * distance, y * distance)
  controller.move(edgePointer)
  edgeFrame = requestAnimationFrame(panAtEdge)
}

function clearGesture() {
  if (edgeFrame !== null) cancelAnimationFrame(edgeFrame)
  edgeFrame = null
  edgePointer = null
  const previous = gesture
  gesture = null
  if (previous && canvas.hasPointerCapture(previous.pointerId))
    canvas.releasePointerCapture(previous.pointerId)
}
function interruptGesture() {
  clearGesture()
  controller.abort()
  controller.leave()
  render()
}
function updateViewControls(moving = controller.getView().dragging) {
  buttons['zoom-in'].disabled = moving || renderer.zoom >= 7.2
  buttons['zoom-out'].disabled = moving || renderer.zoom <= 1
  buttons.fit.disabled = moving || renderer.zoom <= 1
  for (const id of ['pieces-left', 'puzzle-center', 'pieces-right'] as const)
    buttons[id].disabled = moving
  canvas.classList.toggle('is-zoomed', renderer.zoom > 1)
}
function render() {
  if (disposed) return
  const view = controller.getView()
  const { state, game, actions } = view
  const puzzle = game?.snapshot.puzzleId ?? null
  if (interactionPuzzle !== puzzle || state.puzzleUnavailable) {
    interactionPuzzle = puzzle
    clearGesture()
  }
  if (gesture?.kind === 'hold' && !view.activeGroup) clearGesture()
  const holding = gesture?.kind === 'hold'
  canvas.dataset.holding = String(holding)
  text['hold-hint'].hidden = !holding
  setText(
    'hold-hint',
    t(gesture?.kind === 'hold' && gesture.input === 'direct' ? 'home.touchHold' : 'home.mouseHold'),
  )
  app.dataset.connection = state.connection
  app.dataset.previewPending = String(state.previewPending)
  app.dataset.accepted = String(actions.length > 0 && !state.previewPending)
  app.hidden = state.puzzleUnavailable
  preparing.hidden = !state.puzzleUnavailable
  renderer.setScene({
    game,
    previews: view.previews,
    ownActions: actions,
    ghost: view.ghost,
    cursors: state.cursors,
    overlay,
    selected: view.selected,
  })
  setText(
    'caption',
    t(
      game?.definition.image === 'fixture://hoi-an-generated'
        ? 'game.generatedCaption'
        : 'live.local',
    ),
  )
  setText(
    'tally',
    t('live.groups', { count: game?.snapshot.groups.length ?? t('game.unknownCount') }),
  )
  const progress = {
    count: game ? view.connected : t('game.unknownCount'),
    total: game?.definition.pieces.length ?? t('game.unknownCount'),
  }
  setText('progress', t('live.progress', progress))
  text.progress.setAttribute('aria-label', t('game.progressLabel', progress))
  const nextTimeKey = JSON.stringify([game?.snapshot.puzzleId, game?.serverTime, game?.endsAt])
  if (nextTimeKey !== timeKey) {
    timeKey = nextTimeKey
    deadline = game ? performance.now() + Date.parse(game.endsAt) - Date.parse(game.serverTime) : 0
    updateCountdown()
  }
  const nextCountKey = JSON.stringify([game?.day, game?.snapshot.puzzleId, game?.ownTurn?.turnId])
  if (nextCountKey !== countKey) {
    countKey = nextCountKey
    lastCounts = null
  }
  const saved = game?.allowance?.remaining ?? null
  const pending = game ? view.pendingMoves : null
  const complete = saved !== null && pending !== null && saved >= pending
  if (complete) lastCounts = { saved, pending }
  const shownSaved = complete ? saved : (lastCounts?.saved ?? saved)
  const shownPending = complete ? pending : (lastCounts?.pending ?? null)
  const shownRemaining =
    shownSaved !== null && shownPending !== null ? shownSaved - shownPending : null
  counts.setAttribute('aria-busy', String(!complete))
  counts.title = !complete && lastCounts ? t('game.lastKnownCounts') : ''
  setText('remaining', t('home.remaining', { count: shownRemaining ?? t('game.unknownCount') }))
  setText('save-status', view.saving || state.pendingSave ? t('game.saving') : t('game.autoSave'))
  setText('self-name', presentDisplayName(state.displayName))
  dots.forEach((dot, index) => {
    const available = shownRemaining !== null && index >= 5 - shownRemaining
    dot.classList.toggle('available', available)
    dot.textContent = shownRemaining === null ? '·' : available ? String(index + 1) : '×'
  })
  const rotationGroup = view.activeGroup ?? view.selected
  buttons.rotate.disabled = !rotationGroup || !controller.canRotate(rotationGroup)
  buttons.undo.disabled =
    !view.canUndo ||
    view.dragging ||
    view.saving ||
    state.previewPending ||
    state.connection !== 'ready'
  buttons.reconnect.hidden = state.connection !== 'disconnected'
  buttons['retry-summary'].hidden = !view.summaryUnavailable
  buttons['preparing-retry'].disabled = state.connection !== 'disconnected'
  recoveryControls.hidden = !state.pendingSave && !state.unresolvedCommand
  buttons['retry-save'].hidden = !state.pendingSave
  const issue =
    view.error ??
    state.issue ??
    (view.summaryUnavailable ? t('game.summaryUnavailable') : null) ??
    (state.connection === 'ready' && saved === 0 ? t('game.noMoves') : null) ??
    (view.remaining === 0 ? t('game.movesInBatch') : null) ??
    (view.selected &&
    view.remaining !== null &&
    view.remaining > 0 &&
    !controller.canMove(view.selected)
      ? t('game.notEnoughMovesForGroup')
      : null)
  const message = [imageError, issue].filter(Boolean).join(' ')
  setText(
    'feedback-text',
    message || (state.connection === 'ready' ? t('probe.ready') : t('live.connecting')),
  )
  // The canvas remains mounted and sized through handoffs. A status change never clears it.
  feedback.classList.toggle('is-quiet', !message && (state.connection === 'ready' || !!game))
  const source = game ? imageSource(game.definition.image, location.origin) : null
  reference.hidden = !referenceOpen || !source || !!imageError
  if (source && referenceImage.getAttribute('src') !== source) referenceImage.src = source
  referenceImage.alt = t(
    game?.definition.image === 'fixture://hoi-an-generated'
      ? 'game.generatedAlt'
      : game?.definition.image === 'fixture://original-landscape'
        ? 'live.fixtureAlt'
        : 'game.importedImage',
  )
  setText(
    'reference-caption',
    t(
      game?.definition.image === 'fixture://hoi-an-generated'
        ? 'game.generatedCaption'
        : game?.definition.image === 'fixture://original-landscape'
          ? 'live.fixture'
          : 'game.importedImage',
    ),
  )
  if (state.connection === 'ready') chat.ready()
  if (presenceKey !== puzzle) {
    presenceAbort?.abort()
    presenceAbort = null
    presenceKey = puzzle
    players.setAttribute('aria-busy', 'true')
    lastPresence = ''
    avatars.replaceChildren()
    setText('online', t('presence.connecting'))
    void refreshPresence()
  }
  updateViewControls(view.dragging)
}
function updateCountdown() {
  const seconds = Math.max(0, Math.floor((deadline - performance.now()) / 1000))
  setText(
    'countdown',
    deadline
      ? [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
          .map((value) => String(value).padStart(2, '0'))
          .join(':')
      : t('game.unknownCount'),
  )
}
async function refreshPresence() {
  if (presenceAbort || !presenceKey || disposed) return
  const key = presenceKey
  const abort = new AbortController()
  presenceAbort = abort
  const aborted = new Promise<never>((_resolve, reject) => {
    abort.signal.addEventListener(
      'abort',
      () => {
        reject(new Error('Presence request aborted'))
      },
      {
        once: true,
      },
    )
  })
  const timeout = window.setTimeout(() => {
    abort.abort()
  }, 15000)
  try {
    const request = fetch('/api/v1/game/presence?puzzleId=' + encodeURIComponent(key), {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: abort.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error('Invalid presence')
      const value: unknown = await response.json()
      if (!validate('PresenceSnapshot', value).valid) throw new Error('Invalid presence')
      return value as PresenceSnapshot
    })
    const snapshot = await Promise.race([request, aborted])
    if (
      presenceAbort !== abort ||
      abort.signal.aborted ||
      presenceKey !== key ||
      snapshot.puzzleId.toLowerCase() !== key.toLowerCase()
    )
      return
    const signature = JSON.stringify(snapshot.players)
    if (signature !== lastPresence) {
      lastPresence = signature
      const nodes = snapshot.players.slice(0, 8).map((player, index) => {
        const avatar = document.createElement('span')
        avatar.className = 'person-avatar'
        avatar.dataset.tone = String(index)
        const name = presentDisplayName(player.displayName) || t('presence.unnamed')
        avatar.title = name
        avatar.setAttribute('aria-label', name)
        avatar.textContent = displayInitials(name)
        return avatar
      })
      avatars.replaceChildren(...nodes)
      setText('online', t('presence.online', { count: snapshot.players.length }))
    }
    players.setAttribute('aria-busy', 'false')
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- pagehide can dispose the view while the request awaits a response.
    if (presenceAbort === abort && !disposed) players.setAttribute('aria-busy', 'true')
  } finally {
    window.clearTimeout(timeout)
    if (presenceAbort === abort) presenceAbort = null
  }
}
const events = new AbortController()
const on = <K extends keyof HTMLElementEventMap>(
  node: HTMLElement,
  name: K,
  listener: (event: HTMLElementEventMap[K]) => void,
) => {
  node.addEventListener(name, listener, { signal: events.signal })
}
for (const [id, direction] of [
  ['pieces-left', 1],
  ['pieces-right', -1],
] as const) {
  on(buttons[id], 'click', () => {
    if (renderer.zoom < 1.9) renderer.zoomBy(1.9 / renderer.zoom)
    renderer.panBy(direction * canvas.clientWidth * 0.75, 0)
    updateViewControls()
  })
}
on(buttons['puzzle-center'], 'click', () => {
  renderer.fit()
  renderer.zoomBy(1.9)
  updateViewControls()
})
on(canvas, 'pointerdown', (event) => {
  if (event.button !== 0) return
  if (gesture) {
    if (
      gesture.kind === 'hold' &&
      gesture.input === 'mouse' &&
      gesture.pointerId === event.pointerId
    ) {
      event.preventDefault()
      clearGesture()
      controller.up(event)
      render()
    }
    return
  }
  const group = renderer.hitTest(
    event.clientX,
    event.clientY,
    event.pointerType === 'touch' ? 22 : 0,
  )
  if (group) {
    controller.down(event, group)
    if (controller.getView().activeGroup) {
      const input =
        event.pointerType === 'touch' || event.pointerType === 'pen' ? 'direct' : 'mouse'
      gesture = { kind: 'hold', pointerId: event.pointerId, input }
      canvas.focus({ preventScroll: true })
      if (input === 'direct') canvas.setPointerCapture(event.pointerId)
      render()
    }
  } else if (renderer.zoom > 1 && !controller.getView().dragging) {
    canvas.setPointerCapture(event.pointerId)
    gesture = { kind: 'pan', pointerId: event.pointerId, x: event.clientX, y: event.clientY }
  }
})
on(canvas, 'pointermove', (event) => {
  if (gesture && gesture.pointerId !== event.pointerId) return
  if (gesture?.kind === 'pan') {
    renderer.panBy(event.clientX - gesture.x, event.clientY - gesture.y)
    gesture.x = event.clientX
    gesture.y = event.clientY
  }
  controller.move(event)
  if (gesture?.kind === 'hold' && gesture.input === 'direct') {
    edgePointer = event
    if (edgeFrame === null) {
      edgeTime = performance.now()
      edgeFrame = requestAnimationFrame(panAtEdge)
    }
  }
})
on(canvas, 'pointerup', (event) => {
  if (gesture?.pointerId !== event.pointerId) return
  if (gesture.kind === 'hold' && gesture.input === 'mouse') return
  const drop = gesture.kind === 'hold'
  clearGesture()
  if (drop) controller.up(event)
  render()
})
on(canvas, 'pointercancel', (event) => {
  if (gesture?.pointerId === event.pointerId) interruptGesture()
})
on(canvas, 'lostpointercapture', (event) => {
  if (
    gesture?.pointerId === event.pointerId &&
    (gesture.kind === 'pan' || gesture.input === 'direct')
  )
    interruptGesture()
})
on(canvas, 'pointerleave', () => {
  controller.leave()
})
on(canvas, 'contextmenu', (event) => {
  event.preventDefault()
  const group = controller.getView().activeGroup ?? renderer.hitTest(event.clientX, event.clientY)
  if (group) controller.rotate(group)
})
window.addEventListener(
  'keydown',
  (event) => {
    if (event.key === 'Escape' && gesture) interruptGesture()
  },
  { signal: events.signal },
)
window.addEventListener('blur', interruptGesture, { signal: events.signal })
document.addEventListener(
  'visibilitychange',
  () => {
    if (document.hidden) interruptGesture()
  },
  { signal: events.signal },
)
on(canvas, 'keydown', (event) => {
  if (event.key.toLowerCase() === 'r') {
    event.preventDefault()
    rotateSelection()
  }
})
function rotateSelection() {
  const view = controller.getView()
  const group = view.activeGroup ?? view.selected
  if (group) controller.rotate(group)
}
on(buttons.rotate, 'click', rotateSelection)
on(buttons['zoom-in'], 'click', () => {
  renderer.zoomBy(1.8)
  updateViewControls()
})
on(buttons['zoom-out'], 'click', () => {
  renderer.zoomBy(1 / 1.8)
  updateViewControls()
})
on(buttons.fit, 'click', () => {
  renderer.fit()
  updateViewControls()
})
on(buttons.undo, 'click', controller.undo)
on(buttons['retry-save'], 'click', controller.save)
on(buttons['retry-summary'], 'click', () => {
  controller.retrySummary()
})
const reconnect = () => {
  controller.setError(null)
  void controller.client.connect().catch(() => {
    /* Adapter publishes errors. */
  })
}
on(buttons.reconnect, 'click', reconnect)
on(buttons['preparing-retry'], 'click', reconnect)
on(buttons['resolve-command'], 'click', () => {
  const work = controller.getView().state.pendingSave
    ? controller.client.resolveSave()
    : controller.client.resolveCancelCommand()
  void work.catch((error: unknown) => {
    controller.setError(String(error))
  })
})
on(pictureButton, 'click', () => {
  overlay = !overlay
  pictureButton.setAttribute('aria-pressed', String(overlay))
  setText('picture-label', t(overlay ? 'home.pictureOn' : 'home.pictureOff'))
  render()
})
on(referenceButton, 'click', () => {
  referenceOpen = !referenceOpen
  referenceButton.setAttribute('aria-pressed', String(referenceOpen))
  referenceButton.setAttribute(
    'aria-label',
    t(referenceOpen ? 'home.hideReference' : 'home.showReference'),
  )
  render()
})
const unsubscribe = controller.subscribe(render)
const countdownTimer = window.setInterval(updateCountdown, 1000)
const presenceTimer = window.setInterval(() => {
  void refreshPresence()
}, 5000)
controller.start()
function destroy() {
  disposed = true
  clearGesture()
  events.abort()
  presenceAbort?.abort()
  presenceAbort = null
  window.clearInterval(countdownTimer)
  window.clearInterval(presenceTimer)
  unsubscribe()
  controller.destroy()
  renderer.destroy()
  chat.destroy()
}
window.addEventListener('pagehide', destroy, { once: true })
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
if (import.meta.hot) import.meta.hot.dispose(destroy)
