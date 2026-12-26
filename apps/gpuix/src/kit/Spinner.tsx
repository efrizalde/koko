// The busy ring for controls and slots, the phone's `LoadingRing` (`apps/mobile/src/ui/MagicLoading.tsx`): a quarter arc
// turning once a second over a faint track, with a still sparkle inside from 20 px up. The accent colours it unless the
// control has its own ink (a filled button). A wait with words uses `Working`, an agent at work `WorkingGlyph`.
//
// The arc is a native `rotate` paint loop: no JS clock and no layout. It rests while hidden and under Reduce Motion.
import type { StyleDesc } from '@gpuix/react'
import { ISLAND, NATIVE_PAINT_ANIMATIONS } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { REDUCED_MOTION } from '../ui.tsx'
import { useControls } from './controls.ts'
import { STAR_SVG } from './Working.tsx'

const ring = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">${body}</svg>`
const TRACK = ring('<circle cx="12" cy="12" r="10" stroke-opacity="0.2"/>')
const ARC = ring('<path d="M12 2A10 10 0 0 1 22 12" stroke-linecap="round"/>')

export function Spinner({ size = 24, color, spinning = true, testId, style, label = 'Loading', decorative = false }: { size?: number; color?: string; spinning?: boolean; testId?: string; style?: StyleDesc; label?: string; decorative?: boolean }) {
  const c = useControls()
  const loop = useLoopRunning(spinning && !REDUCED_MOTION)
  const ink = color ?? c.accent
  const star = Math.round(size * 0.4)
  const layer = { position: 'absolute', left: 0, top: 0, width: size, height: size, color: ink, pointerEvents: 'none' } as const
  return (
    <div ref={loop.ref} role={decorative ? undefined : 'status'} aria-label={decorative ? undefined : label} aria-hidden={decorative || undefined} testId={testId} {...ISLAND} style={{ position: 'relative', flexShrink: 0, width: size, height: size, pointerEvents: 'none', ...style }}>
      <svg source={TRACK} style={layer} />
      <svg source={ARC} {...(NATIVE_PAINT_ANIMATIONS && loop.running ? { paintAnimation: { kind: 'rotate', cycleMs: 1000 } } : {})} style={layer} />
      {size >= 20 && <svg source={STAR_SVG} style={{ ...layer, left: (size - star) / 2, top: (size - star) / 2, width: star, height: star }} />}
    </div>
  )
}
