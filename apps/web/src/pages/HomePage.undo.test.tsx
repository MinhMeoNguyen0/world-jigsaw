// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Action, CurrentGame } from '@world-jigsaw/contracts'
import fixture from '../../../../packages/contracts/v1/fixtures/board-and-batch.json'
import type { LiveGameState } from '../game/live-game'
import { HomePage } from './HomePage'

const mock = vi.hoisted(() => ({
  state: {} as LiveGameState,
  actions: [] as Action[],
  pendingUndo: false,
  listener: null as ((state: LiveGameState) => void) | null,
  preview: vi.fn<(action: Action) => void>(),
  undo: vi.fn(),
  begin: vi.fn(),
  connect: vi.fn(() => Promise.resolve()),
}))

vi.mock('../chat/ChatPanel.tsx', () => ({ ChatPanel: () => null }))
vi.mock('../game/move-availability.ts', () => ({ canMoveGroup: () => true }))
vi.mock('../game/live-game.ts', () => ({
  LiveGame: class {
    getState() {
      return mock.state
    }
    provenDraft() {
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

let root: Root | undefined
let container: HTMLDivElement | undefined

afterEach(async () => {
  if (root)
    await act(async () => {
      root?.unmount()
      await Promise.resolve()
    })
  container?.remove()
  root = undefined
  container = undefined
  mock.listener = null
  mock.actions = []
  mock.pendingUndo = false
  mock.preview.mockReset()
  mock.undo.mockReset()
  mock.begin.mockReset()
  mock.connect.mockReset()
  mock.connect.mockResolvedValue(undefined)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function mountBoard() {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(createElement(HomePage))
    await Promise.resolve()
  })
  return container
}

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
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
  const svg = boardContainer.querySelector<SVGSVGElement>('svg.board')
  if (!svg) throw new Error('Missing board')
  svg.getScreenCTM = () => ({ inverse: () => ({}) }) as DOMMatrix
  svg.setPointerCapture = vi.fn()
  const piece = boardContainer.querySelector('[data-group-id]')
  if (!piece) throw new Error('Missing puzzle piece')
  const pointer = (type: string, x: number, y: number) =>
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y })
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
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
  const art = board.querySelector('defs > image#board-artwork')
  expect(art).not.toBeNull()
  expect(count()).toContain('4 left')
  expect(count()).toContain('1 pending')
  mock.pendingUndo = true
  act(() => {
    mock.state = { ...mock.state, connection: 'resyncing', game: { ...game, allowance: null } }
    mock.listener?.(mock.state)
  })
  expect(board.querySelector('defs > image#board-artwork')).toBe(art)
  expect(count()).toContain('4 left')
  expect(count()).toContain('1 pending')
  expect(board.querySelector<HTMLButtonElement>('.pill-confirm')?.disabled).toBe(true)
  act(() => {
    mock.state = { ...mock.state, game: { ...game, ownTurn: { ...turn, turnId: 'another-turn' } } }
    mock.listener?.(mock.state)
  })
  expect(count()).toContain('— pending')
})

describe('interrupted drag undo', () => {
  it('displays a definitive undo rejection', async () => {
    const { rejectUndo } = await interruptedDrag('opening')
    await act(async () => {
      mock.pendingUndo = false
      rejectUndo(new Error('Undo rejected by server'))
      await Promise.resolve()
    })
    expect(container?.querySelector('[role="status"]')?.textContent).toContain(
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

describe('unavailable daily puzzle', () => {
  it('ends an active pan before the next board accepts piece interactions', async () => {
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
      puzzleUnavailable: false,
    } as LiveGameState
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(createElement(HomePage))
      await Promise.resolve()
    })
    const svg = container.querySelector<SVGSVGElement>('svg.board')
    if (!svg) throw new Error('Missing initial board')
    svg.getScreenCTM = () => ({ a: 1, d: 1, inverse: () => ({}) }) as DOMMatrix
    svg.setPointerCapture = vi.fn()
    const pointer = (type: string) =>
      new MouseEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: 20 })
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')?.click()
      await Promise.resolve()
    })
    await act(async () => {
      svg.dispatchEvent(pointer('pointerdown'))
      mock.state = {
        ...mock.state,
        connection: 'disconnected',
        game: null,
        puzzleUnavailable: true,
      }
      mock.listener?.(mock.state)
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Preparing new pieces')
    await act(async () => {
      mock.state = { ...mock.state, connection: 'ready', game, puzzleUnavailable: false }
      mock.listener?.(mock.state)
      await Promise.resolve()
    })
    const nextBoard = container.querySelector<SVGSVGElement>('svg.board')
    if (!nextBoard) throw new Error('Missing recovered board')
    nextBoard.getScreenCTM = () => ({ a: 1, d: 1, inverse: () => ({}) }) as DOMMatrix
    const capture = vi.fn()
    nextBoard.setPointerCapture = capture
    const piece = nextBoard.querySelector('[data-group-id]')
    if (!piece) throw new Error('Missing recovered piece')
    await act(async () => {
      piece.dispatchEvent(pointer('pointerdown'))
      nextBoard.dispatchEvent(pointer('pointerup'))
      piece.dispatchEvent(pointer('pointerdown'))
      nextBoard.dispatchEvent(pointer('pointerup'))
      await Promise.resolve()
    })
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it('shows an accessible preparation message and retries while the server reports no puzzle', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
      pendingConfirm: null,
      pendingShape: null,
      unresolvedCommand: null,
      issue: 'PUZZLE_UNAVAILABLE',
      puzzleUnavailable: true,
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(createElement(HomePage))
      await Promise.resolve()
    })
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Preparing new pieces',
    )
    expect(container.textContent).toContain("Today's puzzle isn't available yet")
    mock.connect.mockClear()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(mock.connect).toHaveBeenCalledTimes(1)
    await act(async () => {
      container?.querySelector('button')?.click()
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
    expect(container.textContent).not.toContain('Preparing new pieces')
    expect(mock.connect).toHaveBeenCalledTimes(3)
  })
})
