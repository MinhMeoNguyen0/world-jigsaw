import { describe, expect, it } from 'vitest'
import { displayInitials, presentDisplayName } from './display-name.ts'

describe('presentDisplayName', () => {
  it.each(['Calm Otter', 'Curious Otter', 'Brave Badger', 'Wise Wren'])(
    'keeps the animal name %s unchanged',
    (name) => {
      expect(presentDisplayName(name)).toBe(name)
    },
  )

  it('keeps the numeric uniqueness suffix the game service adds to a taken name', () => {
    expect(presentDisplayName('Calm Otter 2')).toBe('Calm Otter 2')
    expect(presentDisplayName('Calm Otter 12')).toBe('Calm Otter 12')
  })

  it.each([
    '00000000-0000-4000-8000-000000000002',
    '7c1f4a36-3e1d-4b3a-9f6c-2ad0e5b1c3d4',
    '{7c1f4a36-3e1d-4b3a-9f6c-2ad0e5b1c3d4}',
  ])('drops a raw subject or session id: %s', (id) => {
    expect(presentDisplayName(id)).toBe('')
    expect(presentDisplayName(`Calm Otter ${id}`)).toBe('Calm Otter')
  })

  it.each([
    ['Player 392bc041', 'Player'],
    ['Player-392bc041', 'Player'],
    ['Player_392bc041', 'Player'],
    ['Player:392bc041', 'Player'],
    ['Player', 'Player'],
  ])('drops the legacy Player-plus-id fallback: %s', (raw, expected) => {
    expect(presentDisplayName(raw)).toBe(expected)
  })

  it('drops an id fragment appended to a readable name', () => {
    expect(presentDisplayName('Calm Otter 392bc041')).toBe('Calm Otter')
    expect(presentDisplayName('Calm Otter-392bc041')).toBe('Calm Otter')
    expect(presentDisplayName('Calm Otter 00000000-0000-4000-8000-000000000002')).toBe('Calm Otter')
  })

  it('drops a raw UUID whose hex groups have no digit', () => {
    const uuid = '12345678-abcd-efab-cdef-abcdefabcdef'
    expect(presentDisplayName(uuid)).toBe('')
    expect(presentDisplayName(`Calm Otter ${uuid}`)).toBe('Calm Otter')
  })

  it('returns an empty string when no readable word remains', () => {
    expect(presentDisplayName('')).toBe('')
    expect(presentDisplayName('   ')).toBe('')
    expect(presentDisplayName(null)).toBe('')
    expect(presentDisplayName(undefined)).toBe('')
    expect(presentDisplayName('392bc041 12345678')).toBe('')
  })

  it('removes control characters and collapses whitespace', () => {
    expect(presentDisplayName('  Calm\n\tOtter\u0000  ')).toBe('Calm Otter')
    expect(presentDisplayName('Calm\u009f Otter')).toBe('Calm Otter')
  })

  it('caps the readable name at the contract length', () => {
    const long = 'Otter '.repeat(40)
    expect(presentDisplayName(long).length).toBeLessThanOrEqual(128)
  })
})

describe('displayInitials', () => {
  it('takes initials from the first two readable words', () => {
    expect(displayInitials('Calm Otter')).toBe('CO')
    expect(displayInitials('Calm Otter 2')).toBe('CO')
    expect(displayInitials('Calm Otter 392bc041')).toBe('CO')
  })

  it('never borrows initials from an identifier', () => {
    expect(displayInitials('00000000-0000-4000-8000-000000000002')).toBe('')
    expect(displayInitials('392bc041')).toBe('')
  })
})
