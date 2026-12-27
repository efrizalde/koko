import { describe, expect, test } from 'bun:test'
import { advanceVisualAnswerLine, claimVisualAnswerLine, claimVisualAnswerPress, clearVisualAnswerPressError, failVisualAnswerPress, finishVisualAnswerPress, offerVisualAnswerLine, releaseVisualAnswerClaim, visualAnswerPressState } from './visualAnswerSpoken.ts'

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

  test('the ask never repeats on a later mount, delivered or superseded', () => {
    const delivered = key(), superseded = key()
    offerVisualAnswerLine(delivered, 'ask', 'waiting')
    const ask = claimVisualAnswerLine(delivered, 'bar')
    advanceVisualAnswerLine(delivered, ask!.id)
    offerVisualAnswerLine(delivered, 'ask', 'waiting')
    expect(claimVisualAnswerLine(delivered, 'bar')).toBeNull()
    offerVisualAnswerLine(superseded, 'ask', 'waiting')
    offerVisualAnswerLine(superseded, 'draft', 'Layout B selected. Press Enter to send it.')
    const draft = claimVisualAnswerLine(superseded, 'bar')
    advanceVisualAnswerLine(superseded, draft!.id)
    offerVisualAnswerLine(superseded, 'ask', 'waiting')
    expect(claimVisualAnswerLine(superseded, 'stub')).toBeNull()
  })

  test('clearing a late draft speaks the timeout once and never burns the late send receipt', () => {
    const k = key()
    offerVisualAnswerLine(k, 'ask', 'waiting')
    advanceVisualAnswerLine(k, claimVisualAnswerLine(k, 'bar')!.id)
    offerVisualAnswerLine(k, 'late', 'Claude went on without your choice. Send Layout B as a message.')
    advanceVisualAnswerLine(k, claimVisualAnswerLine(k, 'bar')!.id)
    // Clearing mounts the timed out receipt. It speaks once, then the same choice can draft and send.
    offerVisualAnswerLine(k, 'draft', 'Choice cleared. Choose above, then send it.')
    offerVisualAnswerLine(k, 'timeout', 'Timed out, Claude went on without it in “Layout”.')
    const cleared = claimVisualAnswerLine(k, 'bar')
    expect(cleared?.text).toBe('Choice cleared. Choose above, then send it.')
    advanceVisualAnswerLine(k, cleared!.id)
    const timeout = claimVisualAnswerLine(k, 'receipt')
    expect(timeout?.kind).toBe('timeout')
    advanceVisualAnswerLine(k, timeout!.id)
    offerVisualAnswerLine(k, 'timeout', 'Timed out, Claude went on without it in “Layout”.')
    expect(claimVisualAnswerLine(k, 'receipt')).toBeNull()
    offerVisualAnswerLine(k, 'late', 'Claude went on without your choice. Send Layout B as a message.')
    const late = claimVisualAnswerLine(k, 'bar')
    expect(late?.kind).toBe('late')
    advanceVisualAnswerLine(k, late!.id)
    offerVisualAnswerLine(k, 'busy', 'Sending Layout B.')
    offerVisualAnswerLine(k, 'receipt', 'Sent Layout B as a message in “Layout”.')
    advanceVisualAnswerLine(k, claimVisualAnswerLine(k, 'bar')!.id)
    expect(claimVisualAnswerLine(k, 'bar')?.text).toBe('Sent Layout B as a message in “Layout”.')
  })

  test('a draft or late change during the failure hold queues behind it', () => {
    const k = key(), late = key()
    for (const [key2, kind, text] of [[k, 'draft', 'Layout A selected. Press Enter to send it.'], [late, 'late', 'Claude went on without your choice. Send Layout A as a message.']] as const) {
      offerVisualAnswerLine(key2, 'busy', 'Sending Layout B.')
      offerVisualAnswerLine(key2, 'error', 'Unable to send your choice. Check the connection and send again.')
      advanceVisualAnswerLine(key2, claimVisualAnswerLine(key2, 'bar')!.id)
      const error = claimVisualAnswerLine(key2, 'bar')
      offerVisualAnswerLine(key2, kind, text)
      advanceVisualAnswerLine(key2, error!.id)
      expect(claimVisualAnswerLine(key2, 'bar')?.text).toBe(text)
    }
  })

  test('a draft change while sending queues behind the failure', () => {
    const k = key()
    offerVisualAnswerLine(k, 'busy', 'Sending Layout B.')
    offerVisualAnswerLine(k, 'draft', 'Layout A selected. Press Enter to send it.')
    offerVisualAnswerLine(k, 'error', 'Unable to send your choice. Check the connection and send again.')
    advanceVisualAnswerLine(k, claimVisualAnswerLine(k, 'bar')!.id)
    const error = claimVisualAnswerLine(k, 'bar')
    expect(error?.kind).toBe('error')
    advanceVisualAnswerLine(k, error!.id)
    expect(claimVisualAnswerLine(k, 'bar')?.text).toBe('Layout A selected. Press Enter to send it.')
  })

  test('one press claim covers Skip and Send until it finishes or fails', () => {
    const id = `machine-1:thread:visual-press-${++n}`, otherMachine = `machine-2:thread:visual-press-${n}`
    expect(claimVisualAnswerPress(id, 'skip')).toBe(true)
    expect(claimVisualAnswerPress(id, 'send')).toBe(false)
    expect(visualAnswerPressState(id)).toBe('skipping')
    expect(claimVisualAnswerPress(otherMachine, 'send')).toBe(true)
    finishVisualAnswerPress(otherMachine)
    failVisualAnswerPress(id)
    expect(visualAnswerPressState(id)).toBe('error')
    expect(claimVisualAnswerPress(id, 'send')).toBe(true)
    expect(visualAnswerPressState(id)).toBe('sending')
    finishVisualAnswerPress(id)
    expect(visualAnswerPressState(id)).toBe('idle')
    failVisualAnswerPress(id)
    clearVisualAnswerPressError(id)
    expect(visualAnswerPressState(id)).toBe('idle')
  })

  test('historical receipts never evict a live ask', () => {
    const live = key()
    offerVisualAnswerLine(live, 'ask', 'waiting')
    const ask = claimVisualAnswerLine(live, 'bar')
    advanceVisualAnswerLine(live, ask!.id)
    for (let i = 0; i < 64; i++) offerVisualAnswerLine(key(), 'receipt', 'You chose Layout B in “Layout”.')
    offerVisualAnswerLine(live, 'receipt', 'You chose Layout B in “Layout”.')
    expect(claimVisualAnswerLine(live, 'bar')?.kind).toBe('receipt')
  })

  test('identical visual ids on different machines stay independent', () => {
    const a = `machine-1:thread:visual-${++n}`, b = `machine-2:thread:visual-${n}`
    offerVisualAnswerLine(a, 'ask', 'waiting on one')
    offerVisualAnswerLine(b, 'ask', 'waiting on two')
    expect(claimVisualAnswerLine(a, 'bar')?.text).toBe('waiting on one')
    expect(claimVisualAnswerLine(b, 'bar')?.text).toBe('waiting on two')
  })
})
