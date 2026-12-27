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
  rekeyMessagePinSpoken,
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

test('a confirmed move rekeys a pending line to the continued thread id', () => {
  const departed = identity('machine-1', 'thread-1')
  const continued = identity('machine-2', 'thread-2')
  const unregisterOld = registerMessagePinAnnouncer('old-pane', departed)
  const attempt = offerMessagePinBusy(departed, true)!
  expect(offerMessagePinResult(departed, attempt)).toBe(true)
  // The move confirms: the work continues as thread-2 on machine-2.
  rekeyMessagePinSpoken(
    { machine: 'machine-1', thread: 'thread-1' },
    { machine: 'machine-2', thread: 'thread-2' },
  )
  expect(messagePinSpokenEntries().has(messagePinSpokenId(departed))).toBe(false)
  expect(messagePinSpokenEntries().get(messagePinSpokenId(continued))?.line).toBe('Message pinned.')
  // The departed pane leaves and the continued announcer speaks it once.
  unregisterOld()
  const unregisterNew = registerMessagePinAnnouncer('new-pane', continued)
  expect(claimMessagePinSpoken(messagePinSpokenId(continued), 'new-pane')).toBe('pending')
  expect(deliverMessagePinSpoken(messagePinSpokenId(continued), attempt, 'new-pane')).toBe(true)
  expect(claimMessagePinSpoken(messagePinSpokenId(continued), 'another-pane')).toBe('delivered')
  unregisterNew()
})

test('replaying the confirmed move keeps the continued claim owner', () => {
  const departed = identity('machine-1', 'thread-1')
  const continued = identity('machine-2', 'thread-2')
  const attempt = offerMessagePinBusy(departed, true)!
  expect(offerMessagePinResult(departed, attempt)).toBe(true)
  const move = () => rekeyMessagePinSpoken(
    { machine: 'machine-1', thread: 'thread-1' },
    { machine: 'machine-2', thread: 'thread-2' },
  )
  move()
  expect(claimMessagePinSpoken(messagePinSpokenId(continued), 'new-pane')).toBe('pending')
  // The confirmed-move observer replays on later list changes.
  move()
  expect(claimMessagePinSpoken(messagePinSpokenId(continued), 'another-pane')).toBe('other')
  expect(deliverMessagePinSpoken(messagePinSpokenId(continued), attempt, 'new-pane')).toBe(true)
})

test('a press settling after the confirmed move lands on the continued thread', () => {
  const departed = identity('machine-1', 'thread-1')
  const continued = identity('machine-2', 'thread-2')
  const attempt = offerMessagePinBusy(departed, false)!
  rekeyMessagePinSpoken(
    { machine: 'machine-1', thread: 'thread-1' },
    { machine: 'machine-2', thread: 'thread-2' },
  )
  // The busy entry followed the move, so the settle under the departed
  // identity resolves through the alias to the continued entry.
  expect(messagePinSpokenEntries().get(messagePinSpokenId(continued))?.line).toBe('Unpinning message.')
  expect(offerMessagePinResult(departed, attempt)).toBe(true)
  expect(messagePinSpokenEntries().get(messagePinSpokenId(continued))?.line).toBe('Message unpinned.')
  // A second move chains: settling under the first identity still lands.
  const third = identity('machine-3', 'thread-3')
  rekeyMessagePinSpoken(
    { machine: 'machine-2', thread: 'thread-2' },
    { machine: 'machine-3', thread: 'thread-3' },
  )
  expect(messagePinSpokenEntries().get(messagePinSpokenId(third))?.line).toBe('Message unpinned.')
  expect(claimMessagePinSpoken(messagePinSpokenId(third), 'third-pane')).toBe('pending')
})

test('a failed press after the move forgets the continued busy entry', () => {
  const departed = identity('machine-1', 'thread-1')
  const continued = identity('machine-2', 'thread-2')
  const attempt = offerMessagePinBusy(departed, true)!
  rekeyMessagePinSpoken(
    { machine: 'machine-1', thread: 'thread-1' },
    { machine: 'machine-2', thread: 'thread-2' },
  )
  forgetMessagePinBusy(departed, attempt)
  expect(messagePinSpokenEntries().has(messagePinSpokenId(continued))).toBe(false)
})

