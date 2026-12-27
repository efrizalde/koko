import { expect, test } from 'bun:test'
import { announceMoveBarKeepResult, beginMoveBarKeep, endMoveBarKeep, mountMoveBar, moveBarAnnouncement, moveBarEntry, moveBarKey, observeMoveBarBanner } from './moveBarSpoken.ts'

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

test('a newer move to a different machine supersedes a stale toast after its bar unmounts', () => {
  const stale = moveBarKey('source-a', 'thread-d', 'studio', 'operation-a')
  const newer = moveBarKey('source-a', 'thread-d', 'laptop', 'operation-b')
  const uncertain = "Couldn't confirm the move to Studio. It may already be there."

  const unmountStale = mountMoveBar(stale)
  expect(observeMoveBarBanner(stale, transition('departing', true, uncertain), uncertain)).toBe(true)
  expect(beginMoveBarKeep(stale, { machineName: 'Studio', force: false })).toBe(true)
  endMoveBarKeep(stale)
  unmountStale()
  expect(moveBarEntry(stale)).toBeNull()

  // The newer move goes to Laptop. Its bar mounts, then unmounts while
  // the move is still current. The tombstone must still block the stale
  // Studio toast, whose abandon call would otherwise hit the Laptop move.
  const unmountNewer = mountMoveBar(newer)
  expect(observeMoveBarBanner(newer, transition('departing', false, 'Moving to Laptop…'), 'Moving to Laptop…')).toBe(true)
  unmountNewer()
  expect(moveBarEntry(newer)).toBeNull()
  expect(beginMoveBarKeep(stale, { machineName: 'Studio', force: true })).toBe(false)
  expect(observeMoveBarBanner(stale, transition('departed', false, 'This thread continues on Studio.'), 'This thread continues on Studio.')).toBe(false)

  // A later mounted operation advances the tombstone and speaks again.
  const later = moveBarKey('source-a', 'thread-d', 'studio', 'operation-c')
  const unmountLater = mountMoveBar(later)
  expect(observeMoveBarBanner(later, transition('departing', false, 'Moving to Studio…'), 'Moving to Studio…')).toBe(true)
  expect(beginMoveBarKeep(stale, { machineName: 'Studio', force: true })).toBe(false)
  unmountLater()
  expect(moveBarEntry(later)).toBeNull()
})

test('released, nothing, and stale keep results speak once through the shell after switching away', () => {
  const cases = [
    ['thread-e', 'released', 'Thread kept here. Studio gave it back.'],
    ['thread-f', 'nothing', 'That move is already finished.'],
    ['thread-g', 'stale', 'That move already changed, so nothing was abandoned.'],
  ] as const
  for (const [threadId, outcome, text] of cases) {
    const key = moveBarKey('source-a', threadId, 'studio', `operation-${outcome}`)
    const unmount = mountMoveBar(key)
    expect(beginMoveBarKeep(key, { machineName: 'Studio', force: true })).toBe(true)
    unmount()
    const before = moveBarAnnouncement().sequence
    expect(announceMoveBarKeepResult(key, outcome, 'Studio')).toBe(true)
    expect(moveBarAnnouncement()).toEqual({ text, sequence: before + 1 })
    expect(announceMoveBarKeepResult(key, outcome, 'Studio')).toBe(false)
    expect(moveBarAnnouncement().sequence).toBe(before + 1)
    endMoveBarKeep(key)
    expect(moveBarEntry(key)).toBeNull()
  }

  // A newer operation mounting while the keep settles advances the
  // tombstone, but the running keep's result still speaks once.
  const stale = moveBarKey('source-a', 'thread-h', 'studio', 'operation-a')
  const newer = moveBarKey('source-a', 'thread-h', 'laptop', 'operation-b')
  expect(beginMoveBarKeep(stale, { machineName: 'Studio', force: true })).toBe(true)
  const unmountNewer = mountMoveBar(newer)
  expect(announceMoveBarKeepResult(stale, 'stale', 'Studio')).toBe(true)
  expect(moveBarAnnouncement().text).toBe('That move already changed, so nothing was abandoned.')
  endMoveBarKeep(stale)
  unmountNewer()
})
