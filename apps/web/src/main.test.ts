// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Action, CurrentGame, PresenceSnapshot } from '@world-jigsaw/contracts'
import fixture from '../../../packages/contracts/v1/fixtures/board-and-batch.json'
import type { LiveGameState } from './game/live-game'
import { t } from './i18n/translate.ts'
import template from '../index.html?raw'

const mock = vi.hoisted(() => ({
  state: {} as LiveGameState,
  hit: true,
  actions: [] as Action[],
  pendingUndo: false,
  listener: null as ((state: LiveGameState) => void) | null,
  preview: vi.fn<(action: Action) => void>(),
  save: vi.fn(() => Promise.resolve({ outcome: 'confirmed' })),
  undo: vi.fn(),
  begin: vi.fn(),
  capture: vi.fn(),
  connect: vi.fn(() => Promise.resolve()),
}))

vi.mock('./chat/chat-view.ts', () => ({ mountChat: () => ({ ready: vi.fn(), destroy: vi.fn() }) }))
vi.mock('./game/canvas-board.ts', () => ({
  CanvasBoard: class {
    zoom = 1
    setScene = vi.fn()
    screenToWorld = (x: number, y: number) => ({ x, y })
    hitTest = () => (mock.hit ? (mock.state.game?.snapshot.groups[0] ?? null) : null)
    fit = () => {
      this.zoom = 1
    }
    zoomBy = () => {
      this.zoom = 2
    }
    panBy = vi.fn()
    destroy = vi.fn()
  },
}))
vi.mock('./game/move-availability.ts', () => ({ canMoveGroup: () => true }))
vi.mock('./game/live-game.ts', () => ({
  LiveGame: class {
    getState() {
      return mock.state
    }
    provenDraft() {
      return mock.pendingUndo || mock.state.previewPending ? null : mock.actions
    }
    acknowledgedDraft() {
      return mock.pendingUndo ? null : mock.actions
    }
    provenDraftRevision() {
      return mock.pendingUndo ? null : 0
    }
    recoveredPreviewActionId() {
      return null
    }
    pendingUndoActionId() {
      return mock.pendingUndo ? 'action' : null
    }
    newAction(action: object) {
      return { ...action, actionId: 'action' }
    }
    sendCursor = vi.fn()
    recoverInterruptedPreview = vi.fn()
    abandonInterruptedPreview = vi.fn()
    heartbeat = vi.fn()
    save = mock.save
    preview = mock.preview
    undo = mock.undo
    begin = mock.begin
    subscribe(listener: (state: LiveGameState) => void) {
      mock.listener = listener
      listener(mock.state)
      return () => {
        mock.listener = null
      }
    }
    connect = mock.connect
    disconnect = vi.fn()
  },
}))

const turn = {
  puzzleId: fixture.snapshot.puzzleId,
  turnId: fixture.preview.turnId,
  generation: 1,
  boardVersion: fixture.snapshot.boardVersion,
} as NonNullable<CurrentGame['ownTurn']>

let container: HTMLElement | undefined

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  document.body.replaceChildren()
  container = undefined
  mock.hit = true
  mock.listener = null
  mock.actions = []
  mock.pendingUndo = false
  mock.save.mockClear()
  mock.preview.mockReset()
  mock.undo.mockReset()
  mock.begin.mockReset()
  mock.capture.mockReset()
  mock.connect.mockReset()
  mock.connect.mockResolvedValue(undefined)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function act(work: () => unknown) {
  await work()
  for (let i = 0; i < 8; i++) await Promise.resolve()
}
async function mountBoard() {
  vi.resetModules()
  const body = /<body>([\s\S]*)<\/body>/.exec(template)?.[1]
  if (!body) throw new Error('Missing HTML shell')
  document.body.innerHTML = body
  container = document.body
  HTMLCanvasElement.prototype.setPointerCapture = mock.capture
  HTMLCanvasElement.prototype.hasPointerCapture = () => false
  HTMLCanvasElement.prototype.releasePointerCapture = vi.fn()
  await import('./main.ts')
  await act(() => {
    /* Flush startup work. */
  })
  return container
}

