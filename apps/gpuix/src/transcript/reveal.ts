import {
  LIVE_BUFFER_MS,
  MAX_CPS,
  MAX_FRAME_MS,
  MIN_CPS,
  smoothAdvance,
  type SmoothState,
} from '../shared/lib/smoothStream.ts'

/** A regular high-rate stream must last this long before the live buffer shrinks. */
const SUSTAIN_MS = 1000
/** Below this incoming rate (characters per second) the ordinary buffer stays. */
const HIGH_RATE_CPS = 400
/** Arrival interval below this does not shrink the buffer further. */
const MIN_ADAPTIVE_BUFFER_MS = 55
const GAP_TAU_MS = 300
const RATE_TAU_MS = 400
/** Reject arrivals outside this band around the measured interval. */
const GAP_TOLERANCE_MS = 24
const GAP_TOLERANCE_RATIO = 0.5
/** Keep adaptive velocity responsive while still easing changes. */
const ADAPTIVE_TAU_MS = 100
const HOLD_FLOOR_MS = 150
const HOLD_FACTOR = 2.5

export interface RevealState extends SmoothState {
  target: string
  receivedAt: number
  at: number
  /** Smoothed interval between target changes, in milliseconds. */
  gapMs: number
  /** Smoothed incoming rate, in characters per millisecond. */
  rate: number
  /** Start of the current regular high-rate run. */
  steadySince: number
  /** Active adaptive live buffer, or 0 for the ordinary buffer. */
  bufferMs: number
}

export function advanceReveal(previous: RevealState | null, target: string, at: number): RevealState {
  if (!previous) return { target, shown: target.length, vel: 0, receivedAt: at, at, gapMs: 0, rate: 0, steadySince: at, bufferMs: 0 }
  if (previous.shown > target.length) return { target, shown: 0, vel: 0, receivedAt: at, at, gapMs: 0, rate: 0, steadySince: at, bufferMs: 0 }
  const changed = previous.target !== target
  let { gapMs, rate, steadySince, bufferMs } = previous
  const receivedAt = changed ? at : previous.receivedAt
  if (changed) {
    const gap = at - previous.receivedAt
    const added = target.length - previous.target.length
    if (gap <= 0 || added <= 0) {
      gapMs = 0
      rate = 0
      steadySince = at
      bufferMs = 0
    } else if (gapMs === 0 || Math.abs(gap - gapMs) > Math.max(GAP_TOLERANCE_MS, gapMs * GAP_TOLERANCE_RATIO)) {
      gapMs = gap
      rate = added / gap
      steadySince = at
      bufferMs = 0
    } else {
      const gapDecay = Math.exp(-gap / GAP_TAU_MS)
      gapMs = gapMs * gapDecay + gap * (1 - gapDecay)
      const rateDecay = Math.exp(-gap / RATE_TAU_MS)
      rate = rate * rateDecay + (added / gap) * (1 - rateDecay)
      if (rate * 1000 < HIGH_RATE_CPS) {
        steadySince = at
        bufferMs = 0
      } else if (at - steadySince >= SUSTAIN_MS) {
        bufferMs = Math.min(LIVE_BUFFER_MS, Math.max(MIN_ADAPTIVE_BUFFER_MS, gapMs))
      } else bufferMs = 0
    }
  } else if (bufferMs > 0 && at - previous.receivedAt > Math.max(HOLD_FLOOR_MS, gapMs * HOLD_FACTOR)) {
    bufferMs = 0
  }
  const paused = at - receivedAt >= LIVE_BUFFER_MS
  if (paused) bufferMs = 0

  const dtRaw = at - previous.at
  let next: SmoothState
  if (bufferMs > 0) {
    const remaining = target.length - previous.shown
    if (remaining <= 0) next = { shown: target.length, vel: previous.vel }
    else {
      const dt = Math.max(0, Math.min(dtRaw, MAX_FRAME_MS))
      const desiredCps = Math.min(MAX_CPS, Math.max(MIN_CPS, (remaining / bufferMs) * 1000))
      const desired = desiredCps / 1000
      const ease = dt > 0 ? 1 - Math.exp(-dt / ADAPTIVE_TAU_MS) : 0
      const vel = previous.vel + (desired - previous.vel) * ease
      const shown = previous.shown + vel * dt
      // Carry pace through a boundary clamp so the next delta does not restart from rest.
      next = shown >= target.length ? { shown: target.length, vel } : { shown, vel }
    }
  } else {
    // Do not replay carried adaptive pace after a pause or an irregular gap.
    const resume = previous.bufferMs > 0 && previous.shown >= previous.target.length ? { ...previous, vel: 0 } : previous
    next = smoothAdvance(resume, target.length, dtRaw, paused)
  }
  return { ...next, target, receivedAt, at, gapMs, rate, steadySince, bufferMs }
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
