import { expect, test } from 'bun:test'
import { setKeyPlatform } from '../platform/keys.ts'
import { terminalCommand, terminalKey, terminalViewportKey, terminalWheelCell } from './keys.ts'

const key = (k: string, modifiers: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean }) => ({ key: k, modifiers: { cmd: false, ctrl: false, alt: false, shift: false, ...modifiers } })

test('macOS: ⌘C ⌘V ⌘F ⌘End and ⌘A are the terminal\'s; ⌃C reaches the shell', () => {
  const restore = setKeyPlatform('darwin')
  try {
    expect(terminalCommand(key('c', { cmd: true }))).toBe('copy')
    expect(terminalCommand(key('v', { cmd: true }))).toBe('paste')
    expect(terminalCommand(key('v', { cmd: true, shift: true }))).toBe('paste')
    expect(terminalCommand(key('f', { cmd: true }))).toBe('find')
    expect(terminalCommand(key('end', { cmd: true }))).toBe('latest')
    expect(terminalCommand(key('end', { cmd: true, shift: true }))).toBe('latest')
    // Alt or Ctrl added to Cmd is a different chord, not copy, paste, find, or latest.
    for (const k of ['c', 'v', 'f', 'end']) {
      expect(terminalCommand(key(k, { cmd: true, alt: true }))).toBeNull()
      expect(terminalCommand(key(k, { cmd: true, ctrl: true }))).toBeNull()
    }
    expect(terminalCommand(key('v', { cmd: true, ctrl: true, shift: true }))).toBeNull()
    expect(terminalViewportKey(key('a', { cmd: true }))).toBe('selectall')
    expect(terminalCommand(key('c', { ctrl: true }))).toBeNull()
    expect(terminalKey(key('c', { ctrl: true }))).toBe('\x03')
  } finally { restore() }
})

for (const platform of ['win32', 'linux'] as const) test(`${platform}: Ctrl+Shift+C/V/F/End/A are the terminal's; Ctrl+C/V/F/A reach the shell`, () => {
  const restore = setKeyPlatform(platform)
  try {
    expect(terminalCommand(key('c', { ctrl: true, shift: true }))).toBe('copy')
    expect(terminalCommand(key('v', { ctrl: true, shift: true }))).toBe('paste')
    expect(terminalCommand(key('f', { ctrl: true, shift: true }))).toBe('find')
    expect(terminalCommand(key('end', { ctrl: true, shift: true }))).toBe('latest')
    expect(terminalViewportKey(key('a', { ctrl: true, shift: true }))).toBe('selectall')
    for (const k of ['c', 'v', 'f']) expect(terminalCommand(key(k, { ctrl: true }))).toBeNull()
    expect(terminalViewportKey(key('a', { ctrl: true }))).toBeNull()
    expect(terminalCommand(key('c', { cmd: true }))).toBeNull()
    expect(terminalKey(key('c', { ctrl: true }))).toBe('\x03')
    expect(terminalKey(key('a', { ctrl: true }))).toBe('\x01')
    // Ctrl+Shift+C sends nothing of its own to the shell.
    expect(terminalKey(key('c', { ctrl: true, shift: true }))).toBeNull()
  } finally { restore() }
})

for (const platform of ['win32', 'linux'] as const) test(`${platform}: AltGr (Ctrl+Alt with a composed character) types the character`, () => {
  const restore = setKeyPlatform(platform)
  try {
    // German layout: AltGr+Q is `@`, AltGr+7 is `{`, AltGr+E is `€`.
    expect(terminalKey({ ...key('q', { ctrl: true, alt: true }), keyChar: '@' })).toBe('@')
    expect(terminalKey({ ...key('7', { ctrl: true, alt: true }), keyChar: '{' })).toBe('{')
    expect(terminalKey({ ...key('e', { ctrl: true, alt: true }), keyChar: '€' })).toBe('€')
    expect(terminalKey({ ...key('ß', { ctrl: true, alt: true }), keyChar: '\\' })).toBe('\\')
    // Ctrl+Alt with nothing composed behaves as before.
    expect(terminalKey(key('a', { ctrl: true, alt: true }))).toBeNull()
    expect(terminalKey({ ...key('a', { ctrl: true, alt: true }), keyChar: 'a' })).toBeNull()
    expect(terminalKey({ ...key('a', { ctrl: true, alt: true }), keyChar: '\x01' })).toBeNull()
    expect(terminalKey({ ...key('2', { ctrl: true, alt: true }), keyChar: '@' })).toBe('@')
    expect(terminalKey({ ...key('2', { ctrl: true }), keyChar: '@' })).toBe('\0')
  } finally { restore() }
})

