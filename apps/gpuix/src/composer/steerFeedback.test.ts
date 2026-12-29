import { expect, test } from 'bun:test'
import { observeSteerFeedback, steerFeedbackCopy, steerPreview, type SteerObservation, type SteerOutcome } from './steerFeedback.ts'

// "Steer now" feedback: each observed outcome is worded as itself, the
// interim reports come from observed state (never elapsed time alone), a
// late confirmation replaces an interim report, and observing a send has
// no way to cancel, resend, or reorder it.

function harness(seen: () => SteerObservation) {
  const reports: SteerOutcome[] = []
  const timers: { run: () => void; ms: number; cleared: boolean }[] = []
  let expired = false
  const observer = observeSteerFeedback({
    preview: 'also check the tests',
    report: outcome => { reports.push(outcome) },
    observe: seen,
    onExpire: () => { expired = true },
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false }
      timers.push(timer)
      return timer as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: timer => { (timer as unknown as { cleared: boolean }).cleared = true },
  })
  const fire = (ms: number) => { for (const t of timers.filter(t => t.ms === ms && !t.cleared)) t.run() }
  return { observer, reports, timers, fire, expired: () => expired }
}

test('each outcome is worded distinctly and names the message', () => {
  const outcomes: SteerOutcome[] = ['steered', 'returned-to-queue', 'still-queued', 'unconfirmed', 'failed']
  const copies = outcomes.map(outcome => steerFeedbackCopy(outcome, 'also check the tests'))
  expect(new Set(copies.map(c => c.title)).size).toBe(outcomes.length)
  expect(new Set(copies.map(c => c.description)).size).toBe(outcomes.length)
  for (const copy of copies) expect(copy.description).toContain('also check the tests')
  expect(copies[0]!.kind).toBe('success')
  // Returned to the queue is explained as queued, never as steered.
  expect(copies[1]!.description).toContain('normal follow-up')
  expect(copies[1]!.description).toContain('not steered')
  // Still queued and unconfirmed both steer away from a duplicate send,
  // and neither reads as the failure.
  expect(copies[2]!.description).toContain('still in the queue')
  expect(copies[3]!.description).toContain('may still arrive')
  expect(copies[2]!.kind).not.toBe('error')
  expect(copies[3]!.kind).not.toBe('error')
})

test('the preview names the tracked message, trimmed to one line', () => {
  expect(steerPreview([{ type: 'text', text: '  also\n check   the tests ' }])).toBe('also check the tests')
  expect(steerPreview([{ type: 'image' }])).toBe('Your follow-up')
  expect(steerPreview([{ type: 'text', text: 'x'.repeat(200) }]).length).toBeLessThanOrEqual(72)
  // A character at the cut goes whole or not at all, never half a glyph.
  expect(steerPreview([{ type: 'text', text: `${'x'.repeat(70)}\u{1F680} launch it` }])).toBe(`${'x'.repeat(70)}…`)
  expect(steerPreview([{ type: 'text', text: `${'x'.repeat(69)}\u{1F1EE}\u{1F1E9} launch it` }])).toBe(`${'x'.repeat(69)}…`)
  expect(steerPreview([{ type: 'text', text: `${'x'.repeat(70)}e\u0301 launch it` }])).toBe(`${'x'.repeat(70)}…`)
})

test('a confirmed steer reports success once and ends observation', () => {
  const h = harness(() => 'in-flight')
  h.observer.settle('steered')
  h.fire(2_500)
  h.fire(12_000)
  h.observer.settle('returned-to-queue')
  expect(h.reports).toEqual(['steered'])
  expect(h.timers.every(t => t.cleared)).toBe(true)
})

test('a message back in the queue is reported as returned, not steered', () => {
  const h = harness(() => 'queued')
  h.observer.settle('returned-to-queue')
  h.fire(2_500)
  expect(h.reports).toEqual(['returned-to-queue'])
})

test('still queued after the short wait, then a late confirmation replaces it', () => {
  const h = harness(() => 'queued')
  h.fire(2_500)
  expect(h.reports).toEqual(['still-queued'])
  h.fire(12_000)
  expect(h.reports).toEqual(['still-queued'])
  h.observer.settle('steered')
  expect(h.reports).toEqual(['still-queued', 'steered'])
})

test('in flight at the short wait says nothing; unconfirmed at the longer wait', () => {
  const h = harness(() => 'in-flight')
  h.fire(2_500)
  expect(h.reports).toEqual([])
  h.fire(12_000)
  expect(h.reports).toEqual(['unconfirmed'])
  // A late landing still replaces the unconfirmed report.
  h.observer.settle('returned-to-queue')
  expect(h.reports).toEqual(['unconfirmed', 'returned-to-queue'])
})

test('seen in the queue at the longer wait is still queued, not unconfirmed', () => {
  let seen: SteerObservation = 'in-flight'
  const h = harness(() => seen)
  h.fire(2_500)
  seen = 'queued'
  h.fire(12_000)
  expect(h.reports).toEqual(['still-queued'])
})

test('landed or failed sightings settle without waiting for the send answer', () => {
  const landed = harness(() => 'landed')
  landed.fire(2_500)
  expect(landed.reports).toEqual(['steered'])
  const failed = harness(() => 'failed')
  failed.fire(12_000)
  expect(failed.reports).toEqual(['failed'])
})

test('a confirmed hold (away outbox) reports still queued and ends observation', () => {
  const h = harness(() => 'queued')
  h.observer.settle('still-queued')
  h.fire(12_000)
  expect(h.reports).toEqual(['still-queued'])
})

test('the window expiring only ends observation', () => {
  const h = harness(() => 'unknown')
  h.fire(12_000)
  expect(h.reports).toEqual(['unconfirmed'])
  h.fire(60_000)
  expect(h.expired()).toBe(true)
  h.observer.settle('steered')
  expect(h.reports).toEqual(['unconfirmed'])
})
