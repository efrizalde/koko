import { describe, expect, test } from 'bun:test'
import { THEMES } from '../theme.ts'
import { contrastForeground, visualTheme } from './theme.ts'

function parseRgb(value: string): [number, number, number] {
  const v = value.trim().toLowerCase()
  if (v.startsWith('#')) {
    const hex = v.slice(1)
    if (hex.length === 3) return [parseInt(hex[0]! + hex[0]!, 16), parseInt(hex[1]! + hex[1]!, 16), parseInt(hex[2]! + hex[2]!, 16)]
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]
  }
  const m = v.match(/^rgba?\(([^)]+)\)$/)!
  const [r, g, b] = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number)
  return [r!, g!, b!]
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function wcagContrast(bg: string, fg: string): number {
  const a = luminance(parseRgb(bg))
  const b = luminance(parseRgb(fg))
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

describe('visualTheme contrast', () => {
  test('contrastForeground picks dark ink on pastel light fills and light ink on dark fills', () => {
    expect(contrastForeground('rgb(224, 249, 170)')).toBe('#151515')
    expect(contrastForeground('#D8F795')).toBe('#151515')
    expect(contrastForeground('#526d28')).toBe('#F1F0EA')
    expect(contrastForeground('#0169cc')).toBe('#F1F0EA')
    expect(contrastForeground('oklch(0.88 0.14 125)')).toBe('#151515')
    expect(contrastForeground('oklch(0.45 0.12 125)')).toBe('#F1F0EA')
  })

  test('dark visual theme keeps WCAG AA (>= 4.5) contrast for --accent and --info pairs', () => {
    const { variables } = visualTheme(THEMES.dark)
    expect(wcagContrast(variables['--accent']!, variables['--accent-foreground']!)).toBeGreaterThanOrEqual(4.5)
    expect(wcagContrast(variables['--info']!, variables['--info-foreground']!)).toBeGreaterThanOrEqual(4.5)
  })

  test('light visual theme keeps WCAG AA (>= 4.5) contrast for --accent and --info pairs', () => {
    const { variables } = visualTheme(THEMES.light)
    expect(wcagContrast(variables['--accent']!, variables['--accent-foreground']!)).toBeGreaterThanOrEqual(4.5)
    expect(wcagContrast(variables['--info']!, variables['--info-foreground']!)).toBeGreaterThanOrEqual(4.5)
  })
})
