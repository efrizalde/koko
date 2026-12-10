import { expect, test } from 'bun:test'
import { lastPlacement, parsePlaceLog, placementOnSlot, rectsMatch } from './visual-send-log.ts'

const slot = { x: 120, y: 300, width: 640, height: 420 }
const placed = (rect = slot, extra: Record<string, unknown> = {}) => JSON.stringify({ at: 1, op: 'place', id: 'doc-1', rect, clip: rect, visible: true, slot: 's1', ...extra })

test('parses the log, skipping blank and torn lines', () => {
  const entries = parsePlaceLog(`\n${placed()}\n{"op":"place","id":"doc-1","rec\n${JSON.stringify({ op: 'hide', id: 'doc-1' })}\n`)
  expect(entries).toHaveLength(2)
  expect(entries[0]!.op).toBe('place')
  expect(entries[1]!.op).toBe('hide')
})

test('the last placement for a document wins, other documents do not count', () => {
  const entries = parsePlaceLog([placed(), JSON.stringify({ op: 'place', id: 'doc-2', rect: slot }), JSON.stringify({ op: 'hide', id: 'doc-1' })].join('\n'))
  expect(lastPlacement(entries, 'doc-1')!.op).toBe('hide')
  expect(lastPlacement(entries, 'doc-2')!.op).toBe('place')
  expect(lastPlacement(entries, 'missing')).toBeUndefined()
})

test('rects match within tolerance on every edge', () => {
  expect(rectsMatch(slot, { ...slot, x: slot.x + 2, height: slot.height - 2 })).toBe(true)
  expect(rectsMatch(slot, { ...slot, y: slot.y + 3 })).toBe(false)
  expect(rectsMatch(slot, { ...slot, width: slot.width + 40 })).toBe(false)
})

test('a visible placement on the slot passes; a hide, a stale rect, or nothing fails', () => {
  expect(placementOnSlot(parsePlaceLog(placed()), 'doc-1', slot)).toBe(true)
  expect(placementOnSlot(parsePlaceLog(`${placed()}\n${JSON.stringify({ op: 'hide', id: 'doc-1' })}`), 'doc-1', slot)).toBe(false)
  expect(placementOnSlot(parsePlaceLog(placed({ ...slot, y: slot.y - 180 })), 'doc-1', slot)).toBe(false)
  expect(placementOnSlot(parsePlaceLog(placed(slot, { visible: false })), 'doc-1', slot)).toBe(false)
  expect(placementOnSlot([], 'doc-1', slot)).toBe(false)
  // The relayout after a send moves the slot; the placement that follows it passes again.
  const moved = { ...slot, y: slot.y - 180 }
  expect(placementOnSlot(parsePlaceLog(`${placed()}\n${placed(moved)}`), 'doc-1', moved)).toBe(true)
})
