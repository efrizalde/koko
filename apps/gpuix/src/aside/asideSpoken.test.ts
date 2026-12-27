import { afterEach, expect, test } from 'bun:test'
import { asideAnsweredLine, asideSpokenHead, claimAsideSpoken, deliverAsideSpoken, forgetAsideSpoken, releaseAsideSpoken, resetAsideSpoken } from './asideSpoken.ts'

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

test('answered cards queue oldest first, each line delivered once', () => {
  const first = { id: 'aside-first', line: asideAnsweredLine(true) }
  const second = { id: 'aside-second', line: asideAnsweredLine(true) }
  expect(asideSpokenHead([first, second])).toEqual(first)
  expect(claimAsideSpoken(first.id, first.line, 'pane-a')).toBe('pending')
  // The second card waits behind the first, even in another pane.
  expect(asideSpokenHead([first, second])).toEqual(first)
  expect(deliverAsideSpoken(first.id, first.line, 'pane-a')).toBe(true)
  expect(asideSpokenHead([first, second])).toEqual(second)
  expect(claimAsideSpoken(second.id, second.line, 'pane-b')).toBe('pending')
  expect(deliverAsideSpoken(second.id, second.line, 'pane-b')).toBe(true)
  expect(asideSpokenHead([first, second])).toBeNull()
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
  expect(deliverAsideSpoken('aside-away', line, 'pane-return')).toBe(true)
  expect(asideSpokenHead([{ id: 'aside-away', line }])).toBeNull()
})
