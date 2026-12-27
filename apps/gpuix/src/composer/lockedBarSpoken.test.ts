import { expect, test } from 'bun:test'
import { claimLockedBar, deliverLockedBar, lockedBarKey, lockedBarLabelFor, releaseLockedBar, READ_ONLY_BAR_LINE, type LockedBarLabel } from './lockedBarSpoken.ts'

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

test('switching A to B to A in one mounted bar never re-speaks the delivered line', () => {
  const a = lockedBarKey('read-only', 'thread-switch-a')
  const b = lockedBarKey('read-only', 'thread-switch-b')
  let label: LockedBarLabel | null = null
  // A delivers in this bar.
  expect(claimLockedBar(a, READ_ONLY_BAR_LINE, 'bar')).toBe('pending')
  label = { key: a, line: READ_ONLY_BAR_LINE }
  expect(deliverLockedBar(a, READ_ONLY_BAR_LINE, 'bar')).toBe(true)
  expect(lockedBarLabelFor(label, a)?.line).toBe(READ_ONLY_BAR_LINE)
  // Switching to B consumes A's label before B claims its own line.
  label = lockedBarLabelFor(label, b)
  expect(label).toBeNull()
  expect(claimLockedBar(b, READ_ONLY_BAR_LINE, 'bar')).toBe('pending')
  label = { key: b, line: READ_ONLY_BAR_LINE }
  expect(deliverLockedBar(b, READ_ONLY_BAR_LINE, 'bar')).toBe(true)
  // Back to A: B's label is consumed and A is already delivered, silent.
  label = lockedBarLabelFor(label, a)
  expect(label).toBeNull()
  expect(claimLockedBar(a, READ_ONLY_BAR_LINE, 'bar')).toBe('delivered')
  expect(lockedBarLabelFor(label, a)).toBeNull()
  // Updated words for A still speak through this one claimant.
  const updated = 'This thread is read-only. It can no longer be continued here.'
  expect(claimLockedBar(a, updated, 'bar')).toBe('pending')
  expect(claimLockedBar(a, updated, 'other-bar')).toBe('other')
  label = { key: a, line: updated }
  expect(deliverLockedBar(a, updated, 'bar')).toBe(true)
  expect(lockedBarLabelFor(label, a)?.line).toBe(updated)
})