async function mouseBoard(fetcher?: typeof fetch) {
  vi.useFakeTimers()
  const game: CurrentGame = {
    schemaVersion: 1,
    day: '2026-11-08',
    serverTime: '2026-11-08T12:00:00Z',
    endsAt: '2026-11-09T00:00:00Z',
    definition: fixture.definition as CurrentGame['definition'],
    snapshot: fixture.snapshot as CurrentGame['snapshot'],
    allowance: { limit: 5, used: 0, remaining: 5 },
    ownTurn: null,
  }
  mock.state = {
    connection: 'ready',
    game,
    turnBase: null,
    previews: {},
    peerRecoveryViews: {},
    cursors: {},
    previewPending: false,
  } as LiveGameState
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (
      (input instanceof Request ? input.url : input.toString()).startsWith(
        '/api/v1/game/moves/latest',
      )
    )
      return Promise.resolve(
        Response.json({
          schemaVersion: 1,
          puzzleId: mock.state.game?.snapshot.puzzleId,
          commandId: null,
        }),
      )
    return fetcher ? fetcher(input, init) : new Promise<Response>(() => undefined)
  })
  mock.begin.mockImplementation(() => {
    mock.state = { ...mock.state, game: { ...game, ownTurn: turn } }
    mock.listener?.(mock.state)
    return Promise.resolve(turn)
  })
  mock.preview.mockImplementation((action) => {
    mock.actions = [structuredClone(action)]
    queueMicrotask(() => mock.listener?.(mock.state))
  })
  mock.undo.mockResolvedValue({})
  await mountBoard()
  const canvas = document.querySelector('canvas')
  if (!canvas) throw new Error('Missing canvas')
  const pointer = (
    type: string,
    x = 10,
    y = 20,
    options: { pointerId?: number; pointerType?: string; buttons?: number } = {},
  ) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: options.buttons ?? (type === 'pointerdown' ? 1 : 0),
      clientX: x,
      clientY: y,
    })
    Object.defineProperties(event, {
      pointerId: { value: options.pointerId ?? 1 },
      pointerType: { value: options.pointerType ?? 'mouse' },
    })
    canvas.dispatchEvent(event)
  }
  const holding = () => canvas.dataset.holding === 'true'
  return { canvas, pointer, holding }
}

function deferredPresence() {
  let resolve!: (response: Response) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<Response>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const presence = (puzzleId: string, names: string[]) => ({
  schemaVersion: 1,
  puzzleId,
  players: names.map((displayName) => ({ displayName })),
})
const presenceResponse = (puzzleId: string, names: string[]) =>
  new Response(JSON.stringify(presence(puzzleId, names)))

describe('presence request ownership', () => {
  it.each(['headers', 'body'] as const)(
    'recovers from stalled %s and ignores the late response',
    async (phase) => {
      const puzzleId = fixture.snapshot.puzzleId
      const late = deferredPresence()
      let body!: ReadableStreamDefaultController<Uint8Array>
      if (phase === 'body') {
        late.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                body = controller
              },
            }),
          ),
        )
      }
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementation(() => new Promise<Response>(() => undefined))
        .mockReturnValueOnce(late.promise)
        .mockResolvedValueOnce(presenceResponse(puzzleId, ['Current']))
      await mouseBoard(fetcher)
      expect(fetcher).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(10000)
      expect(fetcher).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(10000)
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(document.querySelector('#online')?.textContent).toBe('1 connected')
      expect(document.querySelector('#avatars [aria-label="Current"]')).not.toBeNull()
      expect(document.querySelector('#players')?.getAttribute('aria-busy')).toBe('false')
      await act(() => {
        if (phase === 'headers')
          late.resolve(presenceResponse(puzzleId, ['Obsolete', 'Obsolete too']))
        else {
          body.enqueue(
            new TextEncoder().encode(
              JSON.stringify(presence(puzzleId, ['Obsolete', 'Obsolete too'])),
            ),
          )
          body.close()
        }
      })
      expect(document.querySelector('#online')?.textContent).toBe('1 connected')
      expect(document.querySelector('#avatars [aria-label="Obsolete"]')).toBeNull()
      expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(3)
    },
  )

  it.each(['success', 'failure'] as const)(
    'cancels a previous puzzle and fences its late %s',
    async (outcome) => {
      const old = deferredPresence()
      const current = deferredPresence()
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementation(() => new Promise<Response>(() => undefined))
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(current.promise)
      await mouseBoard(fetcher)
      const puzzleId = '00000000-0000-4000-8000-000000000999'
      await act(() => {
        const game = mock.state.game
        if (!game) throw new Error('Missing current puzzle')
        mock.state = { ...mock.state, game: { ...game, snapshot: { ...game.snapshot, puzzleId } } }
        mock.listener?.(mock.state)
      })
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(fetcher.mock.calls[1]?.[0]).toBe('/api/v1/game/presence?puzzleId=' + puzzleId)
      await act(() => {
        if (outcome === 'success') old.resolve(presenceResponse(fixture.snapshot.puzzleId, ['Old']))
        else old.reject(new Error('Old request failed'))
      })
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(false)
      expect(document.querySelector('#avatars')?.children).toHaveLength(0)
      await act(() => {
        current.resolve(presenceResponse(puzzleId, ['New', 'Also new']))
      })
      expect(document.querySelector('#online')?.textContent).toBe('2 connected')
      expect(document.querySelector('#players')?.getAttribute('aria-busy')).toBe('false')
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetcher).toHaveBeenCalledTimes(3)
    },
  )

  it('aborts on disposal and ignores completion without restarting polling', async () => {
    const late = deferredPresence()
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(late.promise)
    await mouseBoard(fetcher)
    window.dispatchEvent(new Event('pagehide'))
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await act(() => {
      late.resolve(presenceResponse(fixture.snapshot.puzzleId, ['Late']))
    })
    await vi.advanceTimersByTimeAsync(30000)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(document.querySelector('#online')?.textContent).toContain('Connecting players')
    expect(document.querySelector('#avatars')?.children).toHaveLength(0)
  })
})

