import type { Theme } from '../theme.ts'
import type { VisualTheme } from '../../../../packages/koko-client/src/visuals.ts'

const DARK_INK = '#151515'
const LIGHT_INK = '#F1F0EA'

function parseRgb(value: string): [number, number, number] | null {
  const v = value.trim().toLowerCase()
  if (v === 'black') return [0, 0, 0]
  if (v === 'white') return [255, 255, 255]
  if (v.startsWith('#')) {
    const hex = v.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      return [parseInt(hex[0]! + hex[0]!, 16), parseInt(hex[1]! + hex[1]!, 16), parseInt(hex[2]! + hex[2]!, 16)]
    }
    if (hex.length === 6 || hex.length === 8) {
      return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]
    }
    return null
  }
  const rgb = v.match(/^rgba?\(([^)]+)\)$/)
  if (rgb) {
    const parts = rgb[1]!.split(/[\s,/]+/).filter(Boolean).map(Number)
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
      return [parts[0]!, parts[1]!, parts[2]!]
    }
  }
  return null
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const linear = (channel: number) => {
    const s = Math.max(0, Math.min(255, channel)) / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function contrastRatio(a: number, b: number): number {
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

/** Pick dark or light ink with higher WCAG contrast against `background`. */
export function contrastForeground(background: string, fallback = LIGHT_INK): string {
  const oklch = background.trim().toLowerCase().match(/^oklch\(\s*([\d.]+)(%?)/)
  if (oklch) {
    const raw = Number(oklch[1])
    if (Number.isFinite(raw)) {
      const lightness = oklch[2] === '%' ? raw / 100 : raw
      return lightness >= 0.62 ? DARK_INK : LIGHT_INK
    }
  }
  const rgb = parseRgb(background)
  if (!rgb) return fallback
  const bgLum = relativeLuminance(rgb)
  const darkLum = relativeLuminance(parseRgb(DARK_INK)!)
  const lightLum = relativeLuminance(parseRgb(LIGHT_INK)!)
  return contrastRatio(bgLum, darkLum) >= contrastRatio(bgLum, lightLum) ? DARK_INK : LIGHT_INK
}

// visualFrameSupport.ts: same active desktop tokens, with the transcript surface.
export function visualTheme(t: Theme): VisualTheme {
  const variables = Object.fromEntries(Object.keys(t.raw).filter(key => /^--(background|foreground|card|popover|secondary|muted|border|input|ring|primary|accent|destructive|warning|success|info|radius)(-|$)/.test(key)).map(key => [key, t.v(key)]))
  const infoBg = variables['--info'] ?? t.link
  Object.assign(variables, {
    '--background': t.surface,
    '--foreground': t.text,
    '--accent': t.link,
    '--accent-foreground': contrastForeground(t.link, t.variant === 'dark' ? DARK_INK : LIGHT_INK),
    '--info-foreground': contrastForeground(infoBg, t.variant === 'dark' ? DARK_INK : LIGHT_INK),
    '--chart-1': t.link,
    '--font-sans': 'system-ui,sans-serif',
    '--font-mono': 'Menlo,monospace',
    '--code-background': t.codeSurface,
    '--code-foreground': t.text,
  })
  const colors = t.variant === 'dark' ? ['#2dd4bf', '#fbbf24', '#c084fc', '#fb7185', '#a3e635'] : ['#0d9488', '#d97706', '#9333ea', '#e11d48', '#65a30d']
  colors.forEach((value, index) => variables[`--chart-${index + 2}`] = value)
  return { appearance: t.variant, variables }
}
