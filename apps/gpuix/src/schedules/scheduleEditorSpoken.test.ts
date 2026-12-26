import { expect, test } from 'bun:test'
import { scheduleEditorSpoken } from './scheduleEditorSpoken.ts'

test('schedule editor spoken results', () => {
  expect(scheduleEditorSpoken(null)).toBe('')
  expect(scheduleEditorSpoken({ kind: 'save', name: 'Morning brief' })).toBe('Saving Morning brief.')
  expect(scheduleEditorSpoken({ kind: 'create', name: 'Morning brief' })).toBe('Creating Morning brief.')
  expect(scheduleEditorSpoken({ kind: 'move', name: 'Morning brief', detail: 'Studio Mac' })).toBe('Moving Morning brief to Studio Mac.')
  expect(scheduleEditorSpoken({ kind: 'repoint-moved', name: 'Morning brief', detail: 'Studio Mac' })).toBe('Continuing Morning brief on Studio Mac.')
  expect(scheduleEditorSpoken({ kind: 'repoint-new', name: 'Morning brief' })).toBe('Starting a new thread for Morning brief.')
  expect(scheduleEditorSpoken({ kind: 'approve', name: 'Morning brief' })).toBe('Approving Morning brief.')
  expect(scheduleEditorSpoken({ kind: 'save', name: 'Morning brief', landed: true })).toBe('Morning brief saved.')
  expect(scheduleEditorSpoken({ kind: 'repoint-moved', name: 'Morning brief', detail: 'Studio Mac', landed: true })).toBe('Morning brief continues on Studio Mac.')
  expect(scheduleEditorSpoken({ kind: 'repoint-new', name: 'Morning brief', landed: true })).toBe('Morning brief will start a new thread.')
  expect(scheduleEditorSpoken({ kind: 'create', name: 'Morning brief', landed: true })).toBe('')
  expect(scheduleEditorSpoken({ kind: 'move', name: 'Morning brief', detail: 'Studio Mac', landed: true })).toBe('')
  expect(scheduleEditorSpoken({ kind: 'approve', name: 'Morning brief', landed: true })).toBe('')
  expect(scheduleEditorSpoken({ kind: 'save', name: 'Morning brief' }, 'Write what the agent should do each time.')).toBe('Write what the agent should do each time.')
  expect(scheduleEditorSpoken(null, 'Could not save the schedule')).toBe('Could not save the schedule.')
  expect(scheduleEditorSpoken(null, '  ')).toBe('')
})
