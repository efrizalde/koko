import { expect, test } from 'bun:test'
import { listKey } from './homes.ts'
import { openScheduleAction, scheduleActionSpoken } from './scheduleActionSpoken.ts'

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

test('schedule action stays with its holder', () => {
  const action = { kind: 'pause' as const, name: 'Morning brief', key: listKey('fedora', 'morning'), landed: true }
  expect(openScheduleAction(action, listKey('fedora', 'morning'))).toBe(action)
  expect(openScheduleAction(action, listKey('studio', 'morning'))).toBeNull()
  expect(openScheduleAction(action, listKey('', 'morning'))).toBeNull()
})
