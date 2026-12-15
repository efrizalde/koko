// Bindable commands: chord parsing and matching, built-in collisions, and shipped defaults.
import { expect, test } from 'bun:test'
import { builtinCollision, chordCaps, chordMatches, commandChord, formatChord, NAV_COMMANDS, parseChord, SELECTION_COMMANDS, setCommandBinding } from './keybindings.ts'
import { setKeyPlatform } from '../platform/keys.ts'

test('chords parse and format round-trip', () => {
  expect(parseChord('mod+shift+q')).toEqual({ key: 'q', mod: true, alt: false, shift: true })
  expect(parseChord('alt+q')).toEqual({ key: 'q', mod: false, alt: true, shift: false })
  expect(parseChord('q')).toEqual({ key: 'q', mod: false, alt: false, shift: false })
  expect(parseChord('cmd+shift+Q')).toEqual({ key: 'q', mod: true, alt: false, shift: true })
  expect(formatChord(parseChord('shift+mod+q')!)).toBe('mod+shift+q')
  expect(parseChord('')).toBeNull()
  expect(parseChord(null)).toBeNull()
  expect(parseChord('mod+shift')).toBeNull()
  expect(parseChord('hyper+q')).toBeNull()
})

test('matching is exact about modifiers, on both platforms', () => {
  const restore = setKeyPlatform('darwin')
  try {
    const chord = parseChord('mod+shift+q')!
    expect(chordMatches(chord, { key: 'q', modifiers: { cmd: true, shift: true } })).toBe(true)
    expect(chordMatches(chord, { key: 'q', modifiers: { cmd: true } })).toBe(false)
    expect(chordMatches(chord, { key: 'q', modifiers: { cmd: true, shift: true, alt: true } })).toBe(false)
    expect(chordMatches(chord, { key: 'q', modifiers: { ctrl: true, shift: true } })).toBe(false)
    const bare = parseChord('q')!
    expect(chordMatches(bare, { key: 'q', modifiers: {} })).toBe(true)
    expect(chordMatches(bare, { key: 'q', modifiers: { shift: true } })).toBe(false)
  } finally {
    restore()
  }
  const restoreWin = setKeyPlatform('win32')
  try {
    expect(chordMatches(parseChord('mod+q')!, { key: 'q', modifiers: { ctrl: true } })).toBe(true)
    expect(chordMatches(parseChord('mod+q')!, { key: 'q', modifiers: { cmd: true } })).toBe(false)
  } finally {
    restoreWin()
  }
})

test('caps read as macOS glyphs for Kbd to convert', () => {
  expect(chordCaps(parseChord('mod+shift+q')!)).toEqual(['⌘', '⇧', 'Q'])
  expect(chordCaps(parseChord('q')!)).toEqual(['Q'])
})

test('built-in collisions are named, free chords are not', () => {
  expect(builtinCollision(parseChord('mod+k')!)).toBe('Search')
  expect(builtinCollision(parseChord('mod+shift+s')!)).toBe('Stash draft')
  expect(builtinCollision(parseChord('mod+shift+q')!)).toBeNull()
  expect(builtinCollision(parseChord('q')!)).toBeNull()
})

test('the side chat chord requires Shift and leaves the dock shortcut alone', () => {
  const restore = setKeyPlatform('win32')
  try {
    const side = parseChord(SELECTION_COMMANDS.find(command => command.id === 'start-side-chat-from-selection')?.defaultChord)!
    expect(chordMatches(side, { key: 'j', modifiers: { ctrl: true, shift: true } })).toBe(true)
    expect(chordMatches(side, { key: 'j', modifiers: { ctrl: true } })).toBe(false)
    expect(builtinCollision(side)).toBeNull()
  } finally { restore() }
})

test('quote and save ship unbound and take a binding', () => {
  expect(commandChord('save-selection-to-note')).toBeNull()
  expect(commandChord('cite-selection')).toBeNull()
  setCommandBinding('cite-selection', 'mod+shift+q')
  expect(commandChord('cite-selection')).toEqual({ key: 'q', mod: true, alt: false, shift: true })
  setCommandBinding('cite-selection', null)
  expect(commandChord('cite-selection')).toBeNull()
})

test('the recent-thread switcher ships on mod+o, clear of tab cycling, and rebinds', () => {
  const restore = setKeyPlatform('darwin')
  try {
    const chord = parseChord(NAV_COMMANDS.find(command => command.id === 'recent-thread-switcher')?.defaultChord)!
    expect(chord).toEqual({ key: 'o', mod: true, alt: false, shift: false })
    expect(chordMatches(chord, { key: 'o', modifiers: { cmd: true } })).toBe(true)
    // ⌃Tab cycles the open thread's tabs; the switcher never takes it.
    expect(chordMatches(chord, { key: 'tab', modifiers: { ctrl: true } })).toBe(false)
    expect(commandChord('recent-thread-switcher')).toEqual(chord)
    setCommandBinding('recent-thread-switcher', 'alt+o')
    expect(commandChord('recent-thread-switcher')).toEqual({ key: 'o', mod: false, alt: true, shift: false })
    setCommandBinding('recent-thread-switcher', 'mod+o')
  } finally { restore() }
})
