// Icon sets: which artwork draws every meaning in meanings.ts.
//
// Six sets are predownloaded and ship in the app (Line by default,
// Koko Duotone, Hugeicons, Duo, Solid, Bauhaus); every other catalogue style is a
// downloadable pack (iconPacks.ts, iconPackStore.ts) so unchosen styles
// cost no bundle bytes. The choice is saved per device
// (shell/persist.ts) and applies live everywhere: glyph() hands out a
// meaning token, and the Icon primitive resolves it against the active
// set on every render, so a switch repaints the whole app with no
// call-site changes. A saved set that is unknown, deleted, or corrupt
// reads as Line, never as blank glyphs.
//
// Bundled colour artwork lives in artwork/, one module per set, required
// only when that set is first drawn: unchosen sets cost bundle bytes but
// no parse or memory, and predownloaded sets work offline. GPUIX paints
// an <svg> as a monochrome alpha mask, so colour artwork rides an <img>
// (one quad, like the provider colour marks): PNG sprites for Anime,
// Kawaii, and Kubai, sanitized SVG data URIs for Clay and other
// multicolour packs, which GPUI resvg rasterizes once and caches.
// Colour artwork bypasses the caller's tint; a quiet tint dims it
// instead, so selected and primary glyphs still lead. Single-ink SVGs use the native
// mask with the caller's tint at paint time.
// Contrast-critical glyphs (near-white on a filled disc) and identity
// marks stay Koko Duotone monochrome in every set. A meaning a set cannot
// falls back to Koko Duotone.
import { useSyncExternalStore } from 'react'
import { load, save } from '../shell/persist.ts'
import { currentArtwork, currentStrokeVariants } from './current.ts'
import {
  DEFAULT_ICON_PACK, PREDOWNLOADED_PACKS, downloadedArtwork, getInstalledIndex, iconPack,
  iconRegistryVersion, resolveIconPackPref, type IconPack,
} from './iconPacks.ts'
import { iconMeanings, type MeaningId } from './meanings.ts'

/** A pack id from iconPacks.ts: a predownloaded set or a downloaded pack. */
export type IconSetId = string

export const DEFAULT_ICON_SET: IconSetId = DEFAULT_ICON_PACK

/** The six predownloaded sets, in picker order. */
export const ICON_SETS: readonly { id: IconSetId; label: string; subtitle: string }[] =
  PREDOWNLOADED_PACKS.map(pack => ({ id: pack.id, label: pack.name, subtitle: pack.subtitle }))

/**
 * A stored value reads as itself only when that set can actually draw:
 * predownloaded, or downloaded and installed. Anything else reads as
 * the default, never as a blank set.
 */
export function parseIconSet(value: unknown): IconSetId {
  const id = resolveIconPackPref(value, getInstalledIndex())
  return iconPack(id)?.predownloaded || downloadedArtwork(id) ? id : DEFAULT_ICON_SET
}

/** Repaint every icon after the pack registry changes (install, delete). */
export function refreshIconAppearance() {
  for (const listener of listeners) listener()
}

const KEY = 'koko.iconSet'

/** The saved set id before resolution, for the startup pack loader. */
export function savedIconSet(): string {
  const value = load(KEY, DEFAULT_ICON_SET)
  return typeof value === 'string' ? value : DEFAULT_ICON_SET
}
let active: IconSetId | null = null
const listeners = new Set<() => void>()

export function iconSet(): IconSetId {
  if (active === null) active = parseIconSet(load(KEY, DEFAULT_ICON_SET))
  return active
}

export function setIconSet(next: IconSetId) {
  const resolved = parseIconSet(next)
  active = resolved
  save(KEY, resolved)
  refreshIconAppearance()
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
    () => `${iconSet()}:${variant}:${iconRegistryVersion()}`,
  )
  const [set, v] = snapshot.split(':') as [IconSetId, 'dark' | 'light', string]
  return { set, variant: v }
}

/** A glyph token: `koko-icon:<meaning>`, optionally `@<stroke>` (Koko Duotone
 * only) or `:identity` (Koko Duotone in every set). */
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

// Bun must see literal module paths to include the artwork in a compiled
// desktop executable. require keeps initialization lazy and caches the module.
function loadArtwork(set: string): Artwork | null {
  switch (set) {
    case 'line': return require('./artwork/line.ts').artwork
    case 'hugeicons': return require('./artwork/hugeicons.ts').artwork
    case 'duo': return require('./artwork/duo.ts').artwork
    case 'solid': return require('./artwork/solid.ts').artwork
    case 'bauhaus': return require('./artwork/bauhaus.ts').artwork
    default: return downloadedArtwork(set)
  }
}

