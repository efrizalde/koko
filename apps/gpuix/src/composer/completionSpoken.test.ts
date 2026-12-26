import { expect, test } from 'bun:test'
import { completionSpoken } from './completionSpoken.ts'

test('completion speaks only narrowed results', () => {
  expect(completionSpoken('', 12, 'No matching skills', false)).toBe('')
  expect(completionSpoken('  ', 12, 'No matching skills', false)).toBe('')
  expect(completionSpoken(' rev ', 1, 'No matching skills', false)).toBe('1 suggestion showing for “rev”.')
  expect(completionSpoken('rev', 4, 'No matching skills', false)).toBe('4 suggestions showing for “rev”.')
  expect(completionSpoken('rev', 0, 'No matching skills', false)).toBe('No matching skills.')
  expect(completionSpoken('12', 2, 'No pull requests match “12”', false, 'pull requests')).toBe('2 pull requests showing for “12”.')
  expect(completionSpoken('12', 1, 'No pull requests match “12”', false, 'pull requests')).toBe('1 pull request showing for “12”.')
})

test('loading never speaks a partial count or doubles the Working row', () => {
  expect(completionSpoken('rev', 3, 'Searching', true)).toBe('Searching suggestions.')
  expect(completionSpoken('rev', 0, 'Searching', true)).toBe('')
  expect(completionSpoken('', 0, 'Loading agent skills', true)).toBe('')
})
