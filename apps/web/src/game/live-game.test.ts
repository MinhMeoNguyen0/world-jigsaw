import { describe, expect, it, vi } from 'vitest'
import fixture from '../../../../packages/contracts/v1/fixtures/board-and-batch.json'
import type { Confirm, ConfirmV2, CurrentGame, Turn } from '@world-jigsaw/contracts'
import { LiveGame, type LiveGameDependencies } from './live-game'
import { createBoardController } from './board-controller'

const puzzleId = fixture.snapshot.puzzleId
const turn: Turn = {
  schemaVersion: 1,
  puzzleId,
  turnId: fixture.confirm.turnId,
  turnRevision: fixture.confirm.turnRevision,
  generation: fixture.confirm.generation,
  expiresAt: '2026-11-09T00:00:00Z',
  boardVersion: fixture.snapshot.boardVersion,
}
const current: CurrentGame = {
  schemaVersion: 1,
  day: '2026-11-08',
  serverTime: '2026-11-08T12:00:00Z',
  endsAt: '2026-11-09T00:00:00Z',
  definition: fixture.definition as CurrentGame['definition'],
  snapshot: fixture.snapshot as CurrentGame['snapshot'],
  allowance: { limit: 5, used: 0, remaining: 5 },
  ownTurn: null,
}

class TestSocket {
  bufferedAmount = 0
  onopen: WebSocket['onopen'] = null
  onmessage: WebSocket['onmessage'] = null
  onclose: WebSocket['onclose'] = null
  onerror: WebSocket['onerror'] = null
  sent: unknown[] = []
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    this.sent.push(JSON.parse(data as string))
  }
  close() {
    this.onopen = null
  }
  open() {
    this.onopen?.call(this as unknown as WebSocket, new Event('open'))
  }
  emit(value: unknown) {
    this.onmessage?.call(
      this as unknown as WebSocket,
      new MessageEvent('message', { data: JSON.stringify(value) }),
    )
  }
  drop() {
    this.onclose?.call(this as unknown as WebSocket, new Event('close') as CloseEvent)
  }
}

function socketAt(sockets: TestSocket[], index: number) {
  const socket = sockets[index]
  if (!socket) throw new Error('Game socket was not created')
  return socket
}