test('rekeying leaves an identical thread id on the peer machine independent', () => {
  const here = identity('machine-1', 'thread-1')
  const identical = identity('machine-2', 'thread-1')
  const continued = identity('machine-2', 'thread-2')
  const unregisterHere = registerMessagePinAnnouncer('here', here)
  const unregisterIdentical = registerMessagePinAnnouncer('identical', identical)
  const hereAttempt = offerMessagePinBusy(here, true)!
  const identicalAttempt = offerMessagePinBusy(identical, false)!
  rekeyMessagePinSpoken(
    { machine: 'machine-1', thread: 'thread-1' },
    { machine: 'machine-2', thread: 'thread-2' },
  )
  // The identical-id thread on machine-2 keeps its own busy line; only the
  // departed thread's line moved to the continued identity.
  expect(messagePinSpokenEntries().get(messagePinSpokenId(identical))?.line).toBe('Unpinning message.')
  expect(messagePinSpokenEntries().get(messagePinSpokenId(continued))?.line).toBe('Pinning message.')
  expect(offerMessagePinResult(identical, identicalAttempt)).toBe(true)
  expect(offerMessagePinResult(here, hereAttempt)).toBe(true)
  expect(messagePinSpokenEntries().get(messagePinSpokenId(identical))?.line).toBe('Message unpinned.')
  expect(messagePinSpokenEntries().get(messagePinSpokenId(continued))?.line).toBe('Message pinned.')
  unregisterHere()
  unregisterIdentical()
})

test('a delivered result never repeats on the continued thread', () => {
  const departed = identity('machine-1', 'thread-1')
  const continued = identity('machine-2', 'thread-2')
  const attempt = offerMessagePinBusy(departed, true)!
  expect(offerMessagePinResult(departed, attempt)).toBe(true)
  expect(claimMessagePinSpoken(messagePinSpokenId(departed), 'old-pane')).toBe('pending')
  expect(deliverMessagePinSpoken(messagePinSpokenId(departed), attempt, 'old-pane')).toBe(true)
  rekeyMessagePinSpoken(
    { machine: 'machine-1', thread: 'thread-1' },
    { machine: 'machine-2', thread: 'thread-2' },
  )
  expect(messagePinSpokenEntries().has(messagePinSpokenId(continued))).toBe(false)
})

test('move aliases are bounded, oldest evicted first', () => {
  for (let i = 0; i < 33; i++) {
    rekeyMessagePinSpoken(
      { machine: 'machine-1', thread: `thread-${i}` },
      { machine: 'machine-2', thread: `continued-${i}` },
    )
  }
  // The newest alias still routes a press to the continued thread.
  expect(offerMessagePinBusy(identity('machine-1', 'thread-32'), true)).not.toBeNull()
  expect(messagePinSpokenEntries().has(messagePinSpokenId(identity('machine-2', 'continued-32')))).toBe(true)
  // The oldest was evicted, so its press stays under the departed identity.
  expect(offerMessagePinBusy(identity('machine-1', 'thread-0'), true)).not.toBeNull()
  expect(messagePinSpokenEntries().has(messagePinSpokenId(identity('machine-1', 'thread-0')))).toBe(true)
  expect(messagePinSpokenEntries().has(messagePinSpokenId(identity('machine-2', 'continued-0')))).toBe(false)
})

test('a result settling while away waits for a returning announcer', () => {
  const pin = identity()
  const attempt = offerMessagePinBusy(pin, false)!
  expect(offerMessagePinResult(pin, attempt)).toBe(true)
  const unregister = registerMessagePinAnnouncer('returning-list', pin)
  expect(claimMessagePinSpoken(messagePinSpokenId(pin), 'returning-list')).toBe('pending')
  unregister()
})
