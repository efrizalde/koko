import { afterEach, expect, test } from 'bun:test'
import {
  claimPermissionSpoken,
  deliverPermissionSpoken,
  offerPermissionBusy,
  offerPermissionError,
  permissionBusyAction,
  permissionError,
  permissionHead,
  releasePermissionBusy,
  releasePermissionSpoken,
  resetPermissionSpoken,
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
  expect(offerPermissionBusy('approval-a', open)).toBe(true)
  expect(permissionHead('approval-a')?.text).toBe(open.line)
  expect(permissionBusyAction('approval-a')).toEqual(open)
  expect(offerPermissionBusy('approval-a', stop)).toBe(false)
  expect(permissionBusyAction('approval-a')).toEqual(open)
  releasePermissionBusy('approval-a', stop.key)
  expect(permissionBusyAction('approval-a')).toEqual(open)
  releasePermissionBusy('approval-a', open.key)
  expect(permissionBusyAction('approval-a')).toBeNull()
})

test('a phase change supersedes an undelivered busy line but keeps a queued failure', async () => {
  offerPermissionBusy('approval-a', open)
  offerPermissionError('approval-a', failure)
  syncPermissionSpoken('approval-a', waiting, '')
  expect(permissionHead('approval-a')?.text).toBe(failure)
  claimPermissionSpoken('approval-a', 'pane-a')
  const head = permissionHead('approval-a')!
  deliverPermissionSpoken('approval-a', head.id, 'pane-a')
  await Bun.sleep(650)
  expect(permissionHead('approval-a')?.text).toBe(waiting)
})

test('a fast failure queues behind the busy line and holds before clearing it', async () => {
  offerPermissionBusy('approval-a', open)
  claimPermissionSpoken('approval-a', 'pane-a')
  const busy = permissionHead('approval-a')!
  deliverPermissionSpoken('approval-a', busy.id, 'pane-a')
  offerPermissionError('approval-a', failure)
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
  offerPermissionBusy('approval-a', stop)
  offerPermissionError('approval-a', failure)
  expect(permissionError('approval-a')).toBe(failure)
  expect(offerPermissionBusy('approval-a', open)).toBe(true)
  expect(permissionError('approval-a')).toBe('')
  expect(permissionHead('approval-a')?.text).toBe(open.line)
  claimPermissionSpoken('approval-a', 'pane-b')
  const busy = permissionHead('approval-a')!
  deliverPermissionSpoken('approval-a', busy.id, 'pane-b')
  offerPermissionError('approval-a', failure)
  await Bun.sleep(650)
  expect(permissionHead('approval-a')?.text).toBe(failure)
  expect(permissionHead('approval-a')?.id).toBeGreaterThan(busy.id)
})
