import { afterEach, expect, test } from 'bun:test'
import {
  PROVISION_REQUEST_ERROR,
  claimProvisionRequestSpoken,
  clearProvisionRequestError,
  deliverProvisionRequestSpoken,
  forgetProvisionRequestSpoken,
  offerProvisionRequestBusy,
  offerProvisionRequestError,
  provisionRequestBusyAction,
  provisionRequestError,
  provisionRequestHead,
  releaseProvisionRequestSpoken,
  resetProvisionRequestSpoken,
} from './provisionRequestSpoken.ts'

afterEach(resetProvisionRequestSpoken)

const cancel = { busyLabel: 'Cancelling…', line: 'Cancelling the request to add koko to os-kdi.' }
const add = { busyLabel: 'Adding to os-kdi…', line: 'Adding koko to os-kdi.' }

test('a press mirrors its busy action and refuses a second press in either pane', () => {
  expect(offerProvisionRequestBusy('approval-a', cancel)).toBe(true)
  expect(provisionRequestBusyAction('approval-a')).toEqual(cancel)
  expect(offerProvisionRequestBusy('approval-a', add)).toBe(false)
  expect(provisionRequestBusyAction('approval-a')).toEqual(cancel)
  expect(offerProvisionRequestBusy('approval-b', add)).toBe(true)
  expect(provisionRequestBusyAction('approval-b')).toEqual(add)
})

test('one pane claims the line, a leaving owner hands it over, delivered never repeats', () => {
  offerProvisionRequestBusy('approval-a', add)
  expect(claimProvisionRequestSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(claimProvisionRequestSpoken('approval-a', 'pane-b')).toBe('other')
  releaseProvisionRequestSpoken('approval-a', 'pane-a')
  expect(claimProvisionRequestSpoken('approval-a', 'pane-b')).toBe('pending')
  const head = provisionRequestHead('approval-a')!
  expect(deliverProvisionRequestSpoken('approval-a', head.id, 'pane-a')).toBe(false)
  expect(deliverProvisionRequestSpoken('approval-a', head.id, 'pane-b')).toBe(true)
  releaseProvisionRequestSpoken('approval-a', 'pane-b')
  expect(claimProvisionRequestSpoken('approval-a', 'pane-a')).toBe('delivered')
  expect(claimProvisionRequestSpoken('approval-a', 'pane-b')).toBe('delivered')
})

test('a fast failure queues behind the busy line and holds before clearing it', async () => {
  offerProvisionRequestBusy('approval-a', add)
  claimProvisionRequestSpoken('approval-a', 'pane-a')
  const busy = provisionRequestHead('approval-a')!
  deliverProvisionRequestSpoken('approval-a', busy.id, 'pane-a')
  offerProvisionRequestError('approval-a')
  // The failure cannot clear the filled busy line in the same tick.
  expect(provisionRequestHead('approval-a')).toEqual({ id: busy.id, text: add.line })
  expect(provisionRequestBusyAction('approval-a')).toBeNull()
  expect(provisionRequestError('approval-a')).toBe(PROVISION_REQUEST_ERROR)
  await Bun.sleep(650)
  expect(provisionRequestHead('approval-a')?.text).toBe(PROVISION_REQUEST_ERROR)
  expect(claimProvisionRequestSpoken('approval-a', 'pane-b')).toBe('pending')
})

test('a failure releases the press, a repeat failure is a fresh line, retry supersedes an undelivered failure', async () => {
  offerProvisionRequestBusy('approval-a', add)
  offerProvisionRequestError('approval-a')
  // Retry before either line fills: only the new press speaks.
  expect(offerProvisionRequestBusy('approval-a', cancel)).toBe(true)
  expect(provisionRequestError('approval-a')).toBe('')
  expect(provisionRequestHead('approval-a')?.text).toBe(cancel.line)
  claimProvisionRequestSpoken('approval-a', 'pane-b')
  const second = provisionRequestHead('approval-a')!
  deliverProvisionRequestSpoken('approval-a', second.id, 'pane-b')
  offerProvisionRequestError('approval-a')
  await Bun.sleep(650)
  const repeat = provisionRequestHead('approval-a')!
  expect(repeat.text).toBe(PROVISION_REQUEST_ERROR)
  expect(repeat.id).toBeGreaterThan(second.id)
  expect(claimProvisionRequestSpoken('approval-a', 'pane-a')).toBe('pending')
})

test('editing the folder clears the visible failure in every pane', () => {
  offerProvisionRequestBusy('approval-a', add)
  offerProvisionRequestError('approval-a')
  expect(provisionRequestError('approval-a')).toBe(PROVISION_REQUEST_ERROR)
  clearProvisionRequestError('approval-a')
  expect(provisionRequestError('approval-a')).toBe('')
  // The spoken failure still lands: it is the result of the press.
  expect(provisionRequestHead('approval-a')?.text).toBe(add.line)
})

test('a landed answer forgets the entry, so nothing speaks after', () => {
  offerProvisionRequestBusy('approval-a', cancel)
  forgetProvisionRequestSpoken('approval-a')
  expect(claimProvisionRequestSpoken('approval-a', 'pane-a')).toBe('none')
  expect(provisionRequestBusyAction('approval-a')).toBeNull()
  expect(provisionRequestHead('approval-a')).toBeNull()
})
