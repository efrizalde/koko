// Desktop glyphs: every icon is a meaning (icons/meanings.ts) drawn by the
// active icon set (icons/iconSets.ts: Line by default, Anime, Kawaii,
// Kubai, Koko Duotone, Clay or a downloaded pack). glyph() hands out a meaning token, not
// artwork, and the Icon primitive below resolves it against the set the
// person picked in Settings › Appearance, so a switch repaints the whole
// app live with no call-site changes. Colour artwork bypasses the caller
// tint (quiet tints dim it); Koko Duotone and identity marks stay monochrome
// and tint with style.color, as GPUIX paints an <svg> alpha mask.
import type { StyleDesc } from '@gpuix/react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { identityToken, iconToken, parseIconToken, resolveGlyph, useIconAppearance, type IconSetId } from './icons/iconSets.ts'
import type { MeaningId } from './icons/meanings.ts'

export type { MeaningId }

/** A glyph by meaning. `stroke` only weights the Koko Duotone silhouette. */
export const glyph = (meaning: MeaningId, stroke?: number) => iconToken(meaning, stroke)

/** An identity mark (provider, operating system, file type, space logo):
 * Koko Duotone monochrome in every set, so recognition never changes. */
export const identityGlyph = (meaning: MeaningId, stroke?: number) => identityToken(meaning, stroke)

const FOLDER_STROKE = 2

export const ICONS = {
  home: glyph('home-01'),
  note: glyph('note-01'),
  tasks: glyph('check-list'),
  pullRequest: glyph('git-pull-request'),
  usage: glyph('analytics-01'),
  settings: glyph('settings-01'),
  search: glyph('search-01'),
  bell: glyph('notification-03'),
  laptop: glyph('laptop'),
  compose: glyph('pencil-edit-02'),
  clock: glyph('clock-01'),
  folder: glyph('folder-01', FOLDER_STROKE),
  folderOpen: glyph('folder-open', FOLDER_STROKE),
  chevronDown: glyph('chevron-down'),
  chevronRight: glyph('chevron-right'),
  arrowLeft: glyph('arrow-left-01'),
  arrowRight: glyph('arrow-right-01'),
  arrowDown: glyph('arrow-down-01'),
  send: glyph('arrow-up-02', 2.2),
  plus: glyph('plus-sign'),
  shield: glyph('shield'),
  handoff: glyph('arrow-data-transfer-horizontal'),
  ellipsis: glyph('more-horizontal'),
  panelLeft: glyph('sidebar-left'),
  panelRight: glyph('sidebar-right'),
  window: glyph('monitor'),
  pin: glyph('pin'),
  copy: glyph('copy-01'),
  hammer: glyph('hammer'),
  bot: glyph('ai-brain-01'),
  checklist: glyph('check-list'),
  layoutSidebar: glyph('sidebar-left-01'),
  console: glyph('command-line'),
  file: glyph('file-01'),
  edit: glyph('edit-03'),
  globe: glyph('globe-02'),
  users: glyph('user-group'),
  alert: glyph('alert-02'),
  lock: glyph('lock'),
  offline: glyph('computer-remove'),
  failed: glyph('cancel-circle'),
  download: glyph('download-04'),
  check: glyph('tick-02'),
  pinFilled: glyph('pin-filled'),
} as const

export type IconName = keyof typeof ICONS

/** The amber "waiting on you" dot (sidebar pending rows, tray, activity): amber-500, dark amber-300 at 90%. */
export const attentionDotColor = (variant: 'dark' | 'light') => (variant === 'dark' ? 'rgba(255, 210, 48, 0.9)' : '#fe9a00')

/**
 * The small amber attention dot that marks "needs you" in place of a glyph.
 * Bare, it is the 6px dot itself; `slot` centers it in a square glyph column
 * so rows keep their alignment when it swaps with a 14px icon.
 */
export function AttentionDot({ variant, slot, testId }: { variant: 'dark' | 'light'; slot?: number; testId?: string }) {
  const dot = <div testId={testId} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: attentionDotColor(variant), flexShrink: 0 }} />
  if (!slot) return dot
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: slot, height: slot, flexShrink: 0 }}>{dot}</div>
}

/**
 * A glyph by kit name, a meaning token from `glyph()`, or any monochrome
 * SVG `source` (custom marks, identity artwork). Meaning tokens resolve
 * against the active icon set; raw SVG sources render as before.
 */
export function Icon({ name, source, size = 16, color, style, paintTransform, paintAnimation, testId, set: forcedSet }: { name?: IconName; source?: string; size?: number; color: string; style?: StyleDesc; paintTransform?: PaintTransformProps; paintAnimation?: object; testId?: string; /** Preview a specific set (the Appearance picker); defaults to the active set. */ set?: IconSetId }) {
  const { set, variant } = useIconAppearance()
  const raw = source ?? ICONS[name!]
  const token = parseIconToken(raw)
  if (!token) {
    return <svg testId={testId} source={raw} paintTransform={paintTransform} {...(paintAnimation ? { paintAnimation } : {})} style={{ width: size, height: size, flexShrink: 0, color, ...style }} />
  }
  const resolved = resolveGlyph(token, forcedSet ?? set, variant, color)
  if (resolved.kind === 'svg') {
    return <svg testId={testId} source={resolved.source} paintTransform={paintTransform} {...(paintAnimation ? { paintAnimation } : {})} style={{ width: size, height: size, flexShrink: 0, color, ...style }} />
  }
  const opacity = (style?.opacity as number | undefined) ?? 1
  return <img testId={testId} src={resolved.src} alt="" objectFit="contain" paintTransform={paintTransform} style={{ width: size, height: size, flexShrink: 0, pointerEvents: 'none', ...style, opacity: opacity * resolved.opacity }} />
}