test('macOS: ⌃⌥ with a composed character is not AltGr', () => {
  const restore = setKeyPlatform('darwin')
  try {
    expect(terminalKey({ ...key('2', { ctrl: true, alt: true }), keyChar: '@' })).toBe('\0')
  } finally { restore() }
})

for (const platform of ['darwin', 'win32', 'linux'] as const) test(`${platform}: Insert reaches the program with its modifiers; Ctrl+Insert and Shift+Insert are not copy/paste`, () => {
  const restore = setKeyPlatform(platform)
  try {
    // Plain Insert is unchanged, and every modified form carries the standard modifier parameter.
    expect(terminalKey(key('insert', {}))).toBe('\x1b[2~')
    expect(terminalKey(key('insert', { shift: true }))).toBe('\x1b[2;2~')
    expect(terminalKey(key('insert', { alt: true }))).toBe('\x1b[2;3~')
    expect(terminalKey(key('insert', { ctrl: true }))).toBe('\x1b[2;5~')
    expect(terminalKey(key('insert', { ctrl: true, alt: true }))).toBe('\x1b[2;7~')
    expect(terminalKey(key('insert', { ctrl: true, alt: true, shift: true }))).toBe('\x1b[2;8~')
    // The terminal does not claim Ctrl+Insert/Shift+Insert for copy/paste; ⌘C/⌘V (Ctrl+Shift+C/V) keep those.
    expect(terminalCommand(key('insert', { ctrl: true }))).toBeNull()
    expect(terminalCommand(key('insert', { shift: true }))).toBeNull()
    expect(terminalViewportKey(key('insert', { shift: true }))).toBeNull()
    // ⌘ combos stay the app's, as with every other key.
    expect(terminalKey(key('insert', { cmd: true }))).toBeNull()
  } finally { restore() }
})

test('Ctrl+= Ctrl+− Ctrl+0 send nothing to the shell: they zoom the interface (#292, `nav/keys.ts`)', () => {
  for (const platform of ['win32', 'linux'] as const) {
    const restore = setKeyPlatform(platform)
    try {
      for (const k of ['=', '-', '0']) expect(terminalKey({ ...key(k, { ctrl: true }), keyChar: k })).toBeNull()
    } finally { restore() }
  }
})

for (const platform of ['darwin', 'win32', 'linux'] as const) test(`${platform}: plain Shift+Enter is a line feed; every other Enter chord is unchanged (#495)`, () => {
  const restore = setKeyPlatform(platform)
  try {
    for (const k of ['enter', 'return']) {
      expect(terminalKey(key(k, { shift: true }))).toBe('\n')
      expect(terminalKey(key(k, {}))).toBe('\r')
      // Alt keeps its escape-prefixed carriage return, with or without Shift.
      expect(terminalKey(key(k, { alt: true }))).toBe('\x1b\r')
      expect(terminalKey(key(k, { alt: true, shift: true }))).toBe('\x1b\r')
      // Ctrl chords keep the carriage return; Cmd chords stay the app's (⌘⇧↵ sends the oldest queued).
      expect(terminalKey(key(k, { ctrl: true }))).toBe('\r')
      expect(terminalKey(key(k, { ctrl: true, shift: true }))).toBe('\r')
      expect(terminalKey(key(k, { cmd: true }))).toBeNull()
      expect(terminalKey(key(k, { cmd: true, shift: true }))).toBeNull()
    }
  } finally { restore() }
})

test('explain and fix take Shift with the primary modifier on every platform', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const restore = setKeyPlatform(platform)
    try {
      const primary = platform === 'darwin' ? { cmd: true } : { ctrl: true }
      expect(terminalCommand(key('i', { ...primary, shift: true }))).toBe('explain')
      expect(terminalCommand(key('x', { ...primary, shift: true }))).toBe('fix')
      // Without Shift both keys still belong to the shell / app as before.
      expect(terminalCommand(key('i', primary))).toBeNull()
      expect(terminalCommand(key('x', primary))).toBeNull()
    } finally { restore() }
  }
})

test('wheel over the scrollbar strip or padding clamps to the nearest edge cell', () => {
  // 80 cols of 7px, 24 rows of 21.5px: the scrollbar strip sits past the last column.
  expect(terminalWheelCell(80 * 7 + 10, 5 * 21.5 + 3, 7, 21.5, 80, 24)).toEqual({ column: 79, row: 5 })
  expect(terminalWheelCell(-12, -8, 7, 21.5, 80, 24)).toEqual({ column: 0, row: 0 })
  expect(terminalWheelCell(3 * 7 + 1, 24 * 21.5 + 40, 7, 21.5, 80, 24)).toEqual({ column: 3, row: 23 })
  expect(terminalWheelCell(3 * 7 + 1, 2 * 21.5 + 1, 7, 21.5, 80, 24)).toEqual({ column: 3, row: 2 })
})
