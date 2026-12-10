// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@world-jigsaw/contracts'
import template from '../../index.html?raw'
import { mountChat } from './chat-view.ts'
import { t } from '../i18n/translate.ts'

const message = {
  schemaVersion: 1,
  messageId: '00000000-0000-4000-8000-000000000002',
  displayName: 'Player',
  text: 'hello',
  sentAt: '2026-11-08T00:00:00Z',
} satisfies ChatMessage

let mounted: ReturnType<typeof mountChat> | undefined
let streams: ReadableStreamDefaultController<Uint8Array>[] = []

afterEach(() => {
  mounted?.destroy()
  mounted = undefined
  for (const stream of streams) stream.error(new Error('Test finished'))
  streams = []
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function eventStream() {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
      streams.push(controller)
    },
  })
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    receive(messages: ChatMessage[]) {
      const data = messages.map((value) => `data: ${JSON.stringify(value)}\n\n`).join('')
      stream.enqueue(new TextEncoder().encode(data))
    },
    close() {
      stream.close()
    },
  }
}

async function harness() {
  document.body.innerHTML = new DOMParser().parseFromString(template, 'text/html').body.innerHTML
  const stream = eventStream()
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(stream.response)
  vi.stubGlobal('fetch', fetcher)
  mounted = mountChat()
  mounted.ready()
  await vi.waitFor(() => {
    expect(document.getElementById('chat-status')?.textContent).toBe(t('chat.ready'))
  })
  return { stream, fetcher }
}

function rows() {
  return Array.from(document.querySelectorAll('#chat-messages .chat-entry'))
}

function texts() {
  return rows().map((row) => row.querySelector('p')?.textContent)
}

function count() {
  return document.getElementById('chat-count')?.textContent
}

describe('chat message occurrences', () => {
  it('renders every occurrence in order while retaining existing rows', async () => {
    const h = await harness()
    h.stream.receive([message])
    await vi.waitFor(() => {
      expect(texts()).toEqual(['hello'])
    })
    const first = rows()[0]

    h.stream.receive([message, { ...message, text: 'different', displayName: 'Another player' }])
    await vi.waitFor(() => {
      expect(count()).toBe('3')
    })

    expect(texts()).toEqual(['hello', 'hello', 'different'])
    expect(rows().map((row) => row.querySelector('strong')?.textContent)).toEqual([
      'Player',
      'Player',
      'Another player',
    ])
    expect(rows()[0]).toBe(first)
    expect(rows()[1]).not.toBe(first)
  })

  it('labels messages with the display name and never with a raw player identifier', async () => {
    const h = await harness()
    h.stream.receive([
      { ...message, displayName: 'Calm Otter', text: 'animal name' },
      { ...message, displayName: 'Calm Otter 392bc041', text: 'legacy suffix' },
      { ...message, displayName: 'Player 392bc041', text: 'legacy fallback' },
      {
        ...message,
        messageId: '00000000-0000-4000-8000-00000000000a',
        displayName: '00000000-0000-4000-8000-000000000002',
        text: 'bare subject',
      },
    ])
    await vi.waitFor(() => {
      expect(count()).toBe('4')
    })
    expect(rows().map((row) => row.querySelector('strong')?.textContent)).toEqual([
      'Calm Otter',
      'Calm Otter',
      'Player',
      t('presence.unnamed'),
    ])
    const rendered = rows()
      .map((row) => row.textContent)
      .join(' ')
    expect(rendered).not.toContain('392bc041')
    expect(rendered).not.toContain('00000000-0000-4000-8000-000000000002')
  })

  it('expires an old occurrence while retaining a newer one with the same ID', async () => {
    const h = await harness()
    h.stream.receive([
      { ...message, text: 'old' },
      { ...message, messageId: '00000000-0000-4000-8000-000000000003', text: 'survivor' },
      { ...message, text: 'new' },
    ])
    await vi.waitFor(() => {
      expect(count()).toBe('3')
    })
    const [old, survivor, newer] = rows()

    const following = Array.from({ length: 98 }, (_, index) => ({
      ...message,
      messageId: `00000000-0000-4000-8000-${String(index + 4).padStart(12, '0')}`,
      text: `following ${String(index)}`,
    }))
    h.stream.receive(following)
    await vi.waitFor(() => {
      expect(count()).toBe('100')
    })

    expect(texts()).toEqual(['survivor', 'new', ...following.map((value) => value.text)])
    expect(old?.isConnected).toBe(false)
    expect(rows()[0]).toBe(survivor)
    expect(rows()[1]).toBe(newer)
  })

  it('clears rows on disconnect and displays reused IDs after reconnect', async () => {
    const h = await harness()
    h.stream.receive([message, message])
    await vi.waitFor(() => {
      expect(count()).toBe('2')
    })
    const previous = rows()

    h.stream.close()
    await vi.waitFor(() => {
      expect(document.getElementById('chat-status')?.textContent).toBe(t('chat.disconnected'))
    })
    expect(rows()).toEqual([])
    expect(count()).toBe('0')
    expect(previous.every((row) => !row.isConnected)).toBe(true)

    const next = eventStream()
    h.fetcher.mockResolvedValueOnce(next.response)
    document.getElementById('chat-reconnect')?.click()
    await vi.waitFor(() => {
      expect(document.getElementById('chat-status')?.textContent).toBe(t('chat.ready'))
    })
    next.receive([{ ...message, text: 'fresh' }])
    await vi.waitFor(() => {
      expect(texts()).toEqual(['fresh'])
    })
    expect(count()).toBe('1')
    expect(previous).not.toContain(rows()[0])
  })
})