function harness() {
  const sockets: TestSocket[] = []
  let game = structuredClone(current)
  let beginReply: Promise<Response> | null = null
  let commandReply: Promise<Response> | null = null
  let undoReply: Promise<Response> | null = null
  let cancelReply: Promise<Response> | null = null
  let shapeReply: Promise<Response> | null = null
  let currentUnavailable = false
  const calls: string[] = []
  const undoBodies: unknown[] = []
  const shapeBodies: unknown[] = []
  const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(path)
    if (path === '/api/v1/game/turns') {
      if (!beginReply) throw new Error('Missing begin response')
      return beginReply
    }
    if (path.endsWith('/shape')) {
      if (!shapeReply) throw new Error('Missing shape response')
      if (typeof init?.body !== 'string') throw new Error('Missing shape payload')
      shapeBodies.push(JSON.parse(init.body) as unknown)
      return shapeReply
    }
    if (path.endsWith('/undo')) {
      if (!undoReply) throw new Error('Missing undo response')
      if (typeof init?.body !== 'string') throw new Error('Missing undo payload')
      undoBodies.push(JSON.parse(init.body) as unknown)
      return undoReply
    }
    if (path.endsWith('/cancel')) {
      if (!cancelReply) throw new Error('Missing cancel response')
      return cancelReply
    }
    if (path.includes('/commands/') || path.endsWith('/save')) {
      if (!commandReply) throw new Error('Missing command response')
      return commandReply
    }
    if (path === '/api/v1/game/current' && currentUnavailable)
      return Promise.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            error: {
              code: 'PUZZLE_UNAVAILABLE',
              message: 'No current puzzle',
              requestId: '00000000-0000-4000-8000-000000000099',
              retryable: true,
            },
          }),
          { status: 503 },
        ),
      )
    const value =
      path === '/api/v1/session'
        ? { schemaVersion: 1, displayName: 'Player', expiresAt: '2026-11-09T00:00:00Z' }
        : path === '/api/v1/game/current'
          ? game
          : null
    if (!value) throw new Error(`Unexpected request ${path}`)
    return Promise.resolve(new Response(JSON.stringify(value)))
  })
  const deps: LiveGameDependencies = {
    fetch: fetcher,
    socket: () => {
      const socket = new TestSocket()
      sockets.push(socket)
      return socket
    },
    origin: 'http://localhost:8080',
    id: () => '00000000-0000-4000-8000-000000000001',
  }
  const client = new LiveGame(deps)
  async function start() {
    await client.connect()
    const socket = sockets.at(-1)
    if (!socket) throw new Error('Game socket was not created')
    socket.open()
    return socket
  }
  function subscribe(socket: TestSocket, snapshot = current.snapshot) {
    socket.emit({
      schemaVersion: 1,
      type: 'subscribed',
      snapshot,
      watermark: snapshot.boardVersion,
      previews: [],
    })
  }
  return {
    client,
    sockets,
    calls,
    fetcher,
    undoBodies,
    shapeBodies,
    start,
    subscribe,
    setGame: (value: CurrentGame) => {
      game = value
    },
    setCurrentUnavailable: (value: boolean) => {
      currentUnavailable = value
    },
    setBeginReply: (value: Promise<Response>) => {
      beginReply = value
    },
    setCommandReply: (value: Promise<Response>) => {
      commandReply = value
    },
    setUndoReply: (value: Promise<Response>) => {
      undoReply = value
    },
    setCancelReply: (value: Promise<Response>) => {
      cancelReply = value
    },
    setShapeReply: (value: Promise<Response>) => {
      shapeReply = value
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function confirmed() {
  return new Response(JSON.stringify(fixture.commandResult))
}

describe('live game adapter', () => {
  it.each(['session headers', 'current headers', 'current body'] as const)(
    'bounds stalled %s and permits recovery without losing a Confirm',
    async (phase) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const h = harness()
      const late = deferred<Response>()
      try {
        h.client.restorePendingSave(fixture.confirm as Confirm)
        if (phase !== 'session headers')
          h.fetcher.mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                schemaVersion: 1,
                displayName: 'Player',
                expiresAt: '2026-11-09T00:00:00Z',
              }),
            ),
          )
        h.fetcher.mockReturnValueOnce(
          phase === 'current body'
            ? Promise.resolve(new Response(new ReadableStream()))
            : late.promise,
        )
        const pending = h.client.connect()
        const rejected = expect(pending).rejects.toThrow('timed out')
        await vi.advanceTimersByTimeAsync(20_000)
        await rejected
        expect(h.client.getState().connection).toBe('disconnected')
        expect(h.client.getState().pendingSave).toEqual(fixture.confirm)
        expect(h.fetcher.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
        const socket = await h.start()
        socket.emit({
          schemaVersion: 1,
          type: 'subscribed.v2',
          snapshot: current.snapshot,
          watermark: current.snapshot.boardVersion,
          previews: [],
          allowance: current.allowance,
          ownTurn: null,
          actions: [],
          nextSequence: 0,
          draftRevision: null,
        })
        late.resolve(new Response(JSON.stringify(current)))
        await vi.advanceTimersByTimeAsync(30_000)
        expect(h.client.getState().connection).toBe('ready')
        expect(h.sockets).toHaveLength(1)
      } finally {
        h.client.disconnect()
        vi.useRealTimers()
      }
    },
  )

  it('aborts a superseded HTTP connection without disturbing its replacement', async () => {
    const h = harness()
    h.fetcher.mockReturnValueOnce(
      new Promise(() => {
        // Model a transport that never settles, even when aborted.
      }),
    )
    const old = h.client.connect()
    const aborted = expect(old).rejects.toThrow('replaced or disconnected')
    const signal = h.fetcher.mock.calls[0]?.[1]?.signal
    await h.start()
    await aborted
    expect(signal?.aborted).toBe(true)
    expect(h.client.getState().connection).toBe('resyncing')
    expect(h.sockets).toHaveLength(1)
    h.client.disconnect()
  })

  it.each(['opening', 'subscribing'] as const)(
    'makes a stalled %s socket reconnectable without losing a pending confirmation',
    async (phase) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const h = harness()
      try {
        h.client.restorePendingSave(fixture.confirm as Confirm)
        await h.client.connect()
        const socket = socketAt(h.sockets, 0)
        if (phase === 'subscribing') socket.open()
        const close = vi.spyOn(socket, 'close')
        vi.advanceTimersByTime(10_000)
        expect(h.client.getState().connection).toBe('disconnected')
        expect(h.client.getState().issue).toContain('timed out')
        expect(h.client.getState().pendingSave).toEqual(fixture.confirm)
        expect(close).toHaveBeenCalledOnce()
      } finally {
        h.client.disconnect()
        vi.useRealTimers()
      }
    },
  )

  it('reconnects after a timeout and ignores the old socket after the fresh handoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const h = harness()
    const handoff = {
      schemaVersion: 1,
      type: 'subscribed.v2',
      snapshot: current.snapshot,
      watermark: current.snapshot.boardVersion,
      previews: [],
      allowance: current.allowance,
      ownTurn: null,
      actions: [],
      nextSequence: 0,
      draftRevision: null,
    }
    try {
      const stale = await h.start()
      const delayedMessage = stale.onmessage
      vi.advanceTimersByTime(10_000)
      expect(h.client.getState().connection).toBe('disconnected')
      const fresh = await h.start()
      fresh.emit(handoff)
      delayedMessage?.call(
        stale as unknown as WebSocket,
        new MessageEvent('message', { data: JSON.stringify(handoff) }),
      )
      vi.advanceTimersByTime(30_000)
      expect(h.client.getState().connection).toBe('ready')
      expect(h.client.getState().issue).toBeNull()
      expect(h.client.getState().game?.allowance).toEqual(current.allowance)
      expect(h.sockets).toHaveLength(2)
    } finally {
      h.client.disconnect()
      vi.useRealTimers()
    }
  })

  it('gives a replacement socket its own deadline and cancels it on disconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const h = harness()
    try {
      await h.start()
      vi.advanceTimersByTime(5000)
      await h.start()
      vi.advanceTimersByTime(5000)
      expect(h.client.getState().connection).toBe('resyncing')
      h.client.disconnect()
      const listener = vi.fn()
      const unsubscribe = h.client.subscribe(listener)
      listener.mockClear()
      vi.advanceTimersByTime(30_000)
      expect(listener).not.toHaveBeenCalled()
      unsubscribe()
    } finally {
      h.client.disconnect()
      vi.useRealTimers()
    }
  })

  it.each([
    ['before', 'open'],
    ['before', 'canceled'],
    ['after', 'open'],
    ['after', 'canceled'],
  ] as const)(
    'refreshes after begin when an older no-turn handoff arrives %s the response and the turn is %s',
    async (order, outcome) => {
      const h = harness()
      const handoff = (socket: TestSocket, ownTurn: Turn | null) => {
        socket.emit({
          schemaVersion: 1,
          type: 'subscribed.v2',
          snapshot: current.snapshot,
          watermark: current.snapshot.boardVersion,
          previews: [],
          allowance: current.allowance,
          ownTurn,
          actions: [],
          nextSequence: 0,
          draftRevision: ownTurn ? 0 : null,
        })
      }
      const socket = await h.start()
      handoff(socket, null)
      const response = deferred<Response>()
      h.setBeginReply(response.promise)
      const opening = h.client.begin()
      socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
      await vi.waitFor(() => {
        expect(h.sockets).toHaveLength(2)
      })
      const older = socketAt(h.sockets, 1)
      older.open()
      const delayedHandler = older.onmessage
      const stale = {
        schemaVersion: 1,
        type: 'subscribed.v2',
        snapshot: current.snapshot,
        watermark: current.snapshot.boardVersion,
        previews: [],
        allowance: current.allowance,
        ownTurn: null,
        actions: [],
        nextSequence: 0,
        draftRevision: null,
      }
      if (order === 'before') older.emit(stale)
      h.setGame({ ...current, ownTurn: outcome === 'open' ? turn : null })
      response.resolve(new Response(JSON.stringify(turn)))
      await opening
      expect(h.client.getState().connection).not.toBe('ready')
      if (order === 'after')
        delayedHandler?.call(
          older as unknown as WebSocket,
          new MessageEvent('message', { data: JSON.stringify(stale) }),
        )
      expect(h.client.getState().connection).not.toBe('ready')
      await vi.waitFor(() => {
        expect(h.sockets).toHaveLength(3)
      })
      const fresh = socketAt(h.sockets, 2)
      fresh.open()
      handoff(fresh, outcome === 'open' ? turn : null)
      expect(h.client.getState().connection).toBe('ready')
      expect(h.client.getState().game?.ownTurn).toEqual(outcome === 'open' ? turn : null)
    },
  )

  it('preserves an uncertain shape request for an identical retry', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit({
      schemaVersion: 1,
      type: 'subscribed.v2',
      snapshot: current.snapshot,
      watermark: current.snapshot.boardVersion,
      previews: [],
      allowance: current.allowance,
      ownTurn: null,
      actions: [],
      nextSequence: 0,
      draftRevision: null,
    })
    h.setShapeReply(Promise.reject(new Error('response lost')))
    await expect(
      h.client.changeShape({ tabDepthPermille: 120, tabWidthPermille: 340, edgeWavePermille: 60 }),
    ).rejects.toThrow('response lost')
    const pending = h.client.getState().pendingShape
    expect(pending).not.toBeNull()
    await expect(h.client.begin()).rejects.toThrow()
    h.setShapeReply(
      Promise.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            puzzleId,
            requestId: pending?.requestId,
            outcome: 'updated',
            definitionVersion: current.definition.definitionVersion + 1,
            boardVersion: current.snapshot.boardVersion + 1,
          }),
        ),
      ),
    )
    await h.client.changeShape()
    expect(h.shapeBodies).toEqual([pending, pending])
    expect(h.client.getState().pendingShape).toBeNull()
    expect(h.client.getState().connection).toBe('resyncing')
  })

  it('refuses to change shape while the player has a draft', async () => {
    const h = harness()
    h.setGame({ ...current, ownTurn: turn })
    const socket = await h.start()
    socket.emit({
      schemaVersion: 1,
      type: 'subscribed.v2',
      snapshot: current.snapshot,
      watermark: current.snapshot.boardVersion,
      previews: [],
      allowance: current.allowance,
      ownTurn: turn,
      actions: [],
      nextSequence: 0,
      draftRevision: 0,
    })
    await expect(
      h.client.changeShape({ tabDepthPermille: 120, tabWidthPermille: 340, edgeWavePermille: 60 }),
    ).rejects.toThrow('Finish or cancel')
    expect(h.shapeBodies).toHaveLength(0)
  })

  it.each([
    ['begin', null, turn],
    ['cancel', turn, null],
    [
      'undo',
      turn,
      { ...turn, generation: turn.generation + 1, turnRevision: turn.turnRevision + 1 },
    ],
  ])(
    'keeps the handoff unready when another tab can %s without a board change',
    async (_operation, before, after) => {
      const h = harness()
      h.setGame({ ...current, ownTurn: before })
      const socket = await h.start()
      h.setGame({ ...current, ownTurn: after })
      h.subscribe(socket)
      expect(h.client.getState().connection).toBe('resyncing')
      expect(h.client.getState().issue).toContain('identity state')
      await expect(h.client.begin()).rejects.toThrow('not synchronized')
      await expect(h.client.save()).rejects.toThrow('not synchronized')
      expect(socket.sent).toHaveLength(1)
    },
  )

  it('does not start a session when a listener disconnects while connecting', async () => {
    const h = harness()
    h.client.subscribe((state) => {
      if (state.connection === 'connecting') h.client.disconnect()
    })
    await h.client.connect()
    expect(h.client.getState().connection).toBe('disconnected')
    expect(h.calls).toEqual([])
    expect(h.sockets).toHaveLength(0)
  })

  it('does not reconnect after a listener disconnects on a committed board event', async () => {
    const h = harness()
    const socket = await h.start()
    h.subscribe(socket)
    h.client.subscribe((state) => {
      if (
        state.game?.snapshot.boardVersion === fixture.confirmedSnapshot.boardVersion &&
        state.connection !== 'disconnected'
      )
        h.client.disconnect()
    })
    const calls = [...h.calls]
    socket.emit(fixture.boardChanged)
    expect(h.client.getState().connection).toBe('disconnected')
    expect(h.client.getState().game?.snapshot).toEqual(fixture.confirmedSnapshot)
    expect(h.calls).toEqual(calls)
    expect(h.sockets).toHaveLength(1)
  })

  it('does not replace a connection started by a listener on a board event', async () => {
    const h = harness()
    const socket = await h.start()
    h.subscribe(socket)
    let replaced = false
    h.client.subscribe((state) => {
      if (
        !replaced &&
        state.game?.snapshot.boardVersion === fixture.confirmedSnapshot.boardVersion
      ) {
        replaced = true
        void h.client.connect()
      }
    })
    socket.emit(fixture.boardChanged)
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    expect(h.calls.filter((path) => path === '/api/v1/session')).toHaveLength(2)
  })

  it('refreshes the board normally when no listener changes the connection', async () => {
    const h = harness()
    const socket = await h.start()
    h.subscribe(socket)
    socket.emit(fixture.boardChanged)
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    expect(h.calls.filter((path) => path === '/api/v1/session')).toHaveLength(2)
  })

  it('does not publish ready with an advanced board and stale allowance', async () => {
    const h = harness()
    const socket = await h.start()
    h.setGame({
      ...current,
      snapshot: fixture.confirmedSnapshot as CurrentGame['snapshot'],
      allowance: { limit: 5, used: 1, remaining: 4 },
    })
    h.subscribe(socket, fixture.confirmedSnapshot as CurrentGame['snapshot'])
    expect(h.client.getState().connection).not.toBe('ready')
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = h.sockets[1]
    if (!next) throw new Error('Game socket was not created')
    next.open()
    h.subscribe(next, fixture.confirmedSnapshot as CurrentGame['snapshot'])
    expect(h.client.getState().game?.allowance?.used).toBe(1)
    expect(h.client.getState().connection).not.toBe('ready')
  })

  it.each([
    ['unavailable', null, false, '2026-11-09'],
    ['different puzzle', '00000000-0000-4000-8000-000000000101', true, '2026-11-09'],
  ] as const)(
    'clears the old game immediately on a %s rollover',
    async (_name, nextId, available, day) => {
      const h = harness()
      const socket = await h.start()
      h.subscribe(socket)
      h.client.restorePendingSave(fixture.confirm as Confirm)
      h.setCurrentUnavailable(true)
      socket.emit({ schemaVersion: 1, type: 'puzzleChanged', puzzleId: nextId, available, day })
      expect(h.client.getState().game).toBeNull()
      expect(h.client.getState().previews).toEqual({})
      expect(h.client.getState().pendingSave).toEqual(fixture.confirm)
      await vi.waitFor(() => {
        expect(h.client.getState().connection).toBe('disconnected')
      })
      expect(h.client.getState().game).toBeNull()
    },
  )

  it('clears the old game when reconnect reports no current puzzle', async () => {
    const h = harness()
    await h.start()
    h.setCurrentUnavailable(true)
    await expect(h.client.connect()).rejects.toThrow('PUZZLE_UNAVAILABLE')
    expect(h.client.getState().game).toBeNull()
    expect(h.client.getState().connection).toBe('disconnected')
  })

  it('keeps the current board when a same-puzzle event triggers a refresh', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit({
      schemaVersion: 1,
      type: 'puzzleChanged',
      puzzleId,
      available: true,
      day: current.day,
    })
    expect(h.client.getState().game?.snapshot).toEqual(current.snapshot)
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
  })

  it('clears the board on a stream puzzle-unavailable error', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit({
      schemaVersion: 1,
      type: 'error',
      error: {
        code: 'PUZZLE_UNAVAILABLE',
        message: 'No current puzzle',
        requestId: '00000000-0000-4000-8000-000000000099',
        retryable: true,
      },
    })
    expect(h.client.getState().game).toBeNull()
    expect(h.client.getState().puzzleUnavailable).toBe(true)
    expect(h.client.getState().connection).toBe('disconnected')
    await h.start()
    expect(h.client.getState().puzzleUnavailable).toBe(true)
    socketAt(h.sockets, 1).emit({
      schemaVersion: 1,
      type: 'subscribed.v2',
      snapshot: current.snapshot,
      watermark: current.snapshot.boardVersion,
      previews: [],
      allowance: current.allowance,
      ownTurn: null,
      actions: [],
      nextSequence: 0,
      draftRevision: null,
    })
    expect(h.client.getState().puzzleUnavailable).toBe(false)
    expect(h.client.getState().connection).toBe('ready')
    h.client.disconnect()
  })

  it.each(['new command', 'new connection'] as const)(
    'keeps the new confirmation busy after an old request settles: %s',
    async (scenario) => {
      const h = harness()
      const commandA = fixture.confirm as Confirm
      const commandB = { ...commandA, commandId: '00000000-0000-4000-8000-000000000501' }
      h.client.restorePendingSave(commandA)
      const first = deferred<Response>()
      h.setCommandReply(first.promise)
      const old = h.client.save()
      await expect(h.client.save()).rejects.toThrow('already in progress')
      if (scenario === 'new command') {
        h.setCommandReply(Promise.resolve(confirmed()))
        await h.client.resolveSave()
        h.client.restorePendingSave(commandB)
      } else h.client.disconnect()
      const second = deferred<Response>()
      h.setCommandReply(second.promise)
      const active = h.client.save()
      first.resolve(confirmed())
      if (scenario === 'new connection') await expect(old).rejects.toThrow('Connection changed')
      else await old
      await expect(h.client.save()).rejects.toThrow('already in progress')
      second.resolve(
        new Response(
          JSON.stringify({
            ...fixture.commandResult,
            commandId: scenario === 'new command' ? commandB.commandId : commandA.commandId,
          }),
        ),
      )
      await active
      expect(h.client.getState().pendingSave).toBeNull()
    },
  )

  it.each(['confirm', 'lookup'] as const)(
    'ignores a delayed %s result after disconnect',
    async (operation) => {
      const h = harness()
      await h.start()
      h.client.restorePendingSave(fixture.confirm as Confirm)
      const response = deferred<Response>()
      h.setCommandReply(response.promise)
      const pending = operation === 'confirm' ? h.client.save() : h.client.resolveSave()
      h.client.disconnect()
      const state = h.client.getState()
      response.resolve(confirmed())
      await expect(pending).rejects.toThrow('Connection changed')
      expect(h.client.getState()).toEqual(state)
      expect(h.sockets).toHaveLength(1)
    },
  )

  it('does not let a delayed failed confirmation overwrite a newer connection', async () => {
    const h = harness()
    await h.start()
    h.client.restorePendingSave(fixture.confirm as Confirm)
    const response = deferred<Response>()
    h.setCommandReply(response.promise)
    const pending = h.client.save()
    const next = await h.start()
    h.subscribe(next)
    const state = h.client.getState()
    response.reject(new TypeError('lost response'))
    await expect(pending).rejects.toThrow('lost response')
    expect(h.client.getState()).toEqual(state)
  })

  it('fences a pending lookup when the socket closes', async () => {
    const h = harness()
    const socket = await h.start()
    h.client.restorePendingSave(fixture.confirm as Confirm)
    const response = deferred<Response>()
    h.setCommandReply(response.promise)
    const pending = h.client.resolveSave()
    socket.drop()
    const state = h.client.getState()
    response.resolve(confirmed())
    await expect(pending).rejects.toThrow('Connection changed')
    expect(h.client.getState()).toEqual(state)
  })

  it.each([
    ['lookup', 'confirmed'],
    ['lookup', 'unknown'],
    ['confirm', 'confirmed'],
    ['confirm', 'unknown'],
    ['confirm', 'failure'],
    ['confirm', 'definitive failure'],
  ] as const)(
    'preserves a newer retained command after a stale %s %s response',
    async (operation, outcome) => {
      const h = harness()
      const commandA = fixture.confirm as Confirm
      const commandB = { ...commandA, commandId: '00000000-0000-4000-8000-000000000501' }
      h.client.restorePendingSave(commandA)
      const delayed = deferred<Response>()
      h.setCommandReply(delayed.promise)
      const stale = operation === 'confirm' ? h.client.save() : h.client.resolveSave()
      h.setCommandReply(Promise.resolve(confirmed()))
      await h.client.resolveSave()
      h.client.restorePendingSave(commandB)
      const state = h.client.getState()
      if (outcome === 'failure') {
        delayed.reject(new TypeError('lost response'))
        await expect(stale).rejects.toThrow('lost response')
      } else if (outcome === 'definitive failure') {
        delayed.resolve(
          new Response(
            JSON.stringify({
              schemaVersion: 1,
              error: {
                code: 'STALE_REVISION',
                message: 'Draft changed',
                requestId: commandA.commandId,
                retryable: false,
              },
            }),
            { status: 409 },
          ),
        )
        await expect(stale).rejects.toThrow('STALE_REVISION')
      } else {
        delayed.resolve(
          outcome === 'confirmed'
            ? confirmed()
            : new Response(
                JSON.stringify({
                  schemaVersion: 1,
                  puzzleId,
                  commandId: commandA.commandId,
                  outcome: 'unknown',
                  boardVersion: null,
                  allowance: null,
                  error: null,
                }),
              ),
        )
        await stale
      }
      expect(h.client.getState()).toEqual(state)
      expect(h.client.getState().pendingSave).toEqual(commandB)
    },
  )

  it('preserves a command restored by a listener during confirmation resolution', async () => {
    const h = harness()
    const socket = await h.start()
    h.subscribe(socket)
    const commandA = fixture.confirm as Confirm
    const commandB = { ...commandA, commandId: '00000000-0000-4000-8000-000000000501' }
    h.client.restorePendingSave(commandA)
    let restored = false
    h.client.subscribe((state) => {
      if (!restored && state.pendingSave === null) {
        restored = true
        h.client.restorePendingSave(commandB)
      }
    })
    h.setCommandReply(Promise.resolve(confirmed()))
    await h.client.resolveSave()
    expect(h.client.getState().pendingSave).toEqual(commandB)
    expect(h.client.getState().issue).toContain('restored')
    expect(h.calls.filter((path) => path === '/api/v1/session')).toHaveLength(1)
  })

  it('resolves a retained confirmation without reconnecting a disposed adapter', async () => {
    const h = harness()
    h.client.restorePendingSave(fixture.confirm as Confirm)
    h.setCommandReply(Promise.resolve(confirmed()))
    await h.client.resolveSave()
    expect(h.client.getState().pendingSave).toBeNull()
    expect(h.client.getState().connection).toBe('disconnected')
    expect(h.sockets).toHaveLength(0)
  })
})