describe('click to carry', () => {
  it('keeps a mouse pickup through release without capture, a turn or a charge', async () => {
    const { canvas, pointer, holding } = await mouseBoard()
    await act(() => {
      pointer('pointerdown')
      pointer('pointerup')
      pointer('lostpointercapture')
    })
    expect(holding()).toBe(true)
    expect(document.activeElement).toBe(canvas)
    expect(document.querySelector<HTMLElement>('#hold-hint')?.hidden).toBe(false)
    expect(document.querySelector('#hold-hint')?.textContent).toContain('Click to drop')
    expect(mock.capture).not.toHaveBeenCalled()
    expect(mock.begin).not.toHaveBeenCalled()
    expect(mock.preview).not.toHaveBeenCalled()
    await act(() => {
      pointer('pointerdown')
      pointer('pointerup')
    })
    expect(holding()).toBe(false)
    expect(document.querySelector<HTMLElement>('#hold-hint')?.hidden).toBe(true)
    expect(mock.begin).not.toHaveBeenCalled()
    expect(mock.preview).not.toHaveBeenCalled()
  })

  it('follows hover movement, ignores drag release and drops only on the next click', async () => {
    const { pointer, holding } = await mouseBoard()
    await act(() => {
      pointer('pointerdown')
      pointer('pointermove', 30, 50, { buttons: 1 })
      pointer('pointerup', 30, 50)
    })
    expect(holding()).toBe(true)
    const first = mock.preview.mock.calls.at(-1)?.[0].intendedTransform
    expect(first).toBeDefined()
    await act(async () => {
      pointer('pointermove', 60, 90, { buttons: 0 })
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(holding()).toBe(true)
    expect(mock.preview.mock.calls.at(-1)?.[0].intendedTransform).not.toEqual(first)
    await act(() => {
      pointer('pointerdown', 60, 90)
      pointer('pointerup', 60, 90)
    })
    expect(holding()).toBe(false)
    const count = mock.preview.mock.calls.length
    await act(async () => {
      pointer('pointermove', 90, 120)
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(mock.preview).toHaveBeenCalledTimes(count)
    expect(document.querySelector('#confirm')).toBeNull()
  })

  it('rotates a held piece from the keyboard and toolbar without dropping it', async () => {
    const { canvas, pointer, holding } = await mouseBoard()
    await act(() => {
      pointer('pointerdown')
      pointer('pointerup')
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }))
    })
    expect(holding()).toBe(true)
    const first = mock.preview.mock.calls.at(-1)?.[0].intendedTransform.rotation
    const rotate = document.querySelector<HTMLButtonElement>('#rotate')
    expect(rotate?.disabled).toBe(false)
    await act(() => rotate?.click())
    expect(holding()).toBe(true)
    expect(mock.preview.mock.calls.at(-1)?.[0].intendedTransform.rotation).not.toBe(first)
    expect(document.querySelector<HTMLButtonElement>('#zoom-in')?.disabled).toBe(true)
  })

  it.each(['keyboard', 'context menu', 'toolbar'] as const)(
    'retains %s rotation while the held preview awaits its receipt',
    async (input) => {
      const { canvas, pointer, holding } = await mouseBoard()
      mock.preview.mockImplementation(() => {
        mock.state = { ...mock.state, previewPending: true }
        mock.listener?.(mock.state)
      })
      await act(() => {
        pointer('pointerdown')
        pointer('pointerup')
        pointer('pointermove', 50, 60)
      })
      const first = mock.preview.mock.calls[0]?.[0]
      if (!first) throw new Error('Expected a pending movement preview')
      expect(mock.state.previewPending).toBe(true)
      expect(document.querySelector('#confirm')).toBeNull()
      await act(() => {
        if (input === 'keyboard')
          canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }))
        else if (input === 'context menu')
          canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
        else {
          const button = document.querySelector<HTMLButtonElement>('#rotate')
          expect(button?.disabled).toBe(false)
          button?.click()
        }
      })
      expect(holding()).toBe(true)
      expect(mock.preview).toHaveBeenCalledOnce()
      await act(() => {
        mock.actions = [structuredClone(first)]
        mock.state = { ...mock.state, previewPending: false }
        mock.listener?.(mock.state)
      })
      expect(mock.preview).toHaveBeenCalledTimes(2)
      expect(mock.preview.mock.calls[1]?.[0].intendedTransform.rotation).toBe(
        (first.intendedTransform.rotation + 90000) % 360000,
      )
      expect(holding()).toBe(true)
      expect(document.querySelector('#confirm')).toBeNull()
    },
  )

  it.each(['escape', 'blur'] as const)(
    'puts back an unmoved hold on %s and allows another pickup',
    async (reason) => {
      const { canvas, pointer, holding } = await mouseBoard()
      await act(() => {
        pointer('pointerdown')
        pointer('pointerup')
        if (reason === 'escape')
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        else window.dispatchEvent(new Event('blur'))
      })
      expect(holding()).toBe(false)
      expect(mock.begin).not.toHaveBeenCalled()
      expect(mock.undo).not.toHaveBeenCalled()
      await act(() => {
        pointer('pointerdown', 10, 20, { pointerId: 3 })
        pointer('pointerup', 10, 20, { pointerId: 3 })
      })
      expect(holding()).toBe(true)
      expect(document.activeElement).toBe(canvas)
    },
  )

  it('keeps the hold when the pointer leaves for a toolbar control', async () => {
    const { pointer, holding } = await mouseBoard()
    await act(() => {
      pointer('pointerdown')
      pointer('pointerup')
      pointer('pointerleave')
    })
    expect(holding()).toBe(true)
    await act(() => {
      pointer('pointermove', 50, 60)
    })
    expect(mock.preview).toHaveBeenCalled()
    expect(holding()).toBe(true)
  })

  it('keeps rotation available for a held piece after a same-turn handoff', async () => {
    const { canvas, pointer, holding } = await mouseBoard()
    await act(() => {
      pointer('pointerdown')
      pointer('pointerup')
      pointer('pointermove', 50, 60)
    })
    await act(() => {
      mock.state = { ...mock.state, connection: 'resyncing' }
      mock.listener?.(mock.state)
    })
    expect(holding()).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('#rotate')?.disabled).toBe(true)
    await act(() => {
      mock.state = { ...mock.state, connection: 'ready' }
      mock.listener?.(mock.state)
    })
    expect(holding()).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('#rotate')?.disabled).toBe(false)
    const previous = mock.preview.mock.calls.at(-1)?.[0].intendedTransform.rotation
    await act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }))
    })
    expect(mock.preview.mock.calls.at(-1)?.[0].intendedTransform.rotation).not.toBe(previous)
    expect(holding()).toBe(true)
  })

  it('clears a hold revoked by a sibling without undoing the sibling draft', async () => {
    const { pointer, holding } = await mouseBoard()
    await act(() => {
      pointer('pointerdown')
      pointer('pointerup')
      pointer('pointermove', 50, 60)
    })
    expect(holding()).toBe(true)
    await act(() => {
      mock.state = { ...mock.state, issue: 'This draft is being edited in another tab.' }
      mock.listener?.(mock.state)
    })
    expect(holding()).toBe(false)
    expect(mock.undo).not.toHaveBeenCalled()
    const count = mock.preview.mock.calls.length
    await act(async () => {
      pointer('pointermove', 90, 120)
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(mock.preview).toHaveBeenCalledTimes(count)
  })

  it.each(['touch', 'pen'])(
    'keeps %s direct manipulation with release to drop',
    async (pointerType) => {
      const { pointer, holding } = await mouseBoard()
      await act(() => {
        pointer('pointerdown', 10, 20, { pointerType })
        pointer('pointermove', 40, 60, { pointerType, buttons: 1 })
      })
      expect(holding()).toBe(true)
      expect(mock.capture).toHaveBeenCalledWith(1)
      expect(document.querySelector('#hold-hint')?.textContent).toBe(
        'Hold near an edge to pan · release to place',
      )
      await act(() => {
        pointer('pointerup', 40, 60, { pointerType })
      })
      expect(holding()).toBe(false)
      expect(document.querySelector('#confirm')).toBeNull()
    },
  )
})

