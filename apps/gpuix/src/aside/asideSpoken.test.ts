import { afterEach, expect, test } from 'bun:test'
import { ASIDE_SPOKEN_HOLD_MS, asideAnsweredLine, asideSpokenHead, claimAsideSpoken, deliverAsideSpoken, forgetAsideSpoken, releaseAsideSpoken, resetAsideSpoken } from './asideSpoken.ts'

afterEach(resetAsideSpoken)

test('the answered line names the result and footnote, never the question or answer', () => {
  expect(asideAnsweredLine(true)).toBe('Side question answered. Answered from the transcript so far. The agent kept working and never saw this.')
  expect(asideAnsweredLine(false)).toBe('Side question answered. Answered from the transcript. The agent never saw this.')
})

test('one pane claims the line, a leaving owner hands it over, delivered never repeats', () => {
  const line = asideAnsweredLine(true)
  expect(claimAsideSpoken('aside-a', line, 'pane-a')).toBe('pending')
  expect(claimAsideSpoken('aside-a', line, 'pane-b')).toBe('other')
  // The owner leaves before delivery, so the remaining pane speaks.
  releaseAsideSpoken('aside-a', 'pane-a')
  expect(claimAsideSpoken('aside-a', line, 'pane-b')).toBe('pending')
  expect(deliverAsideSpoken('aside-a', line, 'pane-a')).toBe(false)
  expect(deliverAsideSpoken('aside-a', line, 'pane-b')).toBe(true)
  // Returning to the thread stays silent in either pane.
  releaseAsideSpoken('aside-a', 'pane-b')
  expect(claimAsideSpoken('aside-a', line, 'pane-a')).toBe('other')
  expect(claimAsideSpoken('aside-a', line, 'pane-b')).toBe('delivered')
})

test('answered cards queue oldest first, each filled line holding before the next', () => {
  const first = { id: 'aside-first', line: asideAnsweredLine(true) }
  const second = { id: 'aside-second', line: asideAnsweredLine(true) }
  expect(asideSpokenHead([first, second], 1000)).toEqual(first)
  expect(claimAsideSpoken(first.id, first.line, 'pane-a')).toBe('pending')
  // The second card waits behind the first, even in another pane.
  expect(asideSpokenHead([first, second], 1000)).toEqual(first)
  expect(deliverAsideSpoken(first.id, first.line, 'pane-a', 1000)).toBe(true)
  // Marking delivery does not advance in the same tick and clear the label.
  expect(asideSpokenHead([first, second], 1000)).toEqual(first)
  expect(asideSpokenHead([first, second], 1000 + ASIDE_SPOKEN_HOLD_MS - 1)).toEqual(first)
  expect(asideSpokenHead([first, second], 1000 + ASIDE_SPOKEN_HOLD_MS)).toEqual(second)
  expect(claimAsideSpoken(second.id, second.line, 'pane-b')).toBe('pending')
  expect(deliverAsideSpoken(second.id, second.line, 'pane-b', 2000)).toBe(true)
  expect(asideSpokenHead([first, second], 2000)).toEqual(second)
  expect(asideSpokenHead([first, second], 2000 + ASIDE_SPOKEN_HOLD_MS)).toBeNull()
})

test('dismissing a holding card lets the next line advance at once', () => {
  const first = { id: 'aside-holding', line: asideAnsweredLine(true) }
  const second = { id: 'aside-next', line: asideAnsweredLine(false) }
  expect(claimAsideSpoken(first.id, first.line, 'pane-a')).toBe('pending')
  expect(deliverAsideSpoken(first.id, first.line, 'pane-a', 1000)).toBe(true)
  forgetAsideSpoken(first.id)
  expect(asideSpokenHead([second], 1000)).toEqual(second)
})

test('dismissing before delivery forgets the claim, so nothing speaks after', () => {
  const line = asideAnsweredLine(false)
  expect(claimAsideSpoken('aside-gone', line, 'pane-a')).toBe('pending')
  forgetAsideSpoken('aside-gone')
  expect(deliverAsideSpoken('aside-gone', line, 'pane-a')).toBe(false)
  expect(asideSpokenHead([{ id: 'aside-gone', line }])).toEqual({ id: 'aside-gone', line })
})

test('a line that settles while away is still pending on return', () => {
  const line = asideAnsweredLine(true)
  // No stack mounted when it settled: no claim exists yet.
  expect(asideSpokenHead([{ id: 'aside-away', line }])).toEqual({ id: 'aside-away', line })
  expect(claimAsideSpoken('aside-away', line, 'pane-return')).toBe('pending')
  expect(deliverAsideSpoken('aside-away', line, 'pane-return', 1000)).toBe(true)
  expect(asideSpokenHead([{ id: 'aside-away', line }], 1000)).toEqual({ id: 'aside-away', line })
  expect(asideSpokenHead([{ id: 'aside-away', line }], 1000 + ASIDE_SPOKEN_HOLD_MS)).toBeNull()
})
