// Built-in theme catalog, color math, and contrast helpers.
// Koko Carbon (dark) and Koko Bone (light) with Koko Lime remain the signature
// defaults; all seeded editor and minimal presets sit beside them.
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import {
  CODE_THEME_OPTIONS,
  DEFAULT_CHROME_THEME_BY_VARIANT,
  normalizeChromeTheme,
  type ChromeTheme,
  type ThemeVariant,
} from '../shared/lib/kit/theme/theme.logic.ts'
import { THEME_SEED_CATALOG } from '../shared/lib/kit/theme/theme.seed.generated.ts'

export type ThemeCategory = 'signature' | 'editor' | 'minimal' | 'custom'

export interface SyntaxSlots {
  fg: string
  comment: string
  keyword: string
  string: string
  constant: string
  entity: string
  fn: string
  tag: string
  invalid: string
}

export interface KokoThemeDefinition {
  id: string
  name: string
  variant: ThemeVariant
  category: ThemeCategory
  builtin?: boolean
  description?: string
  seed: ChromeTheme
  syntax?: Partial<SyntaxSlots>
  /** Path to the saved JSON file for user custom themes. */
  customFile?: string
}

export const THEME_CATEGORIES: readonly { id: 'all' | ThemeCategory; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'signature', label: 'Koko' },
  { id: 'editor', label: 'Editor' },
  { id: 'minimal', label: 'Minimal' },
  { id: 'custom', label: 'Custom' },
]

export const DEFAULT_THEME_ID = 'koko'

const MINIMAL_IDS = new Set(['linear', 'vercel', 'raycast', 'notion', 'proof', 'codex', 'absolutely'])

const cloneSeed = (seed: ChromeTheme): ChromeTheme => ({
  ...seed,
  fonts: { ...seed.fonts },
  semanticColors: { ...seed.semanticColors },
})

const SIGNATURE_THEMES: readonly KokoThemeDefinition[] = [
  {
    id: 'koko',
    name: 'Koko Carbon',
    variant: 'dark',
    category: 'signature',
    builtin: true,
    description: 'Carbon neutral with Koko Lime.',
    seed: cloneSeed(DEFAULT_CHROME_THEME_BY_VARIANT.dark),
  },
  {
    id: 'koko',
    name: 'Koko Bone',
    variant: 'light',
    category: 'signature',
    builtin: true,
    description: 'Warm bone paper with olive and crisp blue controls.',
    seed: cloneSeed(DEFAULT_CHROME_THEME_BY_VARIANT.light),
  },
  {
    id: 'koko-lime',
    name: 'Koko Lime Light',
    variant: 'light',
    category: 'signature',
    builtin: true,
    description: 'Bone-sage paper paired with vivid olive-lime accents.',
    seed: normalizeChromeTheme(
      {
        surface: '#f4f6ee',
        ink: KOKO_COLORS.carbon,
        accent: '#4d7c0f',
        contrast: 0,
        fonts: { code: null, ui: null },
        opaqueWindows: false,
        semanticColors: { diffAdded: '#15803d', diffRemoved: '#ba2623', skill: '#7c3aed' },
      },
      'light',
    ),
  },
  {
    id: 'koko-pitch',
    name: 'Koko Pitch',
    variant: 'dark',
    category: 'signature',
    builtin: true,
    description: 'True dark OLED canvas with Koko Lime.',
    seed: normalizeChromeTheme(
      {
        surface: '#09090b',
        ink: KOKO_COLORS.bone,
        accent: KOKO_COLORS.lime,
        contrast: 0,
        fonts: { code: null, ui: null },
        opaqueWindows: false,
        semanticColors: { diffAdded: '#40c977', diffRemoved: '#fa423e', skill: '#ad7bf9' },
      },
      'dark',
    ),
  },
  {
    id: 'koko-mono',
    name: 'Koko Mono',
    variant: 'dark',
    category: 'signature',
    builtin: true,
    description: 'Pure carbon and bone with monochrome accents.',
    seed: normalizeChromeTheme(
      {
        surface: '#161616',
        ink: '#f1f0ea',
        accent: '#d4d4d8',
        contrast: 0,
        fonts: { code: null, ui: null },
        opaqueWindows: false,
        semanticColors: { diffAdded: '#52c47d', diffRemoved: '#e56864', skill: '#a1a1aa' },
      },
      'dark',
    ),
  },
  {
    id: 'koko-mono',
    name: 'Koko Mono Light',
    variant: 'light',
    category: 'signature',
    builtin: true,
    description: 'Quiet bone canvas with graphite accents.',
    seed: normalizeChromeTheme(
      {
        surface: '#f5f5f3',
        ink: '#171717',
        accent: '#3f3f46',
        contrast: 0,
        fonts: { code: null, ui: null },
        opaqueWindows: false,
        semanticColors: { diffAdded: '#15803d', diffRemoved: '#b91c1c', skill: '#52525b' },
      },
      'light',
    ),
  },
]

