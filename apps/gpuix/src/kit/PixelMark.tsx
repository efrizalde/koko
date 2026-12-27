// Draws `pixelMarks.ts`: what the agent is doing right now, the few jobs that take a while, and the logo while Koko connects.
// Every step is one still SVG on a native `matrix` paint loop, so nothing renders per frame. Hidden or under Reduce Motion the
// whole drawing rests lit.
import type { StyleDesc } from '@gpuix/react'
import { ISLAND, NATIVE_PAINT_ANIMATIONS } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { REDUCED_MOTION } from '../ui.tsx'
import { useControls } from './controls.ts'
import { LOGO_CELLS, LOGO_LAYERS, MARK_LAYERS, type PixelLayers, type PixelMarkKind } from './pixelMarks.ts'

function Pixels({ layers, width, height, color, stillOpacity = 1, testId }: { layers: PixelLayers; width: number; height: number; color: string; stillOpacity?: number; testId: string }) {
  const loop = useLoopRunning(!REDUCED_MOTION)
  const layer: StyleDesc = { position: 'absolute', left: 0, top: 0, width, height, color, pointerEvents: 'none' }
  return (
    <div ref={loop.ref} testId={testId} {...ISLAND} style={{ position: 'relative', width, height, flexShrink: 0, pointerEvents: 'none' }}>
      {layers.still && <svg source={layers.still} style={{ ...layer, opacity: stillOpacity }} />}
      {layers.pulses.map(({ source, delayMs }) => (
        <svg key={delayMs} source={source} {...(NATIVE_PAINT_ANIMATIONS && loop.running ? { paintAnimation: { kind: 'matrix', cycleMs: layers.cycleMs, delayMs } } : {})} style={layer} />
      ))}
    </div>
  )
}

/** Two pixels to a cell: keep the size a multiple of 7. */
export function PixelMark({ kind, size = 14 }: { kind: PixelMarkKind; size?: number }) {
  const c = useControls()
  return <Pixels layers={MARK_LAYERS[kind]} width={size} height={size} color={c.accent} testId={`pixel-mark-${kind}`} />
}

/** The Koko logo with light running through it, `cell` pixels to a cell. */
export function PixelLogo({ cell = 2 }: { cell?: number }) {
  const c = useControls()
  return <Pixels layers={LOGO_LAYERS} width={LOGO_CELLS.width * cell} height={LOGO_CELLS.height * cell} color={c.accent} stillOpacity={0.45} testId="pixel-logo" />
}
