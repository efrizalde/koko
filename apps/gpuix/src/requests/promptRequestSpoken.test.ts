import { afterEach, expect, test } from 'bun:test'
import {
  claimPromptRequestSpoken,
  clearPromptRequestError,
  deliverPromptRequestSpoken,
  offerPromptRequestAsk,
  offerPromptRequestBusy,
  offerPromptRequestError,
  offerPromptRequestNotice,
  promptRequestBusyAction,
  promptRequestError,
  promptRequestHead,
  promptRequestLanded,
  promptRequestSpokenEntries,
  releasePromptRequestSpoken,
  retainPromptRequestSpoken,
  resetPromptRequestSpoken,
  settlePromptRequestSpoken,
} from './promptRequestSpoken.ts'

afterEach(resetPromptRequestSpoken)

const ask = 'Enter your Mac password for sudo. Choices: Cancel, Send.'
const send = { kind: 'send' as const, line: 'Sending your password.' }
const cancel = { kind: 'cancel' as const, line: 'Cancelling this prompt.' }
const failure = 'Unable to send your answer. Check the connection and try again.'

test('the ask speaks once, updated words replace it, and a press before the fill silences it', () => {
  offerPromptRequestAsk('approval-a', ask)
  offerPromptRequestAsk('approval-a', ask)
  expect(promptRequestHead('approval-a')?.text).toBe(ask)
  offerPromptRequestAsk('approval-a', 'Enter your Mac password for sudo. Claude asked in “Install”. Choices: Cancel, Send.')
  expect(promptRequestHead('approval-a')?.text).toContain('Claude asked')
  expect(offerPromptRequestBusy('approval-a', send)).toBe(true)
  expect(promptRequestHead('approval-a')?.text).toBe(send.line)
  offerPromptRequestAsk('approval-a', ask)
  expect(promptRequestHead('approval-a')?.text).toBe(send.line)
})

test('a delivered ask never repeats on a later mount', async () => {
  offerPromptRequestAsk('approval-a', ask)
  claimPromptRequestSpoken('approval-a', 'pane-a')
  const head = promptRequestHead('approval-a')!
  deliverPromptRequestSpoken('approval-a', head.id, 'pane-a')
  await Bun.sleep(650)
  expect(promptRequestHead('approval-a')).toBeNull()
  offerPromptRequestAsk('approval-a', ask)
  expect(promptRequestHead('approval-a')).toBeNull()
})

test('a press mirrors its busy action and refuses a second press in either pane', () => {
  expect(offerPromptRequestBusy('approval-a', send)).toBe(true)
  expect(promptRequestBusyAction('approval-a')).toEqual(send)
  expect(offerPromptRequestBusy('approval-a', cancel)).toBe(false)
  expect(promptRequestBusyAction('approval-a')).toEqual(send)
  expect(offerPromptRequestBusy('approval-b', cancel)).toBe(true)
  expect(promptRequestBusyAction('approval-b')).toEqual(cancel)
})

test('one pane claims the line, a leaving owner hands it over, delivered transfers inside the hold', async () => {
  retainPromptRequestSpoken('approval-a', 'pane-a')
  retainPromptRequestSpoken('approval-a', 'pane-b')
  offerPromptRequestAsk('approval-a', ask)
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(claimPromptRequestSpoken('approval-a', 'pane-b')).toBe('other')
  releasePromptRequestSpoken('approval-a', 'pane-a')
  expect(claimPromptRequestSpoken('approval-a', 'pane-b')).toBe('pending')
  const head = promptRequestHead('approval-a')!
  expect(deliverPromptRequestSpoken('approval-a', head.id, 'pane-a')).toBe(false)
  expect(deliverPromptRequestSpoken('approval-a', head.id, 'pane-b')).toBe(true)
  // While the delivered owner stays, the other pane keeps an empty
  // label: exactly one filled region. A notice queues behind the hold.
  retainPromptRequestSpoken('approval-a', 'pane-a')
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('other')
  offerPromptRequestNotice('approval-a', 'expand:pane-b', 'Showing all lines.')
  // The owner leaves right after delivery: the remaining pane claims
  // the delivered line for the rest of the hold, then the next line
  // still clears after it.
  releasePromptRequestSpoken('approval-a', 'pane-b')
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('delivered')
  expect(promptRequestHead('approval-a')).toEqual({ id: head.id, text: ask })
  await Bun.sleep(650)
  expect(promptRequestHead('approval-a')?.text).toBe('Showing all lines.')
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('pending')
})

