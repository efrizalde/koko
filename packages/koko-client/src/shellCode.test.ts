import { expect, test } from 'bun:test'
import { isMultiLineCommand, isShellLanguage, suggestedCommandText, terminalInputText } from './shellCode.ts'

test('shell tags qualify, case and trailing words aside', () => {
  for (const tag of ['sh', 'bash', 'zsh', 'shell', 'shellscript', 'BASH', ' bash ', 'bash title="x"']) expect(isShellLanguage(tag)).toBe(true)
})

test('non-shell and mixed-content tags never qualify', () => {
  for (const tag of ['', undefined, 'console', 'fish', 'powershell', 'cmd', 'python', 'diff', 'mermaid', 'shells']) expect(isShellLanguage(tag)).toBe(false)
})

test('terminal input adds only a missing trailing newline', () => {
  expect(terminalInputText('ls -la')).toBe('ls -la\n')
  expect(terminalInputText('ls -la\n')).toBe('ls -la\n')
  expect(terminalInputText('a\nb')).toBe('a\nb\n')
  expect(terminalInputText('')).toBe('\n')
})

test('multi-line means a second command line, not a trailing newline', () => {
  expect(isMultiLineCommand('ls')).toBe(false)
  expect(isMultiLineCommand('ls\n')).toBe(false)
  expect(isMultiLineCommand('ls\npwd')).toBe(true)
  expect(isMultiLineCommand('ls\npwd\n')).toBe(true)
  expect(isMultiLineCommand('for i in 1 2; do\n  echo $i\ndone')).toBe(true)
  // A carriage return is Enter in a terminal, so it separates commands too.
  expect(isMultiLineCommand('ls\rpwd')).toBe(true)
  expect(isMultiLineCommand('ls\r\npwd')).toBe(true)
  expect(isMultiLineCommand('ls\r')).toBe(false)
  expect(isMultiLineCommand('ls\r\n')).toBe(false)
})

test('a suggested command inserts as one editable line, never with a trailing newline', () => {
  expect(suggestedCommandText('git status')).toBe('git status')
  expect(suggestedCommandText('git status\n')).toBe('git status')
  expect(suggestedCommandText('  ls -la  ')).toBe('ls -la')
})

test('a suggested command cannot carry escapes or control characters to the prompt', () => {
  expect(suggestedCommandText('\x1b[31mrm -rf x\x1b[0m')).toBe('rm -rf x')
  expect(suggestedCommandText('\x1b(Bgit status\x1b)0')).toBe('git status')
  expect(suggestedCommandText('echo (B)')).toBe('echo (B)')
  expect(suggestedCommandText('echo hi\x07\x03')).toBe('echo hi')
  expect(suggestedCommandText('echo\thi')).toBe('echo hi')
})

test('multi-line or empty suggestions are refused, not joined or run', () => {
  expect(suggestedCommandText('ls\npwd')).toBeNull()
  expect(suggestedCommandText('for i in 1 2; do\n  echo $i\ndone')).toBeNull()
  expect(suggestedCommandText('  \n')).toBeNull()
  expect(suggestedCommandText('\x1b[31m\x1b[0m')).toBeNull()
})
