import { afterEach, expect, test } from 'bun:test'
import { cardKeyHandler, claimCardAnswerFloor, claimCardCancel, claimCardSend, getCardUi, patchCardUi, registerCardKeys, resetCardUi, retainCardUi, setCardStart, settleCardCancel, settleCardSend } from './ui.ts'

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

test('one pane leaving keeps sending, highlight, expanded, and failure for the remaining pane', () => {
  const leavePaneA = retainCardUi('approval-a')
  const leavePaneB = retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  // The host key press is in flight in both panes. Pane A leaving must
  // not reset it, or pane B would show live rows over the press, lose
  // the highlight or expanded well, and forget the failure when it lands.
  patchCardUi('approval-a', { sending: 0, highlight: 0, expanded: true })
  leavePaneA()
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, error: '' })
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, expanded: true, error: 'Unable to send your answer.' })
  leavePaneB()
  const leaveReturn = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 0, expanded: true, error: 'Unable to send your answer.' })
  leaveReturn()
})

test('the sole pane leaving and returning preserves phase before any press', () => {
  const leave = retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { highlight: 1, expanded: true })
  leave()
  const leaveReturn = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ highlight: 1, expanded: true, sending: null, sent: false })
  leaveReturn()
})

test('the sole pane leaving during sending keeps the press claim, settling away refuses a return press', () => {
  const leave = retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { sending: 0, highlight: 0, expanded: true })
  // The only pane leaves mid-send. The claim and phase must survive
  // with no pane showing the card, or returning before the answer
  // lands would show live rows that could answer a second time.
  leave()
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, sent: false })
  const leaveReturn = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true })
  leaveReturn()
  // The answer lands while away. Returning still sees the settled
  // sending row, and a patch trying to reopen it cannot.
  settleCardSend('approval-a')
  const leaveSettled = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, sent: true, error: '' })
  patchCardUi('approval-a', { sending: 1, highlight: 1 })
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, sent: true })
  expect(claimCardSend('approval-a', 1)).toBe(false)
  leaveSettled()
})

test('a pane mounting during sending syncs busy, failure, and settled state', () => {
  const leavePaneA = retainCardUi('approval-a')
  patchCardUi('approval-a', { sending: 1, highlight: 1, expanded: true })
  // A second pane mounts mid-send and reads the same busy phase.
  const leavePaneB = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 1, highlight: 1, expanded: true, sent: false })
  leavePaneA()
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
  // Retry, then the answer lands while the mounted pane shows it.
  patchCardUi('approval-a', { sending: 0, highlight: 0, error: '' })
  settleCardSend('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, highlight: 0, expanded: true, sent: true, error: '' })
  leavePaneB()
  const leaveReturn = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: 0, sent: true })
  leaveReturn()
})

test('a failure landing while the sole pane is away stays for the return and the next leave', () => {
  const leave = retainCardUi('approval-a')
  setCardStart('approval-a', { highlight: -1 })
  patchCardUi('approval-a', { sending: 1, highlight: 1, expanded: true })
  leave()
  patchCardUi('approval-a', { sending: null, error: 'Unable to send your answer.' })
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
  const leaveReturn = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
  leaveReturn()
  const leaveAgain = retainCardUi('approval-a')
  expect(getCardUi('approval-a')).toMatchObject({ sending: null, highlight: 1, expanded: true, error: 'Unable to send your answer.' })
  leaveAgain()
})
