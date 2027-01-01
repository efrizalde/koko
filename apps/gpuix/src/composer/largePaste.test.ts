// Large pastes attach as a file; small ones and typing stay inline. The
// threshold counts UTF-8 bytes, and the undo puts the text back where it was.
import { expect, test } from 'bun:test'
import { LARGE_PASTE_BYTES, pasteLineCount, pastePreview, pastedTextName, restorePastedText, scanLargePaste, withPasteInline, withPasteToken, withoutPaste } from './largePaste.ts'
import { insertedRange } from './secretCatcher.ts'

const big = 'x'.repeat(LARGE_PASTE_BYTES)
const scan = (before: string, next: string) => scanLargePaste(next, insertedRange(before, next))

test('a paste at the threshold converts, one byte under does not', () => {
  expect(scan('', big)?.bytes).toBe(LARGE_PASTE_BYTES)
  expect(scan('', 'x'.repeat(LARGE_PASTE_BYTES - 1))).toBeNull()
  expect(scan('hello', 'hello world')).toBeNull()
  expect(scan('hello world', 'hello')).toBeNull()
})

test('the paste-inline shortcut never converts, however large', () => {
  expect(scanLargePaste(big, { start: 0, end: big.length }, true)).toBeNull()
  expect(scanLargePaste(big, { start: 0, end: big.length }, false)?.bytes).toBe(LARGE_PASTE_BYTES)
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

test('a converted paste leaves an inline chip at its place and restores the text on undo', () => {
  const next = `before ${big} after`
  const paste = scan('before  after', next)!
  const placed = withPasteToken(next, paste, '@pasted1')
  expect(placed.text).toBe('before @pasted1 after')
  expect(placed.edit).toEqual({ at: 7, replacement: '@pasted1', token: '@pasted1' })
  expect(restorePastedText(placed.text, paste, placed.edit)).toBe(next)
  // A paste at the end carries a trailing space so the caret leaves the `@` query.
  const atEnd = withPasteToken(big, scan('', big)!, '@pasted1')
  expect(atEnd.text).toBe('@pasted1 ')
  expect(atEnd.edit.replacement).toBe('@pasted1 ')
  expect(restorePastedText(atEnd.text, scan('', big)!, atEnd.edit)).toBe(big)
  // Beside words with no spaces, the chip keeps boundaries of its own.
  const joined = withPasteToken(`foo${big}bar`, scan('foobar', `foo${big}bar`)!, '@pasted2')
  expect(joined.text).toBe('foo @pasted2 bar')
  expect(restorePastedText(joined.text, scan('foobar', `foo${big}bar`)!, joined.edit)).toBe(`foo${big}bar`)
  // Text typed before the chip leaves the token found and put back.
  expect(restorePastedText(`note: ${placed.text}`, paste, placed.edit)).toContain(big)
})

test('a typical long log paste (about 10 KB, 160 lines) converts', () => {
  const log = Array.from({ length: 160 }, (_, i) => `${String(i + 1).padStart(4, '0')}: The quick brown fox jumps over the lazy dog near river.`).join('\n')
  expect(new TextEncoder().encode(log).length).toBeGreaterThan(LARGE_PASTE_BYTES)
  expect(scan('', log)?.bytes).toBe(new TextEncoder().encode(log).length)
})

test('file names avoid collisions', () => {
  expect(pastedTextName([])).toBe('pasted-text.txt')
  expect(pastedTextName(['pasted-text.txt'])).toBe('pasted-text-2.txt')
  expect(pastedTextName(['Pasted-Text.txt', 'pasted-text-2.txt'])).toBe('pasted-text-3.txt')
})

test('the preview shows the first lines, clipped', () => {
  expect(pastePreview('one\ntwo\nthree')).toBe('one ⏎ two')
  expect(pastePreview('a'.repeat(100))).toBe(`${'a'.repeat(71)}…`)
  expect(pastePreview('\n\nfirst\nsecond\nthird')).toBe('first ⏎ second')
  expect(pastePreview('\n  \n')).toBe('')
})

test('the notice counts lines, not line breaks, and previews Windows text without carriage returns', () => {
  expect(pasteLineCount('one')).toBe(1)
  expect(pasteLineCount('one\ntwo\n')).toBe(2)
  expect(pasteLineCount('one\r\ntwo\r\n')).toBe(2)
  expect(pasteLineCount('one\n\n')).toBe(2)
  expect(pastePreview('one\r\ntwo\r\nthree')).toBe('one ⏎ two')
})

test('short edits inside large existing text return null without false negatives near threshold', () => {
  const large = 'z'.repeat(LARGE_PASTE_BYTES * 2)
  expect(scan(large, `${large}x`)).toBeNull()
  expect(scan(large, `${large}${'y'.repeat(LARGE_PASTE_BYTES)}`)?.bytes).toBe(LARGE_PASTE_BYTES)
})

test('undo after earlier edits finds the right paste, including repeated mentions', () => {
  const prefix = 'a'.repeat(80) + ' '
  const paste = scan(prefix, prefix + big)!
  const { edit } = withPasteToken(prefix + big, paste, '@pasted1')
  expect(restorePastedText('@pasted10 @pasted1 and @pasted1', paste, edit)).toBe('@pasted10 ' + big + ' and ' + big)
  expect(restorePastedText('@pasted2 @pasted1', paste, edit)).toBe('@pasted2 ' + big)
})

test('a long paste inside a code fence stays literal', () => {
  expect(scan('~~~\n\n~~~', '~~~\n' + big + '\n~~~')).toBeNull()
  expect(scan('~~~\n', '~~~\n' + big)).toBeNull()
})
