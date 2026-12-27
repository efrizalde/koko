import { afterEach, expect, test } from 'bun:test'
import { cardKeyHandler, forgetCardUi, getCardUi, patchCardUi, registerCardKeys, releaseCardUi, retainCardUi, setCardStart, settleCardUi } from './ui.ts'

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

test('the sole pane leaving during sending keeps the press claim until the answer lands', () => {
  retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { sending: 0, highlight: 0 })
  // The only pane leaves mid-send. The claim must survive with no pane
  // showing the card, or returning before the answer lands would show
  // live rows that could answer a second time.
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, error: '' })
  // Returning shows the same sending row, and leaving again mid-send
  // still keeps it.
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0 })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0 })
  // The answer lands while away: the retained claim drops, so nothing
  // stale is left for a card that will not come back.
  settleCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, error: '' })
})

test('a failure landing while the sole pane is away stays for the return, then settles away', () => {
  retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { sending: 1, highlight: 1 })
  releaseCardUi('approval-a')
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, error: 'Unable to send your answer.' })
  // Back on screen the failure and highlight are still there for the
  // retry; leaving settled forgets the entry as before.
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, error: 'Unable to send your answer.' })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, error: '' })
})

test('an answer landing while shown keeps the sending row until the last leave, a new press reclaims', () => {
  retainCardUi('approval-a')
  patchCardUi('approval-a', { sending: 0, highlight: 0 })
  // Landed while shown: the row stays sending, never flashing live,
  // and the entry drops when the card leaves for good.
  settleCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0 })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, error: '' })
  // A press after a landed one is a fresh claim: leaving mid-send
  // keeps it again instead of dropping it as already landed.
  retainCardUi('approval-a')
  patchCardUi('approval-a', { sending: 1, highlight: 1 })
  settleCardUi('approval-a')
  patchCardUi('approval-a', { sending: 0, highlight: 0 })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0 })
  settleCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, error: '' })
})