const CATALOG_THEMES: readonly KokoThemeDefinition[] = CODE_THEME_OPTIONS.flatMap((option) => {
  if (option.id === 'koko') return []
  const seeds = THEME_SEED_CATALOG[option.id]
  if (!seeds) return []
  const category: ThemeCategory = MINIMAL_IDS.has(option.id) ? 'minimal' : 'editor'
  return option.variants.flatMap((variant): KokoThemeDefinition[] => {
    const raw = seeds[variant]
    if (!raw) return []
    const suffix = option.variants.length > 1 ? (variant === 'dark' ? ' Dark' : ' Light') : ''
    const displayName =
      option.id === 'tokyo-night'
        ? 'Tokyo Night'
        : option.id === 'catppuccin'
          ? variant === 'dark'
            ? 'Catppuccin Mocha'
            : 'Catppuccin Latte'
          : option.id === 'rose-pine'
            ? variant === 'dark'
              ? 'Rose Pine Moon'
              : 'Rose Pine Dawn'
            : `${option.label}${suffix}`
    return [
      {
        id: option.id,
        name: displayName,
        variant,
        category,
        builtin: true,
        seed: normalizeChromeTheme(raw, variant),
      },
    ]
  })
})

export const BUILTIN_THEMES: readonly KokoThemeDefinition[] = [...SIGNATURE_THEMES, ...CATALOG_THEMES]

export const isDefaultKokoTheme = (def: Pick<KokoThemeDefinition, 'id' | 'builtin'> | undefined): boolean =>
  !def || (def.id === DEFAULT_THEME_ID && def.builtin === true)

export function listThemesForVariant(variant: ThemeVariant, customThemes: readonly KokoThemeDefinition[] = []): KokoThemeDefinition[] {
  const builtin = BUILTIN_THEMES.filter((item) => item.variant === variant)
  const custom = customThemes.filter((item) => item.variant === variant)
  return [...builtin, ...custom]
}

export function findTheme(id: string, variant: ThemeVariant, customThemes: readonly KokoThemeDefinition[] = []): KokoThemeDefinition {
  const customMatch = customThemes.find((item) => item.id === id && item.variant === variant)
  if (customMatch) return customMatch
  const builtinMatch = BUILTIN_THEMES.find((item) => item.id === id && item.variant === variant)
  if (builtinMatch) return builtinMatch
  return BUILTIN_THEMES.find((item) => item.id === DEFAULT_THEME_ID && item.variant === variant)!
}

/** A readable id from a theme name. Latin names keep their plain slug, so existing ids never change. A name with
 * letters or digits outside the Latin script also gets a stable hash of the whole name, so two names that differ
 * only in, say, Cyrillic or Japanese never share an id (they would otherwise both become `custom-theme`). */
export function themeSlug(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const normalized = name.normalize('NFC').trim().toLowerCase()
  const foreign = [...normalized].some(ch => /[\p{L}\p{N}]/u.test(ch) && !/\p{Script=Latin}/u.test(ch) && !/[0-9]/.test(ch))
  if (!foreign) return base.slice(0, 40) || 'custom-theme'
  // FNV-1a over UTF-16 code units: stable across runs and platforms, 8 hex digits.
  let hash = 0x811c9dc5
  for (let i = 0; i < normalized.length; i++) hash = Math.imul(hash ^ normalized.charCodeAt(i), 0x01000193) >>> 0
  const suffix = hash.toString(16).padStart(8, '0')
  const head = base.slice(0, 31).replace(/-+$/, '')
  return head ? `${head}-${suffix}` : `theme-${suffix}`
}

/** Floored one-decimal contrast label, so the number never rounds up past the grade beside it: 4.46 reads 4.4 Low and 6.96 reads 6.9 AA. */
export function formatContrastLabel(ratio: number): string {
  const grade = ratio >= 7 ? 'AAA' : ratio >= 4.5 ? 'AA' : 'Low'
  return `${(Math.floor(ratio * 10) / 10).toFixed(1)}:1 (${grade})`
}

