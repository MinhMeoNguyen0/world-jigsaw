// A WebSocket-shaped game stream that prefers WebTransport (QUIC over UDP).
//
// live-game.ts only needs send/close/on* handlers and bufferedAmount, so this adapter
// keeps that surface and the exact same JSON messages. Latest-wins messages
// (preview.submit, cursor.update) go out as unreliable datagrams; everything else uses
// one reliable bidirectional stream with 4-byte big-endian length-prefixed UTF-8 JSON.
// When WebTransport is unavailable or fails before opening, it falls back to the
// ordinary WebSocket at the same URL without the caller noticing.

export type StreamSocket = Pick<
  WebSocket,
  'send' | 'close' | 'onopen' | 'onmessage' | 'onclose' | 'onerror' | 'bufferedAmount'
>

export interface RealtimeTicket {
  url: string
  ticket: string
  serverCertificateHashes?: { algorithm: string; value: string }[]
}

export interface RealtimeDependencies {
  fetch: typeof fetch
  origin: string
  webSocket: (url: string) => StreamSocket
  webTransport: ((url: string, options: WebTransportOptions) => WebTransport) | null
  timeoutMs: number
}

const DATAGRAM_TYPES = new Set(['preview.submit', 'cursor.update'])
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function base64Bytes(value: string): Uint8Array<ArrayBuffer> {
  const raw = atob(value)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function messageType(data: string): string | null {
  try {
    const value = JSON.parse(data) as { type?: unknown }
    return typeof value.type === 'string' ? value.type : null
  } catch {
    return null
  }
}

async function readTicket(deps: RealtimeDependencies, signal: AbortSignal) {
  const response = await deps.fetch(new URL('/api/v1/game/realtime-ticket', deps.origin), {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw new Error(`Realtime ticket unavailable (${String(response.status)})`)
  const body = (await response.json()) as Partial<RealtimeTicket>
  if (typeof body.url !== 'string' || typeof body.ticket !== 'string')
    throw new Error('Invalid realtime ticket')
  return body as RealtimeTicket
}

export class WebTransportSocket implements StreamSocket {
  onopen: StreamSocket['onopen'] = null
  onmessage: StreamSocket['onmessage'] = null
  onclose: StreamSocket['onclose'] = null
  onerror: StreamSocket['onerror'] = null

  private transport: WebTransport | null = null
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null
  private datagrams: WritableStreamDefaultWriter<Uint8Array> | null = null
  private fallback: StreamSocket | null = null
  private pending = 0
  private closed = false
  private open = false
  private readonly abort = new AbortController()
  private readonly url: string
  private readonly deps: RealtimeDependencies

  constructor(url: string, deps: RealtimeDependencies) {
    this.url = url
    this.deps = deps
    void this.connect()
  }

  get bufferedAmount(): number {
    return this.fallback ? this.fallback.bufferedAmount : this.pending
  }

  send(data: Parameters<WebSocket['send']>[0]): void {
    if (this.fallback) {
      this.fallback.send(data)
      return
    }
    if (!this.open || typeof data !== 'string') throw new Error('Game stream is not open')
    const bytes = encoder.encode(data)
    const max = this.transport?.datagrams.maxDatagramSize ?? 0
    const type = messageType(data)
    if (this.datagrams && type && DATAGRAM_TYPES.has(type) && bytes.byteLength <= max) {
      // Latest-wins traffic: a lost datagram is replaced by the next one.
      this.datagrams.write(bytes).catch(() => undefined)
      return
    }
    const frame = new Uint8Array(4 + bytes.byteLength)
    new DataView(frame.buffer).setUint32(0, bytes.byteLength)
    frame.set(bytes, 4)
    this.pending += frame.byteLength
    this.writer?.write(frame).then(
      () => {
        this.pending -= frame.byteLength
      },
      () => {
        this.finish()
      },
    )
  }

  close(): void {
    this.closed = true
    this.abort.abort()
    if (this.fallback) {
      this.fallback.close()
      return
    }
    try {
      this.transport?.close()
    } catch {
      // Already closed.
    }
  }

  private async connect() {
    const timer = setTimeout(() => {
      this.abort.abort()
    }, this.deps.timeoutMs)
    let transport: WebTransport | null = null
    try {
      if (!this.deps.webTransport) throw new Error('WebTransport unsupported')
      const ticket = await readTicket(this.deps, this.abort.signal)
      const target = new URL(ticket.url)
      target.searchParams.set('ticket', ticket.ticket)
      const options: WebTransportOptions = {}
      if (ticket.serverCertificateHashes?.length)
        options.serverCertificateHashes = ticket.serverCertificateHashes.map((hash) => ({
          algorithm: hash.algorithm,
          value: base64Bytes(hash.value),
        }))
      transport = this.deps.webTransport(target.toString(), options)
      const aborted = new Promise<never>((_, reject) => {
        this.abort.signal.addEventListener(
          'abort',
          () => {
            reject(new Error('aborted'))
          },
          {
            once: true,
          },
        )
      })
      await Promise.race([transport.ready, aborted])
      const stream = await Promise.race([transport.createBidirectionalStream(), aborted])
      clearTimeout(timer)
      if (this.closed) {
        transport.close()
        return
      }
      this.transport = transport
      this.writer = stream.writable.getWriter()
      this.datagrams = transport.datagrams.writable.getWriter()
      this.open = true
      void this.readStream(stream.readable as ReadableStream<Uint8Array>)
      void this.readDatagrams(transport.datagrams.readable as ReadableStream<Uint8Array>)
      transport.closed.then(
        () => {
          this.finish()
        },
        () => {
          this.finish()
        },
      )
      this.onopen?.call(this as unknown as WebSocket, new Event('open'))
    } catch {
      clearTimeout(timer)
      try {
        transport?.close()
      } catch {
        // Never opened.
      }
      if (this.closed) return
      this.useWebSocket()
    }
  }

  private useWebSocket() {
    const socket = this.deps.webSocket(this.url)
    this.fallback = socket
    socket.onopen = (event) => {
      this.onopen?.call(this as unknown as WebSocket, event)
    }
    socket.onmessage = (event) => {
      this.onmessage?.call(this as unknown as WebSocket, event)
    }
    socket.onclose = (event) => {
      this.onclose?.call(this as unknown as WebSocket, event)
    }
    socket.onerror = (event) => {
      this.onerror?.call(this as unknown as WebSocket, event)
    }
  }

  private deliver(text: string) {
    this.onmessage?.call(this as unknown as WebSocket, new MessageEvent('message', { data: text }))
  }

  private async readStream(readable: ReadableStream<Uint8Array>) {
    const reader = readable.getReader()
    let buffer = new Uint8Array(0)
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const joined = new Uint8Array(buffer.byteLength + value.byteLength)
        joined.set(buffer)
        joined.set(value, buffer.byteLength)
        buffer = joined
        while (buffer.byteLength >= 4) {
          const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(0)
          if (buffer.byteLength < 4 + length) break
          this.deliver(decoder.decode(buffer.subarray(4, 4 + length)))
          buffer = buffer.slice(4 + length)
        }
      }
    } catch {
      // The transport closed; finish() reports it once.
    }
    this.finish()
  }

  private async readDatagrams(readable: ReadableStream<Uint8Array>) {
    const reader = readable.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        this.deliver(decoder.decode(value))
      }
    } catch {
      // Closed with the session.
    }
  }

  private finish() {
    if (!this.open) return
    this.open = false
    this.onclose?.call(this as unknown as WebSocket, new CloseEvent('close'))
  }
}

/** Default stream factory: WebTransport when the browser has it, else WebSocket. */
export function realtimeSocket(
  url: string,
  options: Pick<RealtimeDependencies, 'fetch' | 'origin'>,
): StreamSocket {
  const WebTransportClass = (globalThis as { WebTransport?: typeof WebTransport }).WebTransport
  if (!WebTransportClass) return new WebSocket(url)
  return new WebTransportSocket(url, {
    ...options,
    webSocket: (target) => new WebSocket(target),
    webTransport: (target, init) => new WebTransportClass(target, init),
    timeoutMs: 3000,
  })
}