test('a fast failure queues behind the busy line and holds before clearing it', async () => {
  offerPromptRequestBusy('approval-a', send)
  claimPromptRequestSpoken('approval-a', 'pane-a')
  const busy = promptRequestHead('approval-a')!
  deliverPromptRequestSpoken('approval-a', busy.id, 'pane-a')
  offerPromptRequestError('approval-a', failure)
  expect(promptRequestHead('approval-a')).toEqual({ id: busy.id, text: send.line })
  expect(promptRequestBusyAction('approval-a')).toBeNull()
  expect(promptRequestError('approval-a')).toBe(failure)
  await Bun.sleep(650)
  expect(promptRequestHead('approval-a')?.text).toBe(failure)
  expect(claimPromptRequestSpoken('approval-a', 'pane-b')).toBe('pending')
})

test('only the press in flight may fail, a repeat failure is fresh, retry supersedes undelivered lines', async () => {
  offerPromptRequestError('approval-a', failure)
  expect(promptRequestHead('approval-a')).toBeNull()
  offerPromptRequestBusy('approval-a', send)
  offerPromptRequestError('approval-a', failure)
  // A card mounting after the failure does not offer it again.
  offerPromptRequestError('approval-a', failure)
  // Retry before either line fills: only the new press speaks.
  expect(offerPromptRequestBusy('approval-a', cancel)).toBe(true)
  expect(promptRequestError('approval-a')).toBe('')
  expect(promptRequestHead('approval-a')?.text).toBe(cancel.line)
  claimPromptRequestSpoken('approval-a', 'pane-b')
  const second = promptRequestHead('approval-a')!
  deliverPromptRequestSpoken('approval-a', second.id, 'pane-b')
  offerPromptRequestError('approval-a', failure)
  await Bun.sleep(650)
  const repeat = promptRequestHead('approval-a')!
  expect(repeat.text).toBe(failure)
  expect(repeat.id).toBeGreaterThan(second.id)
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('pending')
})

test('notices coalesce by key, highlight moves speak once across panes and again on return', () => {
  offerPromptRequestAsk('approval-a', ask)
  offerPromptRequestNotice('approval-a', 'highlight', 'Trust and connect highlighted.')
  offerPromptRequestNotice('approval-a', 'highlight', 'Trust and connect highlighted.')
  offerPromptRequestNotice('approval-a', 'highlight', 'Don’t connect highlighted.')
  offerPromptRequestNotice('approval-a', 'expand:pane-a', 'Showing all lines.')
  offerPromptRequestNotice('approval-a', 'expand:pane-a', 'Showing less.')
  // The ask is still head; answering supersedes every undelivered notice.
  expect(promptRequestHead('approval-a')?.text).toBe(ask)
  offerPromptRequestBusy('approval-a', send)
  expect(promptRequestHead('approval-a')?.text).toBe(send.line)
  offerPromptRequestError('approval-a', failure)
  offerPromptRequestNotice('approval-a', 'highlight', 'Trust and connect highlighted.')
  offerPromptRequestNotice('approval-a', 'highlight', 'Don’t connect highlighted.')
  offerPromptRequestNotice('approval-a', 'highlight', 'Trust and connect highlighted.')
})

