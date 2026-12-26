import { expect, test } from 'bun:test'
import { forkSheetSpoken } from './forkSheetSpoken.ts'

const idle = { action: null, writing: false, checkingAgents: null, asking: null, noteReady: false }

test('fork sheet speaks its waits and running action, and stays quiet idle', () => {
  expect(forkSheetSpoken(idle)).toBe('')
  expect(forkSheetSpoken({ ...idle, writing: true })).toBe('Writing the hand-off note.')
  expect(forkSheetSpoken({ ...idle, writing: true, checkingAgents: 'Studio', asking: 'Studio' }))
    .toBe('Writing the hand-off note. Checking which agents Studio has. Asking Studio where it keeps projects.')
  expect(forkSheetSpoken({ ...idle, noteReady: true })).toBe('Hand-off note ready.')
  expect(forkSheetSpoken({ ...idle, writing: true, noteReady: true })).toBe('Writing the hand-off note.')
  expect(forkSheetSpoken({ ...idle, action: 'Forking the thread to Studio.', noteReady: true })).toBe('Forking the thread to Studio.')
  expect(forkSheetSpoken({ ...idle, action: 'Moving the thread to Studio.' })).toBe('Moving the thread to Studio.')
})
