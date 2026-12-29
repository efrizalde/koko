import { expect, test } from 'bun:test'
import { connectorLoginOutput } from './connectorLogin.ts'
import { stripAnsi } from './terminalText.ts'

test('charset designations are removed whole, with no stray final letter', () => {
  expect(stripAnsi('\x1b(Bhello\x1b)0 world\x1b*B!\x1b#8\x1b%G')).toBe('hello world!')
})

test('colour, cursor, and title sequences strip as before; plain text is untouched', () => {
  expect(stripAnsi('\x1b[31mred\x1b[0m\x1b[2K\x1b]0;title\x07plain')).toBe('redplain')
  expect(stripAnsi('(B) and )0 stay')).toBe('(B) and )0 stay')
})

test('string sequences are removed whole, payload and all', () => {
  // APC (a graphics payload), DCS, PM and SOS carry data between the
  // introducer and the string terminator; none of it is display text.
  expect(stripAnsi('\x1b_Gi=31,s=10;AAAA\x1b\\hello')).toBe('hello')
  expect(stripAnsi('\x1bPz$r\x1b\\hello\x1b^note\x1b\\ world\x1bXsos\x1b\\!')).toBe('hello world!')
  expect(stripAnsi('a\x1b7b\x1b=c')).toBe('abc')
})

test('a sequence cut off by the end of the text leaves nothing behind', () => {
  expect(stripAnsi('hello\x1b]0;title')).toBe('hello')
  expect(stripAnsi('hello\x1b_Gi=31;AAAA')).toBe('hello')
  expect(stripAnsi('hello\x1b[31')).toBe('hello')
  expect(stripAnsi('hello\x1b(')).toBe('hello')
  expect(stripAnsi('hello\x1b')).toBe('hello')
  // A string the next escape interrupts ends there; the escape still strips.
  expect(stripAnsi('\x1b_Gi=31;AAAA\x1b[31mred\x1b[0m')).toBe('red')
  // A cut-off sequence takes nothing from the lines after it.
  expect(stripAnsi('hello\x1b]0;title\nreal line\n')).toBe('hello\nreal line\n')
  expect(stripAnsi('hello\x1b[31\nreal line')).toBe('hello\nreal line')
})

test('mixed line endings normalize to one form', () => {
  expect(stripAnsi('one\r\ntwo\rthree\n')).toBe('one\ntwo\nthree\n')
})

test('sign-in output yields its link with no charset residue in the way', () => {
  const read = connectorLoginOutput()
  expect(read(btoa('\x1b(BOpen https://example.com/login \r\n'))).toBe('https://example.com/login')
})
