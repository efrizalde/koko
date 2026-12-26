import { expect, test } from 'bun:test'
import { reportProblemSpoken } from './reportProblemSpoken.ts'

test('report problem results speak by name and count', () => {
  expect(reportProblemSpoken(null)).toBe('')
  expect(reportProblemSpoken({ kind: 'staged', name: 'screenshot-1', count: 1 })).toBe('screenshot-1 staged. 1 screenshot staged.')
  expect(reportProblemSpoken({ kind: 'staged', name: 'screenshot-2', count: 2 })).toBe('screenshot-2 staged. 2 screenshots staged.')
  expect(reportProblemSpoken({ kind: 'removed', name: 'screenshot-2', count: 1 })).toBe('screenshot-2 removed. 1 screenshot staged.')
  expect(reportProblemSpoken({ kind: 'removed', name: 'screenshot-1', count: 0 })).toBe('screenshot-1 removed. No screenshots staged.')
  expect(reportProblemSpoken({ kind: 'diagnostics', count: 1 })).toBe('1 unrecognized provider event can be added to the report.')
  expect(reportProblemSpoken({ kind: 'diagnostics', count: 3 })).toBe('3 unrecognized provider events can be added to the report.')
  expect(reportProblemSpoken({ kind: 'diagnostics-added' })).toBe('Unrecognized provider events added to the report.')
})
