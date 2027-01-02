// Your message color (#270): a per-device tint for the bubbles of messages
// you send, picked from presets in Settings on desktop and phone. The chosen
// color is converged toward white or black until the theme's ink reads on it
// at 4.5:1, so a strong pick softens instead of hiding the text and
// everything inside the bubble keeps its usual colors. No pick, or an
// unreadable saved value, keeps the theme's own bubble fill exactly. Pure
// and shared, so both clients soften the same pick the same way; each client
// stores the pick on its own device.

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
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())
    ? value.trim().toLowerCase()
    : null
}

/** The preset a color came from, by exact hex. A custom hex matches none. */
export function ownBubblePresetFor(hex: string | null): OwnBubblePreset | undefined {
  return OWN_BUBBLE_PRESETS.find((preset) => preset.hex === hex)
}

function parseHex(hex: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return null
  const value = parseInt(match[1]!, 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

function relativeLuminance(hex: string): number {
  const rgb = parseHex(hex)
  if (!rgb) return 0
  const lin = (channel: number) => {
    const x = channel / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
}

function contrast(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA)
  const b = relativeLuminance(hexB)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

function mixHex(hexA: string, hexB: string, amount: number): string {
  const a = parseHex(hexA) ?? [0, 0, 0]
  const b = parseHex(hexB) ?? [255, 255, 255]
  const t = Math.max(0, Math.min(1, amount))
  const channel = (index: number) =>
    Math.round(a[index]! + (b[index]! - a[index]!) * t).toString(16).padStart(2, '0')
  return `#${channel(0)}${channel(1)}${channel(2)}`
}

/**
 * The fill a chosen color paints as under ink `inkHex`: the color itself when
 * the ink already reads on it at 4.5:1, else the color mixed in small steps
 * toward whichever of white or black the ink reads better on, until it does.
 * A mid-luminance ink reads better on black long before it counts as light,
 * and mixing it toward white could never reach 4.5:1 at all. Mixing keeps
 * the hue, so blue stays blue, only paler or deeper.
 */
export function convergeOwnBubbleFill(hex: string, inkHex: string): string {
  const chosen = normalizeOwnBubbleColor(hex)
  if (!chosen) return hex
  if (contrast(inkHex, chosen) >= 4.5) return chosen
  const target = contrast(inkHex, '#000000') > contrast(inkHex, '#ffffff') ? '#000000' : '#ffffff'
  for (let i = 1; i <= 40; i++) {
    const candidate = mixHex(chosen, target, i / 40)
    if (contrast(inkHex, candidate) >= 4.5) return candidate
  }
  return target
}

/** The bubble fill for a pick under `inkHex`, or the theme fallback with no pick. */
export function ownBubbleFill(hex: string | null, inkHex: string, fallback: string): string {
  const chosen = normalizeOwnBubbleColor(hex)
  return chosen ? convergeOwnBubbleFill(chosen, inkHex) : fallback
}
