import { expect, test } from 'bun:test'
import { tasksSpoken } from './tasksSpoken.ts'

const emptyText = 'No matching tasks. Try another search.'

test('tasks search speech stays silent while browsing or loading', () => {
  expect(tasksSpoken({ query: '', count: 3, loaded: true, emptyText })).toBe('')
  expect(tasksSpoken({ query: '  ', count: 3, loaded: true, emptyText })).toBe('')
  expect(tasksSpoken({ query: 'fix', count: 0, loaded: false, emptyText })).toBe('')
})

test('tasks search speech names the count and the empty line', () => {
  expect(tasksSpoken({ query: ' fix ', count: 1, loaded: true, emptyText })).toBe('1 task matches “fix”.')
  expect(tasksSpoken({ query: 'fix', count: 3, loaded: true, emptyText })).toBe('3 tasks match “fix”.')
  expect(tasksSpoken({ query: 'fix', count: 0, loaded: true, emptyText })).toBe(emptyText)
})
