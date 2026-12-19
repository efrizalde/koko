import { useCallback, useEffect, useRef, useState } from 'react'
import { REDUCED_MOTION } from '../ui.tsx'

export const DIFF_SCROLLBAR_THICKNESS = 4
const HOLD_MS = 700
const HOVER_HOLD_MS = 900
const FADE_MS = 260
const FRAME_MS = 16

/** Ease-out cubic curve for smooth scrollbar fade. */
export function fadeAlpha(peak: number, elapsedMs: number, durationMs = FADE_MS): number {
  if (durationMs <= 0 || elapsedMs >= durationMs) return 0
  if (elapsedMs <= 0) return peak
  const p = elapsedMs / durationMs
  const eased = 1 - Math.pow(1 - p, 3)
  return Number((peak * (1 - eased)).toFixed(3))
}

/**
 * Overlay scrollbar controller for diff horizontal scrollers:
 * keeps the thumb invisible at rest (preserving GPUIX's track hitbox/drag),
 * reveals on scroll or hover, then smoothly fades out after a short idle hold.
 */
export function useAutoHideScrollbar(dark: boolean) {
  const peak = dark ? 0.24 : 0.26
  const [alpha, setAlpha] = useState(0)
  const alphaRef = useRef(0)
  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const fadeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clearTimers = useCallback(() => {
    if (holdTimer.current !== undefined) {
      clearTimeout(holdTimer.current)
      holdTimer.current = undefined
    }
    if (fadeTimer.current !== undefined) {
      clearTimeout(fadeTimer.current)
      fadeTimer.current = undefined
    }
  }, [])

  const applyAlpha = useCallback((next: number) => {
    if (alphaRef.current === next) return
    alphaRef.current = next
    setAlpha(next)
  }, [])

  const startFade = useCallback(() => {
    if (fadeTimer.current !== undefined) {
      clearTimeout(fadeTimer.current)
      fadeTimer.current = undefined
    }
    if (REDUCED_MOTION || alphaRef.current <= 0) {
      applyAlpha(0)
      return
    }
    const startPeak = alphaRef.current
    const started = Date.now()
    const step = () => {
      const next = fadeAlpha(startPeak, Date.now() - started, FADE_MS)
      applyAlpha(next)
      if (next > 0) {
        fadeTimer.current = setTimeout(step, FRAME_MS)
      } else {
        fadeTimer.current = undefined
      }
    }
    fadeTimer.current = setTimeout(step, FRAME_MS)
  }, [applyAlpha])

  const reveal = useCallback((holdMs = HOLD_MS) => {
    clearTimers()
    applyAlpha(peak)
    holdTimer.current = setTimeout(() => {
      holdTimer.current = undefined
      startFade()
    }, holdMs)
  }, [applyAlpha, clearTimers, peak, startFade])

  const onScroll = useCallback(() => reveal(HOLD_MS), [reveal])
  const onMouseEnter = useCallback(() => reveal(HOVER_HOLD_MS), [reveal])
  const onMouseLeave = useCallback(() => {
    clearTimers()
    startFade()
  }, [clearTimers, startFade])

  useEffect(() => clearTimers, [clearTimers])

  const scrollbarColor = dark
    ? `rgba(255, 255, 255, ${alpha})`
    : `rgba(0, 0, 0, ${alpha})`

  return {
    scrollbarColor,
    scrollbarWidth: DIFF_SCROLLBAR_THICKNESS,
    onScroll,
    onMouseEnter,
    onMouseLeave,
  }
}
