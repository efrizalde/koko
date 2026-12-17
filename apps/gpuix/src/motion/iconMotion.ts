// Animated-icon proof: bespoke transform-only micro-motion per action, in the
// spirit of the AnimateIcons Huge set (MIT) but ported to GPUIX paintTransform:
// no React render, layout or SVG repaint per frame, one icon moves at a time
// (hover / focus / active state), nothing loops, and Reduce Motion rests.
// Each action owns a distinct pose so no two icons move the same way.
import type { PaintTransformProps, PaintTransformValue } from '@gpuix/native/host'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { REDUCED_MOTION } from '../platform/reducedMotion.ts'
import { DURATION, EASE } from './tokens.ts'

export type IconMotion =
  | 'folderAdd' | 'filter' | 'newThread' | 'bell' | 'archive'
  | 'dismiss' | 'edit' | 'remove' | 'bolt' | 'spark'

/** The hover pose per action: transform fields only, never layout or paint. */
export const ICON_POSES: Record<IconMotion, PaintTransformValue> = {
  folderAdd: { translateY: -1, scale: 1.08 },
  filter: { rotate: -8, scale: 1.06 },
  newThread: { rotate: 90, scale: 1.08 },
  bell: { rotate: 14 },
  archive: { translateY: 1.5, scale: 0.94 },
  dismiss: { rotate: 90, scale: 1.05 },
  edit: { rotate: -10, translateX: 1 },
  remove: { scale: 0.88 },
  bolt: { scale: 1.14, rotate: -6 },
  spark: { scale: 1.16, rotate: 12 },
}

const REST: PaintTransformValue = { rotate: 0, scale: 1, translateX: 0, translateY: 0 }

/**
 * The glyph's paintTransform while its button is hovered/focused/active.
 * Undefined at rest under Reduce Motion or the stock addon, so the glyph
 * simply sits still; the button's own press squash still applies outside.
 */
export function iconMotionTransform(motion: IconMotion | undefined, lit: boolean): PaintTransformProps | undefined {
  if (!motion || !PATCHED_NATIVE || REDUCED_MOTION) return undefined
  return {
    initial: false,
    animate: lit ? ICON_POSES[motion] : REST,
    transition: { duration: DURATION.quick, ease: [...EASE.out] },
    ...(motion === 'bell' ? { origin: [0.5, 0] as [number, number] } : {}),
  }
}
