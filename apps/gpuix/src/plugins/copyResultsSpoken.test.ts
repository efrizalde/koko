import { expect, test } from 'bun:test'
import { copyResultsSpoken } from './copyResultsSpoken.ts'

test('copy results stay silent until they land, then count by state', () => {
  expect(copyResultsSpoken(null)).toBe('')
  expect(copyResultsSpoken([])).toBe('')
  expect(copyResultsSpoken(['done'])).toBe('1 copy result. 1 done.')
  expect(copyResultsSpoken(['waiting', 'waiting'])).toBe('2 copy results. 2 waiting.')
  expect(copyResultsSpoken(['done', 'waiting', 'failed', 'done'])).toBe('4 copy results. 2 done, 1 waiting, 1 failed.')
  expect(copyResultsSpoken(['failed'])).toBe('1 copy result. 1 failed.')
})
