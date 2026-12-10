import { LiveChat, type LiveChatState } from './live-chat.ts'
import { presentDisplayName } from '../identity/display-name.ts'
import { t } from '../i18n/translate.ts'

/** Mount once: game motion and resynchronization never rebuild the chat panel. */
export function mountChat(root: Document = document) {
  const find = (id: string) => {
    const node = root.getElementById(id)
    if (!node) throw new Error(`Missing chat element: ${id}`)
    return node
  }
  const panel = find('chat-panel')
  const trigger = find('chat-toggle') as HTMLButtonElement
  const close = find('chat-close') as HTMLButtonElement
  const reconnect = find('chat-reconnect') as HTMLButtonElement
  const messages = find('chat-messages')
  const status = find('chat-status')
  const count = find('chat-count')
  const notice = find('chat-notice')
  const input = find('chat-input') as HTMLInputElement
  const send = find('chat-send') as HTMLButtonElement
  const form = find('chat-form') as HTMLFormElement
  input.placeholder = t('chat.placeholder')
  const chat = new LiveChat({ fetch: window.fetch.bind(window), id: () => crypto.randomUUID() })
  const events = new AbortController()
  let state: LiveChatState = { connection: 'disconnected', messages: [] }
  let started = false
  let sending = false
  const displayed = new Map<LiveChatState['messages'][number], HTMLElement>()
  const setOpen = (open: boolean) => {
    panel.hidden = !open
    trigger.setAttribute('aria-expanded', String(open))
    if (open) input.focus()
    else trigger.focus()
  }
  const updateSend = () => {
    send.disabled = sending || state.connection !== 'ready' || !input.value.trim()
  }
  const unsubscribe = chat.subscribe((next) => {
    state = next
    status.textContent = t(`chat.${next.connection}`)
    reconnect.hidden = next.connection !== 'disconnected'
    count.textContent = String(next.messages.length)
    const keys = new Set(next.messages)
    for (const [key, element] of displayed) {
      if (!keys.has(key)) {
        element.remove()
        displayed.delete(key)
      }
    }
    const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 60
    for (const message of next.messages) {
      if (displayed.has(message)) continue
      const row = document.createElement('div')
      row.className = 'chat-entry'
      const name = presentDisplayName(message.displayName) || t('presence.unnamed')
      const avatar = document.createElement('span')
      avatar.className = 'chat-avatar'
      avatar.textContent = name.slice(0, 1)
      const copy = document.createElement('div')
      copy.className = 'chat-copy'
      const meta = document.createElement('div')
      meta.className = 'chat-meta'
      const author = document.createElement('strong')
      author.textContent = name
      const time = document.createElement('time')
      time.dateTime = message.sentAt
      time.textContent = new Date(message.sentAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })
      const text = document.createElement('p')
      text.textContent = message.text
      meta.append(author, time)
      copy.append(meta, text)
      row.append(avatar, copy)
      displayed.set(message, row)
      messages.append(row)
    }
    if (nearBottom) messages.scrollTop = messages.scrollHeight
    updateSend()
  })
  trigger.addEventListener(
    'click',
    () => {
      setOpen(Boolean(panel.hidden))
    },
    { signal: events.signal },
  )
  close.addEventListener(
    'click',
    () => {
      setOpen(false)
    },
    { signal: events.signal },
  )
  reconnect.addEventListener(
    'click',
    () => {
      void chat.connect()
    },
    { signal: events.signal },
  )
  input.addEventListener('input', updateSend, { signal: events.signal })
  form.addEventListener(
    'submit',
    (event) => {
      event.preventDefault()
      if (sending || !input.value.trim() || state.connection !== 'ready') return
      const text = input.value
      sending = true
      updateSend()
      void chat.send(text).then((result) => {
        sending = false
        if (result === 'accepted' && input.value === text) input.value = ''
        notice.hidden = result === 'accepted'
        notice.textContent = result === 'accepted' ? '' : t(`chat.${result}`)
        updateSend()
      })
    },
    { signal: events.signal },
  )
  return {
    ready() {
      if (!started) {
        started = true
        void chat.connect()
      }
    },
    destroy() {
      events.abort()
      unsubscribe()
      chat.disconnect()
    },
  }
}