test('expanding the command well during a busy press speaks after the busy line, a failure speaks before it, a retry supersedes it', async () => {
  offerPromptRequestBusy('approval-a', send)
  claimPromptRequestSpoken('approval-a', 'pane-a')
  const busy = promptRequestHead('approval-a')!
  deliverPromptRequestSpoken('approval-a', busy.id, 'pane-a')
  // The well stays open for reading while the answer sends. Opening
  // then closing it coalesces to the latest line, claimed once.
  offerPromptRequestNotice('approval-a', 'expand:pane-a', 'Showing all lines.')
  offerPromptRequestNotice('approval-a', 'expand:pane-a', 'Showing less.')
  expect(promptRequestHead('approval-a')).toEqual({ id: busy.id, text: send.line })
  await Bun.sleep(650)
  expect(promptRequestHead('approval-a')?.text).toBe('Showing less.')
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(claimPromptRequestSpoken('approval-a', 'pane-b')).toBe('other')
  // A failure landing after the expand speaks first; the expand
  // confirmation still lands after it.
  offerPromptRequestBusy('approval-b', cancel)
  offerPromptRequestNotice('approval-b', 'expand:pane-b', 'Showing all lines.')
  offerPromptRequestError('approval-b', failure)
  claimPromptRequestSpoken('approval-b', 'pane-b')
  const secondBusy = promptRequestHead('approval-b')!
  expect(secondBusy.text).toBe(cancel.line)
  deliverPromptRequestSpoken('approval-b', secondBusy.id, 'pane-b')
  await Bun.sleep(650)
  const failed = promptRequestHead('approval-b')!
  expect(failed.text).toBe(failure)
  claimPromptRequestSpoken('approval-b', 'pane-b')
  deliverPromptRequestSpoken('approval-b', failed.id, 'pane-b')
  await Bun.sleep(650)
  expect(promptRequestHead('approval-b')?.text).toBe('Showing all lines.')
  // A retry before the queued well line lands supersedes it and the failure.
  offerPromptRequestBusy('approval-c', send)
  offerPromptRequestNotice('approval-c', 'expand:pane-a', 'Showing all lines.')
  offerPromptRequestError('approval-c', failure)
  expect(offerPromptRequestBusy('approval-c', cancel)).toBe(true)
  expect(promptRequestHead('approval-c')?.text).toBe(cancel.line)
  // Expanding after a failure queues behind it until the same retry.
  offerPromptRequestBusy('approval-d', send)
  offerPromptRequestError('approval-d', failure)
  offerPromptRequestNotice('approval-d', 'expand:pane-a', 'Showing less.')
  expect(offerPromptRequestBusy('approval-d', cancel)).toBe(true)
  expect(promptRequestHead('approval-d')?.text).toBe(cancel.line)
})

test('typing clears the visible failure in every pane, the spoken line still lands', () => {
  offerPromptRequestBusy('approval-a', send)
  offerPromptRequestError('approval-a', failure)
  expect(promptRequestError('approval-a')).toBe(failure)
  clearPromptRequestError('approval-a')
  expect(promptRequestError('approval-a')).toBe('')
  expect(promptRequestHead('approval-a')?.text).toBe(send.line)
})

