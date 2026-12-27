// A question with a deadline (`koko_ask_user` with a default and a wait): the hint line's countdown, and the pause while the
// reader interacts. The daemon owns the clock (`RequestProgress` `asking` / `paused` / `held`); the card asks it to pause on
// hover, focus, an arrow key or typing, and to resume 5 s after the last interaction. Calm to the end: no red, no pulse.
// Never on approvals. Spec: `cards/spec.md` §5.
import { useEffect, useRef } from 'react'
import type { QuestionDeadline } from '../../../../packages/koko-client/src/types.ts'
import { deadlineState, formatCountdown } from '../../../../packages/koko-client/src/requestCards.ts'
import { useLoaderSecond } from '../MatrixLoader.tsx'
import { Swap } from '../motion/kit.tsx'
import { ringValue } from '../motion/success.ts'
import { Icon } from '../icons.tsx'
import { Label } from '../ui.tsx'
import { useCardTokens } from './Card.tsx'
import { RG } from './glyphs.ts'
import { actOnRequest, followDeadlineProgress, useRequestProgress } from './progress.ts'
import { armDeadlineSpoken, cancelDeadlineSpoken, deadlineSpokenEntries, deadlineVisibleLine, offerDeadlineSpoken } from './deadlineSpoken.ts'

/** The reader stopped interacting this long ago: the countdown resumes. */
export const RESUME_AFTER_MS = 5000

const TRACK = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.6" stroke="#000" stroke-width="1.6"/></svg>'

/**
 * Pause and resume, as the daemon's `requests.act` `pause` / `resume`. `touch()` on every interaction (a key, a click, typing);
 * `hover(true/false)` while the pointer is over the card. Resumes 5 s after the last one; never resets the clock.
 */
export function usePauseController(approvalId: string, enabled: boolean) {
  const paused = useRef(false)
  const hovering = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clear = () => { if (timer.current) clearTimeout(timer.current); timer.current = null }
  const send = (action: 'pause' | 'resume') => { void actOnRequest(approvalId, action).catch(() => { /* an older daemon: the countdown keeps running */ }) }
  const resume = () => { clear(); if (paused.current) { paused.current = false; send('resume') } }
  const schedule = () => { clear(); if (!hovering.current) timer.current = setTimeout(resume, RESUME_AFTER_MS) }
  const touch = () => {
    if (!enabled) return
    if (!paused.current) { paused.current = true; send('pause') }
    schedule()
  }
  const hover = (on: boolean) => { if (!enabled) return; hovering.current = on; if (on) touch(); else schedule() }
  const latest = useRef(resume)
  latest.current = resume
  // A card that leaves while paused (another thread opened) must not hold the deadline forever.
  useEffect(() => () => latest.current(), [])
  return { touch, hover }
}

/** "Going with “In a 32 px row” in 9:41 unless you pick", or "Paused while you choose. 9:41 left". Re-renders once a second. */
export function DeadlineHint({ approvalId, threadId, deadline, chosen }: { approvalId: string; threadId: string; deadline: QuestionDeadline; /** The default's label, or null when several questions fall back. */ chosen: string | null }) {
  const k = useCardTokens()
  const progress = useRequestProgress(approvalId)
  const second = useLoaderSecond(progress?.phase !== 'held')
  void second
  const state = deadlineState(deadline, progress, Date.now())
  const time = formatCountdown(state.remainingMs)
  const warningBucket = state.phase === 'running' && state.remainingMs <= 60_000
  const expiredBucket = state.phase === 'running' && state.remainingMs <= 0
  const endsAt = progress?.ends_at || deadline.ends_at
  useEffect(() => {
    // Follow first, in this effect, so a deadline that resolved while
    // its machine was away or before this first follow is never armed
    // from the card's stale ends_at. Until a progress read confirms it
    // live, only the current running, paused, or held line speaks; the
    // confirming read arms warning and expiry from the daemon's clock,
    // and a deadline missing from that read settles silently.
    const confirmed = followDeadlineProgress(threadId, approvalId)
    // A short first mount still speaks its running line; only a warning
    // crossing or expiry waits for confirmation, so neither can speak
    // for a deadline that already resolved unseen.
    const entry = deadlineSpokenEntries().get(approvalId)
    const warningCrossing = state.remainingMs <= 60_000
      && (entry?.warningOwed || (entry?.lastRemainingMs != null && entry.lastRemainingMs > 60_000))
    if (confirmed || state.phase !== 'running' || (state.remainingMs > 0 && !warningCrossing)) {
      offerDeadlineSpoken(approvalId, { phase: state.phase, chosen, time, remainingMs: state.remainingMs })
    }
    // Arm the shell timers with the exact default label. They keep
    // running after this card or its pane leaves and the tick stops.
    // Pause and hold cancel them; a resume rearms from its new ends_at.
    if (confirmed && state.phase === 'running' && state.remainingMs > 0) armDeadlineSpoken(approvalId, { chosen, endsAt })
    else cancelDeadlineSpoken(approvalId, chosen)
    // Offer and arm on phase, default, ends_at, warning, and expiry
    // changes only. The ticking seconds stay visual and browsable
    // through the timer label, and never speak.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalId, threadId, chosen, endsAt, state.phase, warningBucket, expiredBucket])
  if (state.phase === 'held') return <Label color={k.t.textTertiary} size={12} lineHeight={16} truncate>Koko waits for your answer.</Label>
  const quiet = (text: string) => <Label color={k.t.textSecondary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{text}</Label>
  const strong = (text: string) => <Label color={k.t.text} size={12} lineHeight={16} weight={500} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' } as never}>{text}</Label>
  const ring = ringValue({ size: 14, radius: 5.6, strokeWidth: 1.6, fraction: state.fraction })
  return (
    <div testId="deadline-hint" role="timer" aria-live="off" aria-label={deadlineVisibleLine({ phase: state.phase, chosen, time })} style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexShrink: 1, overflow: 'hidden' }}>
      <Swap kind="icon" active={state.phase} style={{ width: 14, height: 14, flexShrink: 0 }}>
        {state.phase === 'paused'
          ? <Icon source={RG.pause} size={13} color={k.t.textTertiary} />
          : (
            <div style={{ position: 'relative', display: 'flex', width: 14, height: 14 }}>
              <svg source={TRACK} style={{ position: 'absolute', left: 0, top: 0, width: 14, height: 14, color: k.c.ink(0.12) }} />
              <svg testId="deadline-ring" source={ring.source} {...(ring.paintAnimation ? { paintAnimation: ring.paintAnimation } : {})} style={{ position: 'absolute', left: 0, top: 0, width: 14, height: 14, color: k.t.textSecondary }} />
            </div>
          )}
      </Swap>
      <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, flexShrink: 1, overflow: 'hidden' }}>
        {state.phase === 'paused'
          ? <>{quiet('Paused while you choose.\u00a0')}{strong(time)}{quiet('\u00a0left')}</>
          : <>{quiet('Going with\u00a0')}{strong(chosen ? `“${chosen}”` : 'the defaults')}{quiet('\u00a0in\u00a0')}{strong(time)}{quiet('\u00a0unless you pick')}</>}
      </div>
    </div>
  )
}