async function interruptedDrag(kind: 'opening' | 'existing') {
  const game: CurrentGame = {
    schemaVersion: 1,
    day: '2026-11-08',
    serverTime: '2026-11-08T12:00:00Z',
    endsAt: '2026-11-09T00:00:00Z',
    definition: fixture.definition as CurrentGame['definition'],
    snapshot: fixture.snapshot as CurrentGame['snapshot'],
    allowance: { limit: 5, used: 0, remaining: 5 },
    ownTurn: kind === 'existing' ? turn : null,
  }
  mock.state = {
    connection: 'ready',
    game,
    turnBase: game.ownTurn ? game.snapshot : null,
    previews: {},
    peerRecoveryViews: {},
    cursors: {},
    previewPending: false,
  } as LiveGameState
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise(() => {
          // Leave the unrelated request pending for the duration of the test.
        }),
    ),
  )
  vi.stubGlobal(
    'DOMPoint',
    class {
      private x: number
      private y: number
      constructor(x: number, y: number) {
        this.x = x
        this.y = y
      }
      matrixTransform() {
        return { x: this.x, y: this.y }
      }
    },
  )
  mock.begin.mockImplementation(() => {
    mock.state = { ...mock.state, game: { ...game, ownTurn: turn } }
    mock.listener?.(mock.state)
    return Promise.resolve(turn)
  })
  let rejectUndo!: (error: Error) => void
  mock.undo.mockImplementationOnce(() => {
    mock.pendingUndo = true
    return new Promise((_, reject) => {
      rejectUndo = reject
    })
  })
  const boardContainer = await mountBoard()
  const svg = boardContainer.querySelector<HTMLCanvasElement>('canvas.board')
  if (!svg) throw new Error('Missing board')
  svg.setPointerCapture = vi.fn()
  const piece = svg
  const pointer = (type: string, x: number, y: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    Object.defineProperty(event, 'pointerType', { value: 'mouse' })
    return event
  }
  await act(async () => {
    piece.dispatchEvent(pointer('pointerdown', 10, 20))
    svg.dispatchEvent(pointer('pointermove', 30, 50))
    await Promise.resolve()
  })
  const action = mock.preview.mock.calls[0]?.[0]
  if (!action) throw new Error('Expected a preview')
  mock.actions = [action]
  await act(async () => {
    svg.dispatchEvent(pointer('pointercancel', 30, 50))
    await Promise.resolve()
  })
  expect(mock.undo).toHaveBeenCalledOnce()
  const button = boardContainer.querySelector<HTMLButtonElement>('[aria-label="Undo last change"]')
  if (!button) throw new Error('Missing Undo button')
  expect(button.disabled).toBe(true)
  return { button, rejectUndo }
}

