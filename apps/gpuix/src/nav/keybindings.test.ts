// Bindable commands: chord parsing and matching, built-in collisions, and
// the shipped defaults (the selection commands ship unbound, #290).
import { expect, test } from 'bun:test'
import { builtinCollision, chordCaps, chordMatches, commandChord, formatChord, parseChord, SELECTION_COMMANDS, setCommandBinding } from './keybindings.ts'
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

test('the selection commands ship unbound and take a binding', () => {
  for (const command of SELECTION_COMMANDS) expect(command.defaultChord).toBeNull()
  expect(commandChord('cite-selection')).toBeNull()
  setCommandBinding('cite-selection', 'mod+shift+q')
  expect(commandChord('cite-selection')).toEqual({ key: 'q', mod: true, alt: false, shift: true })
  setCommandBinding('cite-selection', null)
  expect(commandChord('cite-selection')).toBeNull()
})
