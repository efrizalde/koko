import { expect, test } from 'bun:test'
import { CHIP_FONT_SIZE, CHIP_ICON_SIZE, CHIP_PAD, ICON_PAD, struckLabel, tokenText } from './token-text.ts'
import { CHIP_ICON_GAP, FONTS } from '../platform/fonts.ts'

test('a chip with an icon leads with the pad, one without does not', () => {
  const doc = tokenText('@a.ts and @b', [{ token: '@a.ts', label: 'a.ts', icon: '<svg/>' }, { token: '@b', label: 'b' }])
  expect(doc.text).toBe(`${ICON_PAD}a.ts and b`)
  expect(doc.spans.map(span => [span.start, span.end])).toEqual([[0, ICON_PAD.length + 4], [ICON_PAD.length + 9, ICON_PAD.length + 10]])
})

test('the pad reserves the room the icon needs on this OS', () => {
  expect(ICON_PAD.trim()).toBe('')
  expect(ICON_PAD.length).toBeGreaterThanOrEqual(2)
  // Off macOS the pad is the UI face's own spaces, so its width does not depend on the code face resolving.
  if (FONTS.uiSpaceAdvance !== null) {
    expect(CHIP_PAD.ui).toBe(true)
    expect(ICON_PAD.length * FONTS.uiSpaceAdvance * CHIP_FONT_SIZE).toBeGreaterThanOrEqual(CHIP_ICON_SIZE + CHIP_ICON_GAP)
  } else expect(ICON_PAD).toBe('  ')
})

test('plain text with no references short-circuits without altering source or creating spans', () => {
  const plain = 'Plain text with @unattached and $skill-like words'
  const doc = tokenText(plain, [])
  expect(doc).toEqual({ source: plain, text: plain, spans: [] })
})

test('a struck label strikes every character but spaces, and the chip still maps to its token', () => {
  expect(struckLabel('Fix login')).toBe('F\u0336i\u0336x\u0336 l\u0336o\u0336g\u0336i\u0336n\u0336')
  const doc = tokenText('see @Plan now', [{ token: '@Plan', label: struckLabel('Plan') }])
  expect(doc.text).toBe(`see ${struckLabel('Plan')} now`)
  expect(doc.spans).toEqual([{ sourceStart: 4, sourceEnd: 9, start: 4, end: 4 + struckLabel('Plan').length, token: '@Plan' }])
})

test('no chip is painted inside a fenced block, and the same token paints outside it', () => {
  const source = '```\n@a.ts $review\n```\n@a.ts ($review)'
  const doc = tokenText(source, [{ token: '@a.ts', label: 'a.ts' }, { token: '$review', label: 'review' }])
  expect(doc.spans.map(span => span.token)).toEqual(['@a.ts', '$review'])
  expect(doc.text).toBe('```\n@a.ts $review\n```\na.ts (review)')
})

test('an unclosed fence paints no chips to the end of the input', () => {
  const source = '@a.ts\n~~~\n@a.ts'
  const doc = tokenText(source, [{ token: '@a.ts', label: 'a.ts' }])
  expect(doc.spans).toHaveLength(1)
  expect(doc.text).toBe('a.ts\n~~~\n@a.ts')
})
