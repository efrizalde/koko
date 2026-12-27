import { afterEach, expect, test } from 'bun:test'
import { claimCardAnswerFloor, claimCardCancel, claimCardSend, getCardUi, patchCardUi, resetCardUi, retainCardUi, settleCardCancel, settleCardSend } from './ui.ts'

afterEach(resetCardUi)

test('one synchronous send claim across panes, released by the failure patch', () => {
  patchCardUi('approval-a', { note: true, error: 'old' })
  expect(claimCardSend('approval-a', 2)).toBe(true)
  expect(getCardUi('approval-a')).toMatchObject({ sending: 2, note: false, error: '' })
  // The same decline note sent from the second pane, or Return pressed again, sends nothing.
  expect(claimCardSend('approval-a', 2)).toBe(false)
  expect(claimCardSend('approval-a', 0)).toBe(false)
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your choice.' })
  expect(claimCardSend('approval-a', 2)).toBe(true)
})

test('the answer floor deadline is claimed once and keeps its elapsed time on return', () => {
  const leave = retainCardUi('approval-floor')
  expect(claimCardAnswerFloor('approval-floor', 750, 1_000)).toBe(750)
  leave()
  // Sole pane back 500ms later: only the remaining 250ms runs, never a fresh floor.
  const leaveReturn = retainCardUi('approval-floor')
  expect(claimCardAnswerFloor('approval-floor', 750, 1_500)).toBe(250)
  expect(claimCardAnswerFloor('approval-floor', 750, 1_750)).toBe(0)
  expect(claimCardAnswerFloor('approval-floor', 750, 9_000)).toBe(0)
  expect(getCardUi('approval-floor').answerableAt).toBe(1_750)
  leaveReturn()
  expect(claimCardAnswerFloor('approval-no-floor', 0, 1_000)).toBe(0)
  expect(getCardUi('approval-no-floor').answerableAt).toBeNull()
})

test('one shared cancel claim locks sends in both panes, failure releases, landed stays locked', () => {
  patchCardUi('approval-a', { note: true })
  expect(claimCardCancel('approval-a')).toBe(true)
  expect(getCardUi('approval-a')).toMatchObject({ cancelling: true, cancelled: false, note: true })
  // The second pane sees the same claim: no second cancel, no choice, no decline send.
  expect(claimCardCancel('approval-a')).toBe(false)
  expect(claimCardSend('approval-a', 0)).toBe(false)
  expect(claimCardSend('approval-a', 2)).toBe(false)
  // A failed cancel releases the lock for the retry.
  settleCardCancel('approval-a', false)
  expect(getCardUi('approval-a')).toMatchObject({ cancelling: false, cancelled: false })
  expect(claimCardCancel('approval-a')).toBe(true)
  // A landed cancel keeps the lock until the card leaves.
  settleCardCancel('approval-a', true)
  expect(getCardUi('approval-a')).toMatchObject({ cancelling: false, cancelled: true })
  expect(claimCardCancel('approval-a')).toBe(false)
  expect(claimCardSend('approval-a', 0)).toBe(false)
})

test('a cancel never starts over a send in flight', () => {
  expect(claimCardSend('approval-a', 0)).toBe(true)
  expect(claimCardCancel('approval-a')).toBe(false)
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, cancelling: false })
})

test('the sole pane leaving and returning preserves the phase claim', () => {
  const leaveA = retainCardUi('approval-a')
  const leaveB = retainCardUi('approval-a')
  patchCardUi('approval-a', { highlight: 2, note: true, noteText: 'use the smaller change', expanded: true, error: 'Unable to send your choice.' })
  leaveA()
  expect(getCardUi('approval-a')).toMatchObject({ highlight: 2, note: true, noteText: 'use the smaller change', expanded: true })
  leaveB()
  leaveB()
  // Sole pane gone and back: note, words, highlight, well, and error are the phase the reader left.
  const leaveReturn = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ highlight: 2, note: true, noteText: 'use the smaller change', expanded: true, error: 'Unable to send your choice.' })
  leaveReturn()
})

test('send and cancel claims survive the sole pane leaving until they settle', () => {
  const leave = retainCardUi('approval-a')
  expect(claimCardSend('approval-a', 2)).toBe(true)
  leave()
  const leaveReturn = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 2, sent: false })
  expect(claimCardSend('approval-a', 0)).toBe(false)
  expect(claimCardCancel('approval-a')).toBe(false)
  settleCardSend('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 2, sent: true })
  expect(claimCardSend('approval-a', 0)).toBe(false)
  expect(claimCardCancel('approval-a')).toBe(false)
  leaveReturn()

  const leaveCancel = retainCardUi('approval-b')
  patchCardUi('approval-b', { note: true, noteText: 'stop here' })
  expect(claimCardCancel('approval-b')).toBe(true)
  leaveCancel()
  const leaveCancelReturn = retainCardUi('approval-b')
  expect(getCardUi('approval-b')).toMatchObject({ note: true, noteText: 'stop here', cancelling: true, cancelled: false })
  expect(claimCardSend('approval-b', 2)).toBe(false)
  settleCardCancel('approval-b', false)
  expect(getCardUi('approval-b')).toMatchObject({ note: true, cancelling: false, cancelled: false })
  expect(claimCardCancel('approval-b')).toBe(true)
  settleCardCancel('approval-b', true)
  expect(getCardUi('approval-b')).toMatchObject({ cancelling: false, cancelled: true })
  leaveCancelReturn()
})

test('bounded idle cleanup evicts abandoned cards, never an in-flight claim', () => {
  patchCardUi('approval-active-send', { sending: 0 })
  patchCardUi('approval-active-cancel', { cancelling: true, note: true, noteText: 'keep this' })
  patchCardUi('approval-idle-oldest', { highlight: 2, note: true, noteText: 'old' })
  for (let i = 0; i < 40; i++) patchCardUi(`approval-idle-${i}`, { highlight: 1 })
  expect(getCardUi('approval-active-send').sending).toBe(0)
  expect(getCardUi('approval-active-cancel')).toMatchObject({ cancelling: true, noteText: 'keep this' })
  expect(getCardUi('approval-idle-oldest')).toMatchObject({ highlight: 0, note: false, noteText: '' })
  expect(getCardUi('approval-idle-39').highlight).toBe(1)
  // Settled terminal claims become idle and join the same bound.
  settleCardSend('approval-active-send')
  settleCardCancel('approval-active-cancel', true)
  for (let i = 40; i < 80; i++) patchCardUi(`approval-idle-${i}`, { highlight: 1 })
  expect(getCardUi('approval-active-send').sending).toBeNull()
  expect(getCardUi('approval-active-cancel')).toMatchObject({ cancelling: false, cancelled: false, noteText: '' })
})

test('one pane leaving keeps the sending row for the remaining pane', () => {
  const leavePaneA = retainCardUi('approval-a')
  const leavePaneB = retainCardUi('approval-a')
  // A decline row that landed stays sending in both panes. Pane A leaving
  // must not forget it, or pane B would show live rows and Escape could
  // press over the terminal decline.
  patchCardUi('approval-a', { sending: 2, note: false, error: '' })
  leavePaneA()
  expect(getCardUi('approval-a').sending).toBe(2)
  leavePaneB()
  // The sole pane leaving preserves the phase for a return, so the row is
  // still the settled lock, not a fresh idle card.
  expect(getCardUi('approval-a').sending).toBe(2)
})
