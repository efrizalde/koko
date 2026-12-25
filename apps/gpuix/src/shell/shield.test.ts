import { describe, expect, test } from 'bun:test'
import { shieldPriority, shieldState } from './shield.ts'

describe('shieldState', () => {
  test('a lost connection after the first load freezes the window behind the reconnecting card', () => {
    expect(shieldState('reconnecting', true)).toEqual({ block: true, card: 'reconnecting' })
    expect(shieldState('connecting', true)).toEqual({ block: true, card: 'reconnecting' })
  })
  test('a failed connection after the first load shows the Reconnect card', () => {
    expect(shieldState('failed', true)).toEqual({ block: true, card: 'failed' })
  })
  test('an open connection leaves the window alone', () => {
    expect(shieldState('open', true)).toEqual({ block: false, card: null })
    expect(shieldState('open', false)).toEqual({ block: false, card: null })
  })
  test('the first connection only stops clicks: the Welcome screen says what is happening', () => {
    expect(shieldState('connecting', false)).toEqual({ block: true, card: null })
    expect(shieldState('reconnecting', false)).toEqual({ block: true, card: null })
  })
  test('a failed or idle first connection keeps the Welcome screen reachable', () => {
    expect(shieldState('failed', false)).toEqual({ block: false, card: null })
    expect(shieldState('idle', false)).toEqual({ block: false, card: null })
    expect(shieldState('closed', false)).toEqual({ block: false, card: null })
  })
})

// `Dialog` draws its scrim at 3 and its card at 4 (`nav/overlay.tsx`).
describe('shieldPriority', () => {
  test('the shield with no card stays under every dialog', () => {
    expect(shieldPriority(null, false)).toBeLessThan(3)
    expect(shieldPriority(null, true)).toBeLessThan(3)
  })
  test('the card covers dialogs that read the daemon, not the local ones', () => {
    expect(shieldPriority('reconnecting', false)).toBeGreaterThan(8)
    expect(shieldPriority('failed', false)).toBeGreaterThan(8)
    expect(shieldPriority('reconnecting', true)).toBeLessThan(3)
    expect(shieldPriority('failed', true)).toBeLessThan(3)
  })
})
