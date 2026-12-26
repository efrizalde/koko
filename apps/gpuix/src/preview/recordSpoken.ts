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

const claimed = new Map<string, string>()

/** One pane speaks each recording transition. The claim lives outside the
 * strip, so switching away and back does not repeat a line, while a
 * transition that settled away is still spoken on return. */
export function claimRecordSpoken(threadId: string, signature: string): boolean {
  if (claimed.get(threadId) === signature) return false
  claimed.set(threadId, signature)
  return true
}
