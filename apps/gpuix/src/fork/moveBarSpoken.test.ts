import { expect, test } from 'bun:test'
import { beginMoveBarKeep, endMoveBarKeep, mountMoveBar, moveBarAnnouncement, moveBarEntry, moveBarKey, observeMoveBarBanner } from './moveBarSpoken.ts'

const transition = (state: string, uncertain: boolean, text: string) => `${state}\0${uncertain}\0${text}`

test('two panes claim each banner transition once per move operation', () => {
  const key = moveBarKey('source-a', 'thread-a', 'studio', 'operation-a')
  const unmountA = mountMoveBar(key)
  const unmountB = mountMoveBar(key)
  const start = moveBarAnnouncement().sequence

  expect(observeMoveBarBanner(key, transition('departing', false, 'Moving to Studio…'), 'Moving to Studio…')).toBe(true)
  expect(observeMoveBarBanner(key, transition('departing', false, 'Moving to Studio…'), 'Moving to Studio…')).toBe(false)
  expect(moveBarAnnouncement()).toEqual({ text: 'Moving to Studio.', sequence: start + 1 })

  const uncertain = "Couldn't confirm the move to Studio. It may already be there."
  expect(observeMoveBarBanner(key, transition('departing', true, uncertain), uncertain)).toBe(true)
  expect(observeMoveBarBanner(key, transition('departing', true, uncertain), uncertain)).toBe(false)
  expect(observeMoveBarBanner(key, transition('departed', false, 'This thread continues on Studio.'), 'This thread continues on Studio.')).toBe(true)
  expect(observeMoveBarBanner(key, transition('departed', false, 'This thread continues on Studio.'), 'This thread continues on Studio.')).toBe(false)
  expect(moveBarAnnouncement().sequence).toBe(start + 3)

  unmountA()
  expect(moveBarEntry(key)).not.toBeNull()
  unmountB()
  expect(moveBarEntry(key)).toBeNull()
})

test('force retry speaks after switching away and a later move to the same machine is a new epoch', () => {
  const first = moveBarKey('source-a', 'thread-b', 'studio', 'operation-a')
  const second = moveBarKey('source-a', 'thread-b', 'studio', 'operation-b')
  const uncertain = "Couldn't confirm the move to Studio. It may already be there."
  const unmount = mountMoveBar(first)
  expect(observeMoveBarBanner(first, transition('departing', true, uncertain), uncertain)).toBe(true)

  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: false })).toBe(true)
  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: true })).toBe(false)
  expect(moveBarAnnouncement().text).toBe('Asking Studio to give this thread back.')
  endMoveBarKeep(first)
  // The settled keep does not make the same banner transition speak again.
  expect(observeMoveBarBanner(first, transition('departing', true, uncertain), uncertain)).toBe(false)

  // Switching away unmounts every bar. The toast action still begins the
  // force keep, and the shell announcer receives its line.
  unmount()
  expect(moveBarEntry(first)).toBeNull()
  const beforeForce = moveBarAnnouncement().sequence
  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: true })).toBe(true)
  expect(moveBarAnnouncement()).toEqual({
    text: 'Keeping this thread here anyway. Asking Studio to give it back.',
    sequence: beforeForce + 1,
  })
  endMoveBarKeep(first)
  expect(moveBarEntry(first)).toBeNull()

  // A later move to Studio has a new operation identity, so its banner
  // speaks and the stale first operation cannot begin another keep.
  const unmountSecond = mountMoveBar(second)
  expect(observeMoveBarBanner(second, transition('departing', true, uncertain), uncertain)).toBe(true)
  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: true })).toBe(false)
  expect(observeMoveBarBanner(first, transition('departed', false, 'This thread continues on Studio.'), 'This thread continues on Studio.')).toBe(false)
  unmountSecond()
  expect(moveBarEntry(second)).toBeNull()

  // The latest-operation tombstone survives the newer bar unmounting, so
  // the stale first toast still cannot begin or observe after B is gone.
  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: true })).toBe(false)
  expect(observeMoveBarBanner(first, transition('departed', false, 'This thread continues on Studio.'), 'This thread continues on Studio.')).toBe(false)

  // A later mounted operation advances the tombstone and speaks again.
  const third = moveBarKey('source-a', 'thread-b', 'studio', 'operation-c')
  const unmountThird = mountMoveBar(third)
  expect(observeMoveBarBanner(third, transition('departing', true, uncertain), uncertain)).toBe(true)
  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: true })).toBe(false)
  unmountThird()
  expect(moveBarEntry(third)).toBeNull()
})

test('a newer operation supersedes a running keep without losing its settle cleanup', () => {
  const first = moveBarKey('source-a', 'thread-c', 'studio', 'operation-a')
  const second = moveBarKey('source-a', 'thread-c', 'studio', 'operation-b')
  const unmountFirst = mountMoveBar(first)
  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: false })).toBe(true)
  unmountFirst()

  const unmountSecond = mountMoveBar(second)
  expect(observeMoveBarBanner(second, transition('departing', false, 'Moving to Studio…'), 'Moving to Studio…')).toBe(true)
  expect(beginMoveBarKeep(first, { machineName: 'Studio', force: true })).toBe(false)
  endMoveBarKeep(first)
  expect(moveBarEntry(first)).toBeNull()
  expect(moveBarEntry(second)).not.toBeNull()
  unmountSecond()
  expect(moveBarEntry(second)).toBeNull()
})
