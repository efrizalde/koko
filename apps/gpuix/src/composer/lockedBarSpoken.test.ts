import { expect, test } from 'bun:test'
import { claimLockedBar, deliverLockedBar, lockedBarKey, releaseLockedBar, READ_ONLY_BAR_LINE } from './lockedBarSpoken.ts'

test('one pane claims the line, a leaving owner hands it over, delivered never repeats', () => {
  const key = lockedBarKey('read-only', 'thread-handover')
  expect(claimLockedBar(key, READ_ONLY_BAR_LINE, 'pane-a')).toBe('pending')
  expect(claimLockedBar(key, READ_ONLY_BAR_LINE, 'pane-b')).toBe('other')
  // The owner leaves before delivery, so the remaining pane speaks.
  releaseLockedBar(key, 'pane-a')
  expect(claimLockedBar(key, READ_ONLY_BAR_LINE, 'pane-b')).toBe('pending')
  expect(deliverLockedBar(key, READ_ONLY_BAR_LINE, 'pane-a')).toBe(false)
  expect(deliverLockedBar(key, READ_ONLY_BAR_LINE, 'pane-b')).toBe(true)
  // Returning to the thread stays silent in either pane.
  releaseLockedBar(key, 'pane-b')
  expect(claimLockedBar(key, READ_ONLY_BAR_LINE, 'pane-a')).toBe('other')
  expect(claimLockedBar(key, READ_ONLY_BAR_LINE, 'pane-b')).toBe('delivered')
})

test('thread, machine, and bar identity stay independent', () => {
  const local = lockedBarKey('inbound', 'thread-same')
  const remote = lockedBarKey('inbound', 'thread-same', 'machine-1')
  const otherBar = lockedBarKey('read-only', 'thread-same')
  const line = 'This thread records tool calls from Studio.'
  expect(claimLockedBar(local, line, 'pane-a')).toBe('pending')
  expect(claimLockedBar(remote, line, 'pane-a')).toBe('pending')
  expect(claimLockedBar(otherBar, READ_ONLY_BAR_LINE, 'pane-a')).toBe('pending')
})

test('updated words speak again through one claimant', () => {
  const key = lockedBarKey('inbound', 'thread-renamed')
  const before = 'This thread records tool calls from another machine.'
  const after = 'This thread records tool calls from Studio.'
  expect(claimLockedBar(key, before, 'pane-a')).toBe('pending')
  expect(deliverLockedBar(key, before, 'pane-a')).toBe(true)
  // The name resolves: whichever pane claims first speaks the new words.
  expect(claimLockedBar(key, after, 'pane-b')).toBe('pending')
  expect(claimLockedBar(key, after, 'pane-a')).toBe('other')
  expect(deliverLockedBar(key, after, 'pane-b')).toBe(true)
  expect(claimLockedBar(key, after, 'pane-a')).toBe('other')
})

test('words changing before delivery stay with the current owner', () => {
  const key = lockedBarKey('inbound', 'thread-pending-rename')
  const before = 'This thread records tool calls from another machine.'
  const after = 'This thread records tool calls from Studio.'
  expect(claimLockedBar(key, before, 'pane-a')).toBe('pending')
  expect(claimLockedBar(key, after, 'pane-b')).toBe('other')
  expect(claimLockedBar(key, after, 'pane-a')).toBe('pending')
  expect(deliverLockedBar(key, before, 'pane-a')).toBe(false)
  expect(deliverLockedBar(key, after, 'pane-a')).toBe(true)
})
