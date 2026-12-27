import { expect, test } from 'bun:test'
import { browserKey } from './keys.ts'
import { isMacKeys } from '../platform/keys.ts'

const none = { cmd: false, ctrl: false, alt: false, shift: false }
const primary = isMacKeys() ? { ...none, cmd: true } : { ...none, ctrl: true }

test('letters type, named keys press, with their modifiers', () => {
  expect(browserKey({ key: 'a', keyChar: 'A', modifiers: { ...none, shift: true } })).toEqual({ type: 'text', text: 'A' })
  expect(browserKey({ key: 'space', modifiers: none })).toEqual({ type: 'text', text: ' ' })
  expect(browserKey({ key: 'tab', modifiers: { ...none, shift: true } })).toEqual({ type: 'key', key: 'shift+Tab' })
  expect(browserKey({ key: 'escape', modifiers: none })).toEqual({ type: 'key', key: 'Escape' })
  expect(browserKey({ key: 'f5', modifiers: none })).toEqual({ type: 'key', key: 'F5' })
})

test('editing chords reach the page, paste asks for the clipboard, the rest stay with Koko', () => {
  expect(browserKey({ key: 'a', modifiers: primary })).toEqual({ type: 'key', key: 'primary+a' })
  const chord = ['primary', 'shift', 'ArrowLeft'].join('+')
  expect(browserKey({ key: 'left', modifiers: { ...primary, shift: true } })).toEqual({ type: 'key', key: chord })
  expect(browserKey({ key: 'v', modifiers: primary })).toBe('paste')
  expect(browserKey({ key: 'k', modifiers: primary })).toBeNull()
  expect(browserKey({ key: 'w', modifiers: primary })).toBeNull()
  expect(browserKey({ key: 'f6', modifiers: none })).toBeNull()
})