/** A theme color that falls below its contrast minimum against the theme's surface. */
export interface ContrastWarning { token: 'Text' | 'Accent' | 'Added lines' | 'Removed lines' | 'Skills'; ratio: number; minimum: number }
/** Per-token contrast check for an imported or edited theme: body text needs 4.5:1, accents and diff colors 3:1 (WCAG AA for text and for UI parts). */
export function themeContrastWarnings(seed: { surface: string; ink: string; accent: string; semanticColors: { diffAdded: string; diffRemoved: string; skill: string } }): ContrastWarning[] {
  const checks: [ContrastWarning['token'], string, number][] = [
    ['Text', seed.ink, 4.5], ['Accent', seed.accent, 3], ['Added lines', seed.semanticColors.diffAdded, 3],
    ['Removed lines', seed.semanticColors.diffRemoved, 3], ['Skills', seed.semanticColors.skill, 3],
  ]
  return checks.flatMap(([token, color, minimum]) => {
    const ratio = wcagContrast(color, seed.surface)
    return ratio < minimum ? [{ token, ratio: Math.floor(ratio * 10) / 10, minimum }] : []
  })
}

// Color math shared across contrast checks, palette extraction, and the color picker.

export type RgbTuple = [number, number, number]

export function parseHex(value: string): RgbTuple | null {
  const clean = value.trim().replace(/^#/, '')
  const full = clean.length === 3 ? [...clean].map((c) => c + c).join('') : clean.length >= 6 ? clean.slice(0, 6) : ''
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ]
}

export function rgbToHex([r, g, b]: RgbTuple): string {
  const ch = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  return `#${ch(r)}${ch(g)}${ch(b)}`
}

export function relativeLuminance(hex: string): number {
  const rgb = parseHex(hex)
  if (!rgb) return 0
  const lin = (c: number) => {
    const x = c / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
}

export function wcagContrast(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA)
  const b = relativeLuminance(hexB)
  const hi = Math.max(a, b)
  const lo = Math.min(a, b)
  return (hi + 0.05) / (lo + 0.05)
}

export function mixHexColors(hexA: string, hexB: string, amount: number): string {
  const a = parseHex(hexA) ?? [0, 0, 0]
  const b = parseHex(hexB) ?? [255, 255, 255]
  const t = Math.max(0, Math.min(1, amount))
  return rgbToHex([
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ])
}

/** Shift a foreground hex toward white (dark bg) or black (light bg) until it meets `minRatio`. */
export function ensureContrast(fgHex: string, bgHex: string, minRatio: number): string {
  if (wcagContrast(fgHex, bgHex) >= minRatio) return fgHex
  const target = relativeLuminance(bgHex) < 0.45 ? '#ffffff' : '#111111'
  for (let i = 1; i <= 20; i++) {
    const candidate = mixHexColors(fgHex, target, i / 20)
    if (wcagContrast(candidate, bgHex) >= minRatio) return candidate
  }
  return target
}

/** Pick dark carbon or white text for solid fills like switches, checkboxes, and send buttons. */
export function onAccentColor(accentHex: string): string {
  return relativeLuminance(accentHex) > 0.36 ? KOKO_COLORS.carbon : '#ffffff'
}

export function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const rgb = parseHex(hex) ?? [0, 0, 0]
  const r = rgb[0] / 255
  const g = rgb[1] / 255
  const b = rgb[2] / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return { h: 0, s: 0, l: Math.round(l * 100) }
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
  else if (max === g) h = ((b - r) / d + 2) / 6
  else h = ((r - g) / d + 4) / 6
  return { h: Math.round(h * 360), s: Math.round(s * 100), l: Math.round(l * 100) }
}

export function hslToHex(h: number, s: number, l: number): string {
  const hn = (((h % 360) + 360) % 360) / 360
  const sn = Math.max(0, Math.min(100, s)) / 100
  const ln = Math.max(0, Math.min(100, l)) / 100
  if (sn === 0) {
    const v = Math.round(ln * 255)
    return rgbToHex([v, v, v])
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn
  const p = 2 * ln - q
  const hue = (t: number) => {
    let x = t
    if (x < 0) x += 1
    if (x > 1) x -= 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  return rgbToHex([hue(hn + 1 / 3) * 255, hue(hn) * 255, hue(hn - 1 / 3) * 255])
}

export function isValidHex6(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value.trim())
}
