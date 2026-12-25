// Stored diff settings normalize to the known choices; anything else reads
// as the defaults, so a hand-edited prefs file cannot wedge the pane.
import { expect, test } from 'bun:test'
import { effectiveDiffLayout, normalizeDiffSettings } from './diffSettings.ts'

test('defaults for missing or malformed values', () => {
  expect(normalizeDiffSettings(undefined)).toEqual({ layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true, wordDiff: false, richMarkdown: true })
  expect(normalizeDiffSettings('split')).toEqual({ layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true, wordDiff: false, richMarkdown: true })
  expect(normalizeDiffSettings({ layout: 'diagonal', palette: 'neon', hideWhitespace: 'yes', defaultOpen: 'no' })).toEqual({ layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true, wordDiff: false, richMarkdown: true })
})

test('known choices survive', () => {
  expect(normalizeDiffSettings({ layout: 'split', palette: 'colorblind', hideWhitespace: true, defaultOpen: false, wordDiff: true, richMarkdown: false })).toEqual({ layout: 'split', palette: 'colorblind', hideWhitespace: true, defaultOpen: false, wordDiff: true, richMarkdown: false })
})

test('a thread layout wins over the default, and no choice follows it', () => {
  const settings = normalizeDiffSettings({ layout: 'split' })
  expect(effectiveDiffLayout('unified', settings)).toBe('unified')
  expect(effectiveDiffLayout('split', normalizeDiffSettings({ layout: 'unified' }))).toBe('split')
  expect(effectiveDiffLayout(null, settings)).toBe('split')
  expect(effectiveDiffLayout(undefined, settings)).toBe('split')
  // Changing the default moves only threads without their own choice.
  expect(effectiveDiffLayout(null, normalizeDiffSettings({ layout: 'unified' }))).toBe('unified')
  expect(effectiveDiffLayout('split', normalizeDiffSettings({ layout: 'unified' }))).toBe('split')
})
