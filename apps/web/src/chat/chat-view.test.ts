// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@world-jigsaw/contracts'
import template from '../../index.html?raw'
import { mountChat } from './chat-view.ts'

const message: ChatMessage = {
  schemaVersion: 1,
  messageId: '00000000-0000-4000-8000-000000000002',
  displayName: 'Player',
  text: 'first event',
  sentAt: '2026-11-08T00:00:00Z',
}

let mounted: ReturnType<typeof mountChat> | undefined

beforeEach(() => {
  document.body.innerHTML = new DOMParser().parseFromString(template, 'text/html').body.innerHTML
})

afterEach(() => {
  mounted?.destroy()
  mounted = undefined
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function connect() {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    ),
  )
  vi.stubGlobal('fetch', fetcher)
  mounted = mountChat()
  mounted.ready()
  return {
    emit(...events: ChatMessage[]) {
      if (!stream) throw new Error('Chat has not connected')
      stream.enqueue(
        new TextEncoder().encode(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
        ),
      )
    },
    close() {
      if (!stream) throw new Error('Chat has not connected')
      stream.close()
    },
  }
}

const rows = () => [...document.querySelectorAll('#chat-messages .chat-entry')]
const texts = () => rows().map((row) => row.querySelector('p')?.textContent)
const count = () => document.getElementById('chat-count')?.textContent

describe('chat event rendering', () => {
  it('renders reused IDs and identical events separately while retaining existing rows', async () => {
    const chat = connect()
    chat.emit(message, { ...message, text: 'second event' }, message)
    await vi.waitFor(() => {
      expect(texts()).toEqual(['first event', 'second event', 'first event'])
    })
    expect(count()).toBe('3')
    const retained = rows()

    chat.emit({
      ...message,
      messageId: '00000000-0000-4000-8000-000000000003',
      text: 'another ID',
    })
    await vi.waitFor(() => {
      expect(texts()).toEqual(['first event', 'second event', 'first event', 'another ID'])
    })
    for (const [index, row] of retained.entries()) expect(rows()[index]).toBe(row)
    expect(count()).toBe('4')
  })

  it('evicts the oldest event with a reused ID and clears rows before reconnecting', async () => {
    const chat = connect()
    chat.emit(message, { ...message, text: 'second event' })
    await vi.waitFor(() => {
      expect(texts()).toEqual(['first event', 'second event'])
    })
    const [first, second] = rows()

    const newer = Array.from({ length: 99 }, (_, index) => `event ${String(index + 3)}`)
    chat.emit(...newer.map((text) => ({ ...message, text })))
    await vi.waitFor(() => {
      expect(texts()).toEqual(['second event', ...newer])
    })
    expect(count()).toBe('100')
    expect(first?.isConnected).toBe(false)
    expect(rows()[0]).toBe(second)

    chat.close()
    await vi.waitFor(() => {
      expect(texts()).toEqual([])
    })
    expect(count()).toBe('0')
    const reconnect = document.querySelector<HTMLButtonElement>('#chat-reconnect')
    expect(reconnect?.hidden).toBe(false)
    reconnect?.click()
    chat.emit(message, message)
    await vi.waitFor(() => {
      expect(texts()).toEqual(['first event', 'first event'])
    })
    expect(count()).toBe('2')
    expect(reconnect?.hidden).toBe(true)
    expect(second?.isConnected).toBe(false)
  })
})