it('keeps the last verified move counts and board artwork through same-turn resync', async () => {
  const action = fixture.confirm.actions[0] as Action
  mock.actions = [action]
  const game: CurrentGame = {
    schemaVersion: 1,
    day: '2026-11-08',
    serverTime: '2026-11-08T12:00:00Z',
    endsAt: '2026-11-09T00:00:00Z',
    definition: { ...fixture.definition, image: '/local.jpg' } as CurrentGame['definition'],
    snapshot: fixture.snapshot as CurrentGame['snapshot'],
    allowance: { limit: 5, used: 0, remaining: 5 },
    ownTurn: turn,
  }
  mock.state = {
    connection: 'ready',
    game,
    previews: {},
    peerRecoveryViews: {},
    cursors: {},
  } as LiveGameState
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null
      set src(url: string) {
        if (url) queueMicrotask(() => this.onload?.())
      }
    },
  )
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      Response.json({
        schemaVersion: 1,
        puzzleId: turn.puzzleId,
        turnId: turn.turnId,
        generation: turn.generation,
        draftRevision: 0,
        pendingMoves: 1,
        chargedActionIds: [action.actionId],
        movementCosts: [{ actionId: action.actionId, additionalMoves: 0 }],
      }),
    ),
  )
  const board = await mountBoard()
  const count = () => board.querySelector('.pill-count')?.textContent
  const art = board.querySelector('canvas.board')
  expect(art).not.toBeNull()
  expect(count()).toContain('4 left')
  expect(board.querySelector('#dots')?.textContent).toBe('×2345')
  mock.pendingUndo = true
  await act(() => {
    mock.state = { ...mock.state, connection: 'resyncing', game: { ...game, allowance: null } }
    mock.listener?.(mock.state)
  })
  expect(board.querySelector('canvas.board')).toBe(art)
  expect(count()).toContain('4 left')
  expect(board.querySelector('#dots')?.textContent).toBe('×2345')
  expect(board.querySelector('.pill-confirm')).toBeNull()
  await act(() => {
    mock.state = { ...mock.state, game: { ...game, ownTurn: { ...turn, turnId: 'another-turn' } } }
    mock.listener?.(mock.state)
  })
  expect(board.querySelector('#dots')?.textContent).toBe('·····')
})