/** Sanitized SVG artwork as an <img> source, encoded once per glyph and
 * tint. Tintable packs carry currentColor ink, substituted with the
 * caller's tint so hierarchy survives; other packs keep their colours. */
const svgUriCache = new Map<string, string>()
function svgDataUri(svg: string, tintable: boolean, color: string): string {
  const key = tintable ? `${color}\n${svg}` : svg
  let uri = svgUriCache.get(key)
  if (!uri) {
    const inked = tintable ? svg.replaceAll('currentColor', color) : svg
    uri = `data:image/svg+xml;base64,${Buffer.from(inked, 'utf8').toString('base64')}`
    if (svgUriCache.size > 4096) svgUriCache.clear()
    svgUriCache.set(key, uri)
  }
  return uri
}

export type ResolvedGlyph =
  | { kind: 'sprite'; src: string; opacity: number }
  | { kind: 'svg'; source: string }

/**
 * GPUIX samples image textures poorly for subpixel strokes at small sizes.
 * Its native SVG mask antialiases at the target size and tints at paint time,
 * so hover can reuse the same source. Pixel mixes currentColor with fixed
 * highlight colours and deliberately uses crispEdges.
 */
export function resolvePackSvg(svg: string, pack: IconPack, color: string): ResolvedGlyph {
  if (pack.tintable && pack.id !== 'pixel') return { kind: 'svg', source: svg }
  return {
    kind: 'sprite',
    src: svgDataUri(svg, pack.tintable, color),
    opacity: pack.tintable ? 1 : tintOpacity(color),
  }
}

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

function currentSvg(token: ParsedToken): string {
  if (token.stroke) {
    const variant = currentStrokeVariants[`${token.meaning}@${token.stroke}`]
    if (variant) return variant
  }
  return currentArtwork[token.meaning]
}

/** Outline-only packs (Line, Duo, Bauhaus, Hugeicons) lack solid counterparts
 * for filled toggle pairs; borrowing the matching Solid contour keeps the
 * silhouette identical when toggling Pin/Unpin, Star/Unstar, Bolt, or Stop. */
const SOLID_PAIR_MEANINGS: Partial<Record<MeaningId, MeaningId>> = {
  'pin-filled': 'pin',
  'star-filled': 'star',
  'flash-filled': 'flash',
  'stop-filled': 'stop-filled',
}

/**
 * Resolve one glyph token for one set. `variant` picks the Kawaii ink
 * (its outline follows the theme); `color` is the caller's tint, which
 * colour artwork bypasses except for dimming. Filled controls opt into
 * Koko Duotone explicitly. White is also ordinary text and rail ink in dark themes.
 */
export function resolveGlyph(
  token: ParsedToken,
  set: IconSetId,
  variant: 'dark' | 'light',
  color: string,
): ResolvedGlyph {
  if (set !== 'current' && !token.identity) {
    const solidPair = SOLID_PAIR_MEANINGS[token.meaning]
    if (solidPair) {
      const solidPack = iconPack('solid')
      const solidSvg = loadArtwork('solid')?.[solidPair]
      if (solidPack && typeof solidSvg === 'string' && solidSvg.startsWith('<svg')) {
        return resolvePackSvg(solidSvg, solidPack, color)
      }
    }
    const pack = iconPack(set)
    const artwork = loadArtwork(set)?.[token.meaning]
    if (pack && artwork) {
      const raw = typeof artwork === 'string' ? artwork : artwork[variant === 'dark' ? 0 : 1]
      if (raw.startsWith('<svg')) return resolvePackSvg(raw, pack, color)
      return { kind: 'sprite', src: raw, opacity: tintOpacity(color) }
    }
  }
  return { kind: 'svg', source: currentSvg(token) }
}

/**
 * The Koko Duotone SVG for a source, for the places that need raw markup
 * rather than an element: inline text chips (native markdown/editor
 * glyphs, tinted by string) and the spinning loader (a paint-animated
 * SVG leaf). Those stay monochrome Koko Duotone in every set; raw SVG sources
 * pass through unchanged.
 */
export function currentSvgFor(source: string): string {
  const token = parseIconToken(source)
  return token ? currentSvg(token) : source
}
