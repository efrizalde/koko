// Large pastes attach as a file; small ones and typing stay inline. The
// threshold counts UTF-8 bytes, and the undo puts the text back where it was.
import { expect, test } from 'bun:test'
import { LARGE_PASTE_BYTES, pastePreview, pastedTextName, scanLargePaste, withPasteInline, withoutPaste } from './largePaste.ts'
import { insertedRange } from './secretCatcher.ts'

const big = 'x'.repeat(LARGE_PASTE_BYTES)
const scan = (before: string, next: string) => scanLargePaste(next, insertedRange(before, next))

test('a paste at the threshold converts, one byte under does not', () => {
  expect(scan('', big)?.bytes).toBe(LARGE_PASTE_BYTES)
  expect(scan('', 'x'.repeat(LARGE_PASTE_BYTES - 1))).toBeNull()
  expect(scan('hello', 'hello world')).toBeNull()
  expect(scan('hello world', 'hello')).toBeNull()
})

test('the threshold counts bytes, not characters', () => {
  // 'é' is two UTF-8 bytes: half the characters reach the threshold.
  const paste = scan('', 'é'.repeat(LARGE_PASTE_BYTES / 2))
  expect(paste?.bytes).toBe(LARGE_PASTE_BYTES)
})

test('a paste into existing text keeps its place for the undo', () => {
  const next = `before ${big} after`
  const paste = scan('before  after', next)!
  expect(paste.start).toBe(7)
  expect(withoutPaste(next, paste)).toBe('before  after')
  expect(withPasteInline('before  after', paste)).toBe(next)
  // Text typed since clamps the restore instead of losing the paste.
  expect(withPasteInline('short', paste)).toBe(`short${big}`)
})

test('a replacement paste counts the new text only', () => {
  const paste = scan('old text here', big)
  expect(paste?.text).toBe(big)
})

test('file names avoid collisions', () => {
  expect(pastedTextName([])).toBe('pasted-text.txt')
  expect(pastedTextName(['pasted-text.txt'])).toBe('pasted-text-2.txt')
  expect(pastedTextName(['Pasted-Text.txt', 'pasted-text-2.txt'])).toBe('pasted-text-3.txt')
})

test('the preview shows the first lines, clipped', () => {
  expect(pastePreview('one\ntwo\nthree')).toBe('one ⏎ two')
  expect(pastePreview('a'.repeat(100))).toBe(`${'a'.repeat(71)}…`)
})

test('short edits inside large existing text return null without false negatives near threshold', () => {
  const large = 'z'.repeat(LARGE_PASTE_BYTES * 2)
  expect(scan(large, `${large}x`)).toBeNull()
  expect(scan(large, `${large}${'y'.repeat(LARGE_PASTE_BYTES)}`)?.bytes).toBe(LARGE_PASTE_BYTES)
})
