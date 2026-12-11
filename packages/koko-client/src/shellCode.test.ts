import { expect, test } from 'bun:test'
import { isMultiLineCommand, isShellLanguage, terminalInputText } from './shellCode.ts'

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
})
