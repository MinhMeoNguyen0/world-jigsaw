import { LiveGame, type LiveGameState } from './live-game.ts'
import { suggestJoin } from './join.ts'
import { canMoveGroup } from './move-availability.ts'
import { t } from '../i18n/translate.ts'
import { validate } from '@world-jigsaw/contracts'
import type {
  Action,
  Confirm,
  DraftSummary,
  Group,
  Transform,
  Turn,
  LatestMove,
  UndoMove,
} from '@world-jigsaw/contracts'

const DRAG_PREVIEW_INTERVAL_MS = 50
interface Point {
  x: number
  y: number
}
interface Pending {
  group: Group
  action: Action
  start: Point
  startScreen?: Point
  origin: Transform
  desired: Transform
  sent: string
  lastSentAt: number
  sentFor: 'active' | 'final' | 'restore'
  active: boolean
  moved: boolean
  acquiring: boolean
  openingTurn: boolean
  openedTurn: Turn | null
  waitingForTurn: boolean
  initialTurn: Turn | null
  puzzleId: string
  finalPrepared: boolean
  interrupted: boolean
  restoring: boolean
  undoStarted: boolean
  original: Action | null
}
const sameTurn = (a: Turn, b: Turn) =>
  a.turnId.toLowerCase() === b.turnId.toLowerCase() &&
  a.puzzleId.toLowerCase() === b.puzzleId.toLowerCase() &&
  a.generation === b.generation &&
  a.turnRevision === b.turnRevision
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const sameMembers = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.some((other) => sameId(id, other)))

function pendingStillValid(p: Pending, game: NonNullable<LiveGameState['game']>, draft: Action[]) {
  const accepted = draft.find((action) => sameId(action.actionId, p.action.actionId))
  if (accepted) {
    const members = p.original?.affectedPieceIds ?? p.group.pieceIds
    const revisions = p.original?.baseRevisions ?? [
      { groupId: p.group.groupId, revision: p.group.revision },
    ]
    return (
      members.every((id) => accepted.affectedPieceIds.some((member) => sameId(id, member))) &&
      revisions.every((base) =>
        accepted.baseRevisions.some(
          (revision) =>
            sameId(base.groupId, revision.groupId) && base.revision === revision.revision,
        ),
      )
    )
  }
  if (p.original) return false
  const group = game.snapshot.groups.find((item) => sameId(item.groupId, p.group.groupId))
  return (
    group?.revision === p.group.revision &&
    group.finalPosition === p.group.finalPosition &&
    sameMembers(group.pieceIds, p.group.pieceIds) &&
    group.transform.rotation === p.group.transform.rotation &&
    group.transform.translation.x === p.group.transform.translation.x &&
    group.transform.translation.y === p.group.transform.translation.y &&
    !draft.some((action) =>
      action.affectedPieceIds.some((id) => p.group.pieceIds.some((member) => sameId(id, member))),
    )
  )
}

function canShowOpeningGhost(p: Pending, state: LiveGameState) {
  return (
    p.openingTurn &&
    p.initialTurn === null &&
    p.acquiring &&
    p.moved &&
    !p.interrupted &&
    !p.original &&
    p.sent === '' &&
    state.connection === 'resyncing' &&
    state.issue === 'Turn opened; synchronizing the latest board.' &&
    !state.recoveryView &&
    !state.previewRejection &&
    state.game !== null &&
    sameId(state.game.snapshot.puzzleId, p.puzzleId) &&
    (!p.openedTurn || !state.game.ownTurn || sameTurn(p.openedTurn, state.game.ownTurn)) &&
    pendingStillValid(p, state.game, [])
  )
}

const transformed = (p: Point, tr: Transform): Point => {
  const a = ((tr.rotation / 1000) * Math.PI) / 180
  return {
    x: Math.round(p.x * Math.cos(a) - p.y * Math.sin(a) + tr.translation.x),
    y: Math.round(p.x * Math.sin(a) + p.y * Math.cos(a) + tr.translation.y),
  }
}
function turnAt(tr: Transform, center: Point): Transform {
  return {
    rotation: (tr.rotation + 90000) % 360000,
    translation: {
      x: center.x + center.y - tr.translation.y,
      y: center.y - center.x + tr.translation.x,
    },
  }
}

export interface BoardControllerOptions {
  client?: LiveGame
  screenToWorld: (x: number, y: number) => Point | null
}

