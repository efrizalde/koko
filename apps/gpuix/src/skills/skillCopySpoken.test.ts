import { expect, test } from 'bun:test'
import { skillCopySpoken } from './skillCopySpoken.ts'

test('skill copy results stay silent until they land, then count by state', () => {
  expect(skillCopySpoken(null)).toBe('')
  expect(skillCopySpoken([])).toBe('')
  expect(skillCopySpoken(['done'])).toBe('1 copy result. 1 done.')
  expect(skillCopySpoken(['waiting', 'waiting'])).toBe('2 copy results. 2 waiting.')
  expect(skillCopySpoken(['done', 'waiting', 'failed', 'done'])).toBe('4 copy results. 2 done, 1 waiting, 1 failed.')
  expect(skillCopySpoken(['failed'])).toBe('1 copy result. 1 failed.')
})
