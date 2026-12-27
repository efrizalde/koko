import { afterEach, expect, test } from 'bun:test'
import {
  claimMessagePinSpoken,
  deliverMessagePinSpoken,
  forgetDeliveredMessagePinResult,
  forgetMessagePinBusy,
  messagePinBusyLine,
  messagePinResultLine,
  messagePinSpokenEntries,
  messagePinSpokenId,
  offerMessagePinBusy,
  offerMessagePinResult,
  registerMessagePinAnnouncer,
  releaseMessagePinSpoken,
  resetMessagePinSpoken,
  type MessagePinIdentity,
} from './messagePinSpoken.ts'

afterEach(resetMessagePinSpoken)

const identity = (machine = 'local', thread = 'thread-a', message = 'message-a'): MessagePinIdentity =>
  ({ machine, thread, message })

test('the lines name the press and result, never the message preview', () => {
  expect(messagePinBusyLine(true)).toBe('Pinning message.')
  expect(messagePinBusyLine(false)).toBe('Unpinning message.')
  expect(messagePinResultLine(true)).toBe('Message pinned.')
  expect(messagePinResultLine(false)).toBe('Message unpinned.')
})

test('one announcer claims each line, a leaving owner hands it over, delivered never repeats', () => {
  const pin = identity()
  const id = messagePinSpokenId(pin)
  const attempt = offerMessagePinBusy(pin, true)!
  expect(claimMessagePinSpoken(id, 'transcript')).toBe('pending')
  expect(claimMessagePinSpoken(id, 'list')).toBe('other')
  releaseMessagePinSpoken(id, 'transcript')
  expect(claimMessagePinSpoken(id, 'list')).toBe('pending')
  expect(deliverMessagePinSpoken(id, attempt, 'transcript')).toBe(false)
  expect(deliverMessagePinSpoken(id, attempt, 'list')).toBe(true)
  releaseMessagePinSpoken(id, 'list')
  expect(claimMessagePinSpoken(id, 'transcript')).toBe('delivered')

  expect(offerMessagePinResult(pin, attempt)).toBe(true)
  expect(messagePinSpokenEntries().get(id)?.line).toBe('Message pinned.')
  expect(claimMessagePinSpoken(id, 'transcript')).toBe('pending')
  const resultAttempt = messagePinSpokenEntries().get(id)!.attempt
  expect(deliverMessagePinSpoken(id, resultAttempt, 'transcript')).toBe(true)
  forgetDeliveredMessagePinResult(id, resultAttempt, 'transcript')
  expect(claimMessagePinSpoken(id, 'list')).toBe('none')
})

test('a press claims the change across panes and lists until it settles', () => {
  const pin = identity()
  const attempt = offerMessagePinBusy(pin, false)!
  expect(offerMessagePinBusy(pin, false)).toBeNull()
  expect(offerMessagePinBusy(pin, true)).toBeNull()
  // A different message is its own press.
  expect(offerMessagePinBusy(identity('local', 'thread-a', 'message-b'), true)).not.toBeNull()
  // Failure releases the press for retry; its toast speaks instead.
  forgetMessagePinBusy(pin, attempt)
  expect(offerMessagePinBusy(pin, false)).not.toBeNull()
})

test('a stale settle cannot overwrite a newer press', () => {
  const pin = identity()
  const first = offerMessagePinBusy(pin, true)!
  forgetMessagePinBusy(pin, first)
  const second = offerMessagePinBusy(pin, true)!
  expect(offerMessagePinResult(pin, first)).toBe(false)
  expect(messagePinSpokenEntries().get(messagePinSpokenId(pin))?.phase).toBe('busy')
  expect(offerMessagePinResult(pin, second)).toBe(true)
})

test('identical thread and message ids on different machines stay independent while both show', () => {
  const here = identity('local')
  const away = identity('away')
  const unregisterHere = registerMessagePinAnnouncer('here', here)
  const unregisterAway = registerMessagePinAnnouncer('away', away)
  const hereAttempt = offerMessagePinBusy(here, true)!
  const awayAttempt = offerMessagePinBusy(away, false)!
  expect(offerMessagePinResult(here, hereAttempt)).toBe(true)
  expect(messagePinSpokenEntries().get(messagePinSpokenId(here))?.line).toBe('Message pinned.')
  expect(messagePinSpokenEntries().get(messagePinSpokenId(away))?.line).toBe('Unpinning message.')
  expect(offerMessagePinResult(away, awayAttempt)).toBe(true)
  expect(messagePinSpokenEntries().get(messagePinSpokenId(away))?.line).toBe('Message unpinned.')
  unregisterHere()
  unregisterAway()
})

test('a pending line follows a thread move once no announcer remains on the old machine', () => {
  const oldIdentity = identity('old-machine')
  const newIdentity = identity('new-machine')
  const unregisterOld = registerMessagePinAnnouncer('old-pane', oldIdentity)
  const attempt = offerMessagePinBusy(oldIdentity, true)!
  expect(offerMessagePinResult(oldIdentity, attempt)).toBe(true)
  // The new pane opens beside the old one: it must not steal the line.
  const unregisterNew = registerMessagePinAnnouncer('new-pane', newIdentity)
  expect(messagePinSpokenEntries().has(messagePinSpokenId(oldIdentity))).toBe(true)
  expect(messagePinSpokenEntries().has(messagePinSpokenId(newIdentity))).toBe(false)
  // The old pane leaves: the remaining announcer inherits the result.
  unregisterOld()
  expect(messagePinSpokenEntries().has(messagePinSpokenId(oldIdentity))).toBe(false)
  expect(messagePinSpokenEntries().get(messagePinSpokenId(newIdentity))?.line).toBe('Message pinned.')
  expect(claimMessagePinSpoken(messagePinSpokenId(newIdentity), 'new-pane')).toBe('pending')
  unregisterNew()
})

test('a result settling while away waits for a returning announcer', () => {
  const pin = identity()
  const attempt = offerMessagePinBusy(pin, false)!
  expect(offerMessagePinResult(pin, attempt)).toBe(true)
  const unregister = registerMessagePinAnnouncer('returning-list', pin)
  expect(claimMessagePinSpoken(messagePinSpokenId(pin), 'returning-list')).toBe('pending')
  unregister()
})
