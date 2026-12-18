// Icon sets: which artwork draws every meaning in meanings.ts.
//
// Anime is the default. Kawaii and Kubai are bundled alternatives, and
// Current keeps the duotone silhouettes Koko shipped before sets existed
// (vendored in current.ts). The choice is saved per device
// (shell/persist.ts) and applies live everywhere: glyph() hands out a
// meaning token, and the Icon primitive resolves it against the active
// set on every render, so a switch repaints the whole app with no
// call-site changes.
//
// Bundled colour artwork lives in artwork/, one module per set, required
// only when that set is first drawn: unchosen sets cost bundle bytes but
// no parse or memory, and everything works offline because the artwork
// ships in the app. GPUIX paints an <svg> as a monochrome alpha mask, so
// colour artwork is a PNG sprite on an <img> (one quad, like the provider
// colour marks) and bypasses the caller's tint; a quiet tint dims it
// instead, so selected and primary glyphs still lead. Contrast-critical
// glyphs (near-white on a filled disc) and identity marks stay Current
// monochrome in every set. A meaning a set cannot draw falls back to the
// Anime artwork, then to Current, so a glyph is never blank.
import { useSyncExternalStore } from 'react'
import { load, save } from '../shell/persist.ts'
import { currentArtwork, currentStrokeVariants } from './current.ts'
import { iconMeanings, type MeaningId } from './meanings.ts'

export type IconSetId = 'anime' | 'kawaii' | 'kubai' | 'current'

export const DEFAULT_ICON_SET: IconSetId = 'anime'

export const ICON_SETS: readonly { id: IconSetId; label: string; subtitle: string }[] = [
  { id: 'anime', label: 'Anime', subtitle: 'Cel colour with ink outlines' },
  { id: 'kawaii', label: 'Kawaii', subtitle: 'Pastel shapes with tiny faces' },
  { id: 'kubai', label: 'Kubai', subtitle: 'Layered blue with soft depth' },
  { id: 'current', label: 'Current', subtitle: 'Duotone silhouettes' },
]

/** A stored or unknown value reads as the default, never as a blank set. */
export function parseIconSet(value: unknown): IconSetId {
  return value === 'kawaii' || value === 'kubai' || value === 'current' ? value : DEFAULT_ICON_SET
}

const KEY = 'koko.iconSet'
let active: IconSetId | null = null
const listeners = new Set<() => void>()

export function iconSet(): IconSetId {
  if (active === null) active = parseIconSet(load(KEY, DEFAULT_ICON_SET))
  return active
}

export function setIconSet(next: IconSetId) {
  if (next === iconSet()) return
  active = next
  save(KEY, next)
  for (const listener of listeners) listener()
}

export function useIconSet(): IconSetId {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    iconSet,
  )
}

// The theme variant Kawaii's ink follows. ThemeProvider reports it (one
// line in ui.tsx) so this module never imports the theme and no import
// cycle forms; until then it reads as dark, the launch default variant
// on most desktops, and corrects on first render.
let variant: 'dark' | 'light' = 'dark'
export function reportIconVariant(next: 'dark' | 'light') {
  if (next === variant) return
  variant = next
  for (const listener of listeners) listener()
}
export function iconVariant(): 'dark' | 'light' { return variant }

/** Set + variant as one snapshot, so an Icon re-renders on either change. */
export function useIconAppearance(): { set: IconSetId; variant: 'dark' | 'light' } {
  const snapshot = useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => `${iconSet()}:${variant}`,
  )
  const [set, v] = snapshot.split(':') as [IconSetId, 'dark' | 'light']
  return { set, variant: v }
}

/** A glyph token: `koko-icon:<meaning>`, optionally `@<stroke>` (Current
 * only) or `:identity` (Current in every set). */
export const iconToken = (meaning: MeaningId, stroke?: number) =>
  `koko-icon:${meaning}${stroke !== undefined && stroke !== 2.25 ? `@${stroke}` : ''}`
export const identityToken = (meaning: MeaningId, stroke?: number) =>
  `${iconToken(meaning, stroke)}:identity`

