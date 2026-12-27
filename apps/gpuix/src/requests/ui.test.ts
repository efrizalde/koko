import { afterEach, expect, test } from 'bun:test'
import { cardKeyHandler, forgetCardUi, getCardUi, patchCardUi, registerCardKeys, releaseCardUi, retainCardUi, setCardStart } from './ui.ts'

afterEach(() => forgetCardUi('approval-a'))

test('one pane leaving keeps sending, highlight, and failure for the remaining pane', () => {
  retainCardUi('approval-a')
  retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  // The host key press is in flight in both panes. Pane A leaving must
  // not reset it, or pane B would show live rows over the press, lose
  // the highlight, and forget the failure when it lands.
  patchCardUi('approval-a', { sending: 0, highlight: 0 })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, error: '' })
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, error: 'Unable to send your answer.' })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, error: '' })
})

test('the remaining pane key handler is restored when the newest pane leaves', () => {
  const seen: string[] = []
  const leavePaneA = registerCardKeys('approval-a', (key) => { seen.push(`a:${key}`); return true })
  const leavePaneB = registerCardKeys('approval-a', (key) => { seen.push(`b:${key}`); return true })
  expect(cardKeyHandler('approval-a')?.('down')).toBe(true)
  // Pane B leaves while sending or after a failure: digits and arrows
  // in pane A route to pane A again, not to nothing.
  leavePaneB()
  expect(cardKeyHandler('approval-a')?.('up')).toBe(true)
  expect(cardKeyHandler('approval-a')?.('2')).toBe(true)
  expect(seen).toEqual(['b:down', 'a:up', 'a:2'])
  leavePaneA()
  expect(cardKeyHandler('approval-a')).toBeUndefined()
})
