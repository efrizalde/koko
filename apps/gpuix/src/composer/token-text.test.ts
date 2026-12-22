import { expect, test } from 'bun:test'
import { CHIP_FONT_SIZE, CHIP_ICON_SIZE, CHIP_PAD, ICON_PAD, editTokenText, struckLabel, tokenText, tokenSourceOffset, type TokenReference, type TokenText } from './token-text.ts'
import { CHIP_ICON_GAP, FONTS } from '../platform/fonts.ts'
import { fencedCodeRanges } from '../../../../packages/koko-client/src/composerTokens.ts'
import { textEdit } from '../notes/rich-text.ts'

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

/** The original per-character scan, kept as the semantic reference for the cursor search. */
function referenceTokenText(source: string, references: readonly TokenReference[]): TokenText {
  if (references.length === 0) return { source, text: source, spans: [] }
  const result: TokenText = { source, text: '', spans: [] }
  const refs = references.filter(r => r.token && r.label).sort((a, b) => b.token.length - a.token.length)
  const fences = fencedCodeRanges(source)
  let plainStart = 0
  for (let at = 0; at < source.length;) {
    const fence = fences.find(range => at >= range.start && at < range.end)
    if (fence) { at = fence.end; continue }
    if (at && !/\s|[([{"'“‘]/.test(source[at - 1]!)) { at++; continue }
    const ref = refs.find(r => source.startsWith(r.token, at) && (at + r.token.length === source.length || /\s|[.,!?;:)\]}"'”’]/.test(source[at + r.token.length]!)) && !fences.some(range => at < range.end && at + r.token.length > range.start))
    if (!ref) { at++; continue }
    result.text += source.slice(plainStart, at)
    const start = result.text.length
    result.text += (ref.icon ? ICON_PAD : '') + ref.label
    result.spans.push({ sourceStart: at, sourceEnd: at + ref.token.length, start, end: result.text.length, token: ref.token })
    at += ref.token.length
    plainStart = at
  }
  result.text += source.slice(plainStart)
  return result
}

test('repeated start characters and an absent start stay exact without rescanning the suffix', () => {
  // One frequent start character that never forms a token and another absent one used to make
  // each occurrence search the rest of the source again.
  const source = `${'@'.repeat(20_000)} @match ${'@'.repeat(20_000)}`
  const refs = [{ token: '@match', label: 'match' }, { token: '!missing', label: 'missing' }]
  const started = performance.now()
  const doc = tokenText(source, refs)
  expect(performance.now() - started).toBeLessThan(500)
  expect(doc.spans).toEqual([{ sourceStart: 20_001, sourceEnd: 20_007, start: 20_001, end: 20_006, token: '@match' }])
  expect(doc.text).toBe(`${'@'.repeat(20_000)} match ${'@'.repeat(20_000)}`)
})

test('editTokenText matches the display diff for typing at the end, deleting, emoji and chips', () => {
  const references: TokenReference[] = [
    { token: '@a.ts', label: 'a.ts', icon: '<svg/>' },
    { token: '$review', label: 'review' },
  ]
  const reference = (doc: TokenText, displayed: string) => {
    const edit = textEdit(doc.text, displayed)
    const start = tokenSourceOffset(doc, edit.start), end = tokenSourceOffset(doc, edit.end, true)
    return { value: doc.source.slice(0, start) + edit.text + doc.source.slice(end), caret: start + edit.text.length }
  }
  const docs = [
    tokenText('see @a.ts and $review now', references),
    tokenText('emoji 👍🏽 @a.ts tail', references),
    tokenText('tail $review', references),
  ]
  for (const doc of docs) {
    for (const displayed of [
      `${doc.text}x`,
      doc.text,
      doc.text.slice(0, -1),
      doc.text.slice(0, Math.max(0, doc.text.length - 2)),
      `${doc.text}😀`,
      `x${doc.text}`,
      doc.text.slice(0, 1) + '中' + doc.text.slice(2),
    ]) {
      expect(editTokenText(doc, displayed), displayed).toEqual(reference(doc, displayed))
    }
  }
  // Ending on a high surrogate must not split the pair.
  const emojiDoc = tokenText('a @a.ts 👍', references)
  for (const displayed of [`${emojiDoc.text}`, emojiDoc.text.slice(0, -1), emojiDoc.text + '🏽']) {
    expect(editTokenText(emojiDoc, displayed), displayed).toEqual(reference(emojiDoc, displayed))
  }
})

test('the cursor search matches the per-character reference on random sources, boundaries, fences and shared prefixes', () => {
  const refs: TokenReference[] = [
    { token: '@a.ts', label: 'a.ts', icon: '<svg/>' },
    { token: '@a', label: 'a' },
    { token: '$review', label: 'review' },
    { token: '@', label: 'at' },
    { token: '“q”', label: 'quote' },
  ]
  const pieces = ['@a.ts', '@a', '$review', '@', '“q”', ' ', '\n', 'x', '(', ')', '.', ',', '```\n', '~~~\n', 'é']
  let seed = 17
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
  for (let i = 0; i < 500; i++) {
    const source = Array.from({ length: rand(30) }, () => pieces[rand(pieces.length)]).join('')
    expect(tokenText(source, refs), source).toEqual(referenceTokenText(source, refs))
  }
})

test('the same source and references reuse the last projection, a change rescans', () => {
  const refs = [{ token: '@a.ts', label: 'a.ts' }]
  const first = tokenText('see @a.ts now', refs)
  expect(tokenText('see @a.ts now', refs)).toBe(first)
  expect(tokenText('see @a.ts later', refs)).not.toBe(first)
  expect(tokenText('see @a.ts later', [{ token: '@a.ts', label: 'a.ts' }]).spans).toEqual(first.spans)
})
