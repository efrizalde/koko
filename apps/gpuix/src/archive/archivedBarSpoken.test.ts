import { expect, test } from 'bun:test'
import { archivedBarRestoreKey, archivedBarSpoken } from './archivedBarSpoken.ts'

test('archived bar speaks restoring by pinned title and stays quiet idle', () => {
  const key = archivedBarRestoreKey('thread-a')
  expect(archivedBarSpoken(new Map(), key)).toBe('')
  expect(archivedBarSpoken(new Map([[key, 'Fix the login redirect']]), key)).toBe('Bringing Fix the login redirect back.')
  expect(archivedBarSpoken(new Map([[key, 'this thread']]), key)).toBe('Bringing this thread back.')
})

test('switching threads or machines does not carry the restore line', () => {
  const restoring = new Map([[archivedBarRestoreKey('thread-a', 'machine-1'), 'Fix the login redirect']])
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-b', 'machine-1'))).toBe('')
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-a', 'machine-2'))).toBe('')
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-a'))).toBe('')
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-a', 'machine-1'))).toBe('Bringing Fix the login redirect back.')
})
