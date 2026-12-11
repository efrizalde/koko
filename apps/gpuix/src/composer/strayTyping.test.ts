import { afterEach, describe, expect, test } from 'bun:test'
import { setKeyPlatform } from '../platform/keys.ts'
import { isStrayPaste, strayAllowed, strayChar, type StrayEnv, type StrayKeyEvent } from './strayTyping.ts'

const ev = (key: string, keyChar: string | undefined, mods: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } = {}): StrayKeyEvent => ({
  key,
  keyChar,
  modifiers: { cmd: false, ctrl: false, alt: false, shift: false, ...mods },
})

let restore: (() => void) | null = null
afterEach(() => {
  restore?.()
  restore = null
})

describe('strayChar', () => {
  test('plain typing is stray text, with the composed character winning', () => {
    expect(strayChar(ev('h', 'h'))).toBe('h')
    expect(strayChar(ev('h', 'H', { shift: true }))).toBe('H')
    expect(strayChar(ev('a', 'A'))).toBe('A') // Caps Lock
    expect(strayChar(ev('7', '&', { shift: true }))).toBe('&')
    expect(strayChar(ev('.', '.'))).toBe('.')
    expect(strayChar(ev('a', undefined))).toBe('a')
    expect(strayChar(ev('a', undefined, { shift: true }))).toBe('A')
  })

  test('navigation, activation and editing keys are never stray text', () => {
    for (const key of ['space', 'enter', 'tab', 'escape', 'backspace', 'delete', 'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown', 'f6']) {
      expect(strayChar(ev(key, key === 'space' ? ' ' : undefined))).toBeNull()
    }
    expect(strayChar(ev('space', ' '))).toBeNull()
  })

  test('shortcut chords are never stray text', () => {
    restore = setKeyPlatform('darwin')
    expect(strayChar(ev('c', 'c', { cmd: true }))).toBeNull()
    expect(strayChar(ev('f', 'f', { cmd: true }))).toBeNull()
    expect(strayChar(ev('k', 'k', { ctrl: true }))).toBeNull()
    expect(strayChar(ev('1', '1', { cmd: true }))).toBeNull()
  })

  test('composed characters travel: ⌥ on macOS, AltGr off it', () => {
    restore = setKeyPlatform('darwin')
    expect(strayChar(ev('s', 'ß', { alt: true }))).toBe('ß')
    expect(strayChar(ev('b', '∫', { alt: true }))).toBe('∫')
    restore()
    restore = setKeyPlatform('win32')
    expect(strayChar(ev('q', '@', { ctrl: true, alt: true }))).toBe('@')
    expect(strayChar(ev('7', '{', { ctrl: true, alt: true }))).toBe('{')
    // Ctrl+Alt without a composed character is a chord, not text.
    expect(strayChar(ev('a', 'a', { ctrl: true, alt: true }))).toBeNull()
    expect(strayChar(ev('a', 'a', { alt: true }))).toBeNull()
    expect(strayChar(ev('c', 'c', { ctrl: true }))).toBeNull()
  })

  test('control characters and multi-character reports are not text', () => {
    expect(strayChar(ev('a', '\x01', { ctrl: true }))).toBeNull()
    expect(strayChar(ev('enter', '\r'))).toBeNull()
    expect(strayChar(ev('a', 'ab'))).toBeNull()
    expect(strayChar(ev('a', ''))).toBeNull()
  })
})

describe('isStrayPaste', () => {
  test('the paste chord, Shift included, per platform', () => {
    restore = setKeyPlatform('darwin')
    expect(isStrayPaste(ev('v', 'v', { cmd: true }))).toBe(true)
    expect(isStrayPaste(ev('v', 'V', { cmd: true, shift: true }))).toBe(true)
    expect(isStrayPaste(ev('v', 'v', { ctrl: true }))).toBe(false)
    expect(isStrayPaste(ev('c', 'c', { cmd: true }))).toBe(false)
    restore()
    restore = setKeyPlatform('linux')
    expect(isStrayPaste(ev('v', 'v', { ctrl: true }))).toBe(true)
    expect(isStrayPaste(ev('v', 'V', { ctrl: true, shift: true }))).toBe(true)
    // AltGr+V is text (Hungarian `@`), never a paste.
    expect(isStrayPaste(ev('v', '@', { ctrl: true, alt: true }))).toBe(false)
    expect(isStrayPaste(ev('v', 'v'))).toBe(false)
  })
})

const clear: StrayEnv = {
  readOnly: false,
  paneFocused: true,
  paneFrozen: false,
  chatTabActive: true,
  pageHome: true,
  settingsOpen: false,
  paletteOpen: false,
  navOverlayOpen: false,
  kitOverlayOpen: false,
  dialogOpen: false,
  menuOpen: false,
  pickerOpen: false,
  terminalFocused: false,
  fileEditorFocused: false,
  editableFocused: false,
  cardFocused: false,
  fullscreenOpen: false,
  secretCatch: false,
  completionOpen: false,
  selectionActive: false,
}

describe('strayAllowed', () => {
  test('a clear chat surface allows typing and paste', () => {
    expect(strayAllowed(clear, 'type')).toBe(true)
    expect(strayAllowed(clear, 'paste')).toBe(true)
  })

  test('each guard stands the redirect down', () => {
    const blocks: Partial<StrayEnv>[] = [
      { readOnly: true },
      { paneFocused: false },
      { paneFrozen: true },
      { chatTabActive: false },
      { pageHome: false },
      { settingsOpen: true },
      { paletteOpen: true },
      { navOverlayOpen: true },
      { kitOverlayOpen: true },
      { dialogOpen: true },
      { menuOpen: true },
      { pickerOpen: true },
      { terminalFocused: true },
      { fileEditorFocused: true },
      { editableFocused: true },
      { cardFocused: true },
      { fullscreenOpen: true },
      { secretCatch: true },
      { completionOpen: true },
    ]
    for (const block of blocks) {
      expect(strayAllowed({ ...clear, ...block }, 'type')).toBe(false)
      expect(strayAllowed({ ...clear, ...block }, 'paste')).toBe(false)
    }
  })

  test('an active selection blocks typing but not paste', () => {
    expect(strayAllowed({ ...clear, selectionActive: true }, 'type')).toBe(false)
    expect(strayAllowed({ ...clear, selectionActive: true }, 'paste')).toBe(true)
  })
})
