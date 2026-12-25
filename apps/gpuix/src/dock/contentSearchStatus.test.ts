import { expect, test } from 'bun:test'
import { contentSearchSpoken } from './contentSearchStatus.ts'

test('streaming batches speak one searching line, then the final count', () => {
  expect(contentSearchSpoken({ done: false, capped: false, matches: 0, files: 0, failed: false })).toBe('Searching.')
  expect(contentSearchSpoken({ done: false, capped: false, matches: 100, files: 9, failed: false })).toBe('Searching.')
  expect(contentSearchSpoken({ done: true, capped: false, matches: 12, files: 3, failed: false })).toBe('12 matches in 3 files.')
  expect(contentSearchSpoken({ done: true, capped: false, matches: 1, files: 1, failed: false })).toBe('1 match in 1 file.')
})

test('no matches, capped, and failed each speak once', () => {
  expect(contentSearchSpoken({ done: true, capped: false, matches: 0, files: 0, failed: false })).toBe('No matches.')
  expect(contentSearchSpoken({ done: true, capped: true, matches: 500, files: 40, failed: false })).toBe('Showing first 500 matches.')
  expect(contentSearchSpoken({ done: true, capped: false, matches: 4, files: 2, failed: true })).toBe('Search failed.')
})
