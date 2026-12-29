// The phone's sparkle marks (`apps/mobile/src/ui/Working.tsx`, `TaskGlyphs.tsx`):
//
// - `Working`: three sparkles lighting up in turn beside a shimmering label, for a wait that has words;
// - `WorkingGlyph`: a sparkle breathing inside a ring, for an agent, tool or task at work.
//
// Native paint loops on still glyphs: no React commit or layout per frame. They rest lit while hidden and under Reduce
// Motion. The phone also scales its sparkles; the native loops change opacity only.
import type { StyleDesc } from '@gpuix/react'
import { ISLAND, NATIVE_PAINT_ANIMATIONS, NATIVE_TEXT_PAINT } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { useControls } from './controls.ts'
import { PixelMark } from './PixelMark.tsx'
import type { PixelMarkKind } from './pixelMarks.ts'

/** The sparkle, in a 12-unit box (`starPath` on the phone). */
const STAR = 'M6 0C6.9 4.2 7.8 5.1 12 6C7.8 6.9 6.9 7.8 6 12C5.1 7.8 4.2 6.9 0 6C4.2 5.1 5.1 4.2 6 0Z'
const svg = (box: number, body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}">${body}</svg>`
export const STAR_SVG = svg(12, `<path d="${STAR}" fill="currentColor"/>`)
const RING = svg(14, '<circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" stroke-width="1.5"/>')
const RING_STAR = svg(14, `<path d="${STAR}" transform="translate(3 3) scale(0.667)" fill="currentColor"/>`)

const CYCLE_MS = 1650
const STAGGER_MS = 160
const SIZES = [8, 11, 8] as const

function Sparkles({ running }: { running: boolean }) {
  const c = useControls()
  return (
    <div {...ISLAND} style={{ display: 'flex', alignItems: 'center', gap: 2, width: 31, height: 11, flexShrink: 0, pointerEvents: 'none' }}>
      {SIZES.map((size, i) => (
        <svg key={i} source={STAR_SVG} {...(NATIVE_PAINT_ANIMATIONS && running ? { paintAnimation: { kind: 'matrix', cycleMs: CYCLE_MS, delayMs: i * STAGGER_MS } } : {})} style={{ width: size, height: size, flexShrink: 0, color: c.accent, pointerEvents: 'none' }} />
      ))}
    </div>
  )
}

/** The sparkles alone, under words that are already on screen. */
export function Stars() {
  const loop = useLoopRunning(!REDUCED_MOTION)
  return <div ref={loop.ref} style={{ display: 'flex', flexShrink: 0 }}><Sparkles running={loop.running} /></div>
}

/** A named wait. The label takes no trailing dots: the sparkles say that it goes on. A long job passes its own `mark` instead. */
export function Working({ label, mark, color, size = 13, lineHeight = Math.round(size * 1.4), testId, style, live = true }: { label: string; mark?: PixelMarkKind; color?: string; size?: number; lineHeight?: number; testId?: string; style?: StyleDesc; /** False when a surface announcer already speaks this wait. */ live?: boolean }) {
  const t = useTheme()
  const loop = useLoopRunning(!REDUCED_MOTION)
  return (
    <div ref={loop.ref} role={live ? 'status' : undefined} aria-label={live ? label : undefined} testId={testId} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, ...style }}>
      {mark ? <PixelMark kind={mark} /> : <Sparkles running={loop.running} />}
      <Label color={color ?? t.textSecondary} size={size} lineHeight={lineHeight} truncate paintAnimation={NATIVE_TEXT_PAINT && loop.running ? { kind: 'shimmer', cycleMs: 2000, highlight: t.text } : undefined}>{label}</Label>
    </div>
  )
}

export function WorkingGlyph({ size = 14, color }: { size?: number; color?: string }) {
  const t = useTheme()
  const loop = useLoopRunning(!REDUCED_MOTION)
  const ink = color ?? t.taskRun
  return (
    <div ref={loop.ref} testId="working-glyph" {...ISLAND} style={{ position: 'relative', width: size, height: size, flexShrink: 0, pointerEvents: 'none' }}>
      <svg source={RING} style={{ width: size, height: size, color: ink, pointerEvents: 'none' }} />
      <svg source={RING_STAR} {...(NATIVE_PAINT_ANIMATIONS && loop.running ? { paintAnimation: { kind: 'breathe', cycleMs: 2200 } } : {})} style={{ position: 'absolute', left: 0, top: 0, width: size, height: size, color: ink, pointerEvents: 'none' }} />
    </div>
  )
}
