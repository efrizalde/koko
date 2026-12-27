// What a refresh arrow turns into while it works, the phone's pull indicator (`apps/mobile/src/ui/refreshPixels.ts`): the
// pixel arrow closes its gap into a ring, a sparkle lights in the middle, then a quarter of light runs round the ring.
// Mount it in place of the arrow. The closing is ten frames played once; the run is a native paint loop per sector.
import { useEffect, useState } from 'react'
import { ISLAND, NATIVE_PAINT_ANIMATIONS } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { REDUCED_MOTION } from '../ui.tsx'
import { useControls } from './controls.ts'
import { raster as rasterGrid } from './pixelMarks.ts'

/** Cells across; also the drawn size, so each cell is one pixel at 100%. */
export const PIXEL_REFRESH = 19
const CENTER = (PIXEL_REFRESH - 1) / 2
const STAGES = 10
const STAGE_MS = 34
const SECTORS = 16
const CYCLE_MS = 1000

const raster = (lit: (x: number, y: number) => boolean) => rasterGrid(PIXEL_REFRESH, PIXEL_REFRESH, (x, y) => lit(x - CENTER, y - CENTER))

const ring = (x: number, y: number) => { const r = x * x + y * y; return r >= 37 && r <= 70 }
/** Clockwise from twelve o'clock, 0 to 1. */
const turn = (x: number, y: number) => (1 + Math.atan2(x, -y) / (Math.PI * 2)) % 1
const sparkle = (x: number, y: number, reach: number) => { const d = Math.abs(x) + Math.abs(y); return d <= Math.min(3, reach) && (d <= 2 || x === 0 || y === 0) }

const CLOSING = Array.from({ length: STAGES }, (_, frame) => raster((x, y) => {
  if (frame < 5) {
    if (y >= -2 && y <= 1 && Math.abs(x - 6) <= 1 - y && Math.abs(x - 6) < 4 - frame) return true
    return ring(x, y) && (x <= 0 || y <= 0 || y >= 6 - frame)
  }
  return sparkle(x, y, frame - 6) || (ring(x, y) && turn(x, y) < 1 - (frame - 5) * 0.15)
}))
const SPARKLE = raster((x, y) => sparkle(x, y, 3))
const RUN = Array.from({ length: SECTORS }, (_, i) => raster((x, y) => ring(x, y) && Math.floor(turn(x, y) * SECTORS) === i))

export function PixelRefresh({ testId }: { testId?: string }) {
  const c = useControls()
  const loop = useLoopRunning(!REDUCED_MOTION)
  const [stage, setStage] = useState(REDUCED_MOTION ? STAGES : 0)
  useEffect(() => {
    if (stage >= STAGES) return
    const timer = setTimeout(() => setStage(stage + 1), STAGE_MS)
    return () => clearTimeout(timer)
  }, [stage])
  const layer = { position: 'absolute', left: 0, top: 0, width: PIXEL_REFRESH, height: PIXEL_REFRESH, color: c.accent, pointerEvents: 'none' } as const
  const run = NATIVE_PAINT_ANIMATIONS && loop.running
  return (
    <div ref={loop.ref} role="status" aria-label="Refreshing" testId={testId} {...ISLAND} style={{ position: 'relative', width: PIXEL_REFRESH, height: PIXEL_REFRESH, flexShrink: 0, pointerEvents: 'none' }}>
      {stage < STAGES
        ? <svg source={CLOSING[stage]!} style={layer} />
        : <>
          <svg source={SPARKLE} style={layer} />
          {RUN.map((source, i) => <svg key={i} source={source} {...(run ? { paintAnimation: { kind: 'matrix', cycleMs: CYCLE_MS, delayMs: (i * CYCLE_MS) / SECTORS } } : {})} style={layer} />)}
        </>}
    </div>
  )
}
