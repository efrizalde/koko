import { afterEach, expect, test } from 'bun:test'
import {
  claimPermissionSpoken,
  deliverPermissionSpoken,
  claimPermissionPress,
  offerPermissionError,
  permissionBusyAction,
  permissionBusyOwner,
  permissionError,
  permissionHead,
  releasePermissionBusy,
  releasePermissionSyncBusy,
  releasePermissionSpoken,
  resetPermissionSpoken,
  syncPermissionBusy,
  syncPermissionSpoken,
} from './permissionSpoken.ts'

afterEach(resetPermissionSpoken)

const ask = 'Let Gallery use the camera. Choices: Open System Settings; Decline.'
const waiting = 'Waiting for the switch next to Gallery in Camera… Choices: Stop waiting; Open System Settings.'
const off = 'Camera is still off for Gallery. Choices: Open System Settings; Check again; Decline.'
const open = { key: 'open', busyLabel: 'Opening…', line: 'Opening System Settings.' }
const stop = { key: 'stop', busyLabel: 'Stopping…', line: 'Stopping waiting.' }
const failure = 'Unable to send your answer. Check the connection and try again.'

test('the same phase from two panes speaks once, and returning to it speaks again', async () => {
  syncPermissionSpoken('approval-a', ask, '')
  syncPermissionSpoken('approval-a', ask, '')
  expect(claimPermissionSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(claimPermissionSpoken('approval-a', 'pane-b')).toBe('other')
  const first = permissionHead('approval-a')!
  expect(deliverPermissionSpoken('approval-a', first.id, 'pane-b')).toBe(false)
  expect(deliverPermissionSpoken('approval-a', first.id, 'pane-a')).toBe(true)
  releasePermissionSpoken('approval-a', 'pane-a')
  expect(claimPermissionSpoken('approval-a', 'pane-b')).toBe('delivered')

  syncPermissionSpoken('approval-a', waiting, '')
  syncPermissionSpoken('approval-a', off, '')
  await Bun.sleep(650)
  const firstOff = permissionHead('approval-a')!
  expect(firstOff.text).toBe(off)
  claimPermissionSpoken('approval-a', 'pane-b')
  deliverPermissionSpoken('approval-a', firstOff.id, 'pane-b')
  await Bun.sleep(650)
  syncPermissionSpoken('approval-a', waiting, '')
  syncPermissionSpoken('approval-a', off, '')
  const repeated = permissionHead('approval-a')!
  expect(repeated.text).toBe(off)
  expect(repeated.id).toBeGreaterThan(firstOff.id)
})

test('a leaving owner hands an undelivered line to a remaining pane', () => {
  syncPermissionSpoken('approval-a', ask, '')
  expect(claimPermissionSpoken('approval-a', 'pane-a')).toBe('pending')
  releasePermissionSpoken('approval-a', 'pane-a')
  expect(claimPermissionSpoken('approval-a', 'pane-b')).toBe('pending')
})

test('answering before the question fills supersedes it, and a second press is refused', () => {
  syncPermissionSpoken('approval-a', ask, '')
  claimPermissionSpoken('approval-a', 'pane-a')
  const owner = claimPermissionPress('approval-a', open)!
  expect(owner).toBeTruthy()
  expect(permissionHead('approval-a')?.text).toBe(open.line)
  expect(permissionBusyAction('approval-a')).toEqual(open)
  // Stop then Escape, or the same waiting press in two panes: the same
  // action claims only once, and a different press is refused too.
  expect(claimPermissionPress('approval-a', open)).toBeNull()
  expect(claimPermissionPress('approval-a', stop)).toBeNull()
  expect(permissionBusyAction('approval-a')).toEqual(open)
  releasePermissionBusy('approval-a', { kind: 'direct', token: 'press-other' })
  releasePermissionSyncBusy('approval-a', open.key)
  expect(permissionBusyAction('approval-a')).toEqual(open)
  releasePermissionBusy('approval-a', owner)
  expect(permissionBusyAction('approval-a')).toBeNull()
})

test('sending sync is idempotent across panes and cannot release a direct press', () => {
  const decline = { key: 'decline', busyLabel: 'Sending…', line: 'Sending your answer.' }
  expect(syncPermissionBusy('approval-a', open)).toBe(true)
  const head = permissionHead('approval-a')!
  expect(syncPermissionBusy('approval-a', open)).toBe(true)
  expect(permissionHead('approval-a')).toEqual(head)
  expect(claimPermissionPress('approval-a', decline)).toBeNull()
  releasePermissionSyncBusy('approval-a', open.key)
  expect(permissionBusyAction('approval-a')).toBeNull()

  const owner = claimPermissionPress('approval-a', decline)!
  expect(syncPermissionBusy('approval-a', decline)).toBe(true)
  releasePermissionSyncBusy('approval-a', decline.key)
  expect(permissionBusyAction('approval-a')).toEqual(decline)
  releasePermissionBusy('approval-a', owner)
  expect(permissionBusyAction('approval-a')).toBeNull()
})

test('decline success transfers to sending ownership, Escape is refused, and clearing sending releases', () => {
  const decline = { key: 'decline', busyLabel: 'Sending…', line: 'Sending your answer.' }
  const cancel = { key: 'cancel', busyLabel: 'Canceling…', line: 'Canceling the turn.' }
  const owner = claimPermissionPress('approval-a', decline)!
  expect(permissionBusyOwner('approval-a')).toEqual(owner)
  expect(syncPermissionBusy('approval-a', decline, true)).toBe(true)
  expect(permissionBusyOwner('approval-a')).toEqual({ kind: 'sync', key: 'decline' })
  // The direct press settled successfully, but the sending row still owns it.
  releasePermissionBusy('approval-a', owner)
  expect(permissionBusyAction('approval-a')).toEqual(decline)
  expect(claimPermissionPress('approval-a', cancel)).toBeNull()
  releasePermissionSyncBusy('approval-a', 'decline')
  expect(permissionBusyAction('approval-a')).toBeNull()
  expect(claimPermissionPress('approval-a', cancel)).toBeTruthy()
})

test('a direct granted press flipping the phase does not transfer to a row sync', () => {
  const granted = { key: 'granted', busyLabel: 'Checking…', line: 'Checking whether it is on.' }
  const owner = claimPermissionPress('approval-a', granted)!
  expect(syncPermissionBusy('approval-a', granted)).toBe(true)
  expect(permissionBusyOwner('approval-a')).toEqual(owner)
  releasePermissionSyncBusy('approval-a', 'granted')
  expect(permissionBusyAction('approval-a')).toEqual(granted)
  expect(claimPermissionPress('approval-a', granted)).toBeNull()
  releasePermissionBusy('approval-a', owner)
  expect(permissionBusyAction('approval-a')).toBeNull()
})

test('cancel holds its claim until the interrupt settles, then a second Escape can retry', () => {
  const cancel = { key: 'cancel', busyLabel: 'Canceling…', line: 'Canceling the turn.' }
  const owner = claimPermissionPress('approval-a', cancel)!
  expect(permissionBusyOwner('approval-a')?.kind).toBe('direct')
  expect(claimPermissionPress('approval-a', cancel)).toBeNull()
  releasePermissionBusy('approval-a', owner)
  expect(claimPermissionPress('approval-a', cancel)).toBeTruthy()
})

test('a refused decline note or cancel leaves the running press claimed', () => {
  const owner = claimPermissionPress('approval-a', open)!
  expect(claimPermissionPress('approval-a', { key: 'decline', busyLabel: 'Sending…', line: 'Sending your answer.' })).toBeNull()
  offerPermissionError('approval-a', 'Wait for the current action to finish.')
  expect(permissionBusyAction('approval-a')).toEqual(open)
  expect(claimPermissionPress('approval-a', { key: 'cancel', busyLabel: 'Canceling…', line: 'Canceling the turn.' })).toBeNull()
  expect(permissionBusyAction('approval-a')).toEqual(open)
  releasePermissionBusy('approval-a', owner)
  expect(permissionBusyAction('approval-a')).toBeNull()
})

test('a phase change supersedes an undelivered busy line but keeps a queued failure', async () => {
  const owner = claimPermissionPress('approval-a', open)!
  offerPermissionError('approval-a', failure, owner)
  syncPermissionSpoken('approval-a', waiting, '')
  expect(permissionHead('approval-a')?.text).toBe(failure)
  claimPermissionSpoken('approval-a', 'pane-a')
  const head = permissionHead('approval-a')!
  deliverPermissionSpoken('approval-a', head.id, 'pane-a')
  await Bun.sleep(650)
  expect(permissionHead('approval-a')?.text).toBe(waiting)
})

test('a fast failure queues behind the busy line and holds before clearing it', async () => {
  const owner = claimPermissionPress('approval-a', open)!
  claimPermissionSpoken('approval-a', 'pane-a')
  const busy = permissionHead('approval-a')!
  deliverPermissionSpoken('approval-a', busy.id, 'pane-a')
  offerPermissionError('approval-a', failure, owner)
  expect(permissionHead('approval-a')).toEqual({ id: busy.id, text: open.line })
  expect(permissionBusyAction('approval-a')).toBeNull()
  expect(permissionError('approval-a')).toBe(failure)
  await Bun.sleep(650)
  expect(permissionHead('approval-a')?.text).toBe(failure)
  expect(claimPermissionSpoken('approval-a', 'pane-b')).toBe('pending')
})

test('a state failure speaks once until it clears, then a repeat speaks again', async () => {
  syncPermissionSpoken('approval-a', waiting, failure)
  syncPermissionSpoken('approval-a', waiting, failure)
  claimPermissionSpoken('approval-a', 'pane-a')
  const phase = permissionHead('approval-a')!
  deliverPermissionSpoken('approval-a', phase.id, 'pane-a')
  await Bun.sleep(650)
  const first = permissionHead('approval-a')!
  expect(first.text).toBe(failure)
  claimPermissionSpoken('approval-a', 'pane-a')
  deliverPermissionSpoken('approval-a', first.id, 'pane-a')
  await Bun.sleep(650)
  expect(permissionHead('approval-a')).toBeNull()

  syncPermissionSpoken('approval-a', waiting, '')
  syncPermissionSpoken('approval-a', waiting, failure)
  expect(permissionHead('approval-a')?.text).toBe(failure)
  expect(permissionHead('approval-a')?.id).toBeGreaterThan(first.id)
})

test('a press failure mirrors, retry supersedes it before delivery, and a repeat is fresh', async () => {
  const first = claimPermissionPress('approval-a', stop)!
  offerPermissionError('approval-a', failure, first)
  expect(permissionError('approval-a')).toBe(failure)
  const retry = claimPermissionPress('approval-a', open)!
  expect(retry).toBeTruthy()
  expect(permissionError('approval-a')).toBe('')
  expect(permissionHead('approval-a')?.text).toBe(open.line)
  claimPermissionSpoken('approval-a', 'pane-b')
  const busy = permissionHead('approval-a')!
  deliverPermissionSpoken('approval-a', busy.id, 'pane-b')
  offerPermissionError('approval-a', failure, retry)
  await Bun.sleep(650)
  expect(permissionHead('approval-a')?.text).toBe(failure)
  expect(permissionHead('approval-a')?.id).toBeGreaterThan(busy.id)
})
