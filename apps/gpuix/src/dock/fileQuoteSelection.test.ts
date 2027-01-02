// File line selection (#411): editor offsets and read-only selected text both
// resolve to whole lines with an exact range.
import { expect, test } from 'bun:test'
import { editorLineSelection, previewLineSelection } from './fileQuoteSelection.ts'

const TEXT = 'one\ntwo\nthree\nfour'

test('a partial-line editor selection quotes the whole lines touched', () => {
  expect(editorLineSelection(TEXT, 5, 12)).toEqual({ startLine: 2, endLine: 3, text: 'two\nthree' })
})

test('a selection ending at a line start leaves that line out', () => {
  expect(editorLineSelection(TEXT, 0, 4)).toEqual({ startLine: 1, endLine: 1, text: 'one' })
})

test('a collapsed or blank editor selection quotes nothing', () => {
  expect(editorLineSelection(TEXT, 3, 3)).toBeNull()
  expect(editorLineSelection('a\n\nb', 2, 3)).toBeNull()
})

test('a read-only selection matches its lines inside the chunk', () => {
  expect(previewLineSelection(TEXT, 'two\nthree', 0, 4, 3)).toEqual({ startLine: 2, endLine: 3, text: 'two\nthree' })
})

test('repeated lines resolve to the occurrence nearest the pointer', () => {
  const repeated = 'x\nsame\ny\nsame\nz'
  expect(previewLineSelection(repeated, 'same', 0, 5, 4)?.startLine).toBe(4)
  expect(previewLineSelection(repeated, 'same', 0, 5, 2)?.startLine).toBe(2)
})

test('a repeated block resolves to the occurrence the pointer is inside', () => {
  const repeated = 'same\nblock\nsame\nblock'
  // Pointer released on the first line of the second block, as when dragging up.
  expect(previewLineSelection(repeated, 'same\nblock', 0, 4, 3)).toEqual({ startLine: 3, endLine: 4, text: 'same\nblock' })
  expect(previewLineSelection(repeated, 'same\nblock', 0, 4, 1)?.startLine).toBe(1)
})

test('a selection outside the chunk or blank quotes nothing', () => {
  expect(previewLineSelection(TEXT, 'four', 0, 2, 1)).toBeNull()
  expect(previewLineSelection(TEXT, '  ', 0, 4, 1)).toBeNull()
})

test('lines quoted from a CRLF file carry no carriage returns', () => {
  const crlf = 'one\r\ntwo\r\nthree\r\nfour'
  expect(editorLineSelection(crlf, 6, 12)).toEqual({ startLine: 2, endLine: 3, text: 'two\nthree' })
  expect(previewLineSelection(crlf, 'two\r\nthree', 0, 4, 3)).toEqual({ startLine: 2, endLine: 3, text: 'two\nthree' })
})
