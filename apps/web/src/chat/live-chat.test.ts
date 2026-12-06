import { describe, expect, it, vi } from 'vitest'
import { LiveChat, type LiveChatState } from './live-chat'

const messageId = '00000000-0000-4000-8000-000000000002'
const message = {
  schemaVersion: 1,
  messageId,
  displayName: 'Player',
  text: '👋 hello',
  sentAt: '2026-11-08T00:00:00Z',
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function harness() {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
    },
  })
  const fetcher = vi.fn<typeof fetch>()
  fetcher.mockResolvedValueOnce(
    new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
  )
  const chat = new LiveChat({ fetch: fetcher, id: () => messageId })
  let state!: LiveChatState
  chat.subscribe((next) => {
    state = next
  })
  return { chat, fetcher, stream, state: () => state }
}

describe('live chat', () => {
  it('parses fragmented UTF-8 events and drops history on disconnect', async () => {
    const h = harness()
    await h.chat.connect()
    expect(h.state().connection).toBe('ready')
    const bytes = new TextEncoder().encode(`: connected\n\ndata: ${JSON.stringify(message)}\n\n`)
    const split = bytes.indexOf(240) + 2
    h.stream.enqueue(bytes.slice(0, split))
    h.stream.enqueue(bytes.slice(split))
    await tick()
    expect(h.state().messages).toEqual([message])
    h.chat.disconnect()
    expect(h.state()).toEqual({ connection: 'disconnected', messages: [] })
    h.stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`))
    await tick()
    expect(h.state().messages).toEqual([])
  })

  it('reports acknowledgement, rejection, and unknown outcomes without retrying', async () => {
    const h = harness()
    await h.chat.connect()
    h.fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ schemaVersion: 1, messageId }), { status: 202 }),
    )
    expect(await h.chat.send('hello')).toBe('accepted')
    expect(h.fetcher.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
    })
    h.fetcher.mockResolvedValueOnce(new Response('', { status: 400 }))
    expect(await h.chat.send('bad')).toBe('invalid')
    h.fetcher.mockRejectedValueOnce(new Error('lost response'))
    expect(await h.chat.send('maybe delivered')).toBe('unknown')
    expect(h.fetcher).toHaveBeenCalledTimes(4)
    expect(await h.chat.send('x'.repeat(65536))).toBe('invalid')
    expect(h.fetcher).toHaveBeenCalledTimes(4)
    h.chat.disconnect()
  })

  it('times out a stalled stream connection and allows another attempt', async () => {
    vi.useFakeTimers()
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(
        () =>
          new Promise(() => {
            // Model a transport that never settles, even when aborted.
          }),
      )
      const chat = new LiveChat({ fetch: fetcher, id: () => messageId })
      let state!: LiveChatState
      chat.subscribe((next) => {
        state = next
      })
      const connection = chat.connect()
      expect(state.connection).toBe('connecting')
      await vi.advanceTimersByTimeAsync(15000)
      await connection
      expect(state.connection).toBe('disconnected')
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      fetcher.mockResolvedValueOnce(
        new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }),
      )
      await chat.connect()
      expect(state.connection).toBe('ready')
      chat.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a healthy idle stream open after the connection deadline', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      await h.chat.connect()
      await vi.advanceTimersByTimeAsync(15000)
      expect(h.state().connection).toBe('ready')
      expect(h.fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
      h.chat.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a timed-out send as unknown without retrying, including a stalled response body', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      await h.chat.connect()
      h.fetcher.mockResolvedValueOnce(new Response(new ReadableStream(), { status: 202 }))
      const pending = h.chat.send('may already have arrived')
      await vi.advanceTimersByTimeAsync(15000)
      expect(await pending).toBe('unknown')
      expect(h.fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
      expect(h.fetcher).toHaveBeenCalledTimes(2)
      expect(h.state().connection).toBe('ready')
      h.chat.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores invalid events and clears messages when the stream closes', async () => {
    const h = harness()
    await h.chat.connect()
    h.stream.enqueue(new TextEncoder().encode(`data: {}\n\ndata: ${JSON.stringify(message)}\n\n`))
    await tick()
    expect(h.state().messages).toEqual([message])
    h.stream.close()
    await tick()
    expect(h.state()).toEqual({ connection: 'disconnected', messages: [] })
  })
})
