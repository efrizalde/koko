// Interstellar-inspired Gargantua ASCII renderer for Koko onboarding.
// - `Gargantua`: standalone fixed-grid ASCII block.
// - `GargantuaBackdrop`: single persistent full-viewport canvas shared between Hero (4-angle
//   IMAX B-roll) and Step 1 (Orbital Capture core) with a continuous two-beat gravitational
//   swirl morph between them. Renders 4 NBSP-aligned <text> layers inside one cached GPUIX island.
import type { PaintTransformProps } from '@gpuix/native/host'
import { useWindowSize } from '@gpuix/react'
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ISLAND } from '../MatrixLoader.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { FONT_MONO } from '../theme.ts'
import { REDUCED_MOTION, useTheme } from '../ui.tsx'
import {
  buildGargantuaGrid,
  buildGargantuaLut,
  GARGANTUA_MORPH_TICK_MS,
  GARGANTUA_PALETTE,
  GARGANTUA_PHASE_STEP,
  GARGANTUA_TICK_MS,
  renderGargantuaCameraFrame,
  renderGargantuaFrame,
  sampleBannerCamera,
  sampleBrollCamera,
  sampleMorphCamera,
  type GargantuaCamera,
  type GargantuaLayers,
} from './gargantuaEngine.ts'
import { computeAgentsCorePoint } from './OrbitalCapture.tsx'

/** Monospace advance width ratio for `FONT_MONO` on GPUIX (tuned live against Orbital Capture). */
export const MONO_ADVANCE_RATIO = 0.602

// ── Shared tick feed so OrbitalCapture's ASCII tethers stay locked to Gargantua's cadence ──
let sharedTick = 0
const tickListeners = new Set<() => void>()
const noopSub = () => () => {}
function bumpSharedTick() {
  sharedTick += 1
  for (const fn of tickListeners) fn()
}
function subscribeTick(listener: () => void) {
  tickListeners.add(listener)
  return () => { tickListeners.delete(listener) }
}
export function useGargantuaTick(active: boolean): number {
  return useSyncExternalStore(active ? subscribeTick : noopSub, () => (active ? sharedTick : 0))
}

export interface GargantuaProps {
  cols?: number
  rows?: number
  fontSize?: number
  lineHeight?: number
  stars?: boolean
  /** Pause the 12.5 fps tick when the scene is off screen or handoff is running. */
  active?: boolean
  /** Optional tick listener for synchronizing orbital ASCII tethers. */
  onTick?: (tick: number) => void
  testId?: string
}

export const Gargantua = memo(function Gargantua({
  cols = 96,
  rows = 26,
  fontSize = 11,
  lineHeight = 12.8,
  stars = true,
  active = true,
  onTick,
  testId = 'onboarding-gargantua',
}: GargantuaProps) {
  const t = useTheme()
  const lut = useMemo(() => buildGargantuaLut({ cols, rows, stars }), [cols, rows, stars])
  const [tick, setTick] = useState(0)
  const [awake, setAwake] = useState(() => isWindowVisible())

  useEffect(() => {
    setAwake(isWindowVisible())
    return onWindowVisibility(setAwake)
  }, [])

  const running = active && awake && !REDUCED_MOTION
  useEffect(() => {
    if (!running) return
    const id = setInterval(() => {
      setTick((n) => {
        const next = n + 1
        onTick?.(next)
        return next
      })
    }, GARGANTUA_TICK_MS)
    return () => clearInterval(id)
  }, [running, onTick])

  const layers = useMemo(() => renderGargantuaFrame(lut, tick * GARGANTUA_PHASE_STEP), [lut, tick])
  const palette = GARGANTUA_PALETTE[t.variant]
  const width = Math.ceil(cols * fontSize * 0.62) + 8
  const height = Math.ceil(rows * lineHeight) + 4

  return (
    <div
      {...ISLAND}
      testId={testId}
      aria-hidden="true"
      style={{
        position: 'relative',
        width,
        height,
        flexShrink: 0,
        overflow: 'hidden',
        pointerEvents: 'none',
      }}
    >
      {layers.map((content, tier) => (
        <div
          key={tier}
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width,
            height,
            display: 'flex',
            pointerEvents: 'none',
          }}
        >
          <text
            style={{
              fontFamily: FONT_MONO,
              fontSize,
              lineHeight,
              fontWeight: 400,
              color: palette[tier]!,
              whiteSpace: 'pre',
              pointerEvents: 'none',
            } as never}
          >
            {content}
          </text>
        </div>
      ))}
    </div>
  )
})

