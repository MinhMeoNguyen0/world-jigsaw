import { createHash } from 'node:crypto'
import type { Definition } from '@world-jigsaw/contracts'

export const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

export function uuid(value: string): string {
  const h = digest(value).slice(0, 32).split('')
  h[12] = '5'
  const variant = h[16]
  if (variant === undefined) throw new Error('UUID digest did not contain a variant nibble')
  h[16] = ((parseInt(variant, 16) & 3) | 8).toString(16)
  const x = h.join('')
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}

// RFC 8785 key ordering and JSON serialization for this integer-only schema.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`
}

export function checksum(definition: Omit<Definition, 'checksum'>): string {
  return `sha256:${digest(canonicalJson(definition))}`
}
