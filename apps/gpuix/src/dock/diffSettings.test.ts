// Stored diff settings normalize to the known choices; anything else reads
// as the defaults, so a hand-edited prefs file cannot wedge the pane.
import { expect, test } from 'bun:test'
import { normalizeDiffSettings } from './diffSettings.ts'

test('defaults for missing or malformed values', () => {
  expect(normalizeDiffSettings(undefined)).toEqual({ layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true })
  expect(normalizeDiffSettings('split')).toEqual({ layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true })
  expect(normalizeDiffSettings({ layout: 'diagonal', palette: 'neon', hideWhitespace: 'yes', defaultOpen: 'no' })).toEqual({ layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true })
})

test('known choices survive', () => {
  expect(normalizeDiffSettings({ layout: 'split', palette: 'colorblind', hideWhitespace: true, defaultOpen: false })).toEqual({ layout: 'split', palette: 'colorblind', hideWhitespace: true, defaultOpen: false })
})
