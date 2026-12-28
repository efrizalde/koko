// "Steer now" on a queued follow-up reports what actually happened to that
// message, tracked by its send id: it joined the running turn, it came back
// to the ordinary queue as a normal follow-up, it is still queued after a
// short wait, or its delivery is still unconfirmed after a longer wait.
// Observation only: the timers here read state the caller hands them and
// report; they never cancel, resend, or reorder the message, and a late
// confirmed outcome replaces an earlier still-queued or unconfirmed report
// instead of leaving the wrong one standing.
import { graphemePrefixWithinUnits } from '../../../../packages/koko-client/src/text.ts'

export type SteerOutcome = 'steered' | 'returned-to-queue' | 'still-queued' | 'unconfirmed' | 'failed'

/** What the caller can see of the tracked message right now, by id. */
export type SteerObservation = 'queued' | 'in-flight' | 'landed' | 'failed' | 'unknown'

export interface SteerFeedbackCopy {
  kind: 'success' | 'info' | 'warning' | 'error'
  title: string
  description: string
  duration: number
}

/** After this long with no confirmed outcome, a message seen back in the
 *  queue is reported as still queued. Nothing is reported on time alone:
 *  a message still in flight at this point says nothing yet. */
export const STEER_STILL_QUEUED_AFTER_MS = 2_500
/** After this long with no confirmed outcome and no queue sighting, the
 *  delivery is reported as unconfirmed, worded so it is not read as a
 *  failure and does not invite a duplicate send. */
export const STEER_UNCONFIRMED_AFTER_MS = 12_000
/** Observation ends here even if nothing was ever confirmed; the send
 *  itself is untouched either way. */
export const STEER_FEEDBACK_WINDOW_MS = 60_000

const PREVIEW_LIMIT = 72

/** A short name for the tracked message, so the report is tied to it and
 *  not to whichever follow-up the person looks at next. */
export function steerPreview(parts: readonly { type: string; text?: string }[]): string {
  const words = parts.flatMap(part => (part.type === 'text' && part.text ? [part.text] : [])).join(' ').replace(/\s+/g, ' ').trim()
  if (!words) return 'Your follow-up'
  return words.length > PREVIEW_LIMIT ? `${graphemePrefixWithinUnits(words, PREVIEW_LIMIT - 1).trimEnd()}…` : words
}

export function steerFeedbackCopy(outcome: SteerOutcome, preview: string): SteerFeedbackCopy {
  const named = `“${preview}”`
  switch (outcome) {
    case 'steered':
      return { kind: 'success', title: 'Steered into the current turn', description: `${named} is part of the running turn now.`, duration: 4_000 }
    case 'returned-to-queue':
      return { kind: 'info', title: 'Back in the queue', description: `${named} could not join the current turn, so it is queued as a normal follow-up. It was not steered.`, duration: 6_000 }
    case 'still-queued':
      return { kind: 'info', title: 'Still queued', description: `${named} is still in the queue and has not joined the current turn yet. No need to send it again.`, duration: 6_000 }
    case 'unconfirmed':
      return { kind: 'warning', title: 'Steer not confirmed yet', description: `${named} has not been seen landing yet. It may still arrive, so do not send it again yet.`, duration: 8_000 }
    case 'failed':
      return { kind: 'error', title: 'Steer did not go through', description: `${named} was not sent. Its message in the chat has Retry.`, duration: 8_000 }
  }
}

const TERMINAL: ReadonlySet<SteerOutcome> = new Set(['steered', 'returned-to-queue', 'failed'])

export interface SteerFeedbackObserver {
  /** A confirmed outcome from the send itself. Terminal outcomes end the
   *  observation; `still-queued` (the message is held somewhere it will be
   *  delivered from, e.g. an away machine's outbox) also ends it, because
   *  the wait after that is the queue's own, already shown on its bubble. */
  settle(outcome: SteerOutcome): void
  dispose(): void
}

export function observeSteerFeedback(options: {
  preview: string
  report: (outcome: SteerOutcome, copy: SteerFeedbackCopy) => void
  observe: () => SteerObservation
  /** Observation window over with nothing confirmed: the caller drops its
   *  tracking. The send is never touched. */
  onExpire?: () => void
  stillQueuedAfterMs?: number
  unconfirmedAfterMs?: number
  windowMs?: number
  setTimer?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}): SteerFeedbackObserver {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer = options.clearTimer ?? clearTimeout
  let done = false
  let reportedStillQueued = false
  let reportedUnconfirmed = false
  const timers: ReturnType<typeof setTimeout>[] = []
  const stop = () => {
    done = true
    for (const timer of timers) clearTimer(timer)
    timers.length = 0
  }
  const report = (outcome: SteerOutcome) => {
    if (outcome === 'still-queued') {
      if (reportedStillQueued) return
      reportedStillQueued = true
    }
    if (outcome === 'unconfirmed') {
      if (reportedUnconfirmed) return
      reportedUnconfirmed = true
    }
    options.report(outcome, steerFeedbackCopy(outcome, options.preview))
  }
  const settle = (outcome: SteerOutcome) => {
    if (done) return
    // A confirmed outcome replaces an interim report; the same interim
    // report twice says nothing new.
    if (outcome === 'unconfirmed') return report(outcome)
    report(outcome)
    if (TERMINAL.has(outcome) || outcome === 'still-queued') stop()
  }
  // The short wait only speaks when the message is seen in the queue (or
  // has plainly landed or failed); in flight is not a finding.
  timers.push(setTimer(() => {
    if (done) return
    const seen = options.observe()
    if (seen === 'queued') report('still-queued')
    else if (seen === 'landed') settle('steered')
    else if (seen === 'failed') settle('failed')
  }, options.stillQueuedAfterMs ?? STEER_STILL_QUEUED_AFTER_MS))
  timers.push(setTimer(() => {
    if (done) return
    const seen = options.observe()
    if (seen === 'queued') report('still-queued')
    else if (seen === 'landed') settle('steered')
    else if (seen === 'failed') settle('failed')
    else report('unconfirmed')
  }, options.unconfirmedAfterMs ?? STEER_UNCONFIRMED_AFTER_MS))
  timers.push(setTimer(() => {
    if (done) return
    stop()
    options.onExpire?.()
  }, options.windowMs ?? STEER_FEEDBACK_WINDOW_MS))
  return { settle, dispose: stop }
}