describe('versioned subscription and preview receipts', () => {
  const action = fixture.confirm.actions[0] as Confirm['actions'][number]
  const handoff = (actions: Confirm['actions'][number][] = [], draftRevision = 0) => ({
    schemaVersion: 1,
    type: 'subscribed.v2',
    snapshot: current.snapshot,
    watermark: current.snapshot.boardVersion,
    previews: [],
    allowance: current.allowance,
    ownTurn: turn,
    actions,
    nextSequence: draftRevision,
    draftRevision,
  })
  it.each(['cancellation', 'expiry'] as const)(
    'retains the authoritative turn base across board changes and clears it after %s',
    async (outcome) => {
      const h = harness()
      const snapshot = fixture.confirmedSnapshot as CurrentGame['snapshot']
      h.setGame({ ...current, snapshot, ownTurn: turn })
      const socket = await h.start()
      expect(socket.sent[0]).toMatchObject({ type: 'subscribe.v2', includeTurnBase: true })
      socket.emit({
        ...handoff(),
        snapshot,
        watermark: snapshot.boardVersion,
        turnBase: current.snapshot,
      })
      expect(h.client.getState().turnBase).toEqual(current.snapshot)
      h.setGame({ ...current, snapshot, ownTurn: null })
      if (outcome === 'cancellation') {
        h.setCancelReply(
          Promise.resolve(
            new Response(
              JSON.stringify({
                schemaVersion: 1,
                puzzleId,
                turnId: turn.turnId,
                requestId: '00000000-0000-4000-8000-000000000001',
                outcome: 'canceled',
                boardVersion: snapshot.boardVersion,
                allowance: current.allowance,
                commandId: null,
              }),
            ),
          ),
        )
        await h.client.cancel()
      } else socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
      expect(h.client.getState().turnBase).toBeNull()
      await vi.waitFor(() => {
        expect(h.sockets).toHaveLength(2)
      })
      const next = socketAt(h.sockets, 1)
      next.open()
      next.emit({
        ...handoff(),
        snapshot,
        watermark: snapshot.boardVersion,
        ownTurn: null,
        draftRevision: null,
      })
      expect(h.client.getState().turnBase).toBeNull()
      h.client.disconnect()
    },
  )
  const accepted = (sequence: number, draftRevision: number) => ({
    schemaVersion: 1,
    type: 'preview.accepted',
    puzzleId,
    turnId: turn.turnId,
    generation: turn.generation,
    sequence,
    actionId: action.actionId,
    draftRevision,
    actions: [action],
  })

  const draftUpdated = (draftRevision: number, actions = [action]) => ({
    schemaVersion: 1,
    type: 'draft.updated',
    puzzleId,
    turnId: turn.turnId,
    generation: turn.generation,
    turnRevision: turn.turnRevision,
    draftRevision,
    nextSequence: draftRevision,
    actions,
    lastSubmissionId: '00000000-0000-4000-8000-000000000098',
  })

  const subscriptionError = (message = 'Invalid message', retryable = false) => ({
    schemaVersion: 1,
    type: 'error',
    error: {
      code: 'INVALID_REQUEST',
      message,
      requestId: '00000000-0000-4000-8000-000000000099',
      retryable,
    },
  })

  it.each(['receipt', 'foreign draft', 'disconnect'] as const)(
    'retains held rotation with real pending proof and respects %s',
    async (completion) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval })
      vi.stubGlobal('sessionStorage', {
        getItem: () => null,
        setItem: vi.fn(),
        removeItem: vi.fn(),
      })
      vi.stubGlobal('fetch', () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              schemaVersion: 1,
              puzzleId,
              turnId: turn.turnId,
              generation: turn.generation,
              draftRevision: 0,
              pendingMoves: 0,
              chargedActionIds: [],
              movementCosts: [],
            }),
          ),
        ),
      )
      const h = harness()
      const previews = vi.spyOn(h.client, 'preview')
      const connecting = vi.spyOn(h.client, 'connect')
      const board = createBoardController({ client: h.client, screenToWorld: (x, y) => ({ x, y }) })
      try {
        board.start()
        const connection = connecting.mock.results[0]
        if (connection?.type !== 'return') throw new Error('Board did not connect')
        await connection.value
        const socket = socketAt(h.sockets, 0)
        socket.open()
        socket.emit(handoff())
        const group = current.snapshot.groups[0]
        const other = current.snapshot.groups[1]
        if (!other) throw new Error('Missing fixture groups')
        await vi.waitFor(() => {
          expect(board.canMove(group)).toBe(true)
        })
        const pointer = (x: number, y: number) =>
          Object.assign(new Event('pointermove'), {
            button: 0,
            clientX: x,
            clientY: y,
          }) as PointerEvent
        board.down(pointer(10, 20), group)
        board.move(pointer(30, 50))
        expect(previews).toHaveBeenCalledOnce()
        expect(h.client.getState().previewPending).toBe(true)
        expect(h.client.provenDraft()).toBeNull()
        expect(board.getView().proven).toBeNull()
        expect(board.canRotate(other)).toBe(false)
        board.rotate(other)
        board.rotate(group)
        expect(board.getView().ghost?.transform.rotation).toBe(121500)
        board.rotate(group)
        expect(board.getView().ghost?.transform.rotation).toBe(211500)
        expect(previews).toHaveBeenCalledOnce()
        const first = previews.mock.calls[0]?.[0]
        if (!first) throw new Error('Missing movement preview')
        const receipt = {
          schemaVersion: 1,
          type: 'preview.accepted',
          puzzleId,
          turnId: turn.turnId,
          generation: turn.generation,
          sequence: 0,
          actionId: first.actionId,
          draftRevision: 1,
          actions: [first],
        }
        if (completion === 'foreign draft') socket.emit(draftUpdated(1, [first]))
        if (completion === 'disconnect') socket.drop()
        socket.emit(receipt)
        await vi.advanceTimersByTimeAsync(0)
        if (completion === 'receipt') {
          expect(previews).toHaveBeenCalledTimes(2)
          const rotated = previews.mock.calls[1]?.[0]
          if (!rotated) throw new Error('Missing retained rotation preview')
          expect(rotated.intendedTransform.rotation).toBe(211500)
          expect(socket.sent).toContainEqual(
            expect.objectContaining({ type: 'preview.submit', action: rotated }),
          )
          expect(h.client.provenDraft()).toBeNull()
          socket.emit({ ...receipt, sequence: 1, draftRevision: 2, actions: [rotated] })
          await vi.advanceTimersByTimeAsync(0)
          expect(h.client.provenDraft()).toEqual([rotated])
          expect(board.getView().ghost?.transform.rotation).toBe(211500)
        } else {
          expect(board.getView().activeGroup).toBeNull()
          expect(board.getView().ghost).toBeNull()
          expect(board.canRotate(group)).toBe(false)
          board.rotate(group)
          expect(previews).toHaveBeenCalledOnce()
          expect(h.client.provenDraft()).toBeNull()
        }
      } finally {
        board.destroy()
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        vi.useRealTimers()
      }
    },
  )

  it.each(['Invalid message', 'Unsupported message'])(
    'falls back once on an old service subscription rejection: %s',
    async (message) => {
      const h = harness()
      const socket = await h.start()
      expect(socket.sent[0]).toMatchObject({
        type: 'subscribe.v2',
        includeTurnBase: true,
        includeDraftUpdates: true,
      })
      const calls = [...h.calls]
      socket.emit(subscriptionError(message))
      expect(socket.sent).toHaveLength(2)
      expect(socket.sent[1]).toEqual({
        schemaVersion: 1,
        type: 'subscribe.v2',
        puzzleId,
        afterBoardVersion: null,
        includeTurnBase: true,
      })
      expect(h.calls).toEqual(calls)
      socket.emit(handoff())
      expect(h.client.getState().connection).toBe('ready')
      expect(h.client.provenDraft()).toEqual([])
      socket.emit(subscriptionError(message))
      expect(socket.sent).toHaveLength(2)
      expect(h.client.getState().issue).toContain('INVALID_REQUEST')
      h.client.disconnect()
    },
  )

  it('keeps the original handoff deadline and never repeatedly negotiates with an old service', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const h = harness()
    try {
      const socket = await h.start()
      await vi.advanceTimersByTimeAsync(9000)
      socket.emit(subscriptionError())
      expect(socket.sent).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1000)
      expect(h.client.getState().connection).toBe('disconnected')
      expect(h.client.getState().issue).toContain('timed out')
      const replacement = await h.start()
      replacement.emit(subscriptionError())
      replacement.emit(subscriptionError())
      expect(replacement.sent).toHaveLength(2)
      expect(h.client.getState().connection).toBe('disconnected')
      expect(h.client.getState().issue).toContain('INVALID_REQUEST')
    } finally {
      h.client.disconnect()
      vi.useRealTimers()
    }
  })

  it('does not reinterpret retryable subscription failures as an unsupported capability', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(subscriptionError('Invalid message', true))
    expect(socket.sent).toHaveLength(1)
    expect(h.client.getState().connection).toBe('disconnected')
    expect(h.client.getState().issue).toContain('INVALID_REQUEST')
    h.client.disconnect()
  })

  it('streams repeated same-identity drags without reconnecting or authorizing the observer', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    const calls = [...h.calls]
    const board = h.client.getState('readonly').game?.snapshot
    for (let revision = 1; revision <= 60; revision++) {
      const moved = {
        ...action,
        intendedTransform: { ...action.intendedTransform, translation: { x: revision, y: 0 } },
      }
      socket.emit(draftUpdated(revision, [moved]))
      expect(h.client.provenDraft()).toBeNull()
      socket.emit({
        ...fixture.preview,
        turnId: turn.turnId,
        generation: turn.generation,
        sequence: revision * 3,
        action: moved,
      })
      const state = h.client.getState('readonly')
      expect(state.connection).toBe('ready')
      expect(state.game?.snapshot).toBe(board)
      expect(state.game?.allowance).toEqual({ limit: 5, used: 0, remaining: 5 })
      expect(state.previews[turn.turnId]?.actions[action.actionId]).toEqual(moved)
      expect(state.issue).toContain('another tab')
    }
    expect(h.calls).toEqual(calls)
    expect(h.sockets).toHaveLength(1)
    expect(() => {
      h.client.preview(action)
    }).toThrow('not ready')
    await expect(h.client.save()).rejects.toThrow('not ready')
    await expect(h.client.undo(action.actionId)).rejects.toThrow('not ready')
    socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
    expect(h.client.getState().connection).not.toBe('ready')
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    h.client.disconnect()
  })

  it('fences an identical foreign pose revision but leaves heartbeat echoes editable', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    socket.emit({
      ...fixture.preview,
      turnId: turn.turnId,
      generation: turn.generation,
      sequence: 50,
      action,
    })
    expect(h.client.provenDraft()).toEqual([action])
    expect(h.client.provenDraftRevision()).toBe(1)
    socket.emit(draftUpdated(2))
    expect(h.client.provenDraft()).toBeNull()
    expect(h.client.provenDraftRevision()).toBeNull()
    expect(h.client.getState().previews[turn.turnId]?.actions[action.actionId]).toEqual(action)
    expect(h.client.getState().connection).toBe('ready')
    expect(h.sockets).toHaveLength(1)
    h.client.disconnect()
  })

  it('keeps acknowledged poses available for drawing without permitting edits during a preview', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    const moved = {
      ...action,
      intendedTransform: {
        ...action.intendedTransform,
        translation: {
          ...action.intendedTransform.translation,
          x: action.intendedTransform.translation.x + 1000,
        },
      },
    }
    h.client.preview(moved)
    expect(h.client.acknowledgedDraft()).toEqual([action])
    expect(h.client.provenDraft()).toBeNull()
    expect(h.client.provenDraftRevision()).toBeNull()
    expect(() => {
      h.client.preview(moved)
    }).toThrow('not ready')
    await expect(h.client.save()).rejects.toThrow('not ready')

    socket.emit({ ...accepted(1, 2), actions: [moved] })
    expect(h.client.acknowledgedDraft()).toEqual([moved])
    expect(h.client.provenDraft()).toEqual([moved])
    expect(h.client.getState().previews).toEqual({})
    h.client.acknowledgedDraft()?.splice(0)
    expect(h.client.acknowledgedDraft()).toEqual([moved])

    socket.emit(draftUpdated(3, [moved]))
    expect(h.client.acknowledgedDraft()).toBeNull()
    expect(h.client.provenDraft()).toBeNull()
    h.client.disconnect()
  })

  it('never treats a shared update or a crossed local receipt as acceptance', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    const submitted = socket.sent.at(-1) as { submissionId: string }
    h.client.recoverInterruptedPreview()
    socket.emit({ ...draftUpdated(1), lastSubmissionId: submitted.submissionId })
    socket.emit(accepted(0, 1))
    expect(h.client.getState().connection).toBe('ready')
    expect(h.client.getState().previewPending).toBe(false)
    expect(h.client.provenDraft()).toBeNull()
    expect(h.client.recoveredPreviewActionId()).toBeNull()
    await h.client.connect()
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({ ...handoff([action], 1), lastSubmissionId: submitted.submissionId })
    expect(h.client.provenDraft()).toBeNull()
    await expect(h.client.save()).rejects.toThrow('not ready')
    h.client.disconnect()
  })

  it('retains an unknown Confirm payload across a sibling draft update', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    const response = deferred<Response>()
    h.setCommandReply(response.promise)
    const pending = h.client.save()
    const payload = h.client.getState().pendingSave
    socket.emit(draftUpdated(2))
    expect(h.client.getState().pendingSave).toEqual(payload)
    response.resolve(
      new Response(
        JSON.stringify({
          ...fixture.commandResult,
          commandId: payload?.commandId,
          outcome: 'unknown',
          boardVersion: null,
          allowance: null,
        }),
      ),
    )
    await pending
    expect(h.client.getState().pendingSave).toEqual(payload)
    expect(h.client.provenDraft()).toBeNull()
    expect(h.sockets).toHaveLength(1)
    await expect(h.client.cancel()).rejects.toThrow('pending operation')
    h.client.disconnect()
  })

  it('can cancel an observed shared draft using the original turn fence without charging a move', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    socket.emit(draftUpdated(2))
    h.setCancelReply(
      Promise.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            puzzleId,
            turnId: turn.turnId,
            requestId: '00000000-0000-4000-8000-000000000001',
            outcome: 'canceled',
            boardVersion: current.snapshot.boardVersion,
            allowance: current.allowance,
            commandId: null,
          }),
        ),
      ),
    )
    await h.client.cancel()
    const [, request] =
      h.fetcher.mock.calls.find(([path]) => typeof path === 'string' && path.endsWith('/cancel')) ??
      []
    if (typeof request?.body !== 'string') throw new Error('Missing cancellation payload')
    expect(JSON.parse(request.body)).toMatchObject({
      turnId: turn.turnId,
      generation: turn.generation,
      turnRevision: turn.turnRevision,
    })
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({ ...handoff(), ownTurn: null, draftRevision: null })
    expect(h.client.getState().connection).toBe('ready')
    expect(h.client.getState().game?.allowance).toEqual({ limit: 5, used: 0, remaining: 5 })
    expect(h.client.getState().game?.ownTurn).toBeNull()
    h.client.disconnect()
  })

  it('ignores duplicate and older shared revisions without restoring edit proof', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    socket.emit(draftUpdated(3))
    const notify = vi.fn()
    const unsubscribe = h.client.subscribe(notify)
    notify.mockClear()
    socket.emit(draftUpdated(3))
    socket.emit(draftUpdated(2))
    expect(notify).not.toHaveBeenCalled()
    expect(h.client.provenDraft()).toBeNull()
    expect(h.sockets).toHaveLength(1)
    unsubscribe()
    h.client.disconnect()
  })

  it.each([
    'unnegotiated',
    'puzzle',
    'turn',
    'generation',
    'turn revision',
    'revision conflict',
    'duplicate actions',
  ] as const)('still resynchronizes on an incompatible shared update: %s', async (problem) => {
    const h = harness()
    const socket = await h.start()
    if (problem === 'unnegotiated') socket.emit(subscriptionError())
    socket.emit(handoff())
    if (problem === 'revision conflict') socket.emit(draftUpdated(1))
    socket.emit({
      ...draftUpdated(1),
      ...(problem === 'puzzle' ? { puzzleId: '00000000-0000-4000-8000-000000000097' } : {}),
      ...(problem === 'turn' ? { turnId: '00000000-0000-4000-8000-000000000097' } : {}),
      ...(problem === 'generation' ? { generation: turn.generation + 1 } : {}),
      ...(problem === 'turn revision' ? { turnRevision: turn.turnRevision + 1 } : {}),
      ...(problem === 'duplicate actions' ? { actions: [action, action] } : {}),
      ...(problem === 'revision conflict'
        ? { actions: [{ ...action, targetId: action.actionId }] }
        : {}),
    })
    expect(h.client.getState().connection).not.toBe('ready')
    expect(h.client.provenDraft()).toBeNull()
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    h.client.disconnect()
  })

  const mergedGroup = (fixture.mergedSnapshot as CurrentGame['snapshot']).groups[0]
  const revisions = fixture.snapshot.groups.map(({ groupId, revision }) => ({ groupId, revision }))
  const firstRevision = revisions.shift()
  if (!firstRevision) throw new Error('Missing fixture revisions')
  const joined: Confirm['actions'][number] = {
    ...action,
    affectedPieceIds: mergedGroup.pieceIds,
    baseRevisions: [firstRevision, ...revisions],
    intendedTransform: mergedGroup.transform,
  }

  async function acceptedJoined(serverTime = current.serverTime) {
    const h = harness()
    h.setGame({ ...current, serverTime, ownTurn: turn })
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(joined)
    socket.emit({
      ...fixture.preview,
      turnId: turn.turnId,
      generation: turn.generation,
      sequence: 0,
      action: joined,
    })
    socket.emit({ ...accepted(0, 1), actionId: joined.actionId, actions: [joined] })
    return { h, socket }
  }

  const peerTurnId = '00000000-0000-4000-8000-000000000071'
  const otherPeerTurnId = '00000000-0000-4000-8000-000000000072'
  const peerAction = { ...joined, actionId: '00000000-0000-4000-8000-000000000073' }
  const peerPreview = (turnId = peerTurnId, expiresAt = turn.expiresAt) => ({
    ...fixture.preview,
    turnId,
    generation: 1,
    sequence: 0,
    action: peerAction,
    expiresAt,
  })

  it('keeps single-piece overlays visible through every resync publication without proving them', async () => {
    const h = harness()
    h.setGame({ ...current, ownTurn: turn })
    const socket = await h.start()
    const own = { ...peerPreview(turn.turnId), generation: turn.generation, action }
    const peer = { ...peerPreview(), action: { ...action, actionId: peerAction.actionId } }
    socket.emit({ ...handoff([action], 1), previews: [own, peer] })
    const states: ReturnType<typeof h.client.getState>[] = []
    const unsubscribe = h.client.subscribe((state) => states.push(state))
    socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    for (const state of states.slice(1)) {
      expect(state.recoveryView?.actions).toEqual([action])
      expect(state.peerRecoveryViews[peerTurnId]?.actions).toEqual([peer.action])
      expect(state.connection).toBe('resyncing')
    }
    expect(h.client.provenDraft()).toBeNull()
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({ ...handoff([action], 1), previews: [own, peer] })
    expect(h.client.getState().recoveryView).toBeNull()
    expect(h.client.getState().peerRecoveryViews).toEqual({})
    expect(h.client.provenDraft()).toBeNull()
    await expect(h.client.save()).rejects.toThrow('not ready')
    unsubscribe()
    h.client.disconnect()
  })

  it('does not publish duplicate, stale, or closed-generation peer previews', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    const latest = { ...peerPreview(), sequence: 9 }
    socket.emit(latest)
    const notify = vi.fn()
    const unsubscribe = h.client.subscribe(notify, 'readonly')
    notify.mockClear()
    socket.emit(latest)
    socket.emit({ ...latest, sequence: 8 })
    socket.emit({ ...latest, generation: 0, sequence: 100 })
    expect(notify).not.toHaveBeenCalled()
    socket.emit({ ...fixture.previewCleared, turnId: peerTurnId, generation: 1 })
    notify.mockClear()
    socket.emit({ ...latest, sequence: 10 })
    expect(notify).not.toHaveBeenCalled()
    expect(h.client.getState().previews[peerTurnId]?.closed).toBe(true)
    expect(h.sockets).toHaveLength(1)
    unsubscribe()
    h.client.disconnect()
  })

  it('applies peer drag broadcast sequences independently of client submission sequences', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    const calls = [...h.calls]
    for (const sequence of [3, 7, 12, 20]) {
      const moved = {
        ...peerAction,
        intendedTransform: { ...peerAction.intendedTransform, translation: { x: sequence, y: 0 } },
      }
      socket.emit({ ...peerPreview(), sequence, action: moved })
      expect(h.client.getState().previews[peerTurnId]?.actions[peerAction.actionId]).toEqual(moved)
      expect(h.client.getState().connection).toBe('ready')
      expect(h.client.provenDraft()).toEqual([])
    }
    expect(h.calls).toEqual(calls)
    expect(h.sockets).toHaveLength(1)
    h.client.disconnect()
  })

  it('fences the old socket before publishing a resync to reentrant listeners', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    const oldHandler = socket.onmessage
    const states: ReturnType<typeof h.client.getState>[] = []
    let injected = false
    const unsubscribe = h.client.subscribe((state) => {
      states.push(state)
      if (state.connection === 'resyncing' && !injected) {
        injected = true
        oldHandler?.call(
          socket as unknown as WebSocket,
          new MessageEvent('message', { data: JSON.stringify(handoff()) }),
        )
      }
    })
    socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
    expect(injected).toBe(true)
    expect(states.slice(1).every((state) => state.connection !== 'ready')).toBe(true)
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit(handoff())
    expect(h.client.getState().connection).toBe('ready')
    unsubscribe()
    h.client.disconnect()
  })

  it('does not display an older HTTP board while waiting for the replacement handoff', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    const states: ReturnType<typeof h.client.getState>[] = []
    const unsubscribe = h.client.subscribe((state) => states.push(state))
    socket.emit(fixture.boardChanged)
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    for (const state of states.slice(1)) {
      expect(state.game?.snapshot.boardVersion).toBe(fixture.confirmedSnapshot.boardVersion)
      expect(state.connection).not.toBe('ready')
    }
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({
      ...handoff(),
      snapshot: fixture.confirmedSnapshot,
      watermark: fixture.confirmedSnapshot.boardVersion,
      allowance: { limit: 5, used: 1, remaining: 4 },
      ownTurn: null,
      draftRevision: null,
    })
    expect(h.client.getState().game?.allowance).toEqual({ limit: 5, used: 1, remaining: 4 })
    expect(h.client.getState().connection).toBe('ready')
    unsubscribe()
    h.client.disconnect()
  })

  it.each(['disconnect', 'board change'] as const)(
    'retains peer and own joined previews during %s until the atomic handoff',
    async (cause) => {
      const { h, socket } = await acceptedJoined()
      socket.emit(peerPreview())
      if (cause === 'disconnect') {
        socket.drop()
        await h.client.connect()
      } else {
        const changedGroup = fixture.boardChanged
          .groups[0] as CurrentGame['snapshot']['groups'][number]
        const unchangedGroup = current.snapshot.groups[1]
        if (!unchangedGroup) throw new Error('Missing fixture group')
        const snapshot: CurrentGame['snapshot'] = {
          ...current.snapshot,
          boardVersion: fixture.boardChanged.boardVersion,
          groups: [changedGroup, unchangedGroup],
        }
        h.setGame({ ...current, snapshot, ownTurn: turn })
        socket.emit({ ...fixture.boardChanged, groups: [changedGroup] })
        await vi.waitFor(() => {
          expect(h.sockets).toHaveLength(2)
        })
      }
      const state = h.client.getState()
      expect(state.recoveryView?.actions).toEqual([joined])
      expect(state.peerRecoveryViews[peerTurnId]?.actions).toEqual([peerAction])
      expect(h.client.provenDraft()).toBeNull()
      const next = socketAt(h.sockets, 1)
      next.open()
      const snapshot = state.game?.snapshot
      if (!snapshot) throw new Error('Missing board')
      next.emit({
        ...handoff(),
        snapshot,
        watermark: snapshot.boardVersion,
        previews: [peerPreview()],
      })
      expect(h.client.getState().recoveryView).toBeNull()
      expect(h.client.getState().peerRecoveryViews).toEqual({})
      expect(Object.values(h.client.getState().previews)[0]?.actions[peerAction.actionId]).toEqual(
        peerAction,
      )
      h.client.disconnect()
    },
  )

  it('keeps a peer preview without an own turn and clears it on cancellation', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit({
      ...handoff(),
      ownTurn: null,
      draftRevision: null,
      previews: [peerPreview(), peerPreview(otherPeerTurnId)],
    })
    socket.drop()
    expect(h.client.getState().peerRecoveryViews[peerTurnId]?.actions).toEqual([peerAction])
    await h.client.connect()
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({ ...fixture.previewCleared, turnId: peerTurnId, generation: 1, reason: 'canceled' })
    expect(h.client.getState().peerRecoveryViews[peerTurnId]).toBeUndefined()
    expect(h.client.getState().peerRecoveryViews[otherPeerTurnId]?.actions).toEqual([peerAction])
    expect(h.client.getState().previews[peerTurnId]?.closed).toBe(true)
    h.client.disconnect()
  })

  it('expires peer recoveries independently at their preview deadlines', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      const h = harness()
      const socket = await h.start()
      socket.emit({
        ...handoff(),
        ownTurn: null,
        draftRevision: null,
        previews: [
          peerPreview(peerTurnId, '2026-11-08T12:00:01Z'),
          peerPreview(otherPeerTurnId, '2026-11-08T12:00:02Z'),
        ],
      })
      socket.drop()
      expect(Object.keys(h.client.getState().peerRecoveryViews)).toHaveLength(2)
      vi.advanceTimersByTime(1000)
      expect(Object.keys(h.client.getState().peerRecoveryViews)).toEqual([otherPeerTurnId])
      vi.advanceTimersByTime(1000)
      expect(h.client.getState().peerRecoveryViews).toEqual({})
      h.client.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards peer recovery after a failed reconnect', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit({ ...handoff(), ownTurn: null, draftRevision: null, previews: [peerPreview()] })
    socket.drop()
    h.setCurrentUnavailable(true)
    await expect(h.client.connect()).rejects.toThrow('PUZZLE_UNAVAILABLE')
    expect(h.client.getState().peerRecoveryViews).toEqual({})
    h.client.disconnect()
  })

  it('shows the joined draft during reconnect and replaces it with the handoff', async () => {
    const { h, socket } = await acceptedJoined()
    socket.drop()
    expect(h.client.getState().recoveryView).toEqual({
      turn,
      actions: [joined],
    })
    expect(h.client.getState().previews).toEqual({})
    expect(h.client.provenDraft()).toBeNull()
    expect(() => {
      h.client.preview(joined)
    }).toThrow('not synchronized')
    await h.client.connect()
    expect(h.client.getState().recoveryView?.actions).toEqual([joined])
    const next = socketAt(h.sockets, 1)
    next.open()
    // The turn was canceled or expired while disconnected: the handoff wins.
    next.emit({ ...handoff(), ownTurn: null, draftRevision: null })
    expect(h.client.getState().recoveryView).toBeNull()
    expect(h.client.getState().previews).toEqual({})
    expect(h.client.getState().game?.ownTurn).toBeNull()
  })

  it('retains the tentative view beyond two seconds while its lease is valid', async () => {
    const { h, socket } = await acceptedJoined()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      socket.drop()
      expect(h.client.getState().recoveryView).not.toBeNull()
      vi.advanceTimersByTime(2000)
      expect(h.client.getState().recoveryView?.actions).toEqual([joined])
      h.client.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retain a view past the conservative lease deadline', async () => {
    const { h, socket } = await acceptedJoined('2026-11-08T23:59:59.000Z')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      socket.drop()
      vi.advanceTimersByTime(1000)
      expect(h.client.getState().recoveryView).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the tentative view if reconnect fails', async () => {
    const { h, socket } = await acceptedJoined()
    socket.drop()
    h.setCurrentUnavailable(true)
    await expect(h.client.connect()).rejects.toThrow('PUZZLE_UNAVAILABLE')
    expect(h.client.getState().recoveryView).toBeNull()
    expect(h.client.getState().game).toBeNull()
  })

  it.each(['clear', 'rejection'] as const)(
    'drops the tentative view on an explicit %s during recovery',
    async (event) => {
      const { h, socket } = await acceptedJoined()
      socket.drop()
      await h.client.connect()
      const next = socketAt(h.sockets, 1)
      next.open()
      next.emit(
        event === 'clear'
          ? { ...fixture.previewCleared, turnId: turn.turnId, generation: turn.generation }
          : {
              schemaVersion: 1,
              type: 'preview.rejected',
              puzzleId,
              turnId: turn.turnId,
              generation: turn.generation,
              sequence: 0,
              actionId: joined.actionId,
              error: {
                code: 'INVALID_ACTION',
                message: 'Invalid move',
                requestId: joined.actionId,
                retryable: false,
              },
            },
      )
      expect(h.client.getState().recoveryView).toBeNull()
      expect(h.client.getState().connection).not.toBe('ready')
      h.client.disconnect()
    },
  )

  it('uses the fresh current game to clear a turn canceled before the handoff', async () => {
    const { h, socket } = await acceptedJoined()
    socket.drop()
    h.setGame(current)
    await h.client.connect()
    expect(h.client.getState().recoveryView).toBeNull()
    expect(h.client.getState().connection).toBe('resyncing')
  })

  it('restores the accepted draft only from the fresh atomic handoff', async () => {
    const { h, socket } = await acceptedJoined()
    socket.drop()
    await h.client.connect()
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({
      ...handoff([joined], 1),
      previews: [
        {
          ...fixture.preview,
          turnId: turn.turnId,
          generation: turn.generation,
          sequence: 0,
          action: joined,
        },
      ],
    })
    expect(h.client.getState().recoveryView).toBeNull()
    expect(h.client.provenDraft()).toEqual([joined])
    expect(Object.values(h.client.getState().previews)[0]?.actions[joined.actionId]).toEqual(joined)
  })

  it('retains the displayed draft when a preview submission is in flight', async () => {
    const { h, socket } = await acceptedJoined()
    h.client.preview(joined)
    socket.drop()
    expect(h.client.getState().recoveryView?.actions).toEqual([joined])
    expect(h.client.provenDraft()).toBeNull()
    await h.client.connect()
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({ ...handoff(), ownTurn: null, draftRevision: null })
    expect(h.client.getState().recoveryView).toBeNull()
  })

  it('retains an unacknowledged displayed join without treating it as proof', async () => {
    const h = harness()
    h.setGame({ ...current, ownTurn: turn })
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(joined)
    socket.emit({
      ...fixture.preview,
      turnId: turn.turnId,
      generation: turn.generation,
      sequence: 0,
      action: joined,
    })
    socket.drop()
    expect(h.client.getState().recoveryView?.actions).toEqual([joined])
    expect(h.client.provenDraft()).toBeNull()
    await h.client.connect()
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit(handoff([joined], 1))
    expect(h.client.getState().recoveryView).toBeNull()
    expect(h.client.provenDraft()).toBeNull()
  })

  it.each(['before disconnect', 'after disconnect'] as const)(
    'keeps a server-authored join uncertain when recovery starts %s',
    async (timing) => {
      const h = harness()
      h.setGame({ ...current, ownTurn: turn })
      const socket = await h.start()
      socket.emit(handoff())
      const submitted = {
        ...joined,
        intendedTransform: {
          ...joined.intendedTransform,
          translation: {
            ...joined.intendedTransform.translation,
            x: joined.intendedTransform.translation.x + 1,
          },
        },
      }
      const serverJoin = { ...joined, targetId: mergedGroup.groupId }
      h.client.preview(submitted)
      if (timing === 'before disconnect') h.client.recoverInterruptedPreview()
      socket.drop()
      if (timing === 'after disconnect') h.client.recoverInterruptedPreview()
      await h.client.connect()
      const next = socketAt(h.sockets, 1)
      next.open()
      next.emit(handoff([serverJoin], 1))
      expect(h.client.getState().connection).toBe('ready')
      expect(h.client.provenDraft()).toBeNull()
      expect(() => {
        h.client.preview(submitted)
      }).toThrow('not ready')
      await expect(h.client.save()).rejects.toThrow('not ready')
    },
  )

  it.each([
    'matching',
    'other submission',
    'revision',
    'sequence',
    'generation',
    'turn revision',
  ] as const)(
    'uses correlated join recovery only for the matching submission: %s',
    async (outcome) => {
      const h = harness()
      h.setGame({ ...current, ownTurn: turn })
      const socket = await h.start()
      socket.emit(handoff())
      const second = fixture.confirm.actions[1] as Confirm['actions'][number]
      h.client.preview(action)
      socket.emit(accepted(0, 1))
      h.client.preview(second)
      socket.emit({ ...accepted(1, 2), actionId: second.actionId, actions: [action, second] })
      const submitted = {
        ...joined,
        intendedTransform: { ...joined.intendedTransform, translation: { x: 1, y: 0 } },
      }
      const serverJoin = { ...joined, targetId: mergedGroup.groupId }
      const serverSecond = { ...serverJoin, actionId: second.actionId, kind: second.kind }
      h.client.preview(submitted)
      const frame = socket.sent.at(-1) as { submissionId: string }
      h.client.recoverInterruptedPreview()
      socket.drop()
      await h.client.connect()
      const next = socketAt(h.sockets, 1)
      next.open()
      next.emit({
        ...handoff([serverJoin, serverSecond], outcome === 'revision' ? 4 : 3),
        nextSequence: outcome === 'sequence' ? 4 : 3,
        ownTurn: {
          ...turn,
          generation: turn.generation + (outcome === 'generation' ? 1 : 0),
          turnRevision: turn.turnRevision + (outcome === 'turn revision' ? 1 : 0),
        },
        lastSubmissionId:
          outcome === 'other submission'
            ? '00000000-0000-4000-8000-000000000099'
            : frame.submissionId,
      })
      if (outcome === 'matching') {
        expect(h.client.provenDraft()).toEqual([serverJoin, serverSecond])
        expect(h.client.recoveredPreviewActionId()).toBe(action.actionId)
      } else {
        expect(h.client.provenDraft()).toBeNull()
        await expect(h.client.save()).rejects.toThrow('not ready')
      }
    },
  )

  it('keeps the joined view throughout a board change until the atomic handoff', async () => {
    const { h, socket } = await acceptedJoined()
    const changedGroup = fixture.boardChanged.groups[0] as
      CurrentGame['snapshot']['groups'][number] | undefined
    const unchangedGroup = current.snapshot.groups[1]
    if (!changedGroup || !unchangedGroup) throw new Error('Missing fixture group')
    const snapshot: CurrentGame['snapshot'] = {
      ...current.snapshot,
      boardVersion: fixture.boardChanged.boardVersion,
      groups: [changedGroup, unchangedGroup],
    }
    h.setGame({ ...current, snapshot, ownTurn: turn })
    const states: ReturnType<typeof h.client.getState>[] = []
    const unsubscribe = h.client.subscribe((state) => states.push(state))
    socket.emit({ ...fixture.boardChanged, groups: [changedGroup] })
    expect(h.client.getState().recoveryView?.actions).toEqual([joined])
    expect(h.client.provenDraft()).toBeNull()
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    expect(states.slice(1).every((state) => state.recoveryView?.actions.length === 1)).toBe(true)
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({
      ...handoff([joined], 1),
      snapshot,
      watermark: snapshot.boardVersion,
      previews: [
        {
          ...fixture.preview,
          turnId: turn.turnId,
          generation: turn.generation,
          sequence: 0,
          action: joined,
        },
      ],
    })
    expect(h.client.getState().recoveryView).toBeNull()
    expect(h.client.provenDraft()).toEqual([joined])
    unsubscribe()
  })

  it('does not retain an acknowledged draft when the displayed preview has not caught up', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(joined)
    socket.emit({ ...accepted(0, 1), actionId: joined.actionId, actions: [joined] })
    socket.drop()
    expect(h.client.getState().recoveryView).toBeNull()
  })

  it.each([
    'accepted',
    'unchanged',
    'concurrent',
    'other submission',
    'missing submission',
  ] as const)(
    'recovers an interrupted preview after a lost receipt when the draft is %s',
    async (outcome) => {
      const h = harness()
      const socket = await h.start()
      socket.emit(handoff())
      h.client.preview(action)
      socket.emit(accepted(0, 1))
      const second = fixture.confirm.actions[1] as Confirm['actions'][number]
      h.client.preview(second)
      socket.emit({ ...accepted(1, 2), actionId: second.actionId, actions: [action, second] })
      const moved = {
        ...action,
        intendedTransform: {
          ...action.intendedTransform,
          translation: {
            ...action.intendedTransform.translation,
            x: action.intendedTransform.translation.x + 1000,
          },
        },
      }
      h.client.preview(moved)
      const submission = socket.sent.at(-1) as { submissionId: string }
      h.client.recoverInterruptedPreview()
      socket.drop()
      await h.client.connect()
      const next = socketAt(h.sockets, 1)
      next.open()
      next.emit({
        ...handoff(
          outcome === 'unchanged' ? [action, second] : [moved, second],
          outcome === 'unchanged' ? 2 : outcome === 'concurrent' ? 4 : 3,
        ),
        ...(outcome === 'accepted'
          ? { lastSubmissionId: submission.submissionId }
          : outcome === 'other submission'
            ? { lastSubmissionId: '00000000-0000-4000-8000-000000000099' }
            : {}),
      })
      if (outcome === 'accepted' || outcome === 'unchanged') {
        expect(h.client.provenDraft()).toEqual([outcome === 'accepted' ? moved : action, second])
      } else {
        expect(h.client.provenDraft()).toBeNull()
        expect(h.client.recoveredPreviewActionId()).toBeNull()
        await expect(h.client.save()).rejects.toThrow('not ready')
      }
    },
  )

  it('does not prove an abandoned preview after a failed recovery and later handoff', async () => {
    const h = harness()
    h.setGame({ ...current, ownTurn: turn })
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    const moved = {
      ...action,
      intendedTransform: {
        ...action.intendedTransform,
        translation: {
          ...action.intendedTransform.translation,
          x: action.intendedTransform.translation.x + 1000,
        },
      },
    }
    h.client.preview(moved)
    h.client.recoverInterruptedPreview()
    h.setCurrentUnavailable(true)
    socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
    await vi.waitFor(() => {
      expect(h.client.getState().connection).toBe('disconnected')
    })
    h.client.abandonInterruptedPreview()
    h.setCurrentUnavailable(false)
    await h.client.connect()
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit(handoff([moved], 2))
    expect(h.client.provenDraft()).toBeNull()
    await expect(h.client.save()).rejects.toThrow('not ready')
  })

  it('confirms only the latest correlated receipt and retains its exact action and revision', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    expect(h.client.getState().connection).toBe('ready')
    h.client.preview(action)
    socket.emit(accepted(1, 1))
    await expect(h.client.save()).rejects.toThrow('not ready')
    socket.emit(accepted(0, 1))
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    await expect(h.client.save()).rejects.toThrow('not ready')
    socket.emit(accepted(1, 2))
    const pending = deferred<Response>()
    h.setCommandReply(pending.promise)
    const result = h.client.save()
    expect(h.client.getState().pendingSave).toMatchObject({
      draftRevision: 2,
      actions: [action],
      turnRevision: turn.turnRevision,
    })
    pending.resolve(
      new Response(
        JSON.stringify({
          ...fixture.commandResult,
          commandId: h.client.getState().pendingSave?.commandId,
        }),
      ),
    )
    await result
  })

  it('leaves a recovered draft unproven and does not trust duplicate handoffs', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff([action], 1))
    expect(() => {
      h.client.preview(action)
    }).toThrow('not ready')
    await expect(h.client.save()).rejects.toThrow('not ready')
    socket.emit(handoff())
    expect(h.client.getState().connection).not.toBe('ready')
  })

  it('stops renewing after reload loses the proof for an acknowledged unsaved draft', async () => {
    const owner = harness()
    const ownerSocket = await owner.start()
    ownerSocket.emit(handoff())
    owner.client.preview(action)
    ownerSocket.emit(accepted(0, 1))
    expect(owner.client.provenDraft()).toEqual([action])
    expect(owner.client.getState().pendingSave).toBeNull()
    owner.client.disconnect()

    const reloaded = harness()
    reloaded.setGame({ ...current, ownTurn: turn })
    const socket = await reloaded.start()
    socket.emit(handoff([action], 1))
    const sent = [...socket.sent]
    for (let tick = 0; tick < 8; tick++) reloaded.client.heartbeat()
    expect(socket.sent).toEqual(sent)
    expect(reloaded.client.provenDraft()).toBeNull()
    await expect(reloaded.client.save()).rejects.toThrow('not ready')

    reloaded.setGame(current)
    socket.emit({
      schemaVersion: 1,
      type: 'previewCleared',
      puzzleId,
      turnId: turn.turnId,
      generation: turn.generation,
      reason: 'expired',
    })
    await vi.waitFor(() => {
      expect(reloaded.sockets).toHaveLength(2)
    })
    const next = socketAt(reloaded.sockets, 1)
    next.open()
    next.emit({ ...handoff(), ownTurn: null, draftRevision: null })
    expect(reloaded.client.getState().game?.ownTurn).toBeNull()
    expect(reloaded.client.getState().issue).toBeNull()
    expect(reloaded.client.getState().game?.allowance).toEqual(current.allowance)
    reloaded.client.disconnect()
  })

  it('renews an initializing and active owner while a sibling remains an observer', async () => {
    const owner = harness()
    const sibling = harness()
    const ownerSocket = await owner.start()
    const siblingSocket = await sibling.start()
    ownerSocket.emit(handoff())
    siblingSocket.emit(handoff())
    const heartbeat = {
      schemaVersion: 1,
      type: 'heartbeat',
      puzzleId,
      turnId: turn.turnId,
      generation: turn.generation,
    }
    owner.client.heartbeat()
    expect(ownerSocket.sent.at(-1)).toEqual(heartbeat)
    owner.client.preview(action)
    owner.client.heartbeat()
    expect(ownerSocket.sent.at(-1)).toEqual(heartbeat)
    ownerSocket.emit(accepted(0, 1))
    siblingSocket.emit(draftUpdated(1))
    const observerSent = [...siblingSocket.sent]
    for (let tick = 0; tick < 8; tick++) {
      const sent = ownerSocket.sent.length
      owner.client.heartbeat()
      sibling.client.heartbeat()
      expect(ownerSocket.sent).toHaveLength(sent + 1)
      expect(ownerSocket.sent.at(-1)).toEqual(heartbeat)
    }
    expect(siblingSocket.sent).toEqual(observerSent)
    expect(owner.client.provenDraft()).toEqual([action])
    expect(sibling.client.provenDraft()).toBeNull()
    owner.client.disconnect()
    sibling.client.disconnect()
  })

  it.each(['same turn', 'puzzle', 'turn', 'generation', 'turn revision'] as const)(
    'renews a restored pending save only for its own lease: %s',
    async (match) => {
      const h = harness()
      const pending: ConfirmV2 = {
        ...fixture.confirm,
        schemaVersion: 1,
        draftRevision: 1,
        actions: [action],
      }
      const otherId = '00000000-0000-4000-8000-000000000099'
      if (match === 'puzzle') pending.puzzleId = otherId
      if (match === 'turn') pending.turnId = otherId
      if (match === 'generation') pending.generation++
      if (match === 'turn revision') pending.turnRevision++
      h.client.restorePendingSave(pending)
      const socket = await h.start()
      socket.emit(handoff([action], 1))
      expect(h.client.provenDraft()).toBeNull()
      const sent = socket.sent.length
      h.client.heartbeat()
      expect(socket.sent).toHaveLength(sent + (match === 'same turn' ? 1 : 0))
      expect(h.client.getState().pendingSave).toEqual(pending)
      if (match === 'same turn') {
        expect(socket.sent.at(-1)).toMatchObject({ type: 'heartbeat', turnId: turn.turnId })
        h.setCommandReply(Promise.resolve(confirmed()))
        await expect(h.client.save()).resolves.toMatchObject({ outcome: 'confirmed' })
        const request = h.fetcher.mock.calls.find(
          ([path]) => typeof path === 'string' && path.endsWith(`/turns/${turn.turnId}/save`),
        )
        const body = request?.[1]?.body
        if (typeof body !== 'string') throw new Error('Missing save payload')
        expect(JSON.parse(body)).toEqual(pending)
      }
      h.client.disconnect()
    },
  )

  it('resynchronizes on a receipt that reveals another tab changed the draft', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 2))
    expect(h.client.getState().connection).not.toBe('ready')
    await expect(h.client.save()).rejects.toThrow()
  })

  it('never treats a lost receipt or an old socket as acceptance', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.drop()
    await h.client.connect()
    const replacement = h.sockets.at(-1)
    if (!replacement) throw new Error('Missing replacement socket')
    replacement.open()
    replacement.emit(handoff([action], 1))
    socket.emit(accepted(0, 1))
    await expect(h.client.save()).rejects.toThrow('not ready')
    expect(() => {
      h.client.preview(action)
    }).toThrow('not ready')
  })

  it('preserves an acknowledged draft after another player changes the board', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    const changedGroup = fixture.boardChanged.groups[0]
    const unchangedGroup = current.snapshot.groups[1]
    if (!changedGroup || !unchangedGroup) throw new Error('Missing fixture group')
    const [firstPiece, ...otherPieces] = changedGroup.pieceIds
    if (!firstPiece) throw new Error('Missing fixture piece')
    const snapshot: CurrentGame['snapshot'] = {
      ...current.snapshot,
      boardVersion: fixture.boardChanged.boardVersion,
      groups: [{ ...changedGroup, pieceIds: [firstPiece, ...otherPieces] }, unchangedGroup],
    }
    h.setGame({ ...current, snapshot, ownTurn: turn })
    socket.emit({ ...fixture.boardChanged, groups: [changedGroup] })
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({ ...handoff([action], 1), snapshot, watermark: snapshot.boardVersion })
    expect(h.client.getState().issue).toBeNull()
    const response = deferred<Response>()
    h.setCommandReply(response.promise)
    const pending = h.client.save()
    expect(h.client.getState().pendingSave).toMatchObject({
      draftRevision: 1,
      actions: [action],
    })
    response.resolve(
      new Response(
        JSON.stringify({
          ...fixture.commandResult,
          commandId: h.client.getState().pendingSave?.commandId,
        }),
      ),
    )
    await pending
  })

  it('preserves acknowledged work after a rejected preview', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    h.client.preview(action)
    socket.emit({
      schemaVersion: 1,
      type: 'preview.rejected',
      puzzleId,
      turnId: turn.turnId,
      generation: turn.generation,
      sequence: 1,
      actionId: action.actionId,
      error: {
        code: 'INVALID_ACTION',
        message: 'Invalid move',
        requestId: action.actionId,
        retryable: false,
      },
    })
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit(handoff([action], 1))
    h.client.preview(action)
    expect(next.sent).toHaveLength(2)
  })

  it.each([
    'Group outside workspace',
    'Cannot join selected groups',
    'Not adjacent or outside snap tolerance',
  ])('keeps the accepted draft and connection on placement rejection: %s', async (message) => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    h.client.preview(action)
    socket.emit({
      schemaVersion: 1,
      type: 'preview.rejected',
      puzzleId,
      turnId: turn.turnId,
      generation: turn.generation,
      sequence: 1,
      actionId: action.actionId,
      error: {
        code: 'INVALID_ACTION',
        message,
        requestId: action.actionId,
        retryable: false,
      },
    })
    expect(h.sockets).toHaveLength(1)
    expect(h.client.getState().connection).toBe('ready')
    expect(h.client.getState().previewPending).toBe(false)
    expect(h.client.provenDraft()).toEqual([action])
    h.client.preview(action)
    socket.emit(accepted(2, 2))
    expect(h.client.provenDraft()).toEqual([action])
  })

  it('still resynchronizes when an interrupted drag restoration is rejected', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    h.client.preview(action)
    h.client.recoverInterruptedPreview()
    socket.emit({
      schemaVersion: 1,
      type: 'preview.rejected',
      puzzleId,
      turnId: turn.turnId,
      generation: turn.generation,
      sequence: 1,
      actionId: action.actionId,
      error: {
        code: 'INVALID_ACTION',
        message: 'Group outside workspace',
        requestId: action.actionId,
        retryable: false,
      },
    })
    expect(h.client.getState().connection).not.toBe('ready')
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
  })

  it('drops buffered cursor samples while preserving previews and cursor departure', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    socket.sent = []
    socket.bufferedAmount = 1
    h.client.sendCursor({ x: 12, y: 34 })
    expect(socket.sent).toEqual([])
    h.client.preview(action)
    expect(socket.sent).toEqual([expect.objectContaining({ type: 'preview.submit' })])
    h.client.sendCursor(null)
    expect(socket.sent.at(-1)).toMatchObject({ type: 'cursor.update', position: null })
    socket.bufferedAmount = 0
    h.client.sendCursor({ x: 56, y: 78 })
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'cursor.update',
      position: { x: 56, y: 78 },
    })
    h.client.disconnect()
  })

  it('reuses immutable draft views without exposing changes to a later receipt', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    const first = h.client.provenDraft('readonly')
    expect(first).toEqual([action])
    expect(h.client.provenDraft('readonly')).toBe(first)
    expect(h.client.acknowledgedDraft('readonly')).toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first?.[0]?.intendedTransform.translation)).toBe(true)
    expect(() => first?.splice(0)).toThrow()
    const copy = h.client.provenDraft()
    copy?.splice(0)
    expect(h.client.provenDraft('readonly')).toBe(first)
    const moved = {
      ...action,
      intendedTransform: { ...action.intendedTransform, translation: { x: 100, y: 0 } },
    }
    h.client.preview(moved)
    expect(h.client.provenDraft('readonly')).toBeNull()
    expect(h.client.acknowledgedDraft('readonly')).toBe(first)
    socket.emit({ ...accepted(1, 2), actions: [moved] })
    expect(h.client.provenDraft('readonly')).toEqual([moved])
    expect(h.client.provenDraft('readonly')).not.toBe(first)
    expect(first).toEqual([action])
    h.client.disconnect()
  })

  it('shows and clears scoped remote cursor presence without touching the draft', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    const cursor = {
      schemaVersion: 1,
      type: 'cursor.presence',
      puzzleId,
      cursorId: action.actionId,
      displayName: 'Player',
      position: { x: 12, y: 34 },
    }
    const before = h.client.getState('readonly')
    socket.emit(cursor)
    const after = h.client.getState('readonly')
    expect(after).not.toBe(before)
    expect(after.game).toBe(before.game)
    expect(Object.isFrozen(after.game?.definition.pieces)).toBe(true)
    expect(h.client.getState().game).not.toBe(after.game)
    expect(h.client.getState().cursors[action.actionId]?.position).toEqual({ x: 12, y: 34 })
    socket.emit({ ...cursor, position: null })
    expect(h.client.getState().cursors).toEqual({})
    expect(h.client.getState().connection).toBe('ready')
  })

  it('preserves acknowledged work after a rejected confirmation', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    h.setCommandReply(
      Promise.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            error: {
              code: 'INVALID_ACTION',
              message: 'Invalid move',
              requestId: action.actionId,
              retryable: false,
            },
          }),
          { status: 409 },
        ),
      ),
    )
    await expect(h.client.save()).rejects.toThrow('INVALID_ACTION')
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit(handoff([action], 1))
    h.client.preview(action)
    expect(next.sent).toHaveLength(2)
  })

  it.each(['before handoff', 'after handoff'] as const)(
    'reconciles a definitive confirmation rejection %s after resynchronization',
    async (order) => {
      const h = harness()
      const socket = await h.start()
      socket.emit(handoff())
      h.client.preview(action)
      socket.emit(accepted(0, 1))
      const response = deferred<Response>()
      h.setCommandReply(response.promise)
      const pending = h.client.save()
      const changedGroup = fixture.boardChanged.groups[0]
      const unchangedGroup = current.snapshot.groups[1]
      if (!changedGroup || !unchangedGroup) throw new Error('Missing fixture group')
      const [firstPiece, ...otherPieces] = changedGroup.pieceIds
      if (!firstPiece) throw new Error('Missing fixture piece')
      const snapshot: CurrentGame['snapshot'] = {
        ...current.snapshot,
        boardVersion: fixture.boardChanged.boardVersion,
        groups: [{ ...changedGroup, pieceIds: [firstPiece, ...otherPieces] }, unchangedGroup],
      }
      const recovered = { ...handoff([action], 1), snapshot, watermark: snapshot.boardVersion }
      h.setGame({ ...current, snapshot, ownTurn: turn })
      socket.emit({ ...fixture.boardChanged, groups: [changedGroup] })
      await vi.waitFor(() => {
        expect(h.sockets).toHaveLength(2)
      })
      const next = socketAt(h.sockets, 1)
      next.open()
      if (order === 'after handoff') next.emit(recovered)
      response.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            error: {
              code: 'STALE_REVISION',
              message: 'Draft changed',
              requestId: action.actionId,
              retryable: false,
            },
          }),
          { status: 409 },
        ),
      )
      await expect(pending).rejects.toThrow('STALE_REVISION')
      expect(h.client.getState().pendingSave).toBeNull()
      if (order === 'before handoff') next.emit(recovered)
      else {
        await vi.waitFor(() => {
          expect(h.sockets).toHaveLength(3)
        })
        const refreshed = socketAt(h.sockets, 2)
        refreshed.open()
        refreshed.emit(recovered)
      }
      expect(h.client.getState().connection).toBe('ready')
      h.client.preview(action)
      expect(h.client.getState().previewPending).toBe(true)
    },
  )

  it('retains an unknown confirmation outcome after resynchronization', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    const response = deferred<Response>()
    h.setCommandReply(response.promise)
    const pending = h.client.save()
    socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit(handoff([action], 1))
    response.reject(new TypeError('connection lost'))
    await expect(pending).rejects.toThrow('connection lost')
    expect(h.client.getState().pendingSave).not.toBeNull()
    expect(() => {
      h.client.preview(action)
    }).toThrow('not ready')
  })

  it('resynchronizes after a stale undo without trusting the newer draft', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    h.setUndoReply(
      Promise.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            error: {
              code: 'STALE_REVISION',
              message: 'Draft changed',
              requestId: action.actionId,
              retryable: false,
            },
          }),
          { status: 409 },
        ),
      ),
    )
    await expect(h.client.undo(action.actionId)).rejects.toThrow('STALE_REVISION')
    expect(h.undoBodies).toEqual([
      expect.objectContaining({ draftRevision: 1, actionId: action.actionId }),
    ])
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit(handoff([action], 2))
    expect(h.client.getState().connection).toBe('ready')
    await expect(h.client.undo(action.actionId)).rejects.toThrow('not ready')
    expect(() => {
      h.client.preview(action)
    }).toThrow('not ready')
  })

  it.each(['handoff first', 'response first'] as const)(
    'keeps surviving actions after undo when %s',
    async (order) => {
      const h = harness()
      const second = fixture.confirm.actions[1] as Confirm['actions'][number]
      const socket = await h.start()
      socket.emit(handoff())
      h.client.preview(action)
      socket.emit(accepted(0, 1))
      h.client.preview(second)
      socket.emit({ ...accepted(1, 2), actionId: second.actionId, actions: [action, second] })
      const displayed = [action, second].map((piece, sequence) => ({
        ...fixture.preview,
        turnId: turn.turnId,
        generation: turn.generation,
        action: piece,
        sequence,
      }))
      for (const preview of displayed) socket.emit(preview)
      const response = deferred<Response>()
      h.setUndoReply(response.promise)
      const pending = h.client.undo(action.actionId)
      expect(h.undoBodies).toEqual([
        expect.objectContaining({ draftRevision: 2, actionId: action.actionId }),
      ])
      const newTurn = {
        ...turn,
        generation: turn.generation + 1,
        turnRevision: turn.turnRevision + 1,
      }
      const result = new Response(
        JSON.stringify({
          schemaVersion: 1,
          puzzleId,
          turnId: turn.turnId,
          requestId: '00000000-0000-4000-8000-000000000001',
          turnRevision: newTurn.turnRevision,
          generation: newTurn.generation,
          actionId: action.actionId,
          actions: [second],
        }),
      )
      h.setGame({ ...current, ownTurn: newTurn })
      if (order === 'handoff first') {
        socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
        await vi.waitFor(() => {
          expect(h.sockets).toHaveLength(2)
        })
        expect(h.client.getState().recoveryView?.actions).toEqual([action, second])
        expect(h.client.provenDraft()).toBeNull()
        socketAt(h.sockets, 1).open()
        socketAt(h.sockets, 1).emit({ ...handoff([second], 3), ownTurn: newTurn, nextSequence: 0 })
        response.resolve(result)
        await pending
      } else {
        response.resolve(result)
        await pending
        await vi.waitFor(() => {
          expect(h.sockets).toHaveLength(2)
        })
        expect(h.client.getState().recoveryView?.actions).toEqual([action, second])
        expect(h.client.provenDraft()).toBeNull()
        socketAt(h.sockets, 1).open()
        socketAt(h.sockets, 1).emit({ ...handoff([second], 3), ownTurn: newTurn, nextSequence: 0 })
      }
      expect(h.client.getState().recoveryView).toBeNull()
      expect(h.client.getState().issue).toBeNull()
      expect(h.calls.filter((path) => path === '/api/v1/game/current')).toHaveLength(1)
      expect(h.calls.filter((path) => path === '/api/v1/session')).toHaveLength(2)
      h.client.preview(second)
      expect(socketAt(h.sockets, 1).sent).toHaveLength(2)
    },
  )

  it.each(['handoff first', 'response first'] as const)(
    'reconciles restored joined survivors when %s',
    async (order) => {
      const h = harness()
      const second = fixture.confirm.actions[1] as Confirm['actions'][number]
      const socket = await h.start()
      socket.emit(handoff())
      h.client.preview(action)
      socket.emit(accepted(0, 1))
      h.client.preview(second)
      socket.emit({ ...accepted(1, 2), actionId: second.actionId, actions: [action, second] })
      const joined = {
        ...action,
        targetId: second.targetId,
        affectedPieceIds: [
          ...action.affectedPieceIds,
          ...second.affectedPieceIds,
        ] as typeof action.affectedPieceIds,
        baseRevisions: [
          ...action.baseRevisions,
          ...second.baseRevisions,
        ] as typeof action.baseRevisions,
      }
      const joinedSecond = { ...joined, actionId: second.actionId, kind: second.kind }
      h.client.preview(joined)
      socket.emit({ ...accepted(2, 3), actions: [joined, joinedSecond] })
      const response = deferred<Response>()
      h.setUndoReply(response.promise)
      const pending = h.client.undo(action.actionId)
      const newTurn = {
        ...turn,
        generation: turn.generation + 1,
        turnRevision: turn.turnRevision + 1,
      }
      const result = new Response(
        JSON.stringify({
          schemaVersion: 1,
          puzzleId,
          turnId: turn.turnId,
          requestId: '00000000-0000-4000-8000-000000000001',
          turnRevision: newTurn.turnRevision,
          generation: newTurn.generation,
          actionId: action.actionId,
          actions: [second],
        }),
      )
      h.setGame({ ...current, ownTurn: newTurn })
      if (order === 'handoff first') {
        socket.emit({ schemaVersion: 1, type: 'resyncRequired', puzzleId, reason: 'gap' })
        await vi.waitFor(() => {
          expect(h.sockets).toHaveLength(2)
        })
        socketAt(h.sockets, 1).open()
        socketAt(h.sockets, 1).emit({ ...handoff([second], 4), ownTurn: newTurn, nextSequence: 0 })
        expect(h.client.provenDraft()).toBeNull()
      }
      response.resolve(result)
      await pending
      if (order === 'response first') {
        await vi.waitFor(() => {
          expect(h.sockets).toHaveLength(2)
        })
        socketAt(h.sockets, 1).open()
        socketAt(h.sockets, 1).emit({
          ...handoff([second], 4),
          ownTurn: newTurn,
          nextSequence: 0,
        })
      }
      expect(h.sockets).toHaveLength(2)
      expect(h.calls.filter((path) => path === '/api/v1/game/current')).toHaveLength(1)
      expect(h.client.provenDraft()).toEqual([second])
    },
  )

  it.each([
    'identity changed',
    'new geometry',
    'old service',
    'expired lease',
    'sequence advanced',
  ] as const)(
    'falls back to a full current game when the Undo handoff reports %s',
    async (change) => {
      const h = harness()
      const socket = await h.start()
      socket.emit(handoff())
      h.client.preview(action)
      socket.emit(accepted(0, 1))
      const newTurn = {
        ...turn,
        generation: turn.generation + 1,
        turnRevision: turn.turnRevision + 1,
      }
      h.setUndoReply(
        Promise.resolve(
          new Response(
            JSON.stringify({
              schemaVersion: 1,
              puzzleId,
              turnId: turn.turnId,
              requestId: '00000000-0000-4000-8000-000000000001',
              actionId: action.actionId,
              generation: newTurn.generation,
              turnRevision: newTurn.turnRevision,
              actions: [],
            }),
          ),
        ),
      )
      await h.client.undo(action.actionId)
      await vi.waitFor(() => {
        expect(h.sockets).toHaveLength(2)
      })
      const probe = socketAt(h.sockets, 1)
      probe.open()
      const reply = { ...handoff([], 2), ownTurn: newTurn, nextSequence: 0 }
      if (change === 'old service') h.subscribe(probe)
      else if (change === 'identity changed')
        probe.emit({ ...reply, ownTurn: null, draftRevision: null })
      else if (change === 'new geometry')
        probe.emit({
          ...reply,
          snapshot: { ...reply.snapshot, definitionVersion: reply.snapshot.definitionVersion + 1 },
        })
      else if (change === 'expired lease')
        probe.emit({ ...reply, ownTurn: { ...newTurn, expiresAt: current.serverTime } })
      else probe.emit({ ...reply, nextSequence: 1 })
      probe.emit(reply)
      expect(h.client.provenDraft()).toBeNull()
      await vi.waitFor(() => {
        expect(h.sockets).toHaveLength(3)
      })
      expect(h.calls.filter((path) => path === '/api/v1/game/current')).toHaveLength(2)
      const fresh = socketAt(h.sockets, 2)
      fresh.open()
      fresh.emit({ ...handoff(), ownTurn: null, draftRevision: null })
      expect(h.client.getState().connection).toBe('ready')
      expect(h.client.getState().game?.ownTurn).toBeNull()
      h.client.disconnect()
    },
  )

  it('retries a lost undo response with the same fenced request', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    h.client.preview(action)
    socket.emit(accepted(0, 1))
    h.setUndoReply(Promise.reject(new TypeError('lost response')))
    await expect(h.client.undo(action.actionId)).rejects.toThrow('lost response')
    expect(h.client.pendingUndoActionId()).toBe(action.actionId)
    h.setUndoReply(
      Promise.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            puzzleId,
            turnId: turn.turnId,
            requestId: '00000000-0000-4000-8000-000000000001',
            turnRevision: turn.turnRevision + 1,
            generation: turn.generation + 1,
            actionId: action.actionId,
            actions: [],
          }),
        ),
      ),
    )
    await h.client.undo(action.actionId)
    expect(h.undoBodies[1]).toEqual(h.undoBodies[0])
  })

  it('accepts an undo receipt with six surviving free sorts', async () => {
    const h = harness()
    const socket = await h.start()
    socket.emit(handoff())
    const sorts = Array.from({ length: 7 }, (_, index) => {
      const pieceId = `00000000-0000-4000-8000-${String(index + 600).padStart(12, '0')}`
      const groupId = `00000000-0000-4000-8000-${String(index + 700).padStart(12, '0')}`
      return {
        ...action,
        kind: 'sort' as const,
        actionId: `00000000-0000-4000-8000-${String(index + 500).padStart(12, '0')}`,
        targetId: pieceId,
        affectedPieceIds: [pieceId] as typeof action.affectedPieceIds,
        baseRevisions: [{ groupId, revision: 0 }] as typeof action.baseRevisions,
      }
    })
    for (const [index, item] of sorts.entries()) {
      h.client.preview(item)
      socket.emit({
        ...accepted(index, index + 1),
        actionId: item.actionId,
        actions: sorts.slice(0, index + 1),
      })
    }
    const last = sorts[6]
    if (!last) throw new Error('Expected seven sort actions')
    const newTurn = {
      ...turn,
      generation: turn.generation + 1,
      turnRevision: turn.turnRevision + 1,
    }
    h.setGame({ ...current, ownTurn: newTurn })
    h.setUndoReply(
      Promise.resolve(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            puzzleId,
            turnId: turn.turnId,
            requestId: '00000000-0000-4000-8000-000000000001',
            turnRevision: newTurn.turnRevision,
            generation: newTurn.generation,
            actionId: last.actionId,
            actions: sorts.slice(0, 6),
          }),
        ),
      ),
    )
    await h.client.undo(last.actionId)
    await vi.waitFor(() => {
      expect(h.sockets).toHaveLength(2)
    })
    const next = socketAt(h.sockets, 1)
    next.open()
    next.emit({ ...handoff(sorts.slice(0, 6), 8), ownTurn: newTurn, nextSequence: 0 })
    expect(h.client.provenDraft()).toEqual(sorts.slice(0, 6))
  })

  it.each(['revision', 'actions', 'generation', 'turn revision', 'sequence'] as const)(
    'blocks a recovered draft when its %s conflicts with acknowledged work',
    async (conflict) => {
      const h = harness()
      const socket = await h.start()
      socket.emit(handoff())
      h.client.preview(action)
      socket.emit(accepted(0, 1))
      await h.client.connect()
      const next = socketAt(h.sockets, 1)
      next.open()
      next.emit({
        ...handoff(
          [conflict === 'actions' ? { ...action, kind: 'sort' } : action],
          conflict === 'revision' ? 2 : 1,
        ),
        ownTurn: {
          ...turn,
          generation: turn.generation + (conflict === 'generation' ? 1 : 0),
          turnRevision: turn.turnRevision + (conflict === 'turn revision' ? 1 : 0),
        },
        nextSequence: conflict === 'sequence' ? 2 : 1,
      })
      expect(h.client.getState().connection).toBe('ready')
      expect(() => {
        h.client.preview(action)
      }).toThrow('not ready')
      await expect(h.client.save()).rejects.toThrow('not ready')
    },
  )
})