export interface ParsedToken { meaning: MeaningId; stroke?: string; identity: boolean }
export function parseIconToken(source: string): ParsedToken | null {
  const m = source.match(/^koko-icon:([a-z0-9-]+)(?:@([\d.]+))?(:identity)?$/)
  if (!m || !(m[1]! in iconMeanings)) return null
  return { meaning: m[1] as MeaningId, stroke: m[2], identity: m[3] !== undefined }
}

type Artwork = Partial<Record<MeaningId, string | readonly [string, string]>>
const cache = new Map<IconSetId, Artwork | null>()

function loadArtwork(set: Exclude<IconSetId, 'current'>): Artwork | null {
  const hit = cache.get(set)
  if (hit !== undefined) return hit
  let artwork: Artwork | null = null
  try {
    // Required lazily, on first draw of the set, so unchosen sets are
    // never parsed. The modules ship in the bundle either way, which is
    // what keeps every set available offline.
    artwork = (set === 'anime'
      ? require('./artwork/anime.ts')
      : set === 'kawaii'
        ? require('./artwork/kawaii.ts')
        : require('./artwork/kubai.ts')).artwork as Artwork
  } catch {
    artwork = null
  }
  cache.set(set, artwork)
  return artwork
}

/** Test hook: forget loaded artwork so fallback paths can be exercised. */
export function resetArtworkCache() { cache.clear() }

export type ResolvedGlyph =
  | { kind: 'sprite'; src: string; opacity: number }
  | { kind: 'svg'; source: string }

/** How much a caller tint dims colour artwork: full-strength ink keeps the
 * artwork at full opacity, quiet tints (alpha under 0.75) dim it so the
 * hierarchy survives without recolouring. */
export function tintOpacity(color: string): number {
  const rgba = color.match(/^rgba?\(([^)]+)\)$/)
  if (rgba) {
    const alpha = Number(rgba[1]!.split(/[,\s/]+/).filter(Boolean)[3] ?? 1)
    return Number.isFinite(alpha) ? Math.min(1, 0.45 + alpha * 0.55) : 1
  }
  return 1
}

/** Near-white tints sit on filled discs (send, primary buttons): colour
 * artwork there fails contrast, so those glyphs stay monochrome. */
export function isInverseTint(color: string): boolean {
  const hex = color.match(/^#([0-9a-f]{6})$/i)
  if (hex) {
    const n = parseInt(hex[1]!, 16)
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    return r > 235 && g > 235 && b > 235
  }
  const rgba = color.match(/^rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/)
  return !!rgba && Number(rgba[1]) > 235 && Number(rgba[2]) > 235 && Number(rgba[3]) > 235
}

function currentSvg(token: ParsedToken): string {
  if (token.stroke) {
    const variant = currentStrokeVariants[`${token.meaning}@${token.stroke}`]
    if (variant) return variant
  }
  return currentArtwork[token.meaning]
}

/**
 * Resolve one glyph token for one set. `variant` picks the Kawaii ink
 * (its outline follows the theme); `color` is the caller's tint, which
 * colour artwork bypasses except for dimming and the inverse-tint rule.
 */
export function resolveGlyph(
  token: ParsedToken,
  set: IconSetId,
  variant: 'dark' | 'light',
  color: string,
): ResolvedGlyph {
  if (set !== 'current' && !token.identity && !isInverseTint(color)) {
    const artwork = loadArtwork(set)?.[token.meaning] ?? loadArtwork('anime')?.[token.meaning]
    if (artwork) {
      const src = typeof artwork === 'string' ? artwork : artwork[variant === 'dark' ? 0 : 1]
      return { kind: 'sprite', src, opacity: tintOpacity(color) }
    }
  }
  return { kind: 'svg', source: currentSvg(token) }
}

/**
 * The Current SVG for a source, for the places that need raw markup
 * rather than an element: inline text chips (native markdown/editor
 * glyphs, tinted by string) and the spinning loader (a paint-animated
 * SVG leaf). Those stay monochrome Current in every set; raw SVG sources
 * pass through unchanged.
 */
export function currentSvgFor(source: string): string {
  const token = parseIconToken(source)
  return token ? currentSvg(token) : source
}
