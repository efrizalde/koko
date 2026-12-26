import { expect, test } from 'bun:test'
import { scheduleActionSpoken } from './scheduleActionSpoken.ts'

test('schedule action spoken results', () => {
  expect(scheduleActionSpoken(null)).toBe('')
  expect(scheduleActionSpoken({ kind: 'run', name: 'Morning brief' })).toBe('Running Morning brief now.')
  expect(scheduleActionSpoken({ kind: 'pause', name: 'Morning brief' })).toBe('Pausing Morning brief.')
  expect(scheduleActionSpoken({ kind: 'resume', name: 'Morning brief' })).toBe('Resuming Morning brief.')
  expect(scheduleActionSpoken({ kind: 'delete', name: 'Morning brief' })).toBe('Deleting Morning brief.')
  expect(scheduleActionSpoken({ kind: 'pause', name: 'Morning brief', landed: true })).toBe('Morning brief paused.')
  expect(scheduleActionSpoken({ kind: 'resume', name: 'Morning brief', landed: true })).toBe('Morning brief resumed.')
  expect(scheduleActionSpoken({ kind: 'run', name: 'Morning brief', landed: true })).toBe('')
  expect(scheduleActionSpoken({ kind: 'delete', name: 'Morning brief', landed: true })).toBe('')
})
