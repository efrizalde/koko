import { afterEach, expect, test } from 'bun:test'
import {
  SECRET_REQUEST_ERROR,
  claimSecretRequestSpoken,
  deliverSecretRequestSpoken,
  forgetSecretRequestSpoken,
  offerSecretRequestBusy,
  offerSecretRequestError,
  releaseSecretRequestSpoken,
  resetSecretRequestSpoken,
  secretRequestBusyAction,
  secretRequestBusyLine,
  secretRequestSpokenEntries,
} from './secretRequestSpoken.ts'

afterEach(resetSecretRequestSpoken)

test('the busy lines name the press, never the secret value', () => {
  expect(secretRequestBusyLine('save')).toBe('Saving the secret.')
  expect(secretRequestBusyLine('decline')).toBe('Declining the secret request.')
})

test('one pane claims the line, a leaving owner hands it over, delivered never repeats', () => {
  expect(offerSecretRequestBusy('approval-a', 'save')).toBe(true)
  expect(claimSecretRequestSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(claimSecretRequestSpoken('approval-a', 'pane-b')).toBe('other')
  // The owner leaves before delivery, so the remaining pane speaks.
  releaseSecretRequestSpoken('approval-a', 'pane-a')
  expect(claimSecretRequestSpoken('approval-a', 'pane-b')).toBe('pending')
  const attempt = secretRequestSpokenEntries().get('approval-a')!.attempt
  expect(deliverSecretRequestSpoken('approval-a', attempt, 'pane-a')).toBe(false)
  expect(deliverSecretRequestSpoken('approval-a', attempt, 'pane-b')).toBe(true)
  // Returning to the thread stays silent in either pane.
  releaseSecretRequestSpoken('approval-a', 'pane-b')
  expect(claimSecretRequestSpoken('approval-a', 'pane-a')).toBe('delivered')
  expect(claimSecretRequestSpoken('approval-a', 'pane-b')).toBe('delivered')
})

test('a press mirrors its busy action to the other pane and refuses a second press', () => {
  // Press Decline in pane A: pane B reads the same busy action, so it
  // disables its field and buttons and labels the primary Declining.
  expect(secretRequestBusyAction('approval-a')).toBeNull()
  expect(offerSecretRequestBusy('approval-a', 'decline')).toBe(true)
  expect(secretRequestBusyAction('approval-a')).toBe('decline')
  // A press in pane B is refused and cannot flip the mirrored action.
  expect(offerSecretRequestBusy('approval-a', 'save')).toBe(false)
  expect(offerSecretRequestBusy('approval-a', 'decline')).toBe(false)
  expect(secretRequestBusyAction('approval-a')).toBe('decline')
  // A different card is its own answer.
  expect(offerSecretRequestBusy('approval-b', 'save')).toBe(true)
  expect(secretRequestBusyAction('approval-b')).toBe('save')
})

test('a failure releases the mirrored busy action for retry in either pane', () => {
  expect(offerSecretRequestBusy('approval-a', 'decline')).toBe(true)
  expect(secretRequestBusyAction('approval-a')).toBe('decline')
  offerSecretRequestError('approval-a')
  expect(secretRequestBusyAction('approval-a')).toBeNull()
  // Retry from the other pane mirrors the new action.
  expect(offerSecretRequestBusy('approval-a', 'save')).toBe(true)
  expect(secretRequestBusyAction('approval-a')).toBe('save')
  forgetSecretRequestSpoken('approval-a')
  expect(secretRequestBusyAction('approval-a')).toBeNull()
})

test('a failure releases the press, and a repeat failure is a fresh line', () => {
  expect(offerSecretRequestBusy('approval-a', 'save')).toBe(true)
  offerSecretRequestError('approval-a')
  const first = secretRequestSpokenEntries().get('approval-a')!
  expect(first.line).toBe(SECRET_REQUEST_ERROR)
  expect(claimSecretRequestSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(deliverSecretRequestSpoken('approval-a', first.attempt, 'pane-a')).toBe(true)
  // Retry speaks busy again, then the same failure words as a new attempt.
  expect(offerSecretRequestBusy('approval-a', 'save')).toBe(true)
  offerSecretRequestError('approval-a')
  const second = secretRequestSpokenEntries().get('approval-a')!
  expect(second.line).toBe(SECRET_REQUEST_ERROR)
  expect(second.attempt).toBeGreaterThan(first.attempt)
  expect(claimSecretRequestSpoken('approval-a', 'pane-b')).toBe('pending')
})

test('a landed answer forgets the entry, so nothing speaks after', () => {
  expect(offerSecretRequestBusy('approval-a', 'decline')).toBe(true)
  forgetSecretRequestSpoken('approval-a')
  expect(claimSecretRequestSpoken('approval-a', 'pane-a')).toBe('none')
  expect(secretRequestSpokenEntries().has('approval-a')).toBe(false)
})