test('a landed answer settles into a tombstone, so return speaks nothing and a second press is refused', async () => {
  offerPromptRequestBusy('approval-a', cancel)
  settlePromptRequestSpoken('approval-a')
  // The undelivered busy line clears; the landed press stays named so
  // the password form mirrors it locked instead of going live.
  expect(promptRequestLanded('approval-a')).toBe(true)
  expect(promptRequestBusyAction('approval-a')).toEqual(cancel)
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('none')
  expect(promptRequestHead('approval-a')).toBeNull()
  // A return mount offers the ask again, expanding the well offers a
  // notice, and a second press tries to answer: all refused.
  offerPromptRequestAsk('approval-a', ask)
  offerPromptRequestNotice('approval-a', 'expand:pane-a', 'Showing all lines.')
  offerPromptRequestError('approval-a', failure)
  expect(offerPromptRequestBusy('approval-a', send)).toBe(false)
  expect(promptRequestHead('approval-a')).toBeNull()
  expect(promptRequestError('approval-a')).toBe('')
  // A delivered busy line keeps its hold through settle, then clears
  // without reviving the ask.
  offerPromptRequestBusy('approval-b', send)
  claimPromptRequestSpoken('approval-b', 'pane-a')
  const busy = promptRequestHead('approval-b')!
  deliverPromptRequestSpoken('approval-b', busy.id, 'pane-a')
  settlePromptRequestSpoken('approval-b')
  expect(promptRequestHead('approval-b')).toEqual({ id: busy.id, text: send.line })
  await Bun.sleep(650)
  expect(promptRequestHead('approval-b')).toBeNull()
  offerPromptRequestAsk('approval-b', ask)
  expect(promptRequestHead('approval-b')).toBeNull()
  expect(promptRequestLanded('approval-b')).toBe(true)
})

test('a pane mounting during sending syncs busy, then failure or landed cleanup', () => {
  const trust = { kind: 'trust' as const, line: 'Sending your choice: Trust and connect.' }
  expect(offerPromptRequestBusy('approval-a', trust)).toBe(true)
  // The mounting pane reads the same busy action and claims the line
  // after the pressing pane leaves before delivery.
  expect(promptRequestBusyAction('approval-a')).toEqual(trust)
  expect(claimPromptRequestSpoken('approval-a', 'pane-a')).toBe('pending')
  releasePromptRequestSpoken('approval-a', 'pane-a')
  expect(claimPromptRequestSpoken('approval-a', 'pane-b')).toBe('pending')
  offerPromptRequestError('approval-a', failure)
  expect(promptRequestBusyAction('approval-a')).toBeNull()
  expect(promptRequestError('approval-a')).toBe(failure)
  // Retry from the mounted pane, then a landed answer settles speech.
  expect(offerPromptRequestBusy('approval-a', trust)).toBe(true)
  settlePromptRequestSpoken('approval-a')
  expect(promptRequestLanded('approval-a')).toBe(true)
  expect(promptRequestBusyAction('approval-a')).toEqual(trust)
  expect(promptRequestError('approval-a')).toBe('')
  expect(promptRequestHead('approval-a')).toBeNull()
})

test('abandoned undelivered lines stay bounded, mounted and in-flight entries are protected', () => {
  // Forty asks abandoned before their fill: the store holds the cap,
  // oldest evicted first even with a queued line.
  for (let i = 0; i < 40; i++) offerPromptRequestAsk(`approval-${i}`, ask)
  expect(promptRequestSpokenEntries().size).toBe(32)
  expect(promptRequestHead('approval-0')).toBeNull()
  expect(promptRequestHead('approval-39')?.text).toBe(ask)
  resetPromptRequestSpoken()
  // A mounted card and a press in flight survive the same churn, and a
  // failure landing while away survives until return within the cap.
  retainPromptRequestSpoken('approval-mounted', 'pane-a')
  offerPromptRequestAsk('approval-mounted', ask)
  offerPromptRequestBusy('approval-press', send)
  offerPromptRequestBusy('approval-failed', send)
  offerPromptRequestError('approval-failed', failure)
  for (let i = 0; i < 20; i++) offerPromptRequestAsk(`approval-${i}`, ask)
  expect(promptRequestError('approval-failed')).toBe(failure)
  expect(promptRequestHead('approval-failed')?.text).toBe(send.line)
  for (let i = 20; i < 40; i++) offerPromptRequestAsk(`approval-${i}`, ask)
  expect(promptRequestHead('approval-mounted')?.text).toBe(ask)
  expect(promptRequestBusyAction('approval-press')).toEqual(send)
})
