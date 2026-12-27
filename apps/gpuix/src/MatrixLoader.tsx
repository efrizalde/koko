// The shared loader clock, native paint-loop switches and `cache` island markers. The marks themselves are in `kit/`:
// `Working` (sparkles beside words, the working glyph), `Spinner` (the busy ring), `PixelRefresh` and `Skeleton`.
import { useCallback, useSyncExternalStore } from 'react'
import { PATCHED_NATIVE } from './native/local-build.ts'
import { onFrame } from './native/frame.ts'
import { isWindowVisible, onWindowVisibility } from './native/visibility.ts'
import { REDUCED_MOTION } from './ui.tsx'

// Loops are native display-rate paint animations by default (perf/motion-fps-2026-10-20.md): every
// frame re-evaluates the desktop keyframes on retained paint, with no React commit, element render or
// layout. `KOKO_NATIVE_PAINT_ANIMATIONS=0` (and the stock npm addon, which cannot paint them) selects
// the historical stepped 5 Hz React clock, kept only as a comparison control.
export const NATIVE_PAINT_ANIMATIONS = PATCHED_NATIVE && process.env.KOKO_NATIVE_PAINT_ANIMATIONS !== '0'
/** Live labels pulse their glyph tint natively; `KOKO_NATIVE_TEXT_PAINT=0` samples it from React instead. */
export const NATIVE_TEXT_PAINT = NATIVE_PAINT_ANIMATIONS && process.env.KOKO_NATIVE_TEXT_PAINT !== '0'
const TICK_MS = Number(process.env.KOKO_LOADER_TICK_MS ?? (NATIVE_PAINT_ANIMATIONS ? 0 : 200))
let now = 0
let stopFrame: (() => void) | undefined
let legacyTimer: ReturnType<typeof setInterval> | undefined
let stopVisibility: (() => void) | undefined
const listeners = new Set<() => void>()
function sync() {
  const run = listeners.size > 0 && !REDUCED_MOTION && isWindowVisible()
  if (run && TICK_MS > 0 && !legacyTimer) {
    // Preserve the pre-experiment resource behavior while its replacement is
    // gated. A native display subscription itself schedules recurring frames.
    legacyTimer = setInterval(() => {
      now = performance.now()
      for (const listener of listeners) listener()
    }, TICK_MS)
  } else if (run && TICK_MS <= 0 && !stopFrame) {
    stopFrame = onFrame(time => {
      if (time - now < TICK_MS) return
      now = time
      for (const listener of listeners) listener()
    })
  } else if (!run) {
    stopFrame?.()
    stopFrame = undefined
    if (legacyTimer) clearInterval(legacyTimer)
    legacyTimer = undefined
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!stopVisibility && !REDUCED_MOTION) stopVisibility = onWindowVisibility(sync)
  sync()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      stopVisibility?.()
      stopVisibility = undefined
    }
    sync()
  }
}

function useLoaderSnapshot(snapshot: () => number, active = true) {
  const connect = useCallback((listener: () => void) => {
    if (!active) return () => {}
    return subscribe(listener)
  }, [active])
  return useSyncExternalStore(connect, snapshot)
}
/** Continuous native frame time for motion; elapsed labels use coarse snapshots. */
export function useLoaderTime(active = true) { return useLoaderSnapshot(() => now, active) }

/** Marks a fixed-size `cache` island (native/upstream/packages/native/src/cache_island.rs). */
export const ISLAND = { cache: true } as Record<string, unknown>
/** An island sized by its parent (flex-grow / stretch) instead of its own width and height. */
export const FILL_ISLAND = { cache: 'fill' } as Record<string, unknown>

/** CSS `ease-in-out`, cubic-bezier(0.42, 0, 0.58, 1). */
export function easeInOut(x: number): number {
  const bez = (t: number, a: number, b: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3
  let lo = 0
  let hi = 1
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2
    if (bez(mid, 0.42, 0.58) < x) lo = mid
    else hi = mid
  }
  return bez((lo + hi) / 2, 0, 1)
}

/** Seconds for elapsed labels; independent of display-rate animation delivery.
 * Settled labels never subscribe. */
export function useLoaderSecond(active: boolean): number {
  return useSyncExternalStore(active ? subscribeSeconds : noSubscription, () => active ? second : 0)
}

// Elapsed labels are information, not animation. They must keep advancing under
// Reduce Motion without keeping a display-rate subscription alive.
let second = Math.floor(Date.now() / 1000)
let secondTimer: ReturnType<typeof setTimeout> | undefined
let stopSecondVisibility: (() => void) | undefined
const secondListeners = new Set<() => void>()
const noSubscription = () => () => {}
function syncSeconds() {
  if (secondTimer) clearTimeout(secondTimer)
  secondTimer = undefined
  if (!secondListeners.size || !isWindowVisible()) return
  const next = Math.floor(Date.now() / 1000)
  if (next !== second) { second = next; for (const listener of secondListeners) listener() }
  secondTimer = setTimeout(syncSeconds, 1000 - Date.now() % 1000)
}
function subscribeSeconds(listener: () => void) {
  secondListeners.add(listener)
  if (!stopSecondVisibility) stopSecondVisibility = onWindowVisibility(syncSeconds)
  syncSeconds()
  return () => {
    secondListeners.delete(listener)
    if (!secondListeners.size) { stopSecondVisibility?.(); stopSecondVisibility = undefined }
    syncSeconds()
  }
}
