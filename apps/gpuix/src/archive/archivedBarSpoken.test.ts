import { expect, test } from 'bun:test'
import { archivedBarInstanceKey, archivedBarRestoreKey, archivedBarRestoring, archivedBarSpoken, beginArchivedBarRestore, endArchivedBarRestore, subscribeArchivedBarRestoring } from './archivedBarSpoken.ts'

test('archived bar speaks restoring by pinned title and stays quiet idle', () => {
  const key = archivedBarRestoreKey('thread-a')
  expect(archivedBarSpoken(new Map(), key, 'pane-1')).toBe('')
  expect(archivedBarSpoken(new Map([[key, { title: 'Fix the login redirect', originId: 'pane-1' }]]), key, 'pane-1')).toBe('Bringing Fix the login redirect back.')
  expect(archivedBarSpoken(new Map([[key, { title: 'this thread', originId: 'pane-1' }]]), key, 'pane-1')).toBe('Bringing this thread back.')
})

test('switching threads or machines does not carry the restore line', () => {
  const restoring = new Map([[archivedBarRestoreKey('thread-a', 'machine-1'), { title: 'Fix the login redirect', originId: 'pane-1' }]])
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-b', 'machine-1'), 'pane-1')).toBe('')
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-a', 'machine-2'), 'pane-1')).toBe('')
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-a'), 'pane-1')).toBe('')
  expect(archivedBarSpoken(restoring, archivedBarRestoreKey('thread-a', 'machine-1'), 'pane-1')).toBe('Bringing Fix the login redirect back.')
})

test('pending restore survives unmount and blocks duplicates across panes', () => {
  const key = archivedBarRestoreKey('thread-a', 'machine-1')
  const other = archivedBarRestoreKey('thread-b', 'machine-1')
  let notices = 0
  const unsubscribe = subscribeArchivedBarRestoring(() => { notices++ })
  try {
    expect(beginArchivedBarRestore(key, 'Fix the login redirect', 'pane-1')).toBe(true)
    // The bar unmounts on a normal thread and remounts on return, and a
    // second pane reads the same store: both stay busy. Only the pane
    // that pressed speaks, so the line is delivered once at press.
    expect(archivedBarRestoring().has(key)).toBe(true)
    expect(archivedBarSpoken(archivedBarRestoring(), key, 'pane-1')).toBe('Bringing Fix the login redirect back.')
    expect(archivedBarSpoken(archivedBarRestoring(), key, 'pane-2')).toBe('')
    expect(beginArchivedBarRestore(key, 'Fix the login redirect', 'pane-2')).toBe(false)
    expect(archivedBarSpoken(archivedBarRestoring(), other, 'pane-2')).toBe('')
    expect(beginArchivedBarRestore(other, 'Other thread', 'pane-2')).toBe(true)
    endArchivedBarRestore(key)
    expect(archivedBarSpoken(archivedBarRestoring(), key, 'pane-1')).toBe('')
    expect(archivedBarSpoken(archivedBarRestoring(), other, 'pane-2')).toBe('Bringing Other thread back.')
    expect(beginArchivedBarRestore(key, 'Fix the login redirect', 'pane-2')).toBe(true)
    expect(notices).toBe(4)
  } finally {
    endArchivedBarRestore(key)
    endArchivedBarRestore(other)
    unsubscribe()
  }
})

test('archived A to B and back remounts instead of speaking twice', () => {
  const keyA = archivedBarRestoreKey('thread-a', 'machine-1')
  const keyB = archivedBarRestoreKey('thread-b', 'machine-1')
  try {
    expect(beginArchivedBarRestore(keyA, 'Fix the login redirect', 'pane-a-first')).toBe(true)
    expect(archivedBarSpoken(archivedBarRestoring(), keyA, 'pane-a-first')).toBe('Bringing Fix the login redirect back.')
    // ThreadPage keys the bar by shown identity, so each switch remounts
    // it with a fresh origin. Returning to A stays busy and quiet.
    expect(archivedBarInstanceKey('thread-a', 'machine-1')).not.toBe(archivedBarInstanceKey('thread-b', 'machine-1'))
    expect(archivedBarSpoken(archivedBarRestoring(), keyB, 'pane-b')).toBe('')
    expect(archivedBarInstanceKey('thread-b', 'machine-1')).not.toBe(archivedBarInstanceKey('thread-a', 'machine-1'))
    expect(archivedBarRestoring().has(keyA)).toBe(true)
    expect(archivedBarSpoken(archivedBarRestoring(), keyA, 'pane-a-returned')).toBe('')
    expect(beginArchivedBarRestore(keyA, 'Fix the login redirect', 'pane-a-returned')).toBe(false)
  } finally {
    endArchivedBarRestore(keyA)
  }
})
