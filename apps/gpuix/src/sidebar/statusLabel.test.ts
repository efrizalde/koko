import { describe, expect, test } from 'bun:test'
import { threadStatusLabel } from './statusLabel.ts'

describe('thread status label', () => {
  test('names each glyph state in glyph precedence', () => {
    expect(threadStatusLabel('awaiting-approval', 'working', true, true)).toBe('Pending approval')
    expect(threadStatusLabel('running', undefined, true)).toBe('Working')
    expect(threadStatusLabel('idle', 'working')).toBe('Working')
    expect(threadStatusLabel('failed', 'monitoring', true)).toBe('Failed')
    expect(threadStatusLabel('idle', 'monitoring', true)).toBe('Monitoring')
    expect(threadStatusLabel('idle', undefined, true, true)).toBe('Unread')
    expect(threadStatusLabel('idle', undefined, false, true)).toBe('Pinned')
  })

  test('a pending badge says which wait it is', () => {
    expect(threadStatusLabel('awaiting-approval', undefined, false, false, 'Needs input')).toBe('Needs input')
    expect(threadStatusLabel('running', 'working', false, false, 'Pending approval')).toBe('Pending approval')
  })

  test('a damaged thread names the damage, not the generic state', () => {
    expect(threadStatusLabel('failed', undefined, false, false, null, true)).toBe('Damaged')
    expect(threadStatusLabel('archived', undefined, false, false, null, true)).toBe('Damaged')
  })

  test('archived names itself and idle read threads stay silent', () => {
    expect(threadStatusLabel('archived')).toBe('Archived')
    expect(threadStatusLabel('idle')).toBeNull()
    expect(threadStatusLabel(null)).toBeNull()
  })
})
