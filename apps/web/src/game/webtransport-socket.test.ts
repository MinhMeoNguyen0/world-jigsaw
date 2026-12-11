// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  WebTransportSocket,
  type RealtimeDependencies,
  type StreamSocket,
} from './webtransport-socket'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function frame(text: string) {
  const bytes = encoder.encode(text)
  const out = new Uint8Array(4 + bytes.byteLength)
  new DataView(out.buffer).setUint32(0, bytes.byteLength)
  out.set(bytes, 4)
  return out
}

function fakeTransport() {
  const streamWrites: Uint8Array[] = []
  const datagramWrites: Uint8Array[] = []
  let pushStream!: ReadableStreamDefaultController<Uint8Array>
  let pushDatagram!: ReadableStreamDefaultController<Uint8Array>
  let closeSession!: () => void
  const transport = {
    ready: Promise.resolve(),
    closed: new Promise<void>((resolve) => (closeSession = resolve)),
    datagrams: {
      maxDatagramSize: 1200,
      readable: new ReadableStream<Uint8Array>({ start: (c) => void (pushDatagram = c) }),
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => void datagramWrites.push(chunk),
      }),
    },
    createBidirectionalStream: () =>
      Promise.resolve({
        readable: new ReadableStream<Uint8Array>({ start: (c) => void (pushStream = c) }),
        writable: new WritableStream<Uint8Array>({
          write: (chunk) => void streamWrites.push(chunk),
        }),
      }),
    close: vi.fn(() => {
      closeSession()
    }),
  }
  return {
    transport: transport as unknown as WebTransport,
    streamWrites,
    datagramWrites,
    pushStream: (bytes: Uint8Array) => {
      pushStream.enqueue(bytes)
    },
    pushDatagram: (bytes: Uint8Array) => {
      pushDatagram.enqueue(bytes)
    },
    closeSession: () => {
      closeSession()
    },
  }
}

function deps(overrides: Partial<RealtimeDependencies>): RealtimeDependencies {
  return {
    fetch: vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ url: 'https://127.0.0.1:8443/api/v1/game/wt', ticket: 't1' }),
        ),
      ),
    ),
    origin: 'http://127.0.0.1:5173',
    webSocket: () => {
      throw new Error('unexpected fallback')
    },
    webTransport: null,
    timeoutMs: 1000,
    ...overrides,
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('WebTransportSocket', () => {
  it('routes latest-wins messages as datagrams and the rest over the reliable stream', async () => {
    const fake = fakeTransport()
    const urls: string[] = []
    const socket = new WebTransportSocket(
      'ws://127.0.0.1:5173/api/v1/game/stream',
      deps({ webTransport: (url) => (urls.push(url), fake.transport) }),
    )
    const opened = vi.fn()
    socket.onopen = opened
    await tick()
    await tick()
    expect(opened).toHaveBeenCalledOnce()
    expect(urls[0]).toBe('https://127.0.0.1:8443/api/v1/game/wt?ticket=t1')

    socket.send(JSON.stringify({ type: 'cursor.update', position: null }))
    socket.send(JSON.stringify({ type: 'heartbeat' }))
    socket.send(JSON.stringify({ type: 'preview.submit', puzzleId: 'p1' }))
    await tick()
    expect(fake.datagramWrites.map((b) => decoder.decode(b))).toEqual([
      '{"type":"cursor.update","position":null}',
    ])
    expect(fake.streamWrites).toEqual([
      frame('{"type":"heartbeat"}'),
      frame('{"type":"preview.submit","puzzleId":"p1"}'),
    ])
  })

  it('reassembles length-prefixed frames and surfaces datagrams as messages', async () => {
    const fake = fakeTransport()
    const socket = new WebTransportSocket(
      'ws://x/api/v1/game/stream',
      deps({ webTransport: () => fake.transport }),
    )
    const received: string[] = []
    socket.onmessage = (event) => void received.push(event.data as string)
    await tick()
    await tick()
    const both = new Uint8Array([...frame('{"a":1}'), ...frame('{"b":2}')])
    fake.pushStream(both.subarray(0, 5))
    fake.pushStream(both.subarray(5))
    fake.pushDatagram(encoder.encode('{"c":3}'))
    await tick()
    await tick()
    // Stream frames keep their order; datagrams are independent of the stream.
    expect(received.filter((m) => m !== '{"c":3}')).toEqual(['{"a":1}', '{"b":2}'])
    expect(received).toContain('{"c":3}')
  })

  it('falls back to WebSocket when the realtime ticket is unavailable', async () => {
    const fallback: StreamSocket = {
      send: vi.fn(),
      close: vi.fn(),
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      bufferedAmount: 0,
    }
    const socket = new WebTransportSocket(
      'ws://x/api/v1/game/stream',
      deps({
        fetch: vi.fn(() => Promise.resolve(new Response('', { status: 404 }))),
        webTransport: () => fakeTransport().transport,
        webSocket: () => fallback,
      }),
    )
    const opened = vi.fn()
    socket.onopen = opened
    await tick()
    await tick()
    fallback.onopen?.call(fallback as WebSocket, new Event('open'))
    expect(opened).toHaveBeenCalledOnce()
    socket.send('{"type":"heartbeat"}')
    expect(fallback.send).toHaveBeenCalledWith('{"type":"heartbeat"}')
  })

  it('reports close once when the session ends', async () => {
    const fake = fakeTransport()
    const socket = new WebTransportSocket(
      'ws://x/api/v1/game/stream',
      deps({ webTransport: () => fake.transport }),
    )
    const closed = vi.fn()
    socket.onclose = closed
    await tick()
    await tick()
    fake.closeSession()
    await tick()
    await tick()
    expect(closed).toHaveBeenCalledOnce()
  })
})
