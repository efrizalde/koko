// Animated icons, foundation: bespoke transform-only micro-motion per action,
// in the spirit of the AnimateIcons Huge set (MIT) but ported to GPUIX
// paintTransform: no React render, layout or SVG repaint per frame, one icon
// moves at a time (hover / focus / active state), nothing loops, and Reduce
// Motion rests. Every kit IconButton animates automatically: the pose is
// derived from its action label, so the same action moves the same way on
// every surface and distinct actions never share a pose. A call site may
// still pin a named motion, or opt out with `motion={false}`.
import type { PaintTransformProps, PaintTransformValue } from '@gpuix/native/host'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { REDUCED_MOTION } from '../platform/reducedMotion.ts'
import { DURATION, EASE } from './tokens.ts'

export type IconMotion =
  | 'folderAdd' | 'filter' | 'newThread' | 'bell' | 'archive'
  | 'dismiss' | 'edit' | 'remove' | 'bolt' | 'spark'

/** The named hover poses: transform fields only, never layout or paint. */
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
 * Verb families: the direction an action's glyph leans while lit. The family
 * gives the motion its meaning (back slides left, refresh turns, a bell
 * swings from its crown); the per-action variation below keeps every
 * distinct action's pose its own within the family.
 */
const FAMILIES: readonly (readonly [RegExp, PaintTransformValue, (readonly [number, number])?])[] = [
  [/\b(close|dismiss|hide|collapse|clear|cancel)\b/, { rotate: 90, scale: 1.05 }],
  [/\b(remove|delete|trash|disconnect|unpin|unstar|unfavorite|revoke)\b/, { scale: 0.88, rotate: -6 }],
  [/\b(add|new|create|compose)\b/, { rotate: -6, scale: 1.12, translateY: -1 }],
  [/\b(back|undo|previous|prev|return)\b/, { translateX: -1.5, scale: 1.04 }],
  [/\b(next|forward|redo|open|expand|external|go|continue)\b/, { translateX: 1.5, scale: 1.04 }],
  [/\b(refresh|reload|retry|restart|sync|reset|reconnect)\b/, { rotate: 120, scale: 1.05 }],
  [/\b(search|find|zoom|focus|preview|view|show|eye)\b/, { scale: 1.12, translateX: 0.5, translateY: -0.5 }],
  [/\b(copy|duplicate|clone|fork)\b/, { translateX: 1, translateY: -1, scale: 1.05 }],
  [/\b(edit|rename|write|comment|reply|quote)\b/, { rotate: -10, translateX: 1 }],
  [/\b(pin|star|favorite|favourite|bookmark|save)\b/, { scale: 1.16, rotate: 8, translateY: -0.5 }],
  [/\b(archive|download|install|import)\b/, { translateY: 1.5, scale: 0.94 }],
  [/\b(upload|share|send|export|publish|post)\b/, { translateY: -1.5, scale: 1.06 }],
  [/\b(filter|sort|settings|configure|more|options|actions|menu)\b/, { rotate: -8, scale: 1.06 }],
  [/\b(play|run|start|resume|wake)\b/, { translateX: 1, scale: 1.1 }],
  [/\b(pause|stop|halt|snooze|sleep)\b/, { scale: 0.92, translateY: 0.5 }],
  [/\b(check|approve|accept|confirm|done|apply)\b/, { scale: 1.14, rotate: -4, translateY: -0.5 }],
  [/\b(bell|notify|notification|alert|remind)\b/, { rotate: 14 }, [0.5, 0]],
  [/\b(lock|unlock|secure|permission)\b/, { rotate: -7, scale: 1.07, translateY: 0.5 }],
  [/\b(folder|file|note|document|attach)\b/, { translateY: -1, scale: 1.08 }],
  [/\b(terminal|console|code|command|shell)\b/, { translateX: 0.5, scale: 1.07, rotate: 3 }],
  [/\b(chevron|disclosure|toggle|switch)\b/, { rotate: 12, scale: 1.06 }],
]

/** Stable 32-bit hash of the action label (FNV-1a); same label, same pose. */
function hash(label: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places

/**
 * The automatic pose for an action label. The verb family sets the lean;
 * hash-derived variation (rotate in half degrees, scale in hundredths,
 * travel in tenths) makes each distinct action's pose unique while staying
 * inside the family's readable bounds. Labels with no known verb still get
 * a small hash pose, so no IconButton is left static by omission.
 */
export function iconPoseForAction(label: string): { pose: PaintTransformValue; origin?: readonly [number, number] } {
  const key = label.trim().toLowerCase().replace(/\s+/g, ' ')
  const h = hash(key)
  const family = FAMILIES.find(([re]) => re.test(key))
  const base: PaintTransformValue = family ? family[1] : { scale: 1.08, rotate: (h % 2 ? 1 : -1) * 6 }
  // Variation never flips a family's direction: it only deepens or softens it.
  const pose: PaintTransformValue = {
    rotate: round((base.rotate ?? 0) + ((h >>> 3) % 13 - 6) * 0.5, 1),
    scale: round((base.scale ?? 1) + ((h >>> 7) % 9 - 4) * 0.01, 2),
    translateX: round((base.translateX ?? 0) + ((h >>> 11) % 7 - 3) * 0.1, 1),
    translateY: round((base.translateY ?? 0) + ((h >>> 15) % 7 - 3) * 0.1, 1),
  }
  return family?.[2] ? { pose, origin: family[2] } : { pose }
}

/**
 * The glyph's paintTransform while its button is hovered/focused/active.
 * `motion` pins a named pose, `false` opts out, and omitting it derives the
 * pose from the action `label`. Undefined under Reduce Motion or the stock
 * addon, so the glyph simply sits still; the button's own press squash
 * still applies outside. Rest is identity and nothing loops: the pose is
 * held only while lit, then eases back.
 */
export function iconMotionTransform(
  motion: IconMotion | false | undefined,
  lit: boolean,
  label?: string,
): PaintTransformProps | undefined {
  if (motion === false || !PATCHED_NATIVE || REDUCED_MOTION) return undefined
  const named = motion ? ICON_POSES[motion] : undefined
  const auto = named ? undefined : iconPoseForAction(label ?? '')
  return {
    initial: false,
    animate: lit ? (named ?? auto!.pose) : REST,
    transition: { duration: DURATION.quick, ease: [...EASE.out] },
    ...(motion === 'bell' || auto?.origin
      ? { origin: (auto?.origin ?? [0.5, 0]) as [number, number] }
      : {}),
  }
}