/** Imperative input and draft state. Drawing never waits for a network acknowledgement. */
export function createBoardController(options: BoardControllerOptions) {
  const client = options.client ?? new LiveGame()
  let state = client.getState('readonly')
  let lastCursor = -Infinity
  let cursorPosition: Point | null = null
  let cursorTimer: number | null = null
  let previewTimer: number | null = null
  let pending: Pending | null = null
  let recoveryFailed = false
  let saving = false
  let latestMove: string | null = null
  let undoMove: UndoMove | null = null
  let undoKey = ''
  let undoController: AbortController | null = null
  let selected: Group | null = null
  let error: string | null = null
  let ghost: { ids: string[]; transform: Transform } | null = null
  let dragging = false
  let summary: DraftSummary | null = null
  let summaryFailure: string | null = null
  let summaryKey = ''
  let requestedSummary: string | null = null
  let summaryController: AbortController | null = null
  let game = state.game
  let proven = client.provenDraft('readonly')
  let actions: Action[] = proven ?? []
  let pendingMoves: number | null = 0
  let remaining: number | null = null
  let currentSummary: DraftSummary | null = null
  let pieceMap = new Map(
    game?.definition.pieces.map((piece) => [piece.pieceId.toLowerCase(), piece]),
  )
  let cachedDefinition = game?.definition
  let disposed = false
  let started = false
  let unsubscribe: (() => void) | null = null
  const timers: number[] = []
  const listeners = new Set<() => void>()

  function derive() {
    game = state.game
    proven = client.provenDraft('readonly')
    actions = proven ?? []
    const turn = game?.ownTurn
    const revision = client.provenDraftRevision()
    summaryKey = JSON.stringify([turn?.turnId, turn?.generation, game?.snapshot.puzzleId, revision])
    currentSummary =
      turn &&
      summary &&
      sameId(summary.turnId, turn.turnId) &&
      sameId(summary.puzzleId, turn.puzzleId) &&
      summary.generation === turn.generation &&
      summary.draftRevision === revision
        ? summary
        : null
    pendingMoves = !turn || proven?.length === 0 ? 0 : (currentSummary?.pendingMoves ?? null)
    remaining =
      game?.allowance && pendingMoves !== null ? game.allowance.remaining - pendingMoves : null
    if (cachedDefinition !== game?.definition) {
      cachedDefinition = game?.definition
      pieceMap = new Map(
        game?.definition.pieces.map((piece) => [piece.pieceId.toLowerCase(), piece]),
      )
    }
  }

  function syncUndo() {
    if (!game || state.connection !== 'ready') return
    const key = JSON.stringify([game.snapshot.puzzleId, game.snapshot.boardVersion])
    if (key === undoKey) return
    undoController?.abort()
    const abort = new AbortController()
    undoController = abort
    undoKey = key
    latestMove = null
    const aborted = new Promise<never>((_resolve, reject) => {
      abort.signal.addEventListener(
        'abort',
        () => {
          reject(new Error('Undo lookup aborted'))
        },
        { once: true },
      )
    })
    const timeout = window.setTimeout(() => {
      abort.abort()
    }, 15000)
    const request = fetch(
      '/api/v1/game/moves/latest?puzzleId=' + encodeURIComponent(game.snapshot.puzzleId),
      {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: abort.signal,
      },
    ).then(async (response) => {
      const value: unknown = await response.json()
      if (!response.ok || !validate('LatestMove', value).valid)
        throw new Error('Unable to read Undo')
      return value as LatestMove
    })
    void Promise.race([request, aborted])
      .then((result) => {
        if (
          abort.signal.aborted ||
          disposed ||
          undoKey !== key ||
          result.puzzleId !== game?.snapshot.puzzleId
        )
          return
        latestMove = result.commandId
        notify()
      })
      .catch(() => {
        if (undoController === abort) undoKey = ''
      })
      .finally(() => {
        globalThis.clearTimeout(timeout)
        if (undoController === abort) undoController = null
      })
  }

  function syncSummary() {
    const turn = game?.ownTurn
    const revision = client.provenDraftRevision()
    if (
      saving ||
      state.pendingSave ||
      dragging ||
      !turn ||
      revision === null ||
      state.connection !== 'ready'
    ) {
      summaryController?.abort()
      summaryController = null
      requestedSummary = null
      return
    }
    if (requestedSummary === summaryKey || currentSummary) return
    summaryController?.abort()
    const controller = new AbortController()
    summaryController = controller
    const key = summaryKey
    requestedSummary = key
    void fetch('/api/v1/game/turns/' + encodeURIComponent(turn.turnId) + '/summary', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        const value: unknown = await response.json()
        if (!response.ok || !validate('DraftSummary', value).valid)
          throw new Error('Invalid draft summary')
        const result = value as DraftSummary
        if (
          !sameId(result.turnId, turn.turnId) ||
          !sameId(result.puzzleId, turn.puzzleId) ||
          result.generation !== turn.generation ||
          result.draftRevision !== revision
        )
          throw new Error('Stale draft summary')
        const draft = client.provenDraft('readonly')
        const chargedIds = new Set(result.chargedActionIds.map((id) => id.toLowerCase()))
        const actionIds = new Set(draft?.map((action) => action.actionId.toLowerCase()))
        const costIds = new Set(result.movementCosts.map((cost) => cost.actionId.toLowerCase()))
        if (
          client.provenDraftRevision() !== revision ||
          !draft ||
          chargedIds.size !== result.pendingMoves ||
          result.chargedActionIds.length !== chargedIds.size ||
          [...chargedIds].some((id) => !actionIds.has(id)) ||
          costIds.size !== actionIds.size ||
          costIds.size !== result.movementCosts.length ||
          [...costIds].some((id) => !actionIds.has(id))
        )
          throw new Error('Invalid draft charges')
        if (controller.signal.aborted || disposed || summaryKey !== key) return
        summary = result
        summaryFailure = null
        notify()
      })
      .catch(() => {
        if (controller.signal.aborted || disposed || summaryKey !== key) return
        summary = null
        summaryFailure = key
        notify()
      })
  }

  function notify() {
    if (disposed) return
    derive()
    syncSummary()
    syncUndo()
    for (const listener of listeners) listener()
  }
  const setError = (value: string | null) => {
    error = value
    notify()
  }
  const setGhost = (value: typeof ghost) => {
    ghost = value
    notify()
  }
  const point = options.screenToWorld
  const canMove = (group: Group) =>
    !saving &&
    !undoMove &&
    !state.pendingSave &&
    canMoveGroup(
      game?.allowance?.remaining ?? null,
      pendingMoves,
      group,
      actions,
      !game?.ownTurn ? [] : (currentSummary?.movementCosts ?? null),
    )
  const discardPending = (selection = selected) => {
    if (previewTimer !== null) window.clearTimeout(previewTimer)
    previewTimer = null
    if (pending) client.abandonInterruptedPreview()
    pending = null
    ghost = null
    dragging = false
    selected = selection
  }
  const flush = () => {
    const p = pending,
      now = client.getState('readonly')
    if (!p || !p.moved || p.restoring || now.connection !== 'ready' || now.previewPending) return
    if (!p.acquiring) {
      begin(p)
      return
    }
    if (!now.game?.ownTurn) return
    const draft = client.provenDraft('readonly')
    const recovering = p.waitingForTurn
    if (p.waitingForTurn && !p.openingTurn) {
      if (!p.initialTurn || !sameTurn(now.game.ownTurn, p.initialTurn) || !draft) return
      p.waitingForTurn = false
      if (!p.interrupted) setGhost({ ids: p.action.affectedPieceIds, transform: p.desired })
    }
    if (p.openingTurn) {
      if (!p.openedTurn) return
      const turn = now.game.ownTurn
      if (!sameTurn(turn, p.openedTurn) || draft === null) {
        discardPending(null)
        notify()
        return
      }
      p.waitingForTurn = false
      if (!p.interrupted) setGhost({ ids: p.action.affectedPieceIds, transform: p.desired })
    }
    if (recovering && !p.interrupted && p.finalPrepared) {
      const accepted = draft?.find((action) => sameId(action.actionId, p.action.actionId))
      const finalAccepted =
        accepted &&
        sameMembers(accepted.affectedPieceIds, p.action.affectedPieceIds) &&
        accepted.baseRevisions.length === p.action.baseRevisions.length &&
        p.action.baseRevisions.every((base) =>
          accepted.baseRevisions.some(
            (revision) =>
              sameId(base.groupId, revision.groupId) && base.revision === revision.revision,
          ),
        ) &&
        accepted.intendedTransform.rotation === p.action.intendedTransform.rotation &&
        accepted.intendedTransform.translation.x === p.action.intendedTransform.translation.x &&
        accepted.intendedTransform.translation.y === p.action.intendedTransform.translation.y
      if (!finalAccepted && !sameId(client.recoveredPreviewActionId() ?? '', p.action.actionId)) {
        p.action = accepted ?? {
          ...p.action,
          affectedPieceIds: p.group.pieceIds,
          baseRevisions: [{ groupId: p.group.groupId, revision: p.group.revision }],
        }
        p.finalPrepared = false
        p.sent = ''
      }
    }
    if (
      recovering &&
      !p.interrupted &&
      p.sent &&
      !(p.sentFor === 'final' && client.recoveredPreviewActionId() === p.action.actionId)
    ) {
      const accepted = draft?.find(
        (action) => action.actionId.toLowerCase() === p.action.actionId.toLowerCase(),
      )
      const members = (action: Action) =>
        action.affectedPieceIds
          .map((id) => id.toLowerCase())
          .sort()
          .join(',')
      if (
        accepted?.intendedTransform.rotation !== p.action.intendedTransform.rotation ||
        accepted.intendedTransform.translation.x !== p.action.intendedTransform.translation.x ||
        accepted.intendedTransform.translation.y !== p.action.intendedTransform.translation.y ||
        members(accepted) !== members(p.action)
      )
        p.sent = ''
    }
    if (p.interrupted) {
      if (p.undoStarted) {
        p.restoring = true
        void client
          .undo(p.action.actionId)
          .then(() => {
            if (pending !== p) return
            discardPending(null)
            notify()
          })
          .catch((e: unknown) => {
            if (pending !== p) return
            discardPending(null)
            setError(String(e))
          })
        return
      }
      if (!draft) return
      const current = draft.find(
        (action) => action.actionId.toLowerCase() === p.action.actionId.toLowerCase(),
      )
      if (!current) {
        discardPending()
        notify()
      } else if (!p.original) {
        p.undoStarted = true
        flush()
      } else if (
        JSON.stringify(current.intendedTransform) !== JSON.stringify(p.original.intendedTransform)
      ) {
        p.restoring = true
        try {
          p.sentFor = 'restore'
          client.preview(p.original)
          client.recoverInterruptedPreview()
          p.restoring = false
        } catch (e) {
          p.restoring = false
          setError(String(e))
        }
      } else {
        discardPending(null)
        notify()
      }
      return
    }
    if (!p.active && !p.finalPrepared) {
      const base = now.turnBase
      const candidates = now.game.snapshot.groups.filter((group) => {
        const original = base?.groups.find((item) => sameId(item.groupId, group.groupId))
        return (
          original?.revision === group.revision &&
          original.finalPosition === group.finalPosition &&
          sameMembers(original.pieceIds, group.pieceIds) &&
          original.transform.rotation === group.transform.rotation &&
          original.transform.translation.x === group.transform.translation.x &&
          original.transform.translation.y === group.transform.translation.y
        )
      })
      p.action = suggestJoin(now.game, now.previews, p.action, p.desired, draft ?? [], candidates)
      p.finalPrepared = true
    }
    const value = JSON.stringify({ transform: p.desired, members: p.action.affectedPieceIds })
    if (value !== p.sent) {
      // Keep pointer rendering immediate while publishing only the newest drag
      // sample at 20 Hz. Final placement, rotation and recovery bypass the delay.
      const now = performance.now()
      const delay = DRAG_PREVIEW_INTERVAL_MS - (now - p.lastSentAt)
      if (
        p.active &&
        !recovering &&
        p.action.intendedTransform.rotation === p.desired.rotation &&
        delay > 0
      ) {
        previewTimer ??= window.setTimeout(() => {
          previewTimer = null
          flush()
        }, delay)
        return
      }
      if (previewTimer !== null) window.clearTimeout(previewTimer)
      previewTimer = null
      p.sent = value
      p.lastSentAt = now
      p.action = { ...p.action, intendedTransform: structuredClone(p.desired) }
      p.sentFor = p.active ? 'active' : 'final'
      try {
        client.preview(p.action)
      } catch (e) {
        setError(String(e))
      }
      return
    }
    const acceptedByServer = draft?.find(
      (action) => action.actionId.toLowerCase() === p.action.actionId.toLowerCase(),
    )
    if (!p.active && !now.issue && acceptedByServer) {
      discardPending({
        groupId: acceptedByServer.targetId,
        revision: 0,
        pieceIds: acceptedByServer.affectedPieceIds,
        transform: acceptedByServer.intendedTransform,
        finalPosition: false,
      })
      save()
      notify()
    }
  }
  const begin = (p: Pending) => {
    if (p.acquiring || client.getState('readonly').connection !== 'ready') return
    p.acquiring = true
    void client
      .begin()
      .then((turn) => {
        if (pending === p) {
          if (p.openingTurn) p.openedTurn = turn
          if (
            p.openingTurn &&
            client.getState('readonly').connection === 'ready' &&
            !client.getState('readonly').game?.ownTurn
          ) {
            discardPending(null)
            notify()
            return
          }
          flush()
        }
      })
      .catch((e: unknown) => {
        if (pending !== p) return
        discardPending()
        setError(String(e))
      })
  }
  const makePending = (group: Group, start: Point): Pending => {
    const currentGame = client.getState('readonly').game
    if (!currentGame) throw new Error('Game is not synchronized')
    const original =
      actions.find((action) =>
        action.affectedPieceIds.some((id) => group.pieceIds.some((member) => sameId(id, member))),
      ) ?? null
    return {
      group,
      start,
      origin: structuredClone(group.transform),
      desired: structuredClone(group.transform),
      sent: '',
      lastSentAt: -Infinity,
      sentFor: 'active',
      active: true,
      moved: false,
      acquiring: false,
      openingTurn: !currentGame.ownTurn,
      openedTurn: null,
      waitingForTurn: false,
      initialTurn: currentGame.ownTurn,
      puzzleId: currentGame.snapshot.puzzleId,
      finalPrepared: false,
      interrupted: false,
      restoring: false,
      undoStarted: false,
      original,
      action:
        original ??
        client.newAction({
          kind: group.pieceIds.length > 1 ? 'group' : 'piece',
          targetId: group.pieceIds.length > 1 ? group.groupId : group.pieceIds[0],
          affectedPieceIds: group.pieceIds,
          baseRevisions: [{ groupId: group.groupId, revision: group.revision }],
          intendedTransform: group.transform,
        }),
    }
  }
  const down = (event: PointerEvent, group: Group) => {
    if (
      event.button !== 0 ||
      state.connection !== 'ready' ||
      pending ||
      state.pendingSave ||
      state.pendingShape ||
      state.unresolvedCommand ||
      recoveryFailed ||
      (state.game?.ownTurn && proven === null)
    )
      return
    if (!canMove(group)) {
      if (remaining !== null && remaining > 0) {
        selected = group
        notify()
      }
      return
    }
    const p = point(event.clientX, event.clientY)
    if (!p) return
    event.preventDefault()
    pending = {
      ...makePending(group, p),
      startScreen: { x: event.clientX, y: event.clientY },
    }
    selected = group
    error = null
    dragging = true
    notify()
  }
  const updateDragPosition = (d: Pending, p: Point, x: number, y: number) => {
    const dx = p.x - d.start.x,
      dy = p.y - d.start.y
    if (!d.moved && d.startScreen && Math.hypot(x - d.startScreen.x, y - d.startScreen.y) < 5)
      return false
    d.moved = true
    d.desired = {
      ...d.origin,
      translation: {
        x: Math.round(d.origin.translation.x + dx),
        y: Math.round(d.origin.translation.y + dy),
      },
    }
    const now = client.getState('readonly')
    if ((now.connection === 'ready' && !d.waitingForTurn) || canShowOpeningGhost(d, now))
      setGhost({ ids: d.action.affectedPieceIds, transform: d.desired })
    return true
  }
  const move = (event: PointerEvent) => {
    const cursorPoint = point(event.clientX, event.clientY)
    if (cursorPoint) {
      cursorPosition = { x: Math.round(cursorPoint.x), y: Math.round(cursorPoint.y) }
      const now = performance.now()
      const delay = 50 - (now - lastCursor)
      if (delay <= 0) {
        if (cursorTimer !== null) window.clearTimeout(cursorTimer)
        cursorTimer = null
        lastCursor = now
        client.sendCursor(cursorPosition)
      } else {
        cursorTimer ??= window.setTimeout(() => {
          cursorTimer = null
          if (cursorPosition) {
            lastCursor = performance.now()
            client.sendCursor(cursorPosition)
          }
        }, delay)
      }
    }
    const d = pending
    const connection = client.getState('readonly').connection
    if (!d?.active || connection === 'disconnected' || !cursorPoint) return
    if (!updateDragPosition(d, cursorPoint, event.clientX, event.clientY)) return
    begin(d)
    flush()
  }
  const up = (event?: PointerEvent) => {
    const d = pending
    if (!d) return
    if (event && d.active) {
      const p = point(event.clientX, event.clientY)
      if (p) updateDragPosition(d, p, event.clientX, event.clientY)
    }
    if (!d.moved) {
      discardPending()
      notify()
      return
    }
    d.active = false
    d.sent = ''
    flush()
  }
  const abort = () => {
    const d = pending
    if (!d?.active) return
    selected = null
    error = t('probe.interrupted')
    if (!d.moved || !d.acquiring) {
      discardPending()
      notify()
      return
    }
    d.active = false
    d.interrupted = true
    notify()
    client.recoverInterruptedPreview()
    flush()
  }
  const canRotate = (group: Group) => {
    if (
      state.connection !== 'ready' ||
      client.getState('readonly').connection !== 'ready' ||
      state.pendingSave ||
      state.pendingShape ||
      state.unresolvedCommand ||
      recoveryFailed ||
      (state.game?.ownTurn &&
        proven === null &&
        !(pending?.active && state.previewPending && client.acknowledgedDraft('readonly') !== null))
    )
      return false
    return pending ? pending.active && sameId(pending.group.groupId, group.groupId) : canMove(group)
  }
  const rotate = (group: Group) => {
    if (!canRotate(group)) return
    const piece = pieceMap.get(group.pieceIds[0].toLowerCase())
    if (!piece) return
    const current = pending
    const center = transformed(
      {
        x: piece.solvedPosition.x + piece.referencePoint.x,
        y: piece.solvedPosition.y + piece.referencePoint.y,
      },
      current?.desired ?? group.transform,
    )
    if (current) {
      const dx = current.desired.translation.x - current.origin.translation.x,
        dy = current.desired.translation.y - current.origin.translation.y
      current.desired = turnAt(current.desired, center)
      current.origin = {
        rotation: current.desired.rotation,
        translation: {
          x: current.desired.translation.x - dx,
          y: current.desired.translation.y - dy,
        },
      }
      current.moved = true
      setGhost({ ids: current.action.affectedPieceIds, transform: current.desired })
      begin(current)
      flush()
      return
    }
    const d = makePending(group, center)
    d.active = false
    d.moved = true
    d.desired = turnAt(group.transform, center)
    pending = d
    selected = group
    error = null
    dragging = true
    setGhost({ ids: d.action.affectedPieceIds, transform: d.desired })
    begin(d)
    flush()
  }

  function start() {
    if (started || disposed) return
    started = true
    try {
      const savedUndo = sessionStorage.getItem('world-jigsaw-pending-undo')
      if (savedUndo) {
        const value: unknown = JSON.parse(savedUndo)
        if (!validate('UndoMove', value).valid) throw new Error('Invalid saved Undo request')
        undoMove = value as UndoMove
      }
      const saved =
        sessionStorage.getItem('world-jigsaw-pending-save') ??
        sessionStorage.getItem('world-jigsaw-pending-confirm')
      if (saved && !client.getState('readonly').pendingSave)
        client.restorePendingSave(JSON.parse(saved) as Confirm)
    } catch (e) {
      recoveryFailed = true
      setError(String(e))
    }
    unsubscribe = client.subscribe((next) => {
      const current = pending
      const previousTurn = current?.initialTurn
      const nextTurn = next.game?.ownTurn
      // The transport keeps sibling observers ready, but a foreign revision revokes
      // local editing proof. Release the local presentation without undoing their work.
      if (current && next.issue === 'This draft is being edited in another tab.') {
        discardPending(null)
      } else if (current && next.connection !== 'ready') {
        ghost = canShowOpeningGhost(current, next)
          ? { ids: current.action.affectedPieceIds, transform: current.desired }
          : null
        selected = null
        current.waitingForTurn = true
        if (next.connection !== 'disconnected') {
          client.recoverInterruptedPreview()
        }
        if (
          next.game?.snapshot.puzzleId.toLowerCase() !== current.puzzleId.toLowerCase() ||
          (current.interrupted &&
            next.connection === 'disconnected' &&
            state.connection !== 'ready' &&
            state.connection !== 'disconnected') ||
          (!current.interrupted && next.connection === 'disconnected')
        ) {
          discardPending()
        }
      } else if (
        current &&
        (next.game?.snapshot.puzzleId.toLowerCase() !== current.puzzleId.toLowerCase() ||
          (!nextTurn && (!current.openingTurn || current.openedTurn)))
      ) {
        discardPending(null)
      } else if (current && previousTurn && nextTurn && !sameTurn(previousTurn, nextTurn)) {
        discardPending(null)
      } else if (
        current &&
        current.waitingForTurn &&
        !current.interrupted &&
        next.game &&
        (!nextTurn || client.provenDraft('readonly') !== null) &&
        !pendingStillValid(
          current,
          next.game,
          nextTurn ? (client.provenDraft('readonly') ?? []) : [],
        )
      ) {
        discardPending(null)
      } else if (
        current &&
        current.waitingForTurn &&
        !current.openingTurn &&
        nextTurn &&
        client.provenDraft('readonly') === null &&
        (!current.interrupted || client.pendingUndoActionId() === null)
      ) {
        discardPending(null)
      }
      if (pending?.openingTurn && pending.openedTurn && next.connection === 'ready' && nextTurn)
        pending.initialTurn = nextTurn
      if (next.connection === 'ready' && state.connection !== 'ready')
        client.sendCursor(cursorPosition)
      if (next.pendingSave !== state.pendingSave) {
        if (next.pendingSave)
          sessionStorage.setItem('world-jigsaw-pending-save', JSON.stringify(next.pendingSave))
        else if (!recoveryFailed) {
          sessionStorage.removeItem('world-jigsaw-pending-save')
          sessionStorage.removeItem('world-jigsaw-pending-confirm')
        }
      }
      if (next.connection === 'resyncing' && next.issue?.startsWith('Preview rejected:')) {
        const current = pending
        if (current?.sentFor === 'active' && !current.interrupted) {
          if (!current.active) current.sent = ''
        } else {
          discardPending(null)
          error = next.issue
        }
      }
      if (next.previewRejection && !state.previewRejection) {
        const current = pending
        if (current && current.sentFor !== 'active') {
          discardPending(null)
          error = t('game.invalidPlacement')
        }
      }
      if (state.pendingSave && !next.pendingSave && !next.issue)
        error = error === t('game.invalidPlacement') ? null : error
      state = next
      notify()
      queueMicrotask(flush)
    }, 'readonly')

    void client.connect().catch(() => {
      /* State publishes connection errors. */
    })
    timers.push(
      window.setInterval(() => {
        if (cursorPosition) client.sendCursor(cursorPosition)
      }, 2000),
    )
    timers.push(
      window.setInterval(() => {
        if (state.connection === 'ready' && state.game?.ownTurn) {
          try {
            client.heartbeat()
          } catch {
            /* The adapter publishes the failure. */
          }
        }
      }, 5000),
    )
    timers.push(
      window.setInterval(() => {
        if (state.puzzleUnavailable && state.connection === 'disconnected')
          void client.connect().catch(() => {
            /* State publishes connection errors. */
          })
      }, 10000),
    )
  }

  const cancel = () => {
    discardPending(null)
    const cancellation = client.cancel()
    notify()
    void cancellation
      .then(() => {
        setError(null)
      })
      .catch((e: unknown) => {
        setError(String(e))
      })
  }
  const undo = () => {
    if (saving || dragging || state.previewPending || state.pendingSave) return
    const actionId =
      client.pendingUndoActionId() ?? client.provenDraft('readonly')?.at(-1)?.actionId
    if (actionId) {
      selected = null
      notify()
      void client
        .undo(actionId)
        .then(() => {
          setError(error === t('game.invalidPlacement') ? null : error)
        })
        .catch((e: unknown) => {
          setError(String(e))
        })
    } else if (game && (latestMove || undoMove)) {
      const targetCommandId = undoMove?.targetCommandId ?? latestMove
      if (!targetCommandId) return
      const payload = undoMove ?? {
        schemaVersion: 1 as const,
        puzzleId: game.snapshot.puzzleId,
        commandId: crypto.randomUUID(),
        targetCommandId,
      }
      try {
        sessionStorage.setItem('world-jigsaw-pending-undo', JSON.stringify(payload))
      } catch (e) {
        setError(String(e))
        return
      }
      undoMove = payload
      saving = true
      notify()
      void client
        .undoMove(payload)
        .then((result) => {
          if (result.outcome === 'confirmed' || result.outcome === 'rejected') {
            undoMove = null
            latestMove = null
            undoKey = ''
            sessionStorage.removeItem('world-jigsaw-pending-undo')
            error = result.error?.message ?? null
          }
        })
        .catch((e: unknown) => {
          setError(String(e))
        })
        .finally(() => {
          saving = false
          notify()
        })
    }
  }
  const save = () => {
    if (recoveryFailed || saving) return
    // A retry must also persist the exact payload before it is sent.
    try {
      if (state.pendingSave)
        sessionStorage.setItem('world-jigsaw-pending-save', JSON.stringify(state.pendingSave))
    } catch (e) {
      setError(String(e))
      return
    }
    saving = true
    void client
      .save()
      .then((result) => {
        if (result.outcome === 'confirmed' || result.outcome === 'rejected') {
          discardPending(null)
          notify()
        }
      })
      .catch((e: unknown) => {
        setError(String(e))
      })
      .finally(() => {
        saving = false
        notify()
      })
  }
  function getView() {
    const pendingSave = state.pendingSave
    const savingActions =
      pendingSave && game && sameId(pendingSave.puzzleId, game.snapshot.puzzleId)
        ? pendingSave.actions
        : null
    const acknowledged = savingActions ?? client.acknowledgedDraft('readonly') ?? []
    const acknowledgedIds = new Set(acknowledged.map((action) => action.actionId.toLowerCase()))
    const previews = [
      ...Object.values(state.previews).flatMap((turn) =>
        turn.closed || sameId(turn.turnId, state.recoveryView?.turn.turnId ?? '')
          ? []
          : Object.values(turn.actions),
      ),
      ...(state.recoveryView?.actions ?? []),
      ...Object.values(state.peerRecoveryViews).flatMap((view) => view.actions),
    ]
    return {
      state,
      game,
      actions: savingActions ?? actions,
      proven,
      pendingMoves,
      remaining,
      selected,
      error,
      dragging,
      pending,
      ghost:
        !state.recoveryView &&
        (state.connection === 'ready' || (pending && canShowOpeningGhost(pending, state)))
          ? ghost
          : null,
      previews: [
        ...previews.filter((action) => !acknowledgedIds.has(action.actionId.toLowerCase())),
        ...acknowledged,
      ],
      undoPending: client.pendingUndoActionId() !== null || undoMove !== null,
      canUndo:
        latestMove !== null ||
        undoMove !== null ||
        actions.length > 0 ||
        client.pendingUndoActionId() !== null,
      saving,
      summaryUnavailable: state.connection === 'ready' && summaryFailure === summaryKey,
      activeGroup: pending?.active ? pending.group : null,
      connected:
        game?.snapshot.groups.reduce(
          (count, group) => count + (group.pieceIds.length > 1 ? group.pieceIds.length : 0),
          0,
        ) ?? 0,
    }
  }
  derive()
  return {
    client,
    start,
    getView,
    canMove,
    canRotate,
    down,
    move,
    up,
    abort,
    rotate,
    cancel,
    undo,
    save,
    setError,
    retrySummary() {
      summaryFailure = null
      requestedSummary = null
      notify()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      listener()
      return () => {
        listeners.delete(listener)
      }
    },
    leave() {
      if (cursorTimer !== null) window.clearTimeout(cursorTimer)
      cursorTimer = null
      cursorPosition = null
      lastCursor = -Infinity
      client.sendCursor(null)
    },
    destroy() {
      disposed = true
      unsubscribe?.()
      summaryController?.abort()
      undoController?.abort()
      if (cursorTimer !== null) window.clearTimeout(cursorTimer)
      if (previewTimer !== null) window.clearTimeout(previewTimer)
      for (const timer of timers) window.clearInterval(timer)
      listeners.clear()
      client.disconnect()
    },
  }
}

export type BoardController = ReturnType<typeof createBoardController>
export type BoardView = ReturnType<BoardController['getView']>