describe('interrupted drag undo', () => {
  it('ignores a second pointer until the first pointer releases its piece', async () => {
    const game = {
      schemaVersion: 1,
      day: '2026-11-08',
      serverTime: '2026-11-08T12:00:00Z',
      endsAt: '2026-11-09T00:00:00Z',
      definition: fixture.definition,
      snapshot: fixture.snapshot,
      allowance: { limit: 5, used: 0, remaining: 5 },
      ownTurn: null,
    } as CurrentGame
    mock.state = {
      connection: 'ready',
      game,
      turnBase: null,
      previews: {},
      peerRecoveryViews: {},
      cursors: {},
      previewPending: false,
    } as LiveGameState
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>(() => {
            /* No summary needed. */
          }),
      ),
    )
    mock.begin.mockImplementation(() => {
      mock.state = { ...mock.state, game: { ...game, ownTurn: turn } }
      mock.listener?.(mock.state)
      return Promise.resolve(turn)
    })
    await mountBoard()
    const canvas = document.querySelector('canvas')
    if (!canvas) throw new Error('Missing canvas')
    const dispatch = (type: string, pointerId: number, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y })
      Object.defineProperty(event, 'pointerId', { value: pointerId })
      Object.defineProperty(event, 'pointerType', { value: 'touch' })
      canvas.dispatchEvent(event)
    }
    await act(() => {
      dispatch('pointerdown', 1, 10, 20)
      dispatch('pointerdown', 2, 100, 120)
      dispatch('pointermove', 2, 130, 150)
      dispatch('pointerup', 2, 130, 150)
    })
    expect(mock.preview).not.toHaveBeenCalled()
    await act(() => {
      dispatch('pointermove', 1, 30, 50)
    })
    expect(mock.preview).toHaveBeenCalledOnce()
  })

  it('displays a definitive undo rejection', async () => {
    const { rejectUndo } = await interruptedDrag('opening')
    await act(async () => {
      mock.pendingUndo = false
      rejectUndo(new Error('Undo rejected by server'))
      await Promise.resolve()
    })
    expect(container?.querySelector('#feedback[role="status"]')?.textContent).toContain(
      'Error: Undo rejected by server',
    )
  })

  it.each([
    ['opening', true],
    ['opening', false],
    ['existing', true],
    ['existing', false],
  ] as const)(
    'enables retry for an unresolved %s turn undo (published: %s)',
    async (kind, published) => {
      const { button, rejectUndo } = await interruptedDrag(kind)
      await act(async () => {
        if (published) {
          mock.listener?.({ ...mock.state, issue: 'Network failure' })
          await Promise.resolve()
        }
        rejectUndo(new Error(published ? 'Network failure' : 'Undo response mismatch'))
        await Promise.resolve()
      })
      expect(button.disabled).toBe(false)
      mock.undo.mockResolvedValueOnce({})
      await act(async () => {
        button.click()
        await Promise.resolve()
      })
      expect(mock.undo).toHaveBeenCalledTimes(2)
      expect(mock.undo).toHaveBeenLastCalledWith('action')
    },
  )
})

