import { afterEach, expect, test } from 'bun:test'
import { cardKeyHandler, claimCardAnswerFloor, forgetCardUi, getCardUi, patchCardUi, registerCardKeys, releaseCardUi, retainCardUi, setCardStart, settleCardUi } from './ui.ts'

afterEach(() => {
  forgetCardUi('approval-a')
  forgetCardUi('approval-floor')
  forgetCardUi('approval-no-floor')
  for (let i = 0; i < 40; i++) forgetCardUi(`approval-${i}`)
})

test('one pane leaving keeps sending, highlight, expanded, and failure for the remaining pane', () => {
  retainCardUi('approval-a')
  retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  // The host key press is in flight in both panes. Pane A leaving must
  // not reset it, or pane B would show live rows over the press, lose
  // the highlight or expanded well, and forget the failure when it lands.
  patchCardUi('approval-a', { sending: 0, highlight: 0, expanded: true })
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, error: '' })
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, expanded: true, error: 'Unable to send your answer.' })
  releaseCardUi('approval-a')
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, expanded: true, error: 'Unable to send your answer.' })
})

test('the sole pane leaving and returning preserves phase before any press', () => {
  retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { highlight: 1, expanded: true })
  releaseCardUi('approval-a')
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ highlight: 1, expanded: true, sending: null, landed: false })
})

test('the remaining pane key handler is restored when the newest pane leaves, and a sole pane registers again on return', () => {
  const seen: string[] = []
  const leavePaneA = registerCardKeys('approval-a', (key) => { seen.push(`a:${key}`); return true })
  const leavePaneB = registerCardKeys('approval-a', (key) => { seen.push(`b:${key}`); return true })
  expect(cardKeyHandler('approval-a')?.('down')).toBe(true)
  // Pane B leaves while sending or after a failure: digits and arrows
  // in pane A route to pane A again, not to nothing.
  leavePaneB()
  expect(cardKeyHandler('approval-a')?.('up')).toBe(true)
  expect(cardKeyHandler('approval-a')?.('2')).toBe(true)
  leavePaneA()
  expect(cardKeyHandler('approval-a')).toBeUndefined()
  const leaveReturn = registerCardKeys('approval-a', (key) => { seen.push(`return:${key}`); return true })
  expect(cardKeyHandler('approval-a')?.('1')).toBe(true)
  expect(seen).toEqual(['b:down', 'a:up', 'a:2', 'return:1'])
  leaveReturn()
})

test('the sole pane leaving during sending keeps the press claim, settling away refuses a return press', () => {
  retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { sending: 0, highlight: 0, expanded: true })
  // The only pane leaves mid-send. The claim and phase must survive
  // with no pane showing the card, or returning before the answer
  // lands would show live rows that could answer a second time.
  releaseCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, landed: false })
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true })
  releaseCardUi('approval-a')
  // The answer lands while away. Returning still sees the landed
  // sending row, and a patch trying to reopen it cannot.
  settleCardUi('approval-a')
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, landed: true, error: '' })
  patchCardUi('approval-a', { sending: 1, highlight: 1 })
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, landed: true })
})

test('a pane mounting during sending syncs busy, failure, and landed state', () => {
  retainCardUi('approval-a')
  patchCardUi('approval-a', { sending: 1, highlight: 1, expanded: true })
  // A second pane mounts mid-send and reads the same busy phase.
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 1, highlight: 1, expanded: true, landed: false })
  releaseCardUi('approval-a')
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
  // Retry, then the answer lands while the mounted pane shows it.
  patchCardUi('approval-a', { sending: 0, highlight: 0, error: '' })
  settleCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, landed: true, error: '' })
  releaseCardUi('approval-a')
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, landed: true })
})

test('a failure landing while the sole pane is away stays for the return and the next leave', () => {
  retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { sending: 1, highlight: 1, expanded: true })
  releaseCardUi('approval-a')
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
  releaseCardUi('approval-a')
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
})

test('bounded cleanup evicts settled unmounted phase, never a press in flight or a mounted card', () => {
  retainCardUi('approval-a')
  patchCardUi('approval-a', { sending: 0, highlight: 0 })
  releaseCardUi('approval-a')
  for (let i = 0; i < 40; i++) {
    retainCardUi(`approval-${i}`)
    patchCardUi(`approval-${i}`, { highlight: 1, expanded: true })
    releaseCardUi(`approval-${i}`)
  }
  // The in-flight claim survives cleanup. The oldest settled phase is
  // forgotten, the newest settled phase remains for its return.
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, landed: false })
  expect(getCardUi('approval-0')).toMatchObject({ highlight: 0, expanded: false })
  expect(getCardUi('approval-39')).toMatchObject({ highlight: 1, expanded: true })
})

test('typed decline note words survive the sole pane leaving and returning', () => {
  retainCardUi('approval-a')
  patchCardUi('approval-a', { note: true, noteText: 'use the smaller change', highlight: 2 })
  releaseCardUi('approval-a')
  retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ note: true, noteText: 'use the smaller change', highlight: 2 })
})

test('the answer floor deadline is claimed once across panes and returns', () => {
  retainCardUi('approval-floor')
  expect(claimCardAnswerFloor('approval-floor', 750, 1_000)).toBe(750)
  releaseCardUi('approval-floor')
  retainCardUi('approval-floor')
  expect(claimCardAnswerFloor('approval-floor', 750, 1_500)).toBe(250)
  expect(claimCardAnswerFloor('approval-floor', 750, 1_750)).toBe(0)
  expect(claimCardAnswerFloor('approval-floor', 750, 9_000)).toBe(0)
  expect(getCardUi('approval-floor').answerableAt).toBe(1_750)
  expect(claimCardAnswerFloor('approval-no-floor', 0, 1_000)).toBe(0)
  expect(getCardUi('approval-no-floor').answerableAt).toBeNull()
})
