import { expect, test } from 'bun:test'
import { archivedBarSpoken } from './archivedBarSpoken.ts'

test('archived bar speaks restoring by pinned title and stays quiet idle', () => {
  expect(archivedBarSpoken(null)).toBe('')
  expect(archivedBarSpoken('Fix the login redirect')).toBe('Bringing Fix the login redirect back.')
  expect(archivedBarSpoken('this thread')).toBe('Bringing this thread back.')
})
