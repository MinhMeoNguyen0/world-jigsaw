/**
 * Player-facing names only.
 *
 * Public names arrive as adjective–animal pairs derived from the anonymous subject. This boundary
 * re-checks every name just before it renders so a raw subject, session or player id — or a legacy
 * `Player <id>` fallback — is removed before it can reach the DOM, an accessible label or the board
 * cursors. It guarantees removal of whole UUID tokens, hex runs of 4+ characters that contain a digit,
 * and digit runs of 4+ characters; other identifier shapes are not detected. Whatever readable words
 * remain are shown unchanged.
 */
const MAX_NAME_LENGTH = 128
const WHOLE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A hex run carrying at least one digit is an id fragment (e.g. `392bc041`), never a name word. */
const IDENTIFIER_WORD = /^(?=.*\d)[0-9a-f]{4,}$/i
const LONG_NUMBER = /^\d{4,}$/

/** Control characters would corrupt a label or a board cursor, so they become plain spaces. */
function stripControlCharacters(value: string): string {
  let result = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    result += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : character
  }
  return result
}

function isIdentifier(word: string): boolean {
  return IDENTIFIER_WORD.test(word) || LONG_NUMBER.test(word)
}

/** Returns the readable part of a player name, or an empty string when nothing readable remains. */
export function presentDisplayName(raw: string | null | undefined): string {
  const text = stripControlCharacters(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  const words: string[] = []
  for (const token of text.split(' ')) {
    const cleaned = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    if (!cleaned || WHOLE_UUID.test(cleaned)) continue
    const readable = cleaned.split(/[-_.:]+/).filter((part) => part && !isIdentifier(part))
    if (readable.length) words.push(readable.join(' '))
  }
  return words.join(' ').slice(0, MAX_NAME_LENGTH).trim()
}

/** Initials come from the readable words only, matching the existing presence avatar styling. */
export function displayInitials(name: string): string {
  return presentDisplayName(name)
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.charAt(0))
    .join('')
}
