// Your message color (#270): a per-device tint for the bubbles of messages you send, picked from
// presets or a custom hex in Settings. The chosen color is converged toward white or black until
// the theme's ink reads on it at 4.5:1, so a strong pick softens instead of hiding the text and
// everything inside the bubble (tokens, chips, quotes) keeps its usual colors. No pick, or an
// unreadable saved value, keeps the theme's own bubble fill exactly. Stored with the app
// preferences (`platform/prefs.ts`), so it follows this device, not the account or the theme:
// the same pick converges differently under a light and a dark theme.
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'
import { isValidHex6, mixHexColors, relativeLuminance, wcagContrast } from '../theme/catalog.ts'

export interface OwnBubblePreset { id: string; label: string; hex: string | null }

export const OWN_BUBBLE_PRESETS: readonly OwnBubblePreset[] = [
  { id: 'default', label: 'Default', hex: null },
  { id: 'lime', label: 'Lime', hex: '#d8f795' },
  { id: 'blue', label: 'Blue', hex: '#7aa2f7' },
  { id: 'pink', label: 'Pink', hex: '#ff79c6' },
  { id: 'violet', label: 'Violet', hex: '#cba6f7' },
  { id: 'amber', label: 'Amber', hex: '#e6b450' },
  { id: 'teal', label: 'Teal', hex: '#88c0d0' },
]

/** A saved or typed value as a lowercase hex, or null for the theme default. Anything else is null. */
export function normalizeOwnBubbleColor(value: unknown): string | null {
  return typeof value === 'string' && isValidHex6(value.trim()) ? value.trim().toLowerCase() : null
}

/** The preset a color came from, by exact hex. A custom hex matches none. */
export function ownBubblePresetFor(hex: string | null): OwnBubblePreset | undefined {
  return OWN_BUBBLE_PRESETS.find((preset) => preset.hex === hex)
}

/**
 * The fill a chosen color paints as under ink `inkHex`: the color itself when the ink already
 * reads on it at 4.5:1, else the color mixed toward white (dark ink) or black (light ink) in
 * small steps until it does. Mixing keeps the hue, so blue stays blue, only paler or deeper.
 */
export function convergeOwnBubbleFill(hex: string, inkHex: string): string {
  const chosen = normalizeOwnBubbleColor(hex)
  if (!chosen) return hex
  if (wcagContrast(inkHex, chosen) >= 4.5) return chosen
  const target = relativeLuminance(inkHex) > 0.35 ? '#000000' : '#ffffff'
  for (let i = 1; i <= 40; i++) {
    const candidate = mixHexColors(chosen, target, i / 40)
    if (wcagContrast(inkHex, candidate) >= 4.5) return candidate
  }
  return target
}

const KEY = 'transcript.ownBubbleColor'
let chosen = normalizeOwnBubbleColor(readPref<unknown>(KEY, null))
const listeners = new Set<() => void>()

export function useOwnBubbleColor(): string | null {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener) },
    () => chosen,
  )
}

export function setOwnBubbleColor(next: string | null) {
  const normalized = normalizeOwnBubbleColor(next)
  if (normalized === chosen) return
  chosen = normalized
  writePref(KEY, normalized)
  for (const listener of listeners) listener()
}