export type GargantuaBackdropMode = 'hero' | 'agents' | 'hidden'

interface MorphState {
  from: GargantuaCamera
  toMode: 'hero' | 'agents'
  startMs: number
  durationMs: number
}

function computeAgentsTargetCamera(
  width: number,
  height: number,
  cols: number,
  rows: number,
  cellW: number,
  lineHeight: number,
  gridAspect: number,
): GargantuaCamera {
  const core = computeAgentsCorePoint(width, height)
  const colPos = core.x / cellW
  const rowPos = core.y / lineHeight
  const centerX = (colPos / cols - 0.5) * 2.0 * gridAspect
  const centerY = (rowPos / rows - 0.5) * 2.0
  const halfHeightPx = (rows * lineHeight) / 2
  const zoom = Math.min(core.innerRx * 0.64, core.innerRy * 0.84) / (1.3 * Math.max(1, halfHeightPx))
  return {
    centerX,
    centerY,
    zoom,
    tiltRad: (6 * Math.PI) / 180,
    inclination: 0.05,
    diskSpan: 1.5,
    diskThick: 1.55,
    exposure: 1.06,
    swirlMorph: 0,
  }
}

export const GargantuaBackdrop = memo(function GargantuaBackdrop({ mode }: { mode: GargantuaBackdropMode }) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  const width = size?.width ?? 1440
  const height = size?.height ?? 900

  const fontSize = width < 1040 ? 11 : 13
  const lineHeight = width < 1040 ? 13 : 15.2
  const cellW = fontSize * MONO_ADVANCE_RATIO
  const cols = Math.min(210, Math.ceil(width / cellW) + 2)
  const rows = Math.min(72, Math.ceil(height / lineHeight) + 1)
  const gridAspect = (cols * cellW) / (rows * lineHeight)

  const grid = useMemo(
    () => buildGargantuaGrid({ cols, rows, gridAspect, stars: true }),
    [cols, rows, gridAspect],
  )
  const targetCamera = useMemo(
    () => computeAgentsTargetCamera(width, height, cols, rows, cellW, lineHeight, gridAspect),
    [width, height, cols, rows, cellW, lineHeight, gridAspect],
  )

  const [awake, setAwake] = useState(() => isWindowVisible())
  useEffect(() => {
    setAwake(isWindowVisible())
    return onWindowVisibility(setAwake)
  }, [])

  const animRef = useRef<{
    elapsedSec: number
    phase: number
    lastTickMs: number
    lastCamera: GargantuaCamera
    prevMode: GargantuaBackdropMode
    morph: MorphState | null
  }>({
    elapsedSec: 0,
    phase: 0,
    lastTickMs: performance.now(),
    lastCamera: mode === 'agents' ? targetCamera : sampleBrollCamera(0),
    prevMode: mode,
    morph: null,
  })

  const gridRef = useRef(grid)
  gridRef.current = grid
  const targetRef = useRef(targetCamera)
  targetRef.current = targetCamera
  const [morphing, setMorphing] = useState(false)
  const [tween, setTween] = useState<{ gen: number; dir: 'in' | 'out' }>({ gen: 0, dir: 'in' })
  const [layers, setLayers] = useState<GargantuaLayers>(() => {
    const initialCam = mode === 'agents' ? targetCamera : sampleBrollCamera(0)
    return renderGargantuaCameraFrame(grid, initialCam, 0, mode !== 'agents')
  })

  // Start or clear the shared-element morph whenever mode switches between hero and agents.
  useEffect(() => {
    const anim = animRef.current
    const prev = anim.prevMode
    anim.prevMode = mode
    anim.lastTickMs = performance.now()
    const g = gridRef.current
    const tgt = targetRef.current

    if (mode === 'hidden') {
      anim.morph = null
      setMorphing(false)
      return
    }

    if (REDUCED_MOTION || prev === 'hidden' || prev === mode) {
      anim.morph = null
      setMorphing(false)
      const cam = mode === 'agents' ? tgt : sampleBrollCamera(anim.elapsedSec)
      anim.lastCamera = cam
      setLayers(renderGargantuaCameraFrame(g, cam, anim.phase, mode === 'hero'))
      return
    }

    const durationMs = mode === 'agents' ? 720 : 620
    anim.morph = {
      from: { ...anim.lastCamera },
      toMode: mode,
      startMs: performance.now(),
      durationMs,
    }
    setMorphing(true)
    setTween((prevTween) => ({ gen: prevTween.gen + 1, dir: mode === 'agents' ? 'in' : 'out' }))
    const cam = sampleMorphCamera(anim.morph.from, mode === 'agents' ? tgt : sampleBrollCamera(anim.elapsedSec), 0)
    anim.lastCamera = cam
    setLayers(renderGargantuaCameraFrame(g, cam, anim.phase, mode === 'hero' || anim.morph.toMode === 'hero'))
  }, [mode])

  // Re-render settled frame immediately on resize or theme/grid change.
  useEffect(() => {
    if (mode === 'hidden') return
    const anim = animRef.current
    if (anim.morph) return
    const cam = mode === 'agents' ? targetCamera : sampleBrollCamera(anim.elapsedSec)
    anim.lastCamera = cam
    setLayers(renderGargantuaCameraFrame(grid, cam, anim.phase, mode === 'hero'))
  }, [grid, targetCamera, mode])

  const running = mode !== 'hidden' && awake && !REDUCED_MOTION
  const intervalMs = morphing ? GARGANTUA_MORPH_TICK_MS : GARGANTUA_TICK_MS

  useEffect(() => {
    if (!running) return
    const id = setInterval(() => {
      const anim = animRef.current
      const now = performance.now()
      const dt = Math.min(0.2, Math.max(0, (now - anim.lastTickMs) / 1000))
      anim.lastTickMs = now
      anim.elapsedSec += dt
      const phaseBoost = anim.morph ? 4.2 : 1
      anim.phase += GARGANTUA_PHASE_STEP * (dt / (GARGANTUA_TICK_MS / 1000)) * phaseBoost

      let cam: GargantuaCamera
      let showStars = mode === 'hero'
      if (anim.morph) {
        const rawT = (now - anim.morph.startMs) / anim.morph.durationMs
        const dest = anim.morph.toMode === 'agents' ? targetCamera : sampleBrollCamera(anim.elapsedSec)
        if (rawT >= 1) {
          cam = dest
          showStars = anim.morph.toMode === 'hero'
          anim.morph = null
          setMorphing(false)
        } else {
          cam = sampleMorphCamera(anim.morph.from, dest, rawT)
          showStars = anim.morph.toMode === 'hero' || rawT < 0.35
        }
      } else {
        cam = mode === 'agents' ? targetCamera : sampleBrollCamera(anim.elapsedSec)
      }

      anim.lastCamera = cam
      setLayers(renderGargantuaCameraFrame(grid, cam, anim.phase, showStars))
      bumpSharedTick()
    }, intervalMs)
    return () => clearInterval(id)
  }, [running, intervalMs, mode, grid, targetCamera])

  const corePoint = useMemo(() => computeAgentsCorePoint(width, height), [width, height])
  const originX = Math.max(0, Math.min(1, corePoint.x / Math.max(1, width)))
  const originY = Math.max(0, Math.min(1, corePoint.y / Math.max(1, height)))
  const backdropTransform: PaintTransformProps | undefined = PATCHED_NATIVE && !REDUCED_MOTION && tween.gen > 0
    ? (tween.dir === 'in'
      ? {
          generation: tween.gen,
          origin: [originX, originY],
          initial: { scale: 1, rotate: 0, opacity: 1 },
          keyframes: [
            { offset: 0.44, scale: 0.84, rotate: -140, opacity: 1 },
            { offset: 0.74, scale: 1.06, rotate: 7, opacity: 1 },
          ],
          animate: { scale: 1, rotate: 0, opacity: 1 },
          transition: { duration: 0.72, ease: [0.22, 1, 0.36, 1] },
        }
      : {
          generation: tween.gen,
          origin: [originX, originY],
          initial: { scale: 1, rotate: 0, opacity: 1 },
          keyframes: [
            { offset: 0.42, scale: 1.14, rotate: 85, opacity: 1 },
            { offset: 0.76, scale: 0.98, rotate: -4, opacity: 1 },
          ],
          animate: { scale: 1, rotate: 0, opacity: 1 },
          transition: { duration: 0.62, ease: [0.22, 1, 0.36, 1] },
        })
    : undefined

  if (mode === 'hidden') return null
  const palette = GARGANTUA_PALETTE[t.variant]

  return (
    <div
      {...ISLAND}
      testId="onboarding-gargantua-backdrop"
      aria-hidden="true"
      paintTransform={backdropTransform}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width,
        height,
        overflow: 'hidden',
        pointerEvents: 'none',
      }}
    >
      {layers.map((content, tier) => (
        <div
          key={tier}
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width,
            height,
            display: 'flex',
            pointerEvents: 'none',
          }}
        >
          <text
            style={{
              fontFamily: FONT_MONO,
              fontSize,
              lineHeight,
              fontWeight: 400,
              color: palette[tier]!,
              whiteSpace: 'pre',
              pointerEvents: 'none',
            } as never}
          >
            {content}
          </text>
        </div>
      ))}
    </div>
  )
})

