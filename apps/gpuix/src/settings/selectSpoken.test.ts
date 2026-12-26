import { expect, test } from 'bun:test'
import { selectSpoken } from './selectSpoken.ts'

test('picker search speaks only narrowed results', () => {
  expect(selectSpoken('', 24)).toBe('')
  expect(selectSpoken('   ', 24)).toBe('')
  expect(selectSpoken(' quiet ', 1)).toBe('1 option matches “quiet”.')
  expect(selectSpoken('quiet', 3)).toBe('3 options match “quiet”.')
  expect(selectSpoken('quiet', 0)).toBe('No options match “quiet”.')
})
