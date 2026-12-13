import { describe, expect, test } from 'bun:test'
import { chordKeys } from './local-build.ts'

describe('chordKeys', () => {
  test('an addon that matches chords gets them as written', () => {
    expect(chordKeys(['mod+c', 'ctrl+y', 'backspace'], true)).toEqual(['mod+c', 'ctrl+y', 'backspace'])
  })
  test('an older addon gets the bare key names, once each', () => {
    expect(chordKeys(['mod+c', 'mod+x', 'mod+z', 'ctrl+y', 'mod+shift+z', 'backspace', 'delete'], false)).toEqual(['c', 'x', 'z', 'y', 'backspace', 'delete'])
    expect(chordKeys(['+', 'mod++', 'up'], false)).toEqual(['+', 'up'])
  })
})
