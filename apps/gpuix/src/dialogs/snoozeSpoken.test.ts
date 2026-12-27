import { expect, test } from 'bun:test'
import { snoozeSpoken } from './snoozeSpoken.ts'

const idle = { error: '', action: null } as const

test('snooze dialog speaks actions and the invalid time, and stays quiet idle', () => {
  expect(snoozeSpoken(idle)).toBe('')
  expect(snoozeSpoken({ ...idle, action: 'snooze' })).toBe('Snoozing the thread.')
  expect(snoozeSpoken({ ...idle, action: 'wake' })).toBe('Waking the thread.')
  expect(snoozeSpoken({ ...idle, error: 'That time could not be read' })).toBe('That time could not be read.')
  expect(snoozeSpoken({ error: 'That time could not be read. Try “45m”.', action: 'snooze' })).toBe('That time could not be read. Try “45m”.')
})
