import { applyBoardChanged, applyPreview, validate, validateBoard } from '@world-jigsaw/contracts'
import { realtimeSocket } from './webtransport-socket'
import type {
  Action,
  BoardChanged,
  BoardEventHistory,
  Cancel,
  CancelResult,
  CommandResult,
  Confirm,
  ConfirmV2,
  CurrentGame,
  Preview,
  PreviewCleared,
  LeaseRenewed,
  PreviewRejected,
  PreviewAcceptedV2,
  SubscribedV2,
  ResyncRequired,
  Session,
  PreviewState,
  PuzzleChanged,
  Subscribed,
  Turn,
  UndoV2,
  UndoMove,
  UndoResult,
  ShapeChange,
  ShapeResult,
  CursorPresence,
  DraftUpdated,
  Point,
  Snapshot,
} from '@world-jigsaw/contracts'

/** Provisional adapter for the private same-origin v1 service. It does not render a game. */
export interface LiveGameState {
  displayName?: string
  connection: 'disconnected' | 'connecting' | 'ready' | 'resyncing'
  puzzleUnavailable: boolean
  game: CurrentGame | null
  turnBase: Snapshot | null
  previews: Record<string, PreviewState>
  /** Tentative appearance only; never used for commands or draft proof. */
  recoveryView: { turn: Turn; actions: Action[]; awaitingUndo?: boolean } | null
  peerRecoveryViews: Record<
    string,
    { generation: number; sequence: number; actions: Action[]; deadline: number }
  >
  previewPending: boolean
  previewRejection: PreviewRejected | null
  cursors: Record<string, CursorPresence>
  pendingSave: Confirm | null
  pendingShape: ShapeChange | null
  unresolvedCommand: { puzzleId: string; commandId: string } | null
  issue: string | null
}

type Socket = Pick<
  WebSocket,
  'send' | 'close' | 'onopen' | 'onmessage' | 'onclose' | 'onerror' | 'bufferedAmount'
>
interface DraftProof {
  turn: Turn
  revision: number
  nextSequence: number
  actions: Action[]
}
interface Flight {
  sequence: number
  submissionId: string
  actionId: string
  draftRevision: number
  proof: DraftProof | null
  recover: boolean
}
export interface LiveGameDependencies {
  fetch: typeof fetch
  socket: (url: string) => Socket
  origin: string
  id: () => string
}

const defaults = (): LiveGameDependencies => ({
  fetch: window.fetch.bind(window),
  socket: (url) =>
    realtimeSocket(url, { fetch: window.fetch.bind(window), origin: window.location.origin }),
  origin: window.location.origin,
  id: () => crypto.randomUUID(),
})

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// Published game state is JSON and updates replace changed branches. Once frozen,
// an unchanged board or definition can be shared by every read-only UI read.
function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value) as unknown[]) freezeSnapshot(child)
    Object.freeze(value)
  }
  return value
}

type StateAccess = 'copy' | 'readonly'
class GameRequestError extends Error {
  readonly definitive: boolean
  readonly code: string
  readonly path: string

  constructor(message: string, definitive: boolean, code: string, path: string) {
    super(message)
    this.definitive = definitive
    this.code = code
    this.path = path
  }
}
// The schema name determines the corresponding return type at the call site.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function checked<T>(name: string, value: unknown): T {
  if (!validate(name, value).valid) throw new Error(`Invalid ${name} from game service`)
  return value as T
}

// The definition contains only JSON values. Sorted keys and JSON's number/string encoding
// implement the canonical form used by the v1 checksum for these contract values.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

