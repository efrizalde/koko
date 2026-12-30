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
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
  expect(quotePreview(`${'a'.repeat(62)}${family}tail`)).toBe(`${'a'.repeat(62)}${family}…`)
  expect(quotePreview(`${'a'.repeat(63)}${family}tail`)).toBe(`${'a'.repeat(63)}…`)
})

test('the jump query is one capped line', () => {
  expect(quoteJumpQuery('first\nsecond')).toBe('first')
  expect(quoteJumpQuery('b'.repeat(120)).length).toBe(80)
  expect(quoteJumpQuery(`${'b'.repeat(79)}\u{1F600}tail`)).toBe(`${'b'.repeat(79)}\u{1F600}`)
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

import { makeFileQuote } from './quotes.ts'

test('a file line quote names path and range, fenced in the file language, no note needed', () => {
  const quote = makeFileQuote('q1', 'thread-1' as never, { path: 'src/a.ts', startLine: 3, endLine: 4, root: 'thread' }, 'const x = 1\n  return x')!
  expect(quoteSourceLabel(quote)).toBe('src/a.ts:3-4')
  expect(serializeQuote(quote)).toBe([
    'Quoting `src/a.ts#L3-L4` (lines 3-4):',
    '```typescript',
    'const x = 1',
    '  return x',
    '```',
  ].join('\n'))
})

test('a single-line file quote with a comment puts the comment after the fence', () => {
  const quote = makeFileQuote('q1', 'thread-1' as never, { path: 'lib.rs', startLine: 7, endLine: 7, root: 'project' }, 'let y = 2;')!
  quote.comment = 'why not a const?'
  expect(quoteSourceLabel(quote)).toBe('lib.rs:7')
  expect(serializeQuote(quote)).toContain('Quoting `lib.rs#L7` (line 7):\n```rust\nlet y = 2;\n```\n\nwhy not a const?')
})

test('a large file selection is capped with a visible truncation note', () => {
  const many = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n')
  const quote = makeFileQuote('q1', 'thread-1' as never, { path: 'big.py', startLine: 1, endLine: 300, root: 'thread' }, many)!
  expect(quote.truncated).toBe(true)
  expect(quote.file!.endLine).toBe(200)
  expect(quoteSourceLabel(quote)).toContain('truncated')
  expect(serializeQuote(quote)).toContain('(selection truncated)')
})

test('backticks in the excerpt cannot close the fence early', () => {
  const quote = makeFileQuote('q1', 'thread-1' as never, { path: 'a.md', startLine: 1, endLine: 3, root: 'thread' }, '```\ncode\n```')!
  expect(serializeQuote(quote)).toContain('````markdown\n```\ncode\n```\n````')
})

test('a blank file selection makes no quote', () => {
  expect(makeFileQuote('q1', 'thread-1' as never, { path: 'a.ts', startLine: 1, endLine: 2, root: 'thread' }, '  \n ')).toBeNull()
})

import { makeTerminalQuote } from './quotes.ts'
test('a terminal quote carries cwd, last command and exit code, blockquoted, ask as comment', () => {
  const quote = makeTerminalQuote('q1', 'thread-1' as never, { intent: 'explain', cwd: '/work/app', command: 'bun test', exitCode: 1 }, 'error: boom\n  at x')!
  expect(quoteSourceLabel(quote)).toBe('Terminal · exit 1')
  expect(serializeQuote(quote)).toBe([
    'Terminal output I selected:',
    'Working directory: /work/app',
    'Last recorded command in that terminal: bun test',
    'Exit code: 1',
    '',
    '> error: boom',
    '>   at x',
    '',
    'Explain this terminal output: what happened, and what I should do next.',
  ].join('\n'))
})
test('an oversized terminal selection is capped and names how much was omitted', () => {
  const quote = makeTerminalQuote('q1', 'thread-1' as never, { intent: 'fix', cwd: '/w' }, 'y'.repeat(MAX_QUOTE_CHARS + 250))!
  expect(quote.truncated).toBe(true)
  expect(quote.terminal!.omittedChars).toBe(250)
  expect(serializeQuote(quote)).toContain('Selection truncated: 250 characters omitted.')
  const oneOver = makeTerminalQuote('q2', 'thread-1' as never, { intent: 'fix', cwd: '/w' }, 'y'.repeat(MAX_QUOTE_CHARS + 1))!
  expect(oneOver.terminal!.omittedChars).toBe(1)
  expect(serializeQuote(oneOver)).toContain('Selection truncated: 1 character omitted.')
  expect(quote.comment).toContain('```sh')
  expect(quote.comment).toContain('do not run anything')
  expect(quoteSourceLabel(quote)).toBe('Terminal · truncated')
})
test('a blank terminal selection makes no quote; unknown exit stays out', () => {
  expect(makeTerminalQuote('q1', 'thread-1' as never, { intent: 'explain', cwd: '/w' }, '  \n ')).toBeNull()
  const quote = makeTerminalQuote('q1', 'thread-1' as never, { intent: 'explain', cwd: '/w', exitCode: null }, 'hi')!
  expect(serializeQuote(quote)).not.toContain('Exit code')
})

test('the cap never cuts a character in half', () => {
  const straddle = capQuoteText('x'.repeat(MAX_QUOTE_CHARS - 1) + '\u{1F600}tail')
  expect(straddle.truncated).toBe(true)
  expect(straddle.text.length).toBe(MAX_QUOTE_CHARS - 1)
  expect(straddle.text.endsWith('x')).toBe(true)
  const exact = capQuoteText('x'.repeat(MAX_QUOTE_CHARS - 2) + '\u{1F600}tail')
  expect(exact.truncated).toBe(true)
  expect(exact.text.length).toBe(MAX_QUOTE_CHARS)
  expect(exact.text.endsWith('\u{1F600}')).toBe(true)
})

test('a terminal quote counts the whole left out character as omitted', () => {
  const quote = makeTerminalQuote('q1', 'thread-1' as never, { intent: 'fix', cwd: '/w' }, 'x'.repeat(MAX_QUOTE_CHARS - 1) + '\u{1F600}tail')!
  expect(quote.truncated).toBe(true)
  expect(quote.text.length).toBe(MAX_QUOTE_CHARS - 1)
  expect(quote.terminal!.omittedChars).toBe(6)
})
