import { LIVE_BUFFER_MS, smoothAdvance, type SmoothState } from '../shared/lib/smoothStream.ts'

export interface RevealState extends SmoothState {
  target: string
  receivedAt: number
  at: number
}

export function advanceReveal(previous: RevealState | null, target: string, at: number): RevealState {
  if (!previous) return { target, shown: target.length, vel: 0, receivedAt: at, at }
  if (previous.shown > target.length) return { target, shown: 0, vel: 0, receivedAt: at, at }
  const receivedAt = previous.target === target ? previous.receivedAt : at
  // Keep the jitter buffer through ordinary gaps. After a full silent window,
  // use the faster drain rate until another delta arrives.
  const paused = at - receivedAt >= LIVE_BUFFER_MS
  return { ...smoothAdvance(previous, target.length, at - previous.at, paused), target, receivedAt, at }
}

/** Reveal whole words where possible without stalling unbroken tokens or CJK.
 * Never cut a UTF-16 surrogate pair. Scan only the short trailing boundary. */
export function revealBoundary(text: string, position: number): number {
  let end = Math.min(text.length, Math.max(0, Math.floor(position)))
  if (end === text.length) return end
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
  if (/\s/.test(text[end] ?? '')) return end
  for (let i = end - 1; i >= Math.max(0, end - 24); i--) {
    if (/\s/.test(text[i]!)) return i + 1
  }
  return end
}