async function verifyGame(game: CurrentGame) {
  if (!validateBoard(game.definition, game.snapshot).valid) throw new Error('Invalid board')
  const { checksum, ...definition } = game.definition
  const bytes = new TextEncoder().encode(canonical(definition))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const actual = `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
  if (checksum !== actual) throw new Error('Definition checksum mismatch')
}

function matchesDraft(
  candidate: DraftProof | null,
  reply: Pick<SubscribedV2, 'ownTurn' | 'draftRevision' | 'nextSequence' | 'actions'>,
) {
  return Boolean(
    candidate &&
    reply.ownTurn &&
    sameId(candidate.turn.puzzleId, reply.ownTurn.puzzleId) &&
    sameId(candidate.turn.turnId, reply.ownTurn.turnId) &&
    candidate.turn.generation === reply.ownTurn.generation &&
    candidate.turn.turnRevision === reply.ownTurn.turnRevision &&
    candidate.revision === reply.draftRevision &&
    candidate.nextSequence === reply.nextSequence &&
    canonical(candidate.actions) === canonical(reply.actions),
  )
}

export class LiveGame {
  private state: LiveGameState = {
    connection: 'disconnected',
    puzzleUnavailable: false,
    game: null,
    turnBase: null,
    previews: {},
    recoveryView: null,
    peerRecoveryViews: {},
    previewPending: false,
    previewRejection: null,
    cursors: {},
    pendingSave: null,
    pendingShape: null,
    unresolvedCommand: null,
    issue: null,
  }
  private listeners = new Set<() => void>()
  private cursorTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private peerRecoveryTimer: ReturnType<typeof setTimeout> | null = null
  private previewDeadlines = new Map<string, number>()
  private currentClock = { started: 0, wallTime: 0, serverTime: NaN, endsAt: NaN }
  private undoHandoff: {
    request: UndoV2
    sessionExpiresAt: string
    timer: ReturnType<typeof setTimeout>
  } | null = null
  private socket: Socket | null = null
  private subscriptionRequest: 'draft-updates' | 'legacy' | null = null
  private draftUpdatesEnabled = false
  private connectionTimer: ReturnType<typeof setTimeout> | null = null
  private connectionRequest: AbortController | null = null
  private epoch = 0
  private history: BoardEventHistory = { byVersion: new Map(), eventIds: new Set() }
  private sequence = 0
  private uncertainDraft = false
  private inFlight: Flight | null = null
  private lostPreview: Flight | null = null
  private recoveredPreviewId: string | null = null
  private draftRevision: number | null = null
  private acceptedActions: Action[] = []
  private draftProof: DraftProof | null = null
  private beginRequest: { schemaVersion: 1; puzzleId: string; requestId: string } | null = null
  private cancelRequest: Cancel | null = null
  private undoRequest: UndoV2 | null = null
  private undoBaseProof: DraftProof | null = null
  private saveBusy: { payload: Confirm; epoch: number } | null = null
  private shapeBusy = false
  private readonly deps: LiveGameDependencies

  constructor(deps: LiveGameDependencies = defaults()) {
    this.deps = deps
  }

  getState(access: StateAccess = 'copy'): LiveGameState {
    return access === 'readonly' ? freezeSnapshot(this.state) : structuredClone(this.state)
  }

  /** Return only actions whose latest revision this client has proven. */
  provenDraft(access: StateAccess = 'copy'): Action[] | null {
    return this.inFlight ? null : this.acknowledgedDraft(access)
  }

  /** Display the last accepted poses while a newer preview awaits its receipt. */
  acknowledgedDraft(access: StateAccess = 'copy'): Action[] | null {
    if (
      this.state.connection !== 'ready' ||
      !this.state.game?.ownTurn ||
      this.uncertainDraft ||
      this.state.pendingSave ||
      this.state.pendingShape ||
      this.state.unresolvedCommand ||
      this.undoRequest ||
      this.cancelRequest ||
      this.draftRevision === null
    )
      return null
    // Receipts replace the accepted array. A frozen view can be reused for every
    // pointer/cursor update without copying the whole draft on the render path.
    return access === 'readonly'
      ? freezeSnapshot(this.acceptedActions)
      : structuredClone(this.acceptedActions)
  }

  /** The server revision associated with the locally proven action set. */
  provenDraftRevision(): number | null {
    return this.provenDraft('readonly') === null ? null : this.draftRevision
  }

  recoveredPreviewActionId(): string | null {
    return this.recoveredPreviewId
  }

  pendingUndoActionId(): string | null {
    return this.undoRequest?.actionId ?? null
  }

  subscribe(listener: (state: LiveGameState) => void, access: StateAccess = 'copy'): () => void {
    const notify = () => {
      listener(this.getState(access))
    }
    this.listeners.add(notify)
    notify()
    return () => this.listeners.delete(notify)
  }

  private publish(patch: Partial<LiveGameState>) {
    this.state = { ...this.state, ...patch }
    for (const notify of this.listeners) notify()
  }

  private clearRecoveryView() {
    if (this.recoveryTimer !== null) clearTimeout(this.recoveryTimer)
    this.recoveryTimer = null
  }

  private retainRecoveryView(undo = this.undoRequest): LiveGameState['recoveryView'] {
    const game = this.state.game
    const turn = game?.ownTurn
    const preview = turn && this.state.previews[turn.turnId.toLowerCase()]
    if (
      !game ||
      !turn ||
      this.state.connection !== 'ready' ||
      !preview ||
      preview.closed ||
      preview.generation !== turn.generation
    )
      return null
    const displayed = Object.values(preview.actions)
    const awaitingUndo = Boolean(
      undo &&
      sameId(undo.turnId, turn.turnId) &&
      sameId(undo.puzzleId, turn.puzzleId) &&
      undo.generation === turn.generation &&
      undo.turnRevision === turn.turnRevision,
    )
    // Keep the last displayed membership until the handoff replaces the entire
    // generation. A joined survivor can split, so a local subtraction is insufficient.
    if (!displayed.length) return null
    // The server sampled serverTime after the current-game request began. Subtracting
    // the entire elapsed request time gives a conservative lease/rollover bound.
    const remaining = this.remainingLease(turn.expiresAt)
    if (!Number.isFinite(remaining) || remaining <= 0) return null
    this.clearRecoveryView()
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null
      this.publish({ recoveryView: null })
    }, remaining)
    return { turn, actions: displayed, ...(awaitingUndo && { awaitingUndo: true }) }
  }

  private clearPeerRecovery() {
    if (this.peerRecoveryTimer !== null) clearTimeout(this.peerRecoveryTimer)
    this.peerRecoveryTimer = null
  }

  private schedulePeerRecovery(views: LiveGameState['peerRecoveryViews']) {
    this.clearPeerRecovery()
    const deadline = Object.values(views).reduce(
      (min, view) => Math.min(min, view.deadline),
      Infinity,
    )
    if (!Number.isFinite(deadline)) return
    this.peerRecoveryTimer = setTimeout(
      () => {
        this.peerRecoveryTimer = null
        const now = performance.now()
        const remaining = Object.fromEntries(
          Object.entries(this.state.peerRecoveryViews).filter(([, view]) => view.deadline > now),
        )
        this.schedulePeerRecovery(remaining)
        this.publish({ peerRecoveryViews: remaining })
      },
      Math.max(0, deadline - performance.now()),
    )
  }

  private previewDeadline(preview: Preview): number {
    return performance.now() + this.remainingLease(preview.expiresAt)
  }

  private retainPeerRecovery(): LiveGameState['peerRecoveryViews'] {
    if (this.state.connection !== 'ready' || !this.state.game) return this.state.peerRecoveryViews
    const ownId = this.state.game.ownTurn?.turnId.toLowerCase()
    const views: LiveGameState['peerRecoveryViews'] = {}
    for (const [key, preview] of Object.entries(this.state.previews)) {
      const deadline = this.previewDeadlines.get(key)
      const actions = Object.values(preview.actions)
      if (
        key !== ownId &&
        !preview.closed &&
        deadline !== undefined &&
        Number.isFinite(deadline) &&
        deadline > performance.now() &&
        actions.length > 0
      )
        views[key] = {
          generation: preview.generation,
          sequence: preview.sequence,
          actions,
          deadline,
        }
    }
    this.schedulePeerRecovery(views)
    return views
  }

  private async request<T>(
    path: string,
    name: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const read = async () => {
      const response = await this.deps.fetch(path, {
        ...(signal ? { signal } : {}),
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body === undefined
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      })
      const value: unknown = await response.json()
      if (!response.ok) {
        const error = checked<{ error: { code: string; message: string; retryable: boolean } }>(
          'ErrorResponse',
          value,
        )
        throw new GameRequestError(
          `${error.error.code}: ${error.error.message}`,
          response.status < 500 && !error.error.retryable,
          error.error.code,
          path,
        )
      }
      return checked<T>(name, value)
    }
    if (!signal) return read()
    signal.throwIfAborted()
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        const reason: unknown = signal.reason
        reject(reason instanceof Error ? reason : new Error('Game request canceled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      // Bound both headers and body, even if a transport ignores cancellation.
      return await Promise.race([read(), aborted])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /** Explicit reconnects always re-read the current game. */
  connect(): Promise<void> {
    return this.reconnect(null)
  }

  // A full read verifies the geometry. Storage pins its checksum and UTC close
  // to the puzzle ID and definition version. Keep the original clock sample,
  // including HTTP transit and wall time spent asleep between subscriptions.
  private remainingLease(expiresAt: string) {
    const { started, wallTime, serverTime, endsAt } = this.currentClock
    const elapsed = Math.max(performance.now() - started, Date.now() - wallTime)
    return Math.min(Date.parse(expiresAt), endsAt) - serverTime - elapsed
  }

  private async reconnect(undo: UndoV2 | null): Promise<void> {
    const recoveryView = this.retainRecoveryView() ?? this.state.recoveryView
    const peerRecoveryViews = this.retainPeerRecovery()
    this.previewDeadlines.clear()
    const epoch = ++this.epoch
    this.stopSocket()
    if (this.inFlight) {
      this.uncertainDraft = true
      this.lostPreview = this.inFlight
    }
    this.inFlight = null
    this.publish({
      connection: this.state.connection === 'resyncing' ? 'resyncing' : 'connecting',
      turnBase: null,
      previews: {},
      recoveryView,
      peerRecoveryViews,
      cursors: {},
      previewPending: false,
      previewRejection: null,
    })
    if (epoch !== this.epoch) return
    const controller = new AbortController()
    this.connectionRequest = controller
    const requestTimer = setTimeout(() => {
      controller.abort(new Error('Game request timed out; reconnect to resynchronize.'))
    }, 20_000)
    try {
      const session = await this.request<Session>(
        '/api/v1/session',
        'Session',
        {},
        controller.signal,
      )
      if (epoch === this.epoch) this.publish({ displayName: session.displayName })
      if (epoch !== this.epoch) return
      const cached = this.state.game
      const turn = cached?.ownTurn
      let game: CurrentGame | null
      if (
        undo &&
        cached &&
        turn &&
        sameId(turn.turnId, undo.turnId) &&
        sameId(turn.puzzleId, undo.puzzleId) &&
        turn.generation === undo.generation &&
        turn.turnRevision === undo.turnRevision &&
        this.remainingLease(turn.expiresAt) > 0 &&
        this.remainingLease(session.expiresAt) > 0
      ) {
        game = cached
        const timer = setTimeout(
          () => {
            if (epoch === this.epoch && this.undoHandoff) this.refreshAfterUndoMismatch()
          },
          Math.min(5000, this.remainingLease(turn.expiresAt)),
        )
        this.undoHandoff = { request: undo, sessionExpiresAt: session.expiresAt, timer }
        this.publish({ connection: 'resyncing' })
      } else {
        game = await this.readCurrent(epoch, controller.signal)
      }
      if (!game || epoch !== this.epoch) return
      clearTimeout(requestTimer)
      this.connectionRequest = null
      const url = new URL('/api/v1/game/stream', this.deps.origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      const socket = this.deps.socket(url.toString())
      this.socket = socket
      socket.onopen = () => {
        if (epoch === this.epoch) this.requestSubscription(true)
      }
      socket.onmessage = (event) => {
        if (epoch === this.epoch) this.receive(event.data)
      }
      socket.onclose = () => {
        this.connectionLost(epoch, 'Connection lost; reconnect to resynchronize.')
      }
      socket.onerror = () => {
        if (epoch === this.epoch)
          this.publish({ issue: 'Game stream error; reconnect if it closes.' })
      }
      // Opening the transport is not enough: editing needs the atomic handoff.
      // A silent socket must still expose the existing explicit Reconnect action.
      this.connectionTimer = setTimeout(() => {
        this.connectionLost(epoch, 'Game connection timed out; reconnect to resynchronize.')
      }, 10_000)
    } catch (error) {
      if (epoch === this.epoch && this.undoHandoff) {
        this.refreshAfterUndoMismatch()
        return
      }
      if (epoch === this.epoch) {
        this.clearRecoveryView()
        this.clearPeerRecovery()
        this.previewDeadlines.clear()
        this.publish({
          connection: 'disconnected',
          recoveryView: null,
          peerRecoveryViews: {},
          issue: String(error),
          ...(error instanceof GameRequestError &&
          error.path === '/api/v1/game/current' &&
          error.code === 'PUZZLE_UNAVAILABLE'
            ? { game: null, previews: {}, puzzleUnavailable: true }
            : {}),
        })
      }
      throw error
    } finally {
      clearTimeout(requestTimer)
      if (this.connectionRequest === controller) this.connectionRequest = null
    }
  }

  private connectionLost(epoch: number, issue: string, unavailable = false) {
    if (epoch === this.epoch && this.undoHandoff && !unavailable) {
      this.refreshAfterUndoMismatch()
      return
    }
    if (epoch !== this.epoch) return
    const recoveryView = unavailable ? null : (this.retainRecoveryView() ?? this.state.recoveryView)
    const peerRecoveryViews = unavailable ? {} : this.retainPeerRecovery()
    if (unavailable) this.clearPeerRecovery()
    this.previewDeadlines.clear()
    if (!recoveryView) this.clearRecoveryView()
    ++this.epoch
    if (this.inFlight) {
      this.uncertainDraft = true
      this.lostPreview = this.inFlight
    }
    this.inFlight = null
    this.stopSocket()
    this.publish({
      connection: 'disconnected',
      turnBase: null,
      cursors: {},
      previews: {},
      recoveryView,
      peerRecoveryViews,
      previewPending: false,
      issue,
      ...(unavailable ? { game: null, puzzleUnavailable: true } : {}),
    })
  }

  private async readCurrent(epoch: number, signal?: AbortSignal): Promise<CurrentGame | null> {
    const currentReadStarted = performance.now()
    const currentReadWallTime = Date.now()
    const game = await this.request<CurrentGame>(
      '/api/v1/game/current',
      'CurrentGame',
      undefined,
      signal,
    )
    if (epoch !== this.epoch) return null
    await verifyGame(game)
    signal?.throwIfAborted()
    if (epoch !== this.epoch) return null
    this.currentClock = {
      started: currentReadStarted,
      wallTime: currentReadWallTime,
      serverTime: Date.parse(game.serverTime),
      endsAt: Math.min(Date.parse(game.endsAt), Date.parse(game.day + 'T00:00:00Z') + 86_400_000),
    }
    this.uncertainDraft = Boolean(game.ownTurn)
    if (
      this.beginRequest &&
      (game.ownTurn || !sameId(this.beginRequest.puzzleId, game.snapshot.puzzleId))
    )
      this.beginRequest = null
    if (this.cancelRequest && !sameId(this.cancelRequest.puzzleId, game.snapshot.puzzleId))
      this.cancelRequest = null
    if (this.undoRequest && !sameId(this.undoRequest.puzzleId, game.snapshot.puzzleId)) {
      this.undoRequest = null
      this.undoBaseProof = null
    }
    this.history = { byVersion: new Map(), eventIds: new Set() }
    const view = this.state.recoveryView
    const previous = this.state.game
    const sameDefinition =
      previous?.day === game.day &&
      sameId(previous.snapshot.puzzleId, game.snapshot.puzzleId) &&
      previous.definition.checksum === game.definition.checksum
    // verifyGame checked the fetched geometry before we reuse the previous instance.
    if (sameDefinition) {
      game.definition = previous.definition
      // A racing HTTP read must not undo a validated stream event on screen.
      // Identity state remains fenced until the atomic subscription catches up.
      if (game.snapshot.boardVersion < previous.snapshot.boardVersion)
        game.snapshot = previous.snapshot
    }
    const keepView =
      view &&
      sameDefinition &&
      game.ownTurn &&
      sameId(game.ownTurn.turnId, view.turn.turnId) &&
      ((game.ownTurn.generation === view.turn.generation &&
        game.ownTurn.turnRevision === view.turn.turnRevision) ||
        (view.awaitingUndo &&
          game.ownTurn.generation === view.turn.generation + 1 &&
          game.ownTurn.turnRevision === view.turn.turnRevision + 1))
    if (!keepView) this.clearRecoveryView()
    const endDeadline = performance.now() + this.remainingLease(game.endsAt)
    const peerViews = sameDefinition
      ? Object.fromEntries(
          Object.entries(this.state.peerRecoveryViews)
            .map(
              ([key, peer]) =>
                [key, { ...peer, deadline: Math.min(peer.deadline, endDeadline) }] as const,
            )
            .filter(
              ([, peer]) => Number.isFinite(peer.deadline) && peer.deadline > performance.now(),
            ),
        )
      : {}
    this.schedulePeerRecovery(peerViews)
    this.publish({
      game,
      connection: 'resyncing',
      recoveryView: keepView ? view : null,
      peerRecoveryViews: peerViews,
    })
    return game
  }

  private clearUndoHandoff() {
    if (this.undoHandoff) clearTimeout(this.undoHandoff.timer)
    this.undoHandoff = null
  }

  private refreshAfterUndoMismatch() {
    this.resync('Undo subscription changed; refreshing the current game.', null, true)
  }

  disconnect() {
    this.clearRecoveryView()
    this.clearPeerRecovery()
    this.previewDeadlines.clear()
    ++this.epoch
    if (this.inFlight) {
      this.uncertainDraft = true
      this.lostPreview = this.inFlight
    }
    this.inFlight = null
    this.stopSocket()
    this.publish({
      connection: 'disconnected',
      turnBase: null,
      previews: {},
      recoveryView: null,
      peerRecoveryViews: {},
      cursors: {},
      previewPending: false,
    })
  }

  private stopSocket() {
    this.connectionRequest?.abort(new Error('Connection replaced or disconnected'))
    this.connectionRequest = null
    this.clearConnectionTimer()
    this.clearUndoHandoff()
    for (const timer of this.cursorTimers.values()) clearTimeout(timer)
    this.cursorTimers.clear()
    const socket = this.socket
    this.socket = null
    this.subscriptionRequest = null
    this.draftUpdatesEnabled = false
    if (socket) {
      socket.onclose = null
      socket.close()
    }
  }

  private requestSubscription(includeDraftUpdates: boolean) {
    if (!this.socket || !this.state.game) throw new Error('Missing game subscription transport')
    this.subscriptionRequest = includeDraftUpdates ? 'draft-updates' : 'legacy'
    this.socket.send(
      JSON.stringify({
        schemaVersion: 1,
        type: 'subscribe.v2',
        puzzleId: this.state.game.snapshot.puzzleId,
        afterBoardVersion: null,
        includeTurnBase: true,
        ...(includeDraftUpdates ? { includeDraftUpdates: true } : {}),
      }),
    )
  }

  private clearConnectionTimer() {
    if (this.connectionTimer !== null) clearTimeout(this.connectionTimer)
    this.connectionTimer = null
  }

  private resync(
    reason: string,
    game = this.state.game,
    discardView = false,
    undo: UndoV2 | null = null,
  ) {
    const epoch = ++this.epoch
    const recoveryView = discardView
      ? null
      : (this.retainRecoveryView(undo ?? this.undoRequest) ?? this.state.recoveryView)
    const peerRecoveryViews = game ? this.retainPeerRecovery() : {}
    if (!game) this.clearPeerRecovery()
    this.previewDeadlines.clear()
    if (!recoveryView) this.clearRecoveryView()
    // Fence callbacks before notifying listeners: a resync publication must not
    // make a queued handoff from the old socket eligible to restore readiness.
    this.stopSocket()
    this.publish({
      issue: reason,
      connection: 'resyncing',
      turnBase: null,
      game,
      previews: {},
      recoveryView,
      peerRecoveryViews,
      cursors: {},
    })
    if (epoch !== this.epoch) return
    void this.reconnect(undo).catch(() => {
      // connect() has already published the error.
    })
  }

  private undoProof(payload: UndoV2, survivors?: Action[]): DraftProof | null {
    const proof = this.undoBaseProof ?? this.draftProof
    if (
      !proof ||
      !sameId(proof.turn.puzzleId, payload.puzzleId) ||
      !sameId(proof.turn.turnId, payload.turnId) ||
      proof.turn.generation !== payload.generation ||
      proof.turn.turnRevision !== payload.turnRevision ||
      proof.revision !== payload.draftRevision
    )
      return null
    const removed = proof.actions.find((action) => sameId(action.actionId, payload.actionId))
    if (!removed) return null
    const previous = proof.actions.filter((action) => !sameId(action.actionId, payload.actionId))
    if (
      !survivors &&
      previous.some((action) =>
        action.affectedPieceIds.some((id) =>
          removed.affectedPieceIds.some((piece) => sameId(id, piece)),
        ),
      )
    )
      return null
    if (
      survivors &&
      (survivors.length !== previous.length ||
        survivors.some((action) => {
          const old = previous.find((item) => sameId(item.actionId, action.actionId))
          if (!old) return true
          const joined = old.affectedPieceIds.some((id) =>
            removed.affectedPieceIds.some((piece) => sameId(id, piece)),
          )
          if (!joined) return canonical(old) !== canonical(action)
          return (
            action.affectedPieceIds.some(
              (id) => !old.affectedPieceIds.some((piece) => sameId(id, piece)),
            ) ||
            action.baseRevisions.some(
              (revision) =>
                !old.baseRevisions.some(
                  (base) =>
                    sameId(base.groupId, revision.groupId) && base.revision === revision.revision,
                ),
            )
          )
        }) ||
        new Set(survivors.map((action) => action.actionId.toLowerCase())).size !== survivors.length)
    )
      return null
    return {
      turn: {
        ...proof.turn,
        generation: payload.generation + 1,
        turnRevision: payload.turnRevision + 1,
      },
      revision: proof.revision + 1,
      nextSequence: 0,
      actions: structuredClone(survivors ?? previous),
    }
  }

  recoverInterruptedPreview() {
    if (this.inFlight) this.inFlight.recover = true
    if (this.lostPreview) {
      this.lostPreview.recover = true
      if (this.uncertainDraft && this.state.connection === 'ready')
        this.resync('Recovering interrupted preview.')
    }
  }

  abandonInterruptedPreview() {
    if (this.inFlight) this.inFlight.recover = false
    if (this.lostPreview) this.lostPreview.recover = false
  }

  private matchesInterruptedPreview(reply: SubscribedV2): boolean {
    const flight = this.lostPreview
    const proof = flight?.proof
    if (
      !flight?.recover ||
      !proof ||
      !reply.ownTurn ||
      !sameId(proof.turn.puzzleId, reply.ownTurn.puzzleId) ||
      !sameId(proof.turn.turnId, reply.ownTurn.turnId) ||
      proof.turn.generation !== reply.ownTurn.generation ||
      proof.turn.turnRevision !== reply.ownTurn.turnRevision ||
      reply.draftRevision !== flight.draftRevision + 1 ||
      reply.nextSequence !== flight.sequence + 1
    )
      return false
    return Boolean(
      reply.lastSubmissionId &&
      sameId(reply.lastSubmissionId, flight.submissionId) &&
      reply.actions.some((action) => sameId(action.actionId, flight.actionId)) &&
      new Set(reply.actions.map((action) => action.actionId.toLowerCase())).size ===
        reply.actions.length,
    )
  }

  private receive(raw: unknown) {
    const epoch = this.epoch
    try {
      if (typeof raw !== 'string') throw new Error('Invalid stream frame')
      const message: unknown = JSON.parse(raw)
      if (!message || typeof message !== 'object' || !('type' in message))
        throw new Error('Invalid stream frame')
      const type = message.type
      const game = this.state.game
      if (!game) throw new Error('Missing current game')
      const probe = this.undoHandoff
      const undo = probe?.request
      if (undo && type !== 'subscribed.v2' && type !== 'error')
        throw new Error('Missing atomic Undo handoff')
      if (
        (type === 'subscribed' || type === 'subscribed.v2') &&
        this.state.connection !== 'resyncing'
      )
        throw new Error('Unexpected subscription handoff')
      if (type === 'subscribed') {
        const reply = checked<Subscribed>('Subscribed', message)
        if (!validateBoard(game.definition, reply.snapshot).valid)
          throw new Error('Invalid subscribed board')
        if (reply.watermark !== reply.snapshot.boardVersion)
          throw new Error('Subscription watermark mismatch')
        if (reply.watermark < game.snapshot.boardVersion)
          throw new Error('Subscription regressed the board')
        if (reply.watermark > game.snapshot.boardVersion) {
          this.resync('Subscription advanced; refreshing allowance and turn.')
          return
        }
        const previews: Record<string, PreviewState> = {}
        this.previewDeadlines.clear()
        for (const preview of reply.previews) {
          const key = preview.turnId.toLowerCase()
          const previous = previews[key] ?? null
          const next = applyPreview(previous, preview)
          if (next !== previous) this.previewDeadlines.set(key, this.previewDeadline(preview))
          if (next) previews[key] = next
        }
        this.history = { byVersion: new Map(), eventIds: new Set() }
        this.subscriptionRequest = null
        this.clearRecoveryView()
        this.clearPeerRecovery()
        this.publish({
          game: { ...game, snapshot: reply.snapshot },
          previews,
          recoveryView: null,
          peerRecoveryViews: {},
          connection: 'resyncing',
          issue: 'Service must provide identity state atomically with the subscription.',
        })
      } else if (type === 'subscribed.v2') {
        const reply = checked<SubscribedV2>('SubscribedV2', message)
        if (
          undo &&
          ((this.undoRequest !== undo && !matchesDraft(this.draftProof, reply)) ||
            !reply.ownTurn ||
            !game.ownTurn ||
            !sameId(undo.turnId, reply.ownTurn.turnId) ||
            reply.ownTurn.generation !== undo.generation + 1 ||
            reply.ownTurn.turnRevision !== undo.turnRevision + 1 ||
            reply.ownTurn.boardVersion !== game.ownTurn.boardVersion ||
            reply.draftRevision !== undo.draftRevision + 1 ||
            reply.nextSequence !== 0 ||
            (!reply.turnBase && reply.snapshot.boardVersion !== reply.ownTurn.boardVersion) ||
            !(this.remainingLease(probe.sessionExpiresAt) > 0) ||
            !(this.remainingLease(game.ownTurn.expiresAt) > 0) ||
            !(this.remainingLease(reply.ownTurn.expiresAt) > 0))
        )
          throw new Error('Undo handoff no longer matches the cached turn')
        if (
          !validateBoard(game.definition, reply.snapshot).valid ||
          !sameId(reply.snapshot.puzzleId, game.snapshot.puzzleId) ||
          reply.watermark !== reply.snapshot.boardVersion ||
          reply.watermark < game.snapshot.boardVersion ||
          (reply.ownTurn && !sameId(reply.ownTurn.puzzleId, reply.snapshot.puzzleId)) ||
          (reply.ownTurn && reply.ownTurn.boardVersion > reply.snapshot.boardVersion) ||
          (!reply.ownTurn &&
            (reply.actions.length || reply.nextSequence || reply.draftRevision !== null)) ||
          (reply.ownTurn && reply.draftRevision === null) ||
          (reply.turnBase &&
            (reply.turnBase.boardVersion !== reply.ownTurn?.boardVersion ||
              !sameId(reply.turnBase.puzzleId, reply.ownTurn.puzzleId) ||
              !validateBoard(game.definition, reply.turnBase).valid))
        )
          throw new Error('Invalid subscription handoff')
        const previews: Record<string, PreviewState> = {}
        this.previewDeadlines.clear()
        for (const preview of reply.previews) {
          if (!sameId(preview.puzzleId, reply.snapshot.puzzleId))
            throw new Error('Wrong preview puzzle')
          const key = preview.turnId.toLowerCase()
          const previous = previews[key] ?? null
          const next = applyPreview(previous, preview)
          if (next !== previous) this.previewDeadlines.set(key, this.previewDeadline(preview))
          if (next) previews[key] = next
        }
        const proof = this.draftProof
        const undoneProof = this.undoRequest ? this.undoProof(this.undoRequest) : null
        const recoveredPreview = this.matchesInterruptedPreview(reply)
        this.recoveredPreviewId =
          recoveredPreview && this.lostPreview ? this.lostPreview.actionId : null
        this.uncertainDraft =
          !matchesDraft(proof, reply) &&
          !matchesDraft(undoneProof, reply) &&
          !(this.lostPreview?.recover && matchesDraft(this.lostPreview.proof, reply)) &&
          !recoveredPreview &&
          (reply.actions.length > 0 || Boolean(this.lostPreview?.recover))
        this.draftProof =
          reply.ownTurn && reply.draftRevision !== null && !this.uncertainDraft
            ? {
                turn: reply.ownTurn,
                revision: reply.draftRevision,
                nextSequence: reply.nextSequence,
                actions: structuredClone(reply.actions),
              }
            : null
        this.history = { byVersion: new Map(), eventIds: new Set() }
        this.draftUpdatesEnabled = this.subscriptionRequest === 'draft-updates'
        this.subscriptionRequest = null
        this.clearConnectionTimer()
        this.clearUndoHandoff()
        this.sequence = reply.nextSequence
        this.draftRevision = reply.draftRevision
        this.acceptedActions = structuredClone(reply.actions)
        if (!this.uncertainDraft) this.lostPreview = null
        this.clearRecoveryView()
        this.clearPeerRecovery()
        this.publish({
          turnBase: reply.ownTurn
            ? (reply.turnBase ??
              (reply.snapshot.boardVersion === reply.ownTurn.boardVersion ? reply.snapshot : null))
            : null,
          game: {
            ...game,
            snapshot: reply.snapshot,
            allowance: reply.allowance,
            ownTurn: reply.ownTurn,
          },
          previews,
          recoveryView: null,
          peerRecoveryViews: {},
          connection: 'ready',
          puzzleUnavailable: false,
          previewPending: false,
          issue: this.uncertainDraft
            ? 'Recovered draft is uncertain; waiting for its lease to expire.'
            : null,
        })
      } else if (type === 'cursor.presence') {
        const cursor = checked<CursorPresence>('CursorPresence', message)
        if (!sameId(cursor.puzzleId, game.snapshot.puzzleId)) return
        const previousTimer = this.cursorTimers.get(cursor.cursorId)
        if (previousTimer) clearTimeout(previousTimer)
        this.cursorTimers.delete(cursor.cursorId)
        if (cursor.position) {
          this.cursorTimers.set(
            cursor.cursorId,
            setTimeout(() => {
              this.cursorTimers.delete(cursor.cursorId)
              const current = Object.fromEntries(
                Object.entries(this.state.cursors).filter(([id]) => id !== cursor.cursorId),
              )
              this.publish({ cursors: current })
            }, 7000),
          )
        }
        this.publish({
          cursors: cursor.position
            ? { ...this.state.cursors, [cursor.cursorId]: cursor }
            : Object.fromEntries(
                Object.entries(this.state.cursors).filter(([id]) => id !== cursor.cursorId),
              ),
        })
      } else if (type === 'draft.updated') {
        const update = checked<DraftUpdated>('DraftUpdated', message)
        const turn = game.ownTurn
        if (
          !this.draftUpdatesEnabled ||
          this.state.connection !== 'ready' ||
          !turn ||
          !sameId(update.puzzleId, turn.puzzleId) ||
          !sameId(update.turnId, turn.turnId) ||
          update.generation !== turn.generation ||
          update.turnRevision !== turn.turnRevision ||
          this.draftRevision === null ||
          !update.actions.length ||
          update.nextSequence < 1
        )
          throw new Error('Invalid shared draft update')
        if (update.draftRevision < this.draftRevision) return
        if (update.draftRevision === this.draftRevision) {
          if (canonical(update.actions) !== canonical(this.acceptedActions))
            throw new Error('Conflicting shared draft update')
          return
        }
        // This notification belongs to another socket, even when its action ID,
        // sequence or pose matches an in-flight local submission. It is never an
        // ACK or proof for Confirm/Undo. Keep streaming its display-only previews.
        this.uncertainDraft = true
        this.inFlight = null
        this.lostPreview = null
        this.recoveredPreviewId = null
        this.draftProof = null
        this.draftRevision = update.draftRevision
        this.sequence = Math.max(this.sequence, update.nextSequence)
        this.acceptedActions = structuredClone(update.actions)
        this.publish({
          previewPending: false,
          previewRejection: null,
          issue: 'This draft is being edited in another tab.',
        })
      } else if (type === 'preview.accepted') {
        const receipt = checked<PreviewAcceptedV2>('PreviewAcceptedV2', message)
        const turn = game.ownTurn
        const pending = this.inFlight
        if (
          !pending ||
          !turn ||
          !sameId(receipt.puzzleId, turn.puzzleId) ||
          !sameId(receipt.turnId, turn.turnId) ||
          receipt.generation !== turn.generation ||
          receipt.sequence !== pending.sequence ||
          !sameId(receipt.actionId, pending.actionId)
        )
          return
        if (
          receipt.draftRevision !== pending.draftRevision + 1 ||
          !receipt.actions.some((action) => sameId(action.actionId, pending.actionId)) ||
          new Set(receipt.actions.map((action) => action.actionId.toLowerCase())).size !==
            receipt.actions.length
        ) {
          this.uncertainDraft = true
          this.resync('Draft changed concurrently; resynchronizing.')
          return
        }
        this.inFlight = null
        this.lostPreview = null
        this.acceptedActions = structuredClone(receipt.actions)
        this.draftRevision = receipt.draftRevision
        this.draftProof = {
          turn,
          revision: receipt.draftRevision,
          nextSequence: this.sequence,
          actions: structuredClone(receipt.actions),
        }
        this.publish({ previewPending: false, issue: null })
      } else if (type === 'preview' || type === 'previewCleared') {
        const event = checked<Preview | PreviewCleared>(
          type === 'preview' ? 'Preview' : 'PreviewCleared',
          message,
        )
        if (!sameId(event.puzzleId, game.snapshot.puzzleId))
          throw new Error('Preview for another puzzle')
        const view = this.state.recoveryView
        if (
          type === 'previewCleared' &&
          view &&
          sameId(event.turnId, view.turn.turnId) &&
          event.generation >= view.turn.generation
        ) {
          this.resync('Turn changed; refreshing turn and previews.', game, true)
          return
        }
        const key = event.turnId.toLowerCase()
        const peerView = this.state.peerRecoveryViews[key]
        if (
          peerView &&
          (event.generation < peerView.generation ||
            (type === 'preview' &&
              event.generation === peerView.generation &&
              (event as Preview).sequence <= peerView.sequence))
        )
          return
        const peerRecoveryViews = { ...this.state.peerRecoveryViews }
        if (peerView && event.generation >= peerView.generation) {
          Reflect.deleteProperty(peerRecoveryViews, key)
          this.schedulePeerRecovery(peerRecoveryViews)
        }
        const previous = this.state.previews[key] ?? null
        const next = applyPreview(previous, event)
        if (
          next !== previous &&
          game.ownTurn &&
          sameId(event.turnId, game.ownTurn.turnId) &&
          event.generation >= game.ownTurn.generation &&
          event.type === 'previewCleared'
        ) {
          this.uncertainDraft = true
          this.resync(
            'Turn changed without a correlated receipt; resynchronizing before cancellation.',
            game,
            !(event.reason === 'undone' && this.undoRequest?.generation === event.generation),
            event.reason === 'undone' ? this.undoRequest : null,
          )
          return
        }
        if (next !== previous) {
          if (type === 'preview')
            this.previewDeadlines.set(key, this.previewDeadline(event as Preview))
          else this.previewDeadlines.delete(key)
        }
        if (next && (next !== previous || peerView))
          this.publish({ previews: { ...this.state.previews, [key]: next }, peerRecoveryViews })
      } else if (type === 'preview.rejected') {
        const rejection = checked<PreviewRejected>('PreviewRejected', message)
        const view = this.state.recoveryView
        if (
          view &&
          sameId(rejection.puzzleId, view.turn.puzzleId) &&
          sameId(rejection.turnId, view.turn.turnId) &&
          rejection.generation === view.turn.generation
        ) {
          this.resync('Preview rejected; refreshing turn and previews.', game, true)
          return
        }
        if (
          this.inFlight?.sequence === rejection.sequence &&
          sameId(rejection.puzzleId, game.snapshot.puzzleId) &&
          rejection.generation === game.ownTurn?.generation &&
          sameId(rejection.turnId, game.ownTurn.turnId) &&
          sameId(this.inFlight.actionId, rejection.actionId)
        ) {
          const flight = this.inFlight
          this.inFlight = null
          if (
            rejection.error.code === 'INVALID_ACTION' &&
            [
              'Group outside workspace',
              'Cannot join selected groups',
              'Not adjacent or outside snap tolerance',
            ].includes(rejection.error.message) &&
            !flight.recover
          ) {
            this.publish({ previewPending: false, previewRejection: rejection })
          } else {
            this.uncertainDraft = true
            this.resync(
              `Preview rejected: ${rejection.error.code}: ${rejection.error.message}; resynchronizing.`,
              game,
              true,
            )
          }
        } else this.publish({ issue: `${rejection.error.code}: ${rejection.error.message}` })
      } else if (type === 'boardChanged') {
        const result = applyBoardChanged(
          game.definition,
          game.snapshot,
          checked<BoardChanged>('BoardChanged', message),
          this.history,
        )
        if (result.status === 'resync') {
          this.resync('Board events require resynchronization.')
          return
        }
        if (result.status === 'applied') {
          this.history = result.seenEvents
          // An event does not carry this session's allowance or turn; refresh both.
          this.resync('Board changed; refreshing allowance and turn.', {
            ...game,
            snapshot: result.snapshot,
            allowance: null,
          })
        }
      } else if (type === 'leaseRenewed') {
        const renewed = checked<LeaseRenewed>('LeaseRenewed', message)
        if (
          game.ownTurn &&
          sameId(renewed.puzzleId, game.ownTurn.puzzleId) &&
          sameId(renewed.turnId, game.ownTurn.turnId) &&
          renewed.generation === game.ownTurn.generation
        )
          this.publish({
            game: { ...game, ownTurn: { ...game.ownTurn, expiresAt: renewed.expiresAt } },
          })
      } else if (type === 'resyncRequired' || type === 'puzzleChanged') {
        if (type === 'puzzleChanged') {
          const event = checked<PuzzleChanged>('PuzzleChanged', message)
          if (
            !event.available ||
            !event.puzzleId ||
            !sameId(event.puzzleId, game.snapshot.puzzleId) ||
            event.day !== game.day
          ) {
            this.clearRecoveryView()
            this.clearPeerRecovery()
            this.previewDeadlines.clear()
            this.publish({
              game: null,
              previews: {},
              recoveryView: null,
              peerRecoveryViews: {},
              puzzleUnavailable: true,
            })
            if (epoch !== this.epoch) return
          }
        } else {
          const event = checked<ResyncRequired>('ResyncRequired', message)
          if (
            event.reason === 'gap' &&
            this.undoRequest &&
            sameId(event.puzzleId, this.undoRequest.puzzleId)
          ) {
            this.resync('Turn invalidated during Undo.', game, false, this.undoRequest)
            return
          }
        }
        this.resync('Game changed; resynchronizing.')
      } else if (type === 'error') {
        const error = checked<{ error: { code: string; message: string; retryable: boolean } }>(
          'SocketError',
          message,
        )
        if (
          this.subscriptionRequest === 'draft-updates' &&
          this.state.connection === 'resyncing' &&
          error.error.code === 'INVALID_REQUEST' &&
          !error.error.retryable &&
          ['Invalid message', 'Unsupported message'].includes(error.error.message)
        ) {
          // Older services reject the optional capability before subscribing.
          // Retry once on this socket, within its original handoff deadline.
          this.requestSubscription(false)
          return
        }
        const issue = `${error.error.code}: ${error.error.message}`
        const unavailable = error.error.code === 'PUZZLE_UNAVAILABLE'
        if (unavailable || this.state.connection === 'resyncing') {
          this.connectionLost(epoch, issue, unavailable)
        } else this.publish({ issue })
      } else throw new Error('Unsupported stream event')
    } catch (error) {
      if (epoch !== this.epoch) return
      if (this.undoHandoff) this.refreshAfterUndoMismatch()
      else this.resync(String(error))
    }
  }

  private requireEpoch(epoch: number) {
    if (epoch !== this.epoch) throw new Error('Connection changed while request was pending')
  }

  private readyGame(): CurrentGame {
    if (this.state.connection !== 'ready' || !this.state.game || !this.socket)
      throw new Error('Game is not synchronized')
    return this.state.game
  }

  /** Cursor positions are ephemeral, optional hints in board coordinates. */
  sendCursor(position: Point | null) {
    if (this.state.connection !== 'ready' || !this.socket || !this.state.game) return
    // Do not put replaceable presence behind queued previews or game commands.
    // The next pointer sample or presence heartbeat sends the current position.
    if (position && this.socket.bufferedAmount > 0) return
    try {
      this.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: 'cursor.update',
          puzzleId: this.state.game.snapshot.puzzleId,
          position,
        }),
      )
    } catch {
      // Presence is best effort and does not affect a game command.
    }
  }

  private turn(): Turn {
    const turn = this.readyGame().ownTurn
    if (!turn) throw new Error('No active turn')
    return turn
  }

  async begin(): Promise<Turn> {
    const game = this.readyGame()
    if (this.state.pendingSave || this.state.pendingShape || this.state.unresolvedCommand)
      throw new Error('Resolve the pending save first')
    if (game.ownTurn) return structuredClone(game.ownTurn)
    this.beginRequest ??= {
      schemaVersion: 1,
      puzzleId: game.snapshot.puzzleId,
      requestId: this.deps.id(),
    }
    const epoch = this.epoch
    const beginRequest = this.beginRequest
    let turn: Turn
    try {
      turn = await this.request<Turn>('/api/v1/game/turns', 'Turn', beginRequest)
    } catch (error) {
      if (epoch === this.epoch && error instanceof GameRequestError && error.definitive)
        this.beginRequest = null
      throw error
    }
    if (!sameId(turn.puzzleId, game.snapshot.puzzleId)) throw new Error('Turn puzzle mismatch')
    if (this.beginRequest === beginRequest) this.beginRequest = null
    if (epoch === this.epoch) {
      this.sequence = 0
      this.draftRevision = 0
      this.acceptedActions = []
      this.draftProof = { turn, revision: 0, nextSequence: 0, actions: [] }
      this.uncertainDraft = false
    }
    if (
      this.state.connection !== 'disconnected' &&
      this.state.game &&
      sameId(this.state.game.snapshot.puzzleId, turn.puzzleId)
    )
      this.resync('Turn opened; synchronizing the latest board.')
    return turn
  }

  newAction(action: Omit<Action, 'actionId'>): Action {
    return { ...action, actionId: this.deps.id() }
  }

  /** Keep the action ID returned by newAction when adjusting the same move. */
  preview(action: Action) {
    const turn = this.turn()
    if (
      this.state.pendingSave ||
      this.state.pendingShape ||
      this.state.unresolvedCommand ||
      this.uncertainDraft ||
      this.inFlight ||
      this.undoRequest ||
      this.cancelRequest
    )
      throw new Error('Draft is not ready for a preview; resolve or cancel it first')
    checked<Action>('Action', action)
    const sequence = this.sequence++
    const socket = this.socket
    if (!socket) throw new Error('Game stream is not connected')
    if (this.draftRevision === null) throw new Error('Missing draft revision')
    const epoch = this.epoch
    this.lostPreview = null
    this.recoveredPreviewId = null
    const submissionId = this.deps.id()
    this.inFlight = {
      sequence,
      submissionId,
      actionId: action.actionId,
      draftRevision: this.draftRevision,
      proof: this.draftProof,
      recover: false,
    }
    this.publish({ previewPending: true, previewRejection: null, issue: null })
    if (epoch !== this.epoch || socket !== this.socket)
      throw new Error('Connection changed before preview')
    try {
      socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: 'preview.submit',
          puzzleId: turn.puzzleId,
          turnId: turn.turnId,
          generation: turn.generation,
          sequence,
          submissionId,
          action,
        }),
      )
    } catch (error) {
      this.uncertainDraft = true
      this.resync('Preview outcome unknown; resynchronizing.')
      throw error
    }
  }

  /** Renew the active turn while the integrating UI is open. */
  heartbeat() {
    const turn = this.turn()
    const pending = this.state.pendingSave
    if (
      this.uncertainDraft &&
      (!pending ||
        !sameId(pending.puzzleId, turn.puzzleId) ||
        !sameId(pending.turnId, turn.turnId) ||
        pending.generation !== turn.generation ||
        pending.turnRevision !== turn.turnRevision)
    )
      return
    if (!this.socket) throw new Error('Game stream is not connected')
    this.socket.send(
      JSON.stringify({
        schemaVersion: 1,
        type: 'heartbeat',
        puzzleId: turn.puzzleId,
        turnId: turn.turnId,
        generation: turn.generation,
      }),
    )
  }

  async undo(actionId: string): Promise<UndoResult> {
    if (
      this.state.pendingSave ||
      this.state.pendingShape ||
      this.state.unresolvedCommand ||
      (this.uncertainDraft && !this.undoRequest) ||
      this.inFlight ||
      this.cancelRequest
    )
      throw new Error('Draft is not ready for undo')
    if (!this.undoRequest) {
      const turn = this.turn()
      if (this.draftRevision === null) throw new Error('Missing draft revision')
      this.undoRequest = {
        schemaVersion: 1,
        puzzleId: turn.puzzleId,
        turnId: turn.turnId,
        requestId: this.deps.id(),
        turnRevision: turn.turnRevision,
        generation: turn.generation,
        draftRevision: this.draftRevision,
        actionId,
      }
      this.undoBaseProof = this.draftProof
    }
    const payload = this.undoRequest
    if (!sameId(payload.actionId, actionId)) throw new Error('Retry the pending undo first')
    const epoch = this.epoch
    let result: UndoResult
    try {
      result = await this.request<UndoResult>(
        `/api/v1/game/turns/${payload.turnId}/undo`,
        'UndoResult',
        payload,
      )
    } catch (error) {
      if (this.undoRequest === payload) {
        if (error instanceof GameRequestError && error.definitive) {
          this.undoRequest = null
          this.undoBaseProof = null
          if (this.state.connection === 'ready') {
            this.uncertainDraft = true
            this.resync('Undo rejected; refreshing the draft.')
          }
        } else if (epoch === this.epoch) this.publish({ issue: String(error) })
      }
      throw error
    }
    if (
      !sameId(result.requestId, payload.requestId) ||
      !sameId(result.turnId, payload.turnId) ||
      !sameId(result.puzzleId, payload.puzzleId) ||
      !sameId(result.actionId, actionId) ||
      result.generation !== payload.generation + 1 ||
      result.turnRevision !== payload.turnRevision + 1
    )
      throw new Error('Undo response mismatch')
    if (this.undoRequest !== payload) {
      this.requireEpoch(epoch)
      return result
    }
    const undoneProof = this.undoProof(payload, result.actions)
    if (!undoneProof) throw new Error('Undo survivor mismatch')
    this.undoRequest = null
    this.undoBaseProof = null
    const turn = this.state.game?.ownTurn
    if (this.state.connection !== 'ready') {
      // The next atomic handoff will independently check this receipt.
      this.draftProof = undoneProof
    } else if (
      turn &&
      matchesDraft(undoneProof, {
        ownTurn: turn,
        actions: this.acceptedActions,
        draftRevision: this.draftRevision,
        nextSequence: this.sequence,
      })
    ) {
      // A gap can deliver the replacement handoff before HTTP, including a
      // split join whose surviving geometry only the Undo result can confirm.
      this.draftProof = { ...undoneProof, turn }
      this.uncertainDraft = false
      this.publish({ issue: null })
    } else if (
      turn &&
      sameId(turn.puzzleId, payload.puzzleId) &&
      sameId(turn.turnId, payload.turnId) &&
      turn.generation === payload.generation &&
      turn.turnRevision === payload.turnRevision
    ) {
      this.draftProof = undoneProof
      this.resync('Turn changed; refreshing turn and previews.', this.state.game, false, payload)
    } else {
      // A newer handoff already superseded this HTTP receipt. Only release the pending request.
      this.publish({})
    }
    return result
  }

  async cancel(): Promise<CancelResult> {
    if (
      this.state.pendingSave ||
      this.state.pendingShape ||
      this.state.unresolvedCommand ||
      this.undoRequest
    )
      throw new Error('Resolve the pending operation first')
    if (!this.cancelRequest) {
      const turn = this.turn()
      this.cancelRequest = {
        schemaVersion: 1,
        puzzleId: turn.puzzleId,
        turnId: turn.turnId,
        requestId: this.deps.id(),
        turnRevision: turn.turnRevision,
        generation: turn.generation,
      }
    }
    const payload = this.cancelRequest
    const epoch = this.epoch
    let result: CancelResult
    try {
      result = await this.request<CancelResult>(
        `/api/v1/game/turns/${payload.turnId}/cancel`,
        'CancelResult',
        payload,
      )
    } catch (error) {
      if (this.cancelRequest === payload && error instanceof GameRequestError && error.definitive) {
        this.cancelRequest = null
        if (epoch === this.epoch) this.resync('Cancel rejected; refreshing turn before retry.')
      }
      throw error
    }
    if (
      !sameId(result.requestId, payload.requestId) ||
      !sameId(result.turnId, payload.turnId) ||
      !sameId(result.puzzleId, payload.puzzleId)
    )
      throw new Error('Cancel response mismatch')
    if (epoch !== this.epoch) {
      if (
        this.cancelRequest === payload &&
        (result.outcome === 'canceled' || result.outcome === 'already_canceled')
      ) {
        this.cancelRequest = null
        this.clearRecoveryView()
        this.publish({ recoveryView: null })
        return result
      }
      this.requireEpoch(epoch)
    }
    this.cancelRequest = null
    if (result.outcome === 'canceled' || result.outcome === 'already_canceled') {
      this.inFlight = null
      this.uncertainDraft = false
      this.resync('Canceled; synchronizing the latest board.', this.state.game, true)
    } else {
      this.uncertainDraft = true
      this.publish({
        ...(result.commandId
          ? { unresolvedCommand: { puzzleId: result.puzzleId, commandId: result.commandId } }
          : {}),
        issue: `Cancel returned ${result.outcome}; resolve command ${result.commandId ?? '(missing)'}.`,
      })
    }
    return result
  }

  /** Retry an unknown outcome with the same request ID and payload. */
  async changeShape(
    values?: Pick<ShapeChange, 'tabDepthPermille' | 'tabWidthPermille' | 'edgeWavePermille'>,
  ): Promise<ShapeResult> {
    if (!this.state.pendingShape) {
      const game = this.readyGame()
      if (
        !values ||
        game.ownTurn ||
        this.state.pendingSave ||
        this.state.unresolvedCommand ||
        this.inFlight ||
        this.cancelRequest ||
        this.undoRequest
      )
        throw new Error('Finish or cancel the current draft before changing shape')
      const payload: ShapeChange = {
        schemaVersion: 1,
        puzzleId: game.snapshot.puzzleId,
        requestId: this.deps.id(),
        definitionVersion: game.definition.definitionVersion,
        ...values,
      }
      checked<ShapeChange>('ShapeChange', payload)
      this.publish({ pendingShape: payload, issue: null })
      // Listeners may synchronously replace the pending request or disconnect.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.state.pendingShape !== payload || this.state.connection !== 'ready')
        throw new Error('Connection changed before shape change')
    }
    const payload = this.state.pendingShape
    if (this.shapeBusy) throw new Error('Shape change already in progress')
    this.shapeBusy = true
    try {
      const result = await this.request<ShapeResult>('/api/v1/game/shape', 'ShapeResult', payload)
      if (
        !sameId(result.puzzleId, payload.puzzleId) ||
        !sameId(result.requestId, payload.requestId)
      )
        throw new Error('Shape response mismatch')
      if (this.state.pendingShape === payload) {
        this.publish({ pendingShape: null, issue: null })
        if (result.outcome === 'updated' && this.state.connection !== 'disconnected')
          this.resync('Shape updated; synchronizing the shared board.')
      }
      return result
    } catch (error) {
      if (this.state.pendingShape === payload) {
        if (error instanceof GameRequestError && error.definitive) {
          this.publish({ pendingShape: null, issue: String(error) })
          if (error.code === 'STALE_REVISION' && this.state.connection === 'ready')
            this.resync('Puzzle shape changed; refreshing the board.')
        } else this.publish({ issue: `Shape outcome unknown: ${String(error)}` })
      }
      throw error
    } finally {
      this.shapeBusy = false
    }
  }

  restorePendingShape(payload: ShapeChange) {
    checked<ShapeChange>('ShapeChange', payload)
    if (this.state.pendingShape) throw new Error('A shape change is already pending')
    this.publish({
      pendingShape: structuredClone(payload),
      issue: 'Resolve the restored shape change before editing.',
    })
  }

  async undoMove(payload: UndoMove): Promise<CommandResult> {
    if (this.state.pendingSave || this.state.pendingShape || this.inFlight || this.undoRequest)
      throw new Error('Wait for the current move to finish')
    checked<UndoMove>('UndoMove', payload)
    const result = await this.request<CommandResult>(
      '/api/v1/game/moves/undo',
      'CommandResult',
      payload,
    )
    if (!sameId(result.commandId, payload.commandId) || !sameId(result.puzzleId, payload.puzzleId))
      throw new Error('Undo receipt mismatch')
    if (result.outcome === 'confirmed' && this.state.connection !== 'disconnected')
      this.resync('Move undone; synchronizing the latest board.', this.state.game, true)
    return result
  }

  async save(): Promise<CommandResult> {
    if (!this.state.pendingSave) {
      this.turn()
      if (
        this.state.unresolvedCommand ||
        this.state.pendingShape ||
        this.uncertainDraft ||
        this.inFlight ||
        this.undoRequest ||
        this.cancelRequest
      )
        throw new Error('Draft is not ready to save')
      if (!this.acceptedActions.length) throw new Error('No accepted actions to save')
      const turn = this.turn()
      if (this.draftRevision === null) throw new Error('Missing draft revision')
      const payload: ConfirmV2 = {
        schemaVersion: 1,
        puzzleId: turn.puzzleId,
        turnId: turn.turnId,
        commandId: this.deps.id(),
        turnRevision: turn.turnRevision,
        generation: turn.generation,
        draftRevision: this.draftRevision,
        actions: structuredClone(this.acceptedActions) as [Action, ...Action[]],
      }
      this.publish({ pendingSave: payload })
      // Listeners run synchronously and may disconnect or replace the pending command.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.state.pendingSave !== payload || this.state.connection !== 'ready')
        throw new Error('Connection changed before save')
    }
    const payload = this.state.pendingSave
    const epoch = this.epoch
    if (this.saveBusy?.payload === payload && this.saveBusy.epoch === epoch)
      throw new Error('Save already in progress')
    const unresolvedCommand = this.state.unresolvedCommand
    const busy = { payload, epoch }
    this.saveBusy = busy
    try {
      const result = await this.request<CommandResult>(
        `/api/v1/game/turns/${payload.turnId}/save`,
        'CommandResult',
        payload,
      )
      if (epoch !== this.epoch && this.state.connection === 'disconnected') this.requireEpoch(epoch)
      return this.acceptResult(result, payload, epoch, unresolvedCommand)
    } catch (error) {
      if (this.state.pendingSave === payload && this.state.unresolvedCommand === unresolvedCommand)
        if (error instanceof GameRequestError && error.definitive) {
          this.uncertainDraft = true
          this.publish({ pendingSave: null, issue: String(error) })
          if (
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            this.state.pendingSave === null &&
            this.state.unresolvedCommand === unresolvedCommand &&
            this.state.connection === 'ready'
          )
            this.resync('Save rejected; refreshing the draft.')
        } else if (epoch === this.epoch)
          this.publish({ issue: `Save outcome unknown: ${String(error)}` })
      throw error
    } finally {
      if (this.saveBusy === busy) this.saveBusy = null
    }
  }

  async resolveSave(): Promise<CommandResult> {
    const payload = this.state.pendingSave
    if (!payload) throw new Error('No pending save')
    const epoch = this.epoch
    const unresolvedCommand = this.state.unresolvedCommand
    const result = await this.request<CommandResult>(
      `/api/v1/game/commands/${payload.commandId}?puzzleId=${encodeURIComponent(payload.puzzleId)}`,
      'CommandResult',
    )
    this.requireEpoch(epoch)
    return this.acceptResult(result, payload, epoch, unresolvedCommand)
  }

  /** Look up a command reported by Cancel when another tab is confirming the turn. */
  async resolveCancelCommand(): Promise<CommandResult> {
    const command = this.state.unresolvedCommand
    if (!command) throw new Error('No command reported by cancel')
    const epoch = this.epoch
    const pendingSave = this.state.pendingSave
    const result = await this.request<CommandResult>(
      `/api/v1/game/commands/${command.commandId}?puzzleId=${encodeURIComponent(command.puzzleId)}`,
      'CommandResult',
    )
    this.requireEpoch(epoch)
    if (!sameId(result.commandId, command.commandId) || !sameId(result.puzzleId, command.puzzleId))
      throw new Error('Command response mismatch')
    if (this.state.unresolvedCommand !== command || this.state.pendingSave !== pendingSave)
      return result
    if (result.outcome === 'confirmed' || result.outcome === 'rejected') {
      this.publish({ unresolvedCommand: null })
      if (
        epoch === this.epoch &&
        // publish invokes listeners synchronously; they may replace the command.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.state.unresolvedCommand === null &&
        this.state.pendingSave === pendingSave &&
        this.state.connection !== 'disconnected'
      )
        this.resync(
          result.outcome === 'rejected'
            ? `${result.error?.code ?? 'REJECTED'}: ${result.error?.message ?? 'Save rejected'}`
            : 'Save confirmed; synchronizing the latest board.',
        )
    } else this.publish({ issue: `Save ${result.outcome}; resolve it before editing.` })
    return result
  }

  /** Restore an unresolved payload retained by the integrating application across a reload. */
  restorePendingSave(payload: Confirm) {
    if (!validate('ConfirmV2', payload).valid) checked<Confirm>('Confirm', payload)
    if (this.state.pendingSave) throw new Error('A save is already pending')
    this.publish({
      pendingSave: structuredClone(payload),
      issue: 'Resolve the restored save before editing.',
    })
  }

  private acceptResult(
    result: CommandResult,
    payload: Confirm,
    epoch: number,
    unresolvedCommand: LiveGameState['unresolvedCommand'],
  ): CommandResult {
    if (!sameId(result.commandId, payload.commandId) || !sameId(result.puzzleId, payload.puzzleId))
      throw new Error('Save response mismatch')
    if (this.state.pendingSave !== payload || this.state.unresolvedCommand !== unresolvedCommand)
      return result
    if (result.outcome === 'confirmed' || result.outcome === 'rejected') {
      this.publish({
        pendingSave: null,
        issue:
          result.outcome === 'rejected'
            ? `${result.error?.code ?? 'REJECTED'}: ${result.error?.message ?? 'Save rejected'}`
            : null,
      })
      if (
        epoch === this.epoch &&
        // publish invokes listeners synchronously; they may replace the command.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.state.pendingSave === null &&
        this.state.unresolvedCommand === unresolvedCommand &&
        this.state.connection !== 'disconnected'
      )
        this.resync(
          result.outcome === 'rejected'
            ? `${result.error?.code ?? 'REJECTED'}: ${result.error?.message ?? 'Save rejected'}`
            : 'Save confirmed; synchronizing the latest board.',
        )
    } else
      this.publish({
        issue: `Save ${result.outcome}; retain the command ID and resolve it before editing.`,
      })
    return result
  }
}
