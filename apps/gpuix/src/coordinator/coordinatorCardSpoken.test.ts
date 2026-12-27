import { afterEach, expect, test } from 'bun:test'
import {
  claimCoordinatorCardSpoken,
  coordinatorCardBusyAction,
  coordinatorCardError,
  coordinatorCardHead,
  deliverCoordinatorCardSpoken,
  forgetCoordinatorCardSpoken,
  offerCoordinatorCardBusy,
  offerCoordinatorCardError,
  releaseCoordinatorCardSpoken,
  resetCoordinatorCardSpoken,
} from './coordinatorCardSpoken.ts'

afterEach(resetCoordinatorCardSpoken)

const decline = { busyLabel: 'Declining…', line: 'Declining the Coordinator request.' }
const apply = { busyLabel: 'Applying…', line: 'Applying 3 changes.' }
const failure = 'Unable to send your answer. Check the connection and try again.'

test('a press mirrors its busy action and refuses a second press in either pane', () => {
  expect(offerCoordinatorCardBusy('approval-a', decline)).toBe(true)
  expect(coordinatorCardBusyAction('approval-a')).toEqual(decline)
  expect(offerCoordinatorCardBusy('approval-a', apply)).toBe(false)
  expect(coordinatorCardBusyAction('approval-a')).toEqual(decline)
  expect(offerCoordinatorCardBusy('approval-b', apply)).toBe(true)
  expect(coordinatorCardBusyAction('approval-b')).toEqual(apply)
})

test('one pane claims the line, a leaving owner hands it over, delivered never repeats', () => {
  offerCoordinatorCardBusy('approval-a', apply)
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-b')).toBe('other')
  releaseCoordinatorCardSpoken('approval-a', 'pane-a')
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-b')).toBe('pending')
  const head = coordinatorCardHead('approval-a')!
  expect(deliverCoordinatorCardSpoken('approval-a', head.id, 'pane-a')).toBe(false)
  expect(deliverCoordinatorCardSpoken('approval-a', head.id, 'pane-b')).toBe(true)
  releaseCoordinatorCardSpoken('approval-a', 'pane-b')
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-a')).toBe('delivered')
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-b')).toBe('delivered')
})

test('a fast failure queues behind the busy line and holds before clearing it', async () => {
  offerCoordinatorCardBusy('approval-a', apply)
  claimCoordinatorCardSpoken('approval-a', 'pane-a')
  const busy = coordinatorCardHead('approval-a')!
  deliverCoordinatorCardSpoken('approval-a', busy.id, 'pane-a')
  offerCoordinatorCardError('approval-a', failure)
  // The failure cannot clear the filled busy line in the same tick.
  expect(coordinatorCardHead('approval-a')).toEqual({ id: busy.id, text: apply.line })
  expect(coordinatorCardBusyAction('approval-a')).toBeNull()
  expect(coordinatorCardError('approval-a')).toBe(failure)
  await Bun.sleep(650)
  expect(coordinatorCardHead('approval-a')?.text).toBe(failure)
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-b')).toBe('pending')
})

test('a failure releases the press, a repeat failure is a fresh line, retry supersedes an undelivered failure', async () => {
  offerCoordinatorCardBusy('approval-a', apply)
  offerCoordinatorCardError('approval-a', failure)
  // Retry before either line fills: only the new press speaks.
  expect(offerCoordinatorCardBusy('approval-a', decline)).toBe(true)
  expect(coordinatorCardError('approval-a')).toBe('')
  expect(coordinatorCardHead('approval-a')?.text).toBe(decline.line)
  claimCoordinatorCardSpoken('approval-a', 'pane-b')
  const second = coordinatorCardHead('approval-a')!
  deliverCoordinatorCardSpoken('approval-a', second.id, 'pane-b')
  offerCoordinatorCardError('approval-a', failure)
  await Bun.sleep(650)
  const repeat = coordinatorCardHead('approval-a')!
  expect(repeat.text).toBe(failure)
  expect(repeat.id).toBeGreaterThan(second.id)
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-a')).toBe('pending')
})

test('a landed answer forgets the entry, so nothing speaks after', () => {
  offerCoordinatorCardBusy('approval-a', decline)
  forgetCoordinatorCardSpoken('approval-a')
  expect(claimCoordinatorCardSpoken('approval-a', 'pane-a')).toBe('none')
  expect(coordinatorCardBusyAction('approval-a')).toBeNull()
  expect(coordinatorCardHead('approval-a')).toBeNull()
})
