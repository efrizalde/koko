import { describe, expect, test } from 'bun:test'
import type { QueuedMessage } from '../../../../packages/koko-client/src/types.ts'
import { fingerprintQueuedParts, queuedEditRef, queuedEditState } from './queuedEdit.ts'

const row = (id: string, text: string): QueuedMessage => ({
  id,
  thread_id: 'thread-1',
  message: { parts: [{ type: 'text', text }] },
})

describe('remembered queued edit', () => {
  test('restores attached while the row is queued exactly as editing began', () => {
    const ref = queuedEditRef(row('q1', 'run the tests'))
    expect(queuedEditState(ref, [row('q2', 'other'), row('q1', 'run the tests')])).toBe('attached')
  })

  test('waits while the queue has not loaded, instead of dropping the edit', () => {
    const ref = queuedEditRef(row('q1', 'run the tests'))
    expect(queuedEditState(ref, undefined)).toBe('waiting')
  })

  test('a row that left the queue while away reads as gone', () => {
    const ref = queuedEditRef(row('q1', 'run the tests'))
    expect(queuedEditState(ref, [])).toBe('gone')
    expect(queuedEditState(ref, [row('q2', 'run the tests')])).toBe('gone')
  })

  test('a reused id or an edit elsewhere reads as changed, never attached', () => {
    const ref = queuedEditRef(row('q1', 'run the tests'))
    expect(queuedEditState(ref, [row('q1', 'run the tests, then ship')])).toBe('changed')
  })

  test('the fingerprint covers attachments and part order, not just text', () => {
    const withFile = fingerprintQueuedParts([
      { type: 'text', text: 'look @file1' },
      { type: 'attachment', asset_id: 'a1', name: 'a.png', media_type: 'image/png', size: 3 },
    ])
    const withoutFile = fingerprintQueuedParts([{ type: 'text', text: 'look @file1' }])
    const otherFile = fingerprintQueuedParts([
      { type: 'text', text: 'look @file1' },
      { type: 'attachment', asset_id: 'a2', name: 'a.png', media_type: 'image/png', size: 3 },
    ])
    expect(withFile).not.toBe(withoutFile)
    expect(withFile).not.toBe(otherFile)
    expect(fingerprintQueuedParts([{ type: 'text', text: 'look @file1' }])).toBe(withoutFile)
  })
})
