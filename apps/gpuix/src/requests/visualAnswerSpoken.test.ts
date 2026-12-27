import { describe, expect, test } from 'bun:test'
import { advanceVisualAnswerLine, claimVisualAnswerLine, offerVisualAnswerLine, releaseVisualAnswerClaim } from './visualAnswerSpoken.ts'

let n = 0
const key = () => `machine:thread:visual-${++n}`

describe('visual answer spoken', () => {
  test('one mount claims the ask, leaving before delivery hands it over', () => {
    const k = key()
    offerVisualAnswerLine(k, 'ask', 'Claude is waiting for your choice in “Layout”.')
    offerVisualAnswerLine(k, 'ask', 'Claude is waiting for your choice in “Layout”. Choose above.')
    const line = claimVisualAnswerLine(k, 'bar')
    expect(line?.text).toContain('waiting for your choice')
    expect(claimVisualAnswerLine(k, 'stub')).toBeNull()
    releaseVisualAnswerClaim(k, 'bar', null)
    expect(claimVisualAnswerLine(k, 'stub')?.id).toBe(line?.id)
  })

  test('a draft supersedes the undelivered ask and rapid drafts coalesce', () => {
    const k = key()
    offerVisualAnswerLine(k, 'ask', 'waiting')
    offerVisualAnswerLine(k, 'draft', 'Layout A selected. Press Enter to send it.')
    offerVisualAnswerLine(k, 'draft', 'Layout B selected. Press Enter to send it.')
    expect(claimVisualAnswerLine(k, 'bar')?.text).toBe('Layout B selected. Press Enter to send it.')
  })

  test('busy supersedes the ask, a fast failure queues behind it, repeat failure is fresh', () => {
    const k = key()
    offerVisualAnswerLine(k, 'ask', 'waiting')
    offerVisualAnswerLine(k, 'busy', 'Sending layout B.')
    offerVisualAnswerLine(k, 'error', 'Unable to send your choice. Check the connection and send again.')
    const busy = claimVisualAnswerLine(k, 'bar')
    expect(busy?.text).toBe('Sending layout B.')
    // The owner leaving after delivery advances to the failure for a remaining mount.
    releaseVisualAnswerClaim(k, 'bar', busy?.id ?? null)
    const error = claimVisualAnswerLine(k, 'viewer')
    expect(error?.kind).toBe('error')
    advanceVisualAnswerLine(k, error!.id)
    offerVisualAnswerLine(k, 'busy', 'Sending layout B.')
    offerVisualAnswerLine(k, 'error', 'Unable to send your choice. Check the connection and send again.')
    const busy2 = claimVisualAnswerLine(k, 'bar')
    advanceVisualAnswerLine(k, busy2!.id)
    expect(claimVisualAnswerLine(k, 'bar')?.kind).toBe('error')
  })

  test('receipt speaks once only when the ask was seen live', () => {
    const seen = key(), historical = key()
    offerVisualAnswerLine(historical, 'receipt', 'You chose Layout B in “Layout”.')
    expect(claimVisualAnswerLine(historical, 'bar')).toBeNull()
    offerVisualAnswerLine(seen, 'ask', 'waiting')
    offerVisualAnswerLine(seen, 'receipt', 'You chose Layout B in “Layout”.')
    offerVisualAnswerLine(seen, 'receipt', 'You chose Layout B in “Layout”.')
    const line = claimVisualAnswerLine(seen, 'bar')
    expect(line?.text).toBe('You chose Layout B in “Layout”.')
    advanceVisualAnswerLine(seen, line!.id)
    expect(claimVisualAnswerLine(seen, 'bar')).toBeNull()
  })

  test('identical visual ids on different machines stay independent', () => {
    const a = `machine-1:thread:visual-${++n}`, b = `machine-2:thread:visual-${n}`
    offerVisualAnswerLine(a, 'ask', 'waiting on one')
    offerVisualAnswerLine(b, 'ask', 'waiting on two')
    expect(claimVisualAnswerLine(a, 'bar')?.text).toBe('waiting on one')
    expect(claimVisualAnswerLine(b, 'bar')?.text).toBe('waiting on two')
  })
})
