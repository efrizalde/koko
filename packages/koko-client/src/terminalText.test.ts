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

test('mixed line endings normalize to one form', () => {
  expect(stripAnsi('one\r\ntwo\rthree\n')).toBe('one\ntwo\nthree\n')
})

test('sign-in output yields its link with no charset residue in the way', () => {
  const read = connectorLoginOutput()
  expect(read(btoa('\x1b(BOpen https://example.com/login \r\n'))).toBe('https://example.com/login')
})
