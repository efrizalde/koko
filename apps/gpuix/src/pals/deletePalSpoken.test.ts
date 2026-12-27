import { expect, test } from 'bun:test'
import { deletePalSpoken } from './deletePalSpoken.ts'

test('delete Pal dialog speaks deleting by pinned name and stays quiet idle', () => {
  expect(deletePalSpoken(null)).toBe('')
  expect(deletePalSpoken('Momo')).toBe('Deleting Momo.')
  expect(deletePalSpoken('this Pal')).toBe('Deleting this Pal.')
})
