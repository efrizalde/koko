import { expect, test } from 'bun:test'
import { findTheme, isDefaultKokoTheme, listThemesForVariant, wcagContrast } from '../theme/catalog.ts'
import { themeFor } from '../theme.ts'
import { brandAccent } from './kit.tsx'
import { waveColor } from './WavyLine.tsx'

const theme = (variant: 'dark' | 'light', id: string) => themeFor(variant, 'none', false, false, 0, findTheme(id, variant))
const hex = (rgba: string) => `#${rgba.match(/[\d.]+/g)!.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`

test('default Koko keeps lime waves in dark and olive in light', () => {
  expect(waveColor(theme('dark', 'koko'))).toBe('rgba(216, 247, 149, 0.36)')
  expect(waveColor(theme('dark', 'koko'), 'mark')).toBe('rgba(216, 247, 149, 0.8)')
  expect(waveColor(theme('light', 'koko'))).toBe('rgba(82, 109, 40, 0.45)')
})

test('every other color theme draws waves and compaction marks in its own readable accent', () => {
  for (const variant of ['dark', 'light'] as const) for (const def of listThemesForVariant(variant)) {
    if (isDefaultKokoTheme(def)) continue
    const t = theme(variant, def.id), drawn = hex(brandAccent(t))
    if (wcagContrast(def.seed.accent, t.surface) >= 4.5) expect(drawn, def.name).toBe(def.seed.accent.toLowerCase())
    expect(wcagContrast(drawn, t.surface), def.name).toBeGreaterThanOrEqual(4.5)
  }
})