describe('presence request lifecycle', () => {
  const puzzle = fixture.snapshot.puzzleId
  const anotherPuzzle = '00000000-0000-4000-8000-000000000099'

  function presence(puzzleId: string, displayName: string) {
    return new Response(
      JSON.stringify({
        schemaVersion: 1,
        puzzleId,
        players: [{ displayName }],
      } satisfies PresenceSnapshot),
    )
  }

  function changePuzzle(puzzleId: string) {
    const game = mock.state.game
    if (!game) throw new Error('Expected a mounted puzzle')
    mock.state = {
      ...mock.state,
      game: {
        ...game,
        definition: { ...game.definition, puzzleId },
        snapshot: { ...game.snapshot, puzzleId },
      },
    }
    mock.listener?.(mock.state)
  }

  const playerNames = () =>
    Array.from(document.querySelectorAll('#avatars [aria-label]'), (element) =>
      element.getAttribute('aria-label'),
    )

  it.each(['headers', 'body'] as const)(
    'recovers from stalled %s and ignores late results',
    async (stage) => {
      let finish!: () => void
      let pending: Promise<Response>
      if (stage === 'headers') {
        pending = new Promise<Response>((resolve) => {
          finish = () => {
            resolve(presence(puzzle, 'Obsolete'))
          }
        })
      } else {
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            finish = () => {
              stream.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    schemaVersion: 1,
                    puzzleId: puzzle,
                    players: [{ displayName: 'Obsolete' }],
                  } satisfies PresenceSnapshot),
                ),
              )
              stream.close()
            }
          },
        })
        pending = Promise.resolve(new Response(body))
      }
      const fetcher = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(pending)
        .mockImplementation(() => Promise.resolve(presence(puzzle, 'Current')))
      await mouseBoard(fetcher)
      await vi.advanceTimersByTimeAsync(10000)
      expect(fetcher).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(10000)
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(fetcher.mock.calls.length).toBeGreaterThan(1)
      expect(playerNames()).toEqual(['Current'])
      expect(document.querySelector('#online')?.textContent).toBe('1 connected')
      expect(document.querySelector('#players')?.getAttribute('aria-busy')).toBe('false')
      await act(finish)
      expect(playerNames()).toEqual(['Current'])
    },
  )

  it.each(['resolve', 'reject'] as const)(
    'keeps a newer request owned when an old request settles by %s',
    async (outcome) => {
      let finishOld!: () => void
      const old = new Promise<Response>((resolve, reject) => {
        finishOld = () => {
          if (outcome === 'resolve') resolve(presence(puzzle, 'Obsolete'))
          else reject(new Error('Late failure'))
        }
      })
      let finishNew!: () => void
      const newest = new Promise<Response>((resolve) => {
        finishNew = () => {
          resolve(presence(puzzle, 'Current'))
        }
      })
      const fetcher = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(old)
        .mockReturnValueOnce(new Promise<Response>(() => undefined))
        .mockReturnValueOnce(newest)
        .mockImplementation(() => Promise.resolve(presence(puzzle, 'Refreshed')))
      await mouseBoard(fetcher)
      await act(() => {
        changePuzzle(anotherPuzzle)
      })
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(fetcher.mock.calls[1]?.[0]).toBe('/api/v1/game/presence?puzzleId=' + anotherPuzzle)
      await act(() => {
        changePuzzle(puzzle)
      })
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
      expect(fetcher).toHaveBeenCalledTimes(3)
      await act(finishOld)
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetcher).toHaveBeenCalledTimes(3)
      expect(fetcher.mock.calls[2]?.[1]?.signal?.aborted).toBe(false)
      expect(playerNames()).toEqual([])
      await act(finishNew)
      expect(playerNames()).toEqual(['Current'])
      await vi.advanceTimersByTimeAsync(5000)
      expect(playerNames()).toEqual(['Refreshed'])
      expect(fetcher).toHaveBeenCalledTimes(4)
    },
  )

  it('retries after a rejected response', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockImplementation(() => Promise.resolve(presence(puzzle, 'Current')))
    await mouseBoard(fetcher)
    expect(document.querySelector('#players')?.getAttribute('aria-busy')).toBe('true')
    await vi.advanceTimersByTimeAsync(5000)
    expect(playerNames()).toEqual(['Current'])
    expect(document.querySelector('#players')?.getAttribute('aria-busy')).toBe('false')
  })

  it('cancels on teardown without refreshing or applying a late result', async () => {
    let finish!: () => void
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(
      new Promise<Response>((resolve) => {
        finish = () => {
          resolve(presence(puzzle, 'Obsolete'))
        }
      }),
    )
    await mouseBoard(fetcher)
    window.dispatchEvent(new Event('pagehide'))
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await act(finish)
    await vi.advanceTimersByTimeAsync(20000)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(playerNames()).toEqual([])
  })

  it('labels connected players with readable names and never with raw player ids', async () => {
    const snapshot = {
      schemaVersion: 1,
      puzzleId: puzzle,
      players: [
        { displayName: 'Calm Otter' },
        { displayName: 'Calm Otter 2' },
        { displayName: 'Calm Otter 392bc041' },
        { displayName: 'Player 392bc041' },
        { displayName: '00000000-0000-4000-8000-000000000002' },
      ],
    } satisfies PresenceSnapshot
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(snapshot)))
    await mouseBoard(fetcher)
    await vi.advanceTimersByTimeAsync(5000)
    expect(playerNames()).toEqual([
      'Calm Otter',
      'Calm Otter 2',
      'Calm Otter',
      'Player',
      t('presence.unnamed'),
    ])
    const rendered = document.querySelector('#avatars')?.textContent ?? ''
    expect(rendered).not.toContain('392bc041')
    expect(rendered).not.toContain('00000000-0000-4000-8000-000000000002')
    expect(document.querySelector('#online')?.textContent).toBe('5 connected')
  })

  it('shows only the readable part of the local display name', async () => {
    await mouseBoard()
    await act(() => {
      mock.state = { ...mock.state, displayName: 'Player 392bc041' }
      mock.listener?.(mock.state)
    })
    expect(document.querySelector('#self-name')?.textContent).toBe('Player')
    await act(() => {
      mock.state = { ...mock.state, displayName: 'Calm Otter 392bc041' }
      mock.listener?.(mock.state)
    })
    expect(document.querySelector('#self-name')?.textContent).toBe('Calm Otter')
    await act(() => {
      mock.state = {
        ...mock.state,
        displayName: '00000000-0000-4000-8000-000000000002',
      }
      mock.listener?.(mock.state)
    })
    expect(document.querySelector('#self-name')?.textContent).toBe('')
  })
})

