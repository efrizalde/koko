import { expect, test } from 'bun:test'
import { deleteSpaceSpoken } from './deleteSpaceSpoken.ts'

test('delete space progress names the pinned space and stays quiet idle', () => {
  expect(deleteSpaceSpoken(null)).toBe('')
  expect(deleteSpaceSpoken('Side Projects')).toBe('Deleting Side Projects.')
})