export function gargantuaVoidBg(variant: 'dark' | 'light'): string {
  return variant === 'dark' ? '#0B0B0C' : '#EFEAD8'
}

export function gargantuaRimColor(variant: 'dark' | 'light'): string {
  return variant === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(20, 20, 20, 0.08)'
}

export interface GargantuaBannerProps {
  width: number
  height: number
  compact?: boolean
  active?: boolean
  testId?: string
}

export const GargantuaBanner = memo(function GargantuaBanner({
  width,
  height,
  compact = false,
  active = true,
  testId = 'gargantua-banner',
}: GargantuaBannerProps) {
  const t = useTheme()
  const fontSize = compact ? 7.5 : 8
  const lineHeight = compact ? 8.6 : 9.2
  const cellW = fontSize * MONO_ADVANCE_RATIO
  const cols = Math.max(24, Math.min(140, Math.ceil(width / cellW) + 2))
  const rows = Math.max(8, Math.min(32, Math.ceil(height / lineHeight) + 1))
  const gridW = cols * cellW
  const gridH = rows * lineHeight
  const gridAspect = gridW / gridH

  const grid = useMemo(
    () => buildGargantuaGrid({ cols, rows, gridAspect, stars: true }),
    [cols, rows, gridAspect],
  )

  const [awake, setAwake] = useState(() => isWindowVisible())
  useEffect(() => {
    setAwake(isWindowVisible())
    return onWindowVisibility(setAwake)
  }, [])

  const animRef = useRef({
    elapsedSec: 0,
    phase: 0,
    lastTickMs: performance.now(),
  })

  const [layers, setLayers] = useState<GargantuaLayers>(() =>
    renderGargantuaCameraFrame(grid, sampleBannerCamera(0, compact), 0, true),
  )

  useEffect(() => {
    const anim = animRef.current
    setLayers(renderGargantuaCameraFrame(grid, sampleBannerCamera(anim.elapsedSec, compact), anim.phase, true))
  }, [grid, compact])

  const running = active && awake && !REDUCED_MOTION
  useEffect(() => {
    if (!running) return
    animRef.current.lastTickMs = performance.now()
    const id = setInterval(() => {
      const anim = animRef.current
      const now = performance.now()
      const dt = Math.min(0.2, Math.max(0, (now - anim.lastTickMs) / 1000))
      anim.lastTickMs = now
      anim.elapsedSec += dt
      anim.phase += GARGANTUA_PHASE_STEP * (dt / (GARGANTUA_TICK_MS / 1000))
      setLayers(renderGargantuaCameraFrame(grid, sampleBannerCamera(anim.elapsedSec, compact), anim.phase, true))
    }, GARGANTUA_TICK_MS)
    return () => clearInterval(id)
  }, [running, grid, compact])

  const palette = GARGANTUA_PALETTE[t.variant]
  const offsetLeft = Math.round((width - gridW) / 2)
  const offsetTop = Math.round((height - gridH) / 2)
  const layerW = Math.ceil(gridW) + 4
  const layerH = Math.ceil(gridH) + 2

  return (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width,
        height,
        backgroundColor: gargantuaVoidBg(t.variant),
        overflow: 'hidden',
        pointerEvents: 'none',
      }}
    >
      <div
        {...ISLAND}
        testId={testId}
        style={{
          position: 'relative',
          width,
          height,
          overflow: 'hidden',
          pointerEvents: 'none',
        }}
      >
        {layers.map((content, tier) => (
          <div
            key={tier}
            style={{
              position: 'absolute',
              left: offsetLeft,
              top: offsetTop,
              width: layerW,
              height: layerH,
              display: 'flex',
              pointerEvents: 'none',
            }}
          >
            <text
              style={{
                fontFamily: FONT_MONO,
                fontSize,
                lineHeight,
                fontWeight: 400,
                color: palette[tier]!,
                whiteSpace: 'pre',
                pointerEvents: 'none',
              } as never}
            >
              {content}
            </text>
          </div>
        ))}
      </div>
    </div>
  )
})
