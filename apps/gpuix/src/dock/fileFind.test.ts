import { expect, test } from 'bun:test'
import { expandReplacement, findMatches, offsetOfLine, parseGoToLine, replaceAllText, type FindOptions } from './fileFind.ts'

const plain: FindOptions = { caseSensitive: false, wholeWord: false, regex: false }

test('case, whole word, and regex options combine', () => {
  const text = 'Cat cat scatter CAT'
  expect(findMatches(text, 'cat', plain).matches).toHaveLength(4)
  expect(findMatches(text, 'cat', { ...plain, caseSensitive: true }).matches.map((m) => m.start)).toEqual([4, 9])
  expect(findMatches(text, 'cat', { ...plain, wholeWord: true }).matches).toHaveLength(3)
  expect(findMatches(text, 'c.t', { ...plain, regex: true }).matches).toHaveLength(4)
  expect(findMatches('a1 b22', '[a-z](\\d+)', { caseSensitive: true, wholeWord: true, regex: true }).matches).toHaveLength(2)
})

test('an invalid pattern says so, and zero-width matches terminate', () => {
  expect(findMatches('abc', '(', { ...plain, regex: true })).toEqual({ matches: [], error: 'Bad pattern' })
  expect(findMatches('ab', 'x*', { ...plain, regex: true }).matches).toHaveLength(3)
  expect(findMatches('aaaa', 'aa', plain, 1).matches).toHaveLength(1)
})

test('zero-width matches step over astral characters whole', () => {
  const regex: FindOptions = { ...plain, regex: true }
  expect(findMatches('a😀b', 'x*', regex).matches.map((m) => m.start)).toEqual([0, 1, 3, 4])
  expect(replaceAllText('a😀b', 'x*', '-', regex)).toEqual({ text: '-a-😀-b-', count: 4, error: null })
})

test('replace all expands capture references only in regex mode', () => {
  expect(replaceAllText('foo1 foo2', 'foo(\\d)', 'bar$1', { ...plain, regex: true })).toEqual({ text: 'bar1 bar2', count: 2, error: null })
  expect(replaceAllText('a a', 'a', '$1', plain).text).toBe('$1 $1')
  const match = findMatches('key=val', '(\\w+)=(\\w+)', { ...plain, regex: true }).matches[0]!
  expect(expandReplacement('$2:$1 $$ $&', match, 'key=val', true)).toBe('val:key $ key=val')
  expect(expandReplacement('cost $0 and $00, not $9', match, 'key=val', true)).toBe('cost $0 and $00, not $9')
})

test('go to line accepts line, column, relative, and percent forms', () => {
  expect(parseGoToLine('42', 100, 10)).toEqual({ line: 42, column: 1 })
  expect(parseGoToLine('42:7', 100, 10)).toEqual({ line: 42, column: 7 })
  expect(parseGoToLine('+5', 100, 10)).toEqual({ line: 15, column: 1 })
  expect(parseGoToLine('-3', 100, 10)).toEqual({ line: 7, column: 1 })
  expect(parseGoToLine('50%', 100, 10)).toEqual({ line: 50, column: 1 })
  expect(parseGoToLine('0%', 100, 10)).toEqual({ line: 1, column: 1 })
})

test('go to line rejects out-of-range entries with the valid range', () => {
  for (const entry of ['0', '101', '-20', '+200', '101%', 'abc', '']) {
    expect(parseGoToLine(entry, 100, 10)).toEqual({ error: 'Line 1 to 100' })
  }
})

test('a line and column becomes a clamped offset', () => {
  expect(offsetOfLine('ab\ncde\nf', 2, 2)).toBe(4)
  expect(offsetOfLine('ab\ncde\nf', 2, 99)).toBe(6)
  expect(offsetOfLine('ab\ncde\nf', 3, 1)).toBe(7)
})
