// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import template from '../../index.html?raw'
import fixture from '../../../../packages/contracts/v1/fixtures/chat-wire.json'
import { mountChat } from './chat-view.ts'

let view: ReturnType<typeof mountChat> | undefined
const streams: ReadableStreamDefaultController<Uint8Array>[] = []
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  view?.destroy()
  view = undefined
  for (const stream of streams.splice(0)) stream.close()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function mount() {
  document.body.innerHTML = new DOMParser().parseFromString(template, 'text/html').body.innerHTML
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streams.push(controller)
      },
    })
    return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
  })
  vi.stubGlobal('fetch', fetcher)
  view = mountChat()
  view.ready()
  await tick()
  return fetcher
}

async function receive(messages: (typeof fixture.sse)[]) {
  const stream = streams.at(-1)
  if (!stream) throw new Error('Chat stream did not connect')
  stream.enqueue(
    new TextEncoder().encode(
      messages.map((message) => `data: ${JSON.stringify(message)}\n\n`).join(''),
    ),
  )
  await tick()
}

const rows = () => [...document.querySelectorAll('#chat-messages .chat-entry')]

it('renders every received event with a reused ID, including identical events, and resets on reconnect', async () => {
  const fetcher = await mount()
  const other = { ...fixture.sse, displayName: 'Sam', text: 'another message' }
  await receive([fixture.sse, other, fixture.sse])
  expect(
    rows().map((row) => [
      row.querySelector('strong')?.textContent,
      row.querySelector('p')?.textContent,
    ]),
  ).toEqual([
    ['Mira', 'hello'],
    ['Sam', 'another message'],
    ['Mira', 'hello'],
  ])
  expect(document.getElementById('chat-count')?.textContent).toBe('3')
  streams.pop()?.close()
  await tick()
  expect(rows()).toHaveLength(0)
  expect(document.getElementById('chat-count')?.textContent).toBe('0')
  document.getElementById('chat-reconnect')?.click()
  await tick()
  await receive([fixture.sse])
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(rows()).toHaveLength(1)
  expect(rows()[0]?.querySelector('p')?.textContent).toBe('hello')
})

it('evicts the oldest occurrence while retaining the other rows sharing its ID', async () => {
  await mount()
  const messages = Array.from({ length: 100 }, (_, index) => ({
    ...fixture.sse,
    text: `received ${String(index)}`,
  }))
  await receive(messages)
  const before = rows()
  expect(before).toHaveLength(100)
  await receive([{ ...fixture.sse, text: 'received 100' }])
  expect(rows().map((row) => row.querySelector('p')?.textContent)).toEqual(
    Array.from({ length: 100 }, (_, index) => `received ${String(index + 1)}`),
  )
  expect(rows()[0]).toBe(before[1])
  expect(before[0]?.isConnected).toBe(false)
  expect(document.getElementById('chat-count')?.textContent).toBe('100')
})
