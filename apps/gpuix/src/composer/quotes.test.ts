// Citation chips: capping, attribution on send, and the jump-back query.
import { expect, test } from 'bun:test'
import { capQuoteText, makeQuote, MAX_QUOTE_CHARS, quoteJumpQuery, quoteParts, quotePreview, quoteSourceLabel, serializeQuote } from './quotes.ts'

test('a short selection is kept whole and trimmed', () => {
  expect(capQuoteText('  hello\nworld  ')).toEqual({ text: 'hello\nworld', truncated: false })
})

test('a very long selection is capped and says so', () => {
  const capped = capQuoteText('x'.repeat(MAX_QUOTE_CHARS + 500))
  expect(capped.truncated).toBe(true)
  expect(capped.text.length).toBe(MAX_QUOTE_CHARS)
})

test('an empty selection makes no quote', () => {
  expect(makeQuote('q1', '   \n ', 'thread-1' as never, 3)).toBeNull()
  expect(makeQuote('q1', 'a claim', 'thread-1' as never, 3)).toMatchObject({ text: 'a claim', sourceSeq: 3, comment: '' })
})

test('the chip preview is the first non-empty line, clipped', () => {
  expect(quotePreview('\n\nfirst line\nsecond')).toBe('first line')
  expect(quotePreview('a'.repeat(100))).toBe(`${'a'.repeat(63)}…`)
})

test('the jump query is one capped line', () => {
  expect(quoteJumpQuery('first\nsecond')).toBe('first')
  expect(quoteJumpQuery('b'.repeat(120)).length).toBe(80)
})

test('a sent quote is attributed and blockquoted, comment outside the quote', () => {
  const quote = makeQuote('q1', 'the cache is warm\nso this is fast', 'thread-1' as never, 7)!
  quote.comment = 'this claim is wrong because the cache is cold'
  expect(serializeQuote(quote)).toBe([
    "Quoting the assistant's earlier reply:",
    '> the cache is warm',
    '> so this is fast',
    '',
    'this claim is wrong because the cache is cold',
  ].join('\n'))
})

test('a truncated quote names the truncation when sent', () => {
  const quote = makeQuote('q1', 'y'.repeat(MAX_QUOTE_CHARS + 10), 'thread-1' as never, 7)!
  expect(serializeQuote(quote).startsWith("Quoting part of the assistant's earlier reply (selection truncated):")).toBe(true)
})

test('quote parts lead the message as one text part; none when empty', () => {
  expect(quoteParts([])).toEqual([])
  const a = makeQuote('q1', 'one', 'thread-1' as never, 1)!
  const b = makeQuote('q2', 'two', 'thread-1' as never, 2)!
  const parts = quoteParts([a, b])
  expect(parts).toHaveLength(1)
  expect(parts[0]).toMatchObject({ type: 'text' })
  expect((parts[0] as { text: string }).text).toContain('> one')
  expect((parts[0] as { text: string }).text).toContain('> two')
})

test('a quote from the user\'s own message says so, on the chip and when sent', () => {
  const quote = makeQuote('q1', 'use the warm cache', 'thread-1' as never, 3, 'user')!
  expect(quote.role).toBe('user')
  expect(quoteSourceLabel(quote)).toBe('Your message')
  expect(serializeQuote(quote)).toBe(['Quoting my own earlier message:', '> use the warm cache'].join('\n'))
})

test('a quote saved before roles existed still reads as the assistant\'s', () => {
  const quote = makeQuote('q1', 'the cache is warm', 'thread-1' as never, 3)!
  delete quote.role
  expect(serializeQuote(quote).startsWith("Quoting the assistant's earlier reply:")).toBe(true)
})
