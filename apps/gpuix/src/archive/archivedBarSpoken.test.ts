import { expect, test } from 'bun:test'
import { archivedBarRestoreKey, archivedBarRestoring, archivedBarSpoken, beginArchivedBarRestore, endArchivedBarRestore, subscribeArchivedBarRestoring } from './archivedBarSpoken.ts'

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

test('pending restore survives unmount and blocks duplicates across panes', () => {
  const key = archivedBarRestoreKey('thread-a', 'machine-1')
  const other = archivedBarRestoreKey('thread-b', 'machine-1')
  let notices = 0
  const unsubscribe = subscribeArchivedBarRestoring(() => { notices++ })
  try {
    expect(beginArchivedBarRestore(key, 'Fix the login redirect')).toBe(true)
    // The bar unmounts on a normal thread and remounts on return, and a
    // second pane reads the same store: both see the pending restore.
    expect(archivedBarSpoken(archivedBarRestoring(), key)).toBe('Bringing Fix the login redirect back.')
    expect(beginArchivedBarRestore(key, 'Fix the login redirect')).toBe(false)
    expect(archivedBarSpoken(archivedBarRestoring(), other)).toBe('')
    expect(beginArchivedBarRestore(other, 'Other thread')).toBe(true)
    endArchivedBarRestore(key)
    expect(archivedBarSpoken(archivedBarRestoring(), key)).toBe('')
    expect(archivedBarSpoken(archivedBarRestoring(), other)).toBe('Bringing Other thread back.')
    expect(beginArchivedBarRestore(key, 'Fix the login redirect')).toBe(true)
    expect(notices).toBe(4)
  } finally {
    endArchivedBarRestore(key)
    endArchivedBarRestore(other)
    unsubscribe()
  }
})
