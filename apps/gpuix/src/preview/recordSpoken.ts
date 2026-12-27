import type { RecordState } from './recorder.ts'
import { formatBytes, formatDuration } from './recordTimeline.ts'

const sentence = (text: string) => /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`

/** The recording strip's spoken line. Elapsed time stays visual, so a long
 * recording does not repeat itself every second. */
export function recordSpoken(state: Pick<RecordState, 'phase' | 'result' | 'error'>, saved: string | null): string {
  if (state.phase === 'recording') return 'Recording this tab. Only this tab is captured. Keys in password fields stay hidden.'
  if (state.phase === 'exporting') return 'Making the video.'
  if (state.phase === 'ready' && state.result) {
    if (saved) return `Saved to ${saved}.`
    return `${state.result.attached ? 'Recording attached to your draft' : 'Recording ready'}. ${formatDuration(state.result.durationMs)}, ${formatBytes(state.result.bytes)}.${state.result.notice ? ` ${sentence(state.result.notice)}` : ''}`
  }
  if (state.phase === 'failed') return `Recording not attached.${state.error ? ` ${sentence(state.error)}` : ''}`
  return ''
}

let savedCopyAttempts = 0

/** Each explicit save gets a fresh epoch, so saving the same recording to
 * the same folder again speaks again, including from a second pane. */
export const nextSavedCopyAttempt = () => ++savedCopyAttempts

export const savedCopySignature = (revision: number, target: string, attempt: number) => `${revision}:${target}:${attempt}`

/** Run one saved-copy attempt and route its failure to the one surface that
 * speaks it. A repeat failure is a new attempt, so it routes again. */
export async function runSavedCopy<T>(copy: () => Promise<T>, onFailure: (error: unknown) => void): Promise<T | null> {
  try {
    return await copy()
  } catch (error) {
    onFailure(error)
    return null
  }
}

export interface RecordAnnouncement {
  id: number
  threadId: string
  signature: string
  line: string
}

const claimed = new Map<string, Set<string>>()
const queue: RecordAnnouncement[] = []
const listeners = new Set<() => void>()
let nextAnnouncement = 1

function notify() {
  for (const listener of [...listeners]) listener()
}

/** Offer one recording transition to the shell announcer. The queue lives
 * outside the strip, so two panes cannot speak the same transition twice
 * and the pane that offered it can unmount before delivery without losing
 * the line. A transition that settled away is offered on return. Claimed
 * signatures stay claimed for the thread, so a strip returning after a
 * saved copy, without the acting pane's local saved state, cannot speak
 * the ready line again. A later explicit save carries a fresh attempt
 * epoch, so it still speaks. */
export function offerRecordSpoken(threadId: string, signature: string, line: string): boolean {
  if (!line) return false
  let signatures = claimed.get(threadId)
  if (!signatures) claimed.set(threadId, signatures = new Set())
  if (signatures.has(signature)) return false
  signatures.add(signature)
  queue.push({ id: nextAnnouncement++, threadId, signature, line })
  notify()
  return true
}

export function subscribeRecordAnnouncements(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function currentRecordAnnouncement(): RecordAnnouncement | null {
  return queue[0] ?? null
}

/** Remove the delivered head of the queue. A stale finish for an older
 * announcement cannot drop a newer one. */
export function finishRecordAnnouncement(id: number): boolean {
  if (queue[0]?.id !== id) return false
  queue.shift()
  notify()
  return true
}
