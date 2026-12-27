import { afterEach, expect, test } from 'bun:test'
import { claimCardSend, forgetCardUi, getCardUi, patchCardUi } from './ui.ts'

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
