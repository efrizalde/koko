import { expect, test } from 'bun:test'
import { beginMoveBarKeep, endMoveBarKeep, moveBarEntry, moveBarSpoken, subscribeMoveBarKeeps } from './moveBarSpoken.ts'

test('move bar speaks the banner and only the pressing pane speaks the keep', () => {
  const key = 'machine-a\0thread-a'
  const otherKey = 'machine-a\0thread-b'
  let notices = 0
  const unsubscribe = subscribeMoveBarKeeps(() => { notices += 1 })
  const bannerText = "Couldn't confirm the move to Studio. It may already be there."
  const idle = { bannerText, bannerState: 'departing' as const, machineName: 'Studio', uncertain: true, entry: null, originId: 'pane-a' }
  expect(moveBarSpoken(idle)).toBe(bannerText)
  expect(moveBarSpoken({ ...idle, bannerText: 'Moving to Studio…', uncertain: false })).toBe('Moving to Studio.')

  expect(beginMoveBarKeep(key, { originId: 'pane-a', machineName: 'Studio', force: false })).toBe(true)
  expect(beginMoveBarKeep(key, { originId: 'pane-b', machineName: 'Studio', force: true })).toBe(false)
  expect(beginMoveBarKeep(otherKey, { originId: 'pane-b', machineName: 'Laptop', force: false })).toBe(true)
  expect(moveBarSpoken({ ...idle, entry: moveBarEntry(key) })).toBe('Asking Studio to give this thread back.')
  expect(moveBarSpoken({ ...idle, entry: moveBarEntry(key), originId: 'pane-b' })).toBe('')

  endMoveBarKeep(key, 'pane-b')
  expect(moveBarEntry(key)?.keep?.originId).toBe('pane-a')
  endMoveBarKeep(key, 'pane-a')
  expect(moveBarEntry(key)).toEqual({ keep: null, settledMachine: 'Studio' })
  expect(moveBarSpoken({ ...idle, entry: moveBarEntry(key) })).toBe('')
  expect(moveBarSpoken({ ...idle, bannerText: 'This thread continues on Studio.', bannerState: 'departed', uncertain: false, entry: moveBarEntry(key) })).toBe('')
  expect(beginMoveBarKeep(key, { originId: 'pane-a', machineName: 'Studio', force: true })).toBe(true)
  expect(moveBarSpoken({ ...idle, entry: moveBarEntry(key) }))
    .toBe('Keeping this thread here anyway. Asking Studio to give it back.')
  endMoveBarKeep(key, 'pane-a')
  endMoveBarKeep(otherKey, 'pane-b')
  unsubscribe()
  expect(notices).toBe(6)
})
