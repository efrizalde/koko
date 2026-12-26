import { expect, test } from 'bun:test'
import { terminalSheetSpoken } from './terminalSheetSpoken.ts'

test('terminal sheet spoken results', () => {
  const base = { title: 'Install Example', ready: false, exited: false, error: null, runKey: 'Enter' }
  expect(terminalSheetSpoken(base)).toBe('Opening the terminal for Install Example.')
  expect(terminalSheetSpoken({ ...base, ready: true })).toBe('Install Example. Press Enter to run it. Nothing runs until you do.')
  expect(terminalSheetSpoken({ ...base, ready: true, exited: true })).toBe('Done. Close the terminal and Koko checks again.')
  expect(terminalSheetSpoken({ ...base, error: 'No shell found.' })).toBe('Couldn’t open a terminal. No shell found.')
  expect(terminalSheetSpoken({ ...base, ready: true, exited: true, error: 'No shell found.' })).toBe('Couldn’t open a terminal. No shell found.')
})
