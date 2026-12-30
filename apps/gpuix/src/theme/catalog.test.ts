import { describe, expect, test } from 'bun:test'
import { formatContrastLabel, themeContrastWarnings, themeSlug } from './catalog.ts'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { controlsFor } from '../kit/controls.ts'
import { THEMES, materialFor, themeFor } from '../theme.ts'
import { ink } from '../ui.tsx'
import {
  BUILTIN_THEMES,
  DEFAULT_THEME_ID,
  findTheme,
  hexToHsl,
  hslToHex,
  isDefaultKokoTheme,
  listThemesForVariant,
  onAccentColor,
  wcagContrast,
} from './catalog.ts'
import { deriveTerminalPalette, resolveSyntaxSlots } from './syntax.ts'

describe('built-in theme catalog', () => {
  test('Koko Carbon and Koko Bone keep Koko Lime signature defaults', () => {
    const dark = findTheme(DEFAULT_THEME_ID, 'dark')
    const light = findTheme(DEFAULT_THEME_ID, 'light')
    expect(isDefaultKokoTheme(dark)).toBe(true)
    expect(isDefaultKokoTheme(light)).toBe(true)
    expect(dark.seed.accent.toLowerCase()).toBe(KOKO_COLORS.lime.toLowerCase())
    expect(dark.seed.surface.toLowerCase()).toBe(KOKO_COLORS.carbon.toLowerCase())
    expect(dark.seed.ink.toLowerCase()).toBe(KOKO_COLORS.bone.toLowerCase())
    expect(light.seed.accent.toLowerCase()).toBe('#526d28')
    expect(light.seed.surface.toLowerCase()).toBe(KOKO_COLORS.bone.toLowerCase())
    expect(light.seed.ink.toLowerCase()).toBe(KOKO_COLORS.carbon.toLowerCase())
  })

  test('catalog includes signature Koko variants and seeded presets for both modes', () => {
    const dark = listThemesForVariant('dark')
    const light = listThemesForVariant('light')
    expect(dark.length).toBeGreaterThanOrEqual(20)
    expect(light.length).toBeGreaterThanOrEqual(10)
    expect(dark.some((t) => t.id === 'catppuccin')).toBe(true)
    expect(dark.some((t) => t.id === 'tokyo-night')).toBe(true)
    expect(dark.some((t) => t.id === 'koko-pitch')).toBe(true)
    expect(light.some((t) => t.id === 'koko-lime')).toBe(true)
    expect(BUILTIN_THEMES.every((t) => /^#[0-9a-f]{6}$/i.test(t.seed.surface))).toBe(true)
  })

  test('default Koko returns null overrides so existing palettes stay byte-identical', () => {
    const dark = findTheme('koko', 'dark')
    expect(resolveSyntaxSlots(dark)).toBeNull()
    expect(deriveTerminalPalette(dark)).toBeNull()
    expect(THEMES.dark.isDefaultKoko).toBe(true)
    expect(THEMES.dark.content.toLowerCase()).toBe('#151515')
    expect(THEMES.dark.popover.toLowerCase()).toBe('#2e2e2e')
    expect(THEMES.dark.composer.toLowerCase()).toBe('#2a2a2a')
  })
})

describe('dynamic theme derivation and full-stack harmony', () => {
  test('Catppuccin Mocha derives proportional raised surfaces, syntax, terminal, and ink', () => {
    const mocha = findTheme('catppuccin', 'dark')
    const theme = themeFor('dark', 'none', false, false, 0, mocha)
    expect(theme.isDefaultKoko).toBe(false)
    expect(theme.themeId).toBe('catppuccin')
    expect(theme.content.toLowerCase()).toBe('#1e1e2e')
    // Raised surfaces lift proportionally off #1e1e2e rather than staying pinned to #2e2e2e/#2a2a2a.
    expect(theme.popover.toLowerCase()).not.toBe('#2e2e2e')
    expect(theme.composer.toLowerCase()).not.toBe('#2a2a2a')
    expect(theme.syntaxSlots?.keyword).toBe('#cba6f7')
    expect(theme.terminalOverride?.cursor).toBe('rgb(203,166,247)')
    expect(ink(theme, 0.5)).toBe('rgba(205, 214, 244, 0.5)')

    const controls = controlsFor(theme)
    expect(controls.accent).toBe('#cba6f7')
    expect(controls.check.tick).toBe(KOKO_COLORS.carbon)

    const mat = materialFor('dark', 'window', 80, 75, 55, 'vibrancy', mocha)
    expect(mat.glass.frost).not.toBe('rgba(46, 46, 46, 0.55)')
  })

  test('contrast-safe onAccent picks dark text on bright accents and white on dark accents', () => {
    expect(onAccentColor(KOKO_COLORS.lime)).toBe(KOKO_COLORS.carbon)
    expect(onAccentColor('#0169cc')).toBe('#ffffff')
    expect(wcagContrast('#f1f0ea', '#151515')).toBeGreaterThan(14)
  })

  test('HSL round-trip stays accurate', () => {
    const hsl = hexToHsl(KOKO_COLORS.lime)
    const back = hslToHex(hsl.h, hsl.s, hsl.l)
    expect(wcagContrast(KOKO_COLORS.lime, back)).toBeLessThan(1.05)
  })
})

describe('theme ids and contrast (#270)', () => {
  test('Latin names keep their readable slug; non-Latin names get stable, distinct ids', () => {
    expect(themeSlug('Tokyo Night')).toBe('tokyo-night')
    expect(themeSlug('Café Noir')).toBe('caf-noir')
    const a = themeSlug('Тёмная'), b = themeSlug('Тёплая')
    expect(a).toMatch(/^theme-[0-9a-f]{8}$/)
    expect(a).not.toBe(b)
    expect(themeSlug('Тёмная')).toBe(a)
    expect(themeSlug('夜 2')).toMatch(/^2-[0-9a-f]{8}$/)
    expect(themeSlug(themeSlug('Тёмная'))).toBe(a)
    expect(themeSlug('x'.repeat(60) + ' 夜').length).toBeLessThanOrEqual(40)
  })
  test('each color below its minimum is named with its ratio', () => {
    const warnings = themeContrastWarnings({ surface: '#ffffff', ink: '#999999', accent: '#111111', semanticColors: { diffAdded: '#eeeeee', diffRemoved: '#b91c1c', skill: '#6d28d9' } })
    expect(warnings.map(w => w.token)).toEqual(['Text', 'Added lines'])
    expect(warnings[0]).toEqual({ token: 'Text', ratio: 2.8, minimum: 4.5 })
    expect(themeContrastWarnings({ surface: '#000000', ink: '#ffffff', accent: '#ffcc00', semanticColors: { diffAdded: '#40c977', diffRemoved: '#fa423e', skill: '#ad7bf9' } })).toEqual([])
  })
  test('contrast label floors to one decimal so it never rounds up past its grade', () => {
    expect(formatContrastLabel(4.46)).toBe('4.4:1 (Low)')
    expect(formatContrastLabel(4.5)).toBe('4.5:1 (AA)')
    expect(formatContrastLabel(6.96)).toBe('6.9:1 (AA)')
    expect(formatContrastLabel(7.0)).toBe('7.0:1 (AAA)')
  })
})