describe('unavailable daily puzzle', () => {
  it('shows an accessible preparation message and retries while the server reports no puzzle', async () => {
    vi.useFakeTimers()
    mock.state = {
      connection: 'disconnected',
      game: null,
      turnBase: null,
      previews: {},
      recoveryView: null,
      peerRecoveryViews: {},
      cursors: {},
      previewPending: false,
      previewRejection: null,
      pendingSave: null,
      pendingShape: null,
      unresolvedCommand: null,
      issue: 'PUZZLE_UNAVAILABLE',
      puzzleUnavailable: true,
    }
    container = await mountBoard()
    expect(container.querySelector('#preparing [role="status"]')?.textContent).toContain(
      'Preparing new pieces',
    )
    expect(container.textContent).toContain("Today's puzzle isn't available yet")
    mock.connect.mockClear()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(mock.connect).toHaveBeenCalledTimes(1)
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('#preparing-retry')?.click()
      await Promise.resolve()
    })
    expect(mock.connect).toHaveBeenCalledTimes(2)
    mock.connect.mockClear()
    mock.connect.mockImplementation(() => {
      mock.state = { ...mock.state, connection: 'connecting' }
      mock.listener?.(mock.state)
      mock.state = { ...mock.state, connection: 'disconnected' }
      mock.listener?.(mock.state)
      return Promise.reject(new Error('network failure'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000)
    })
    expect(mock.connect).toHaveBeenCalledTimes(3)
    expect(container.textContent).toContain('Preparing new pieces')
    const game = {
      schemaVersion: 1,
      day: '2026-11-08',
      serverTime: '2026-11-08T12:00:00Z',
      endsAt: '2026-11-09T00:00:00Z',
      definition: fixture.definition,
      snapshot: fixture.snapshot,
      allowance: { limit: 5, used: 0, remaining: 5 },
      ownTurn: null,
    } as CurrentGame
    await act(async () => {
      mock.state = { ...mock.state, game, connection: 'resyncing' }
      mock.listener?.(mock.state)
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Preparing new pieces')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(mock.connect).toHaveBeenCalledTimes(3)
    await act(async () => {
      mock.state = { ...mock.state, connection: 'ready', puzzleUnavailable: false }
      mock.listener?.(mock.state)
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(container.querySelector<HTMLElement>('#preparing')?.hidden).toBe(true)
    expect(mock.connect).toHaveBeenCalledTimes(3)
  })
})
