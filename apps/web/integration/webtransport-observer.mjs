// Test-only observer for WebTransport game sessions. Playwright cannot route WebTransport the
// way it routes WebSocket, so this wraps the page's WebTransport class in the test browser
// (never in application code) and reports every protocol frame to Node. Frame state stays in
// Node, exactly like the WebSocket observer.

const CONTROL = 'wj.integration.webtransport.close'

/**
 * Installs the observer on `page` before navigation. `events` receives:
 *   { type: 'open' }                  a bidirectional stream was opened on a session
 *   { type: 'in' | 'out', frame }     a parsed game frame in either direction
 */
export async function observeWebTransport(page, events) {
  await page.exposeBinding('__wjWebTransportEvent', (_source, event) => events(event))
  await page.addInitScript((control) => {
    const Native = globalThis.WebTransport
    if (!Native) return
    const report = globalThis.__wjWebTransportEvent
    const sessions = new Set()
    const decoder = new TextDecoder()

    // Stream frames are a 4-byte big-endian length followed by UTF-8 JSON. Returns a function
    // that accepts raw chunks and yields each complete JSON text.
    const streamTexts = () => {
      let pending = new Uint8Array(0)
      return (chunk) => {
        const joined = new Uint8Array(pending.byteLength + chunk.byteLength)
        joined.set(pending)
        joined.set(chunk, pending.byteLength)
        pending = joined
        const texts = []
        while (pending.byteLength >= 4) {
          const length = new DataView(pending.buffer, pending.byteOffset).getUint32(0)
          if (pending.byteLength < 4 + length) break
          texts.push(decoder.decode(pending.subarray(4, 4 + length)))
          pending = pending.slice(4 + length)
        }
        return texts
      }
    }
    // Datagrams carry exactly one JSON document each.
    const datagramTexts = () => (chunk) => [decoder.decode(chunk)]

    const tapReadable = (readable, texts, direction) =>
      readable.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            for (const text of texts(chunk)) report({ type: direction, frame: JSON.parse(text) })
            controller.enqueue(chunk)
          },
        }),
      )
    const tapWritable = (writable, texts, direction) => {
      const tap = new TransformStream({
        transform(chunk, controller) {
          for (const text of texts(chunk)) report({ type: direction, frame: JSON.parse(text) })
          controller.enqueue(chunk)
        },
      })
      tap.readable.pipeTo(writable).catch(() => {})
      return tap.writable
    }

    globalThis.WebTransport = class ObservedWebTransport extends Native {
      constructor(url, options) {
        super(url, options)
        sessions.add(this)
        const { datagrams } = this
        Object.defineProperty(this, 'datagrams', {
          configurable: true,
          value: {
            readable: tapReadable(datagrams.readable, datagramTexts(), 'in'),
            writable: tapWritable(datagrams.writable, datagramTexts(), 'out'),
            maxDatagramSize: datagrams.maxDatagramSize,
            incomingMaxAge: datagrams.incomingMaxAge,
            outgoingMaxAge: datagrams.outgoingMaxAge,
            incomingHighWaterMark: datagrams.incomingHighWaterMark,
            outgoingHighWaterMark: datagrams.outgoingHighWaterMark,
          },
        })
        const createStream = this.createBidirectionalStream.bind(this)
        this.createBidirectionalStream = async (...args) => {
          const stream = await createStream(...args)
          report({ type: 'open' })
          return {
            readable: tapReadable(stream.readable, streamTexts(), 'in'),
            writable: tapWritable(stream.writable, streamTexts(), 'out'),
          }
        }
        const forget = () => sessions.delete(this)
        this.closed.then(forget, forget)
      }
    }

    Object.defineProperty(globalThis, Symbol.for(control), {
      configurable: true,
      value: (code, reason) => {
        for (const session of sessions) session.close({ closeCode: code, reason })
      },
    })
  }, CONTROL)
}

/** Closes every live WebTransport session in the page, as a network loss or server close would. */
export function closeWebTransportSessions(page, code, reason) {
  return page.evaluate(
    ([name, closeCode, closeReason]) => globalThis[Symbol.for(name)](closeCode, closeReason),
    [CONTROL, code, reason],
  )
}
