import type { StyleDesc } from '@gpuix/react'
import { ISLAND, NATIVE_PAINT_ANIMATIONS } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { REDUCED_MOTION } from '../ui.tsx'
import { useControls } from './controls.ts'

const HEIGHTS = [5, 10, 14, 9, 5]
const CYCLE_MS = 1050

export function Spinner({ size = 24, color, spinning = true, testId, style, label = 'Loading' }: { size?: number; color?: string; spinning?: boolean; testId?: string; style?: StyleDesc; label?: string | null }) {
  const c = useControls()
  const loop = useLoopRunning(spinning && !REDUCED_MOTION)
  const ink = color ?? c.accent
  const unit = size / 14
  return (
    <div ref={loop.ref} role={label === null ? undefined : 'status'} aria-label={label ?? undefined} aria-hidden={label === null || undefined}
      testId={testId} {...ISLAND} style={{ display: 'flex', alignItems: 'center', gap: unit, flexShrink: 0, width: size, height: size, pointerEvents: 'none', ...style }}>
      {HEIGHTS.map((height, i) => (
        <div key={i} {...(NATIVE_PAINT_ANIMATIONS && loop.running ? { paintAnimation: { kind: 'matrix', cycleMs: CYCLE_MS, delayMs: i * CYCLE_MS / HEIGHTS.length } } : {})}
          style={{ width: 2 * unit, height: height * unit, borderRadius: unit, backgroundColor: ink, pointerEvents: 'none' }} />
      ))}
    </div>
  )
}
