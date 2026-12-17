import { describe, expect, test } from 'bun:test'
import { cleanSelectionCopy, cleanedBoundaryCopy } from './selectionCopy.ts'

describe('selection copy at a block boundary', () => {
  test('a paragraph before a heading, callout, or details block copies alone', () => {
    expect(cleanSelectionCopy('Warm the cache first.\n\n## ')).toBe('Warm the cache first.')
    expect(cleanSelectionCopy('Warm the cache first.\n\n> [!NOTE]')).toBe('Warm the cache first.')
    expect(cleanSelectionCopy('Warm the cache first.\n\n<details>\n')).toBe('Warm the cache first.')
    expect(cleanSelectionCopy('Warm the cache first.\n\n<details><summary></summary>')).toBe('Warm the cache first.')
  })

  test('a selection spanning blocks keeps every covered block', () => {
    const spanning = 'First paragraph.\n\nSecond paragraph.'
    expect(cleanSelectionCopy(spanning)).toBe(spanning)
    const withHeading = 'First paragraph.\n\n## Details\n\nSecond paragraph.'
    expect(cleanSelectionCopy(withHeading)).toBe(withHeading)
  })

  test('ordinary trailing text and whole messages are unchanged', () => {
    expect(cleanSelectionCopy('Ends with a hash #')).toBe('Ends with a hash #')
    expect(cleanSelectionCopy('## Title\n\nBody.')).toBe('## Title\n\nBody.')
    expect(cleanSelectionCopy('One line')).toBe('One line')
  })
  test('only a boundary-carrying selection asks the caller to copy instead of the native copy', () => {
    expect(cleanedBoundaryCopy('Warm the cache first.\n\n## ')).toBe('Warm the cache first.')
    expect(cleanedBoundaryCopy('Warm the cache first.\n\n> [!NOTE]')).toBe('Warm the cache first.')
    expect(cleanedBoundaryCopy('Warm the cache first.\n\n<details>\n')).toBe('Warm the cache first.')
    expect(cleanedBoundaryCopy('First paragraph.\n\nSecond paragraph.')).toBeNull()
    expect(cleanedBoundaryCopy('## Title\n\nBody.')).toBeNull()
    expect(cleanedBoundaryCopy(null)).toBeNull()
  })
})
