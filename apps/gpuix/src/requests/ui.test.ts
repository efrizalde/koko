import { afterEach, expect, test } from 'bun:test'
import { claimCardCancel, claimCardSend, forgetCardUi, getCardUi, patchCardUi, releaseCardUi, retainCardUi, settleCardCancel } from './ui.ts'

afterEach(() => forgetCardUi('approval-a'))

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

test('shared card state goes only when the last pane leaves', () => {
  retainCardUi('approval-a')
  retainCardUi('approval-a')
  patchCardUi('approval-a', { highlight: 2, cancelling: true })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ highlight: 2, cancelling: true })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ highlight: 0, cancelling: false })
})
