// Colors come from the desktop's own theme code, run here in Bun, so this client
// paints exactly the tokens `applyAppearance` writes onto <html>. GPUIX parses
// hex, rgb()/rgba() and oklch(), but not `color-mix()` or `var()`; those are
// resolved below. The window material (`platform/translucency.ts`) is an override
// map over the desktop's opaque variables, chosen by scope.
import {
  DEFAULT_THEME_STATE,
  buildThemeCssVariables,
  type ThemeVariant,
} from './shared/lib/kit/theme/theme.logic.ts'
import type { DesktopMaterial } from './platform/desktopMaterial.ts'
import { SINGLE_FILL, SURFACE_DEFAULT, glassRecipe, materialVars, opacityVarsFor, surfaceScale, type WindowScope } from './platform/translucency.ts'
import { FONTS } from './platform/fonts.ts'
import type { TerminalPalette } from './terminal/palette.ts'
import { DEFAULT_THEME_ID, isDefaultKokoTheme, parseHex, type KokoThemeDefinition, type SyntaxSlots } from './theme/catalog.ts'
import { deriveTerminalPalette, resolveSyntaxSlots } from './theme/syntax.ts'

type Vars = Record<string, string>

export function hexToRgb(hex: string): [number, number, number, number] {
  const h = hex.replace('#', '')
  const full = h.length <= 4 ? [...h].map((c) => c + c).join('') : h
  const n = (i: number) => parseInt(full.slice(i, i + 2), 16)
  return [n(0), n(2), n(4), full.length === 8 ? n(6) / 255 : 1]
}

function parseColor(value: string): [number, number, number, number] | null {
  const v = value.trim()
  if (v === 'transparent') return [0, 0, 0, 0]
  if (v === 'black') return [0, 0, 0, 1]
  if (v === 'white') return [255, 255, 255, 1]
  if (v.startsWith('#')) return hexToRgb(v)
  const m = v.match(/^rgba?\(([^)]+)\)$/)
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    return [parts[0], parts[1], parts[2], parts[3] ?? 1]
  }
  return null
}

const rgba = ([r, g, b, a]: [number, number, number, number]) =>
  `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${Number(a.toFixed(3))})`

/** A `color-mix()` whose arguments hold no other `color-mix()`, so nested mixes resolve from the inside out. */
const INNERMOST_MIX = /color-mix\((?:(?!color-mix\()(?:[^()]|\([^()]*\)))*\)/g

function mixColors(v: string, vars: Vars, depth: number): string {
  const mix = v.match(/^color-mix\(in (?:srgb|oklab),\s*(.+?)\s+(\d+(?:\.\d+)?)%,\s*(.+?)(?:\s+(\d+(?:\.\d+)?)%)?\)$/)
  if (!mix) return v
  const a = parseColor(resolve(mix[1], vars, depth + 1))
  const b = parseColor(resolve(mix[3], vars, depth + 1))
  if (!a || !b) return v
  const p = Number(mix[2]) / 100
  // Premultiplied mix, as CSS does, so mixing with `transparent` only scales alpha.
  const alpha = a[3] * p + b[3] * (1 - p)
  if (alpha === 0) return 'rgba(0, 0, 0, 0)'
  const ch = (i: number) => (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha
  return rgba([ch(0), ch(1), ch(2), alpha])
}

function resolve(value: string, vars: Vars, depth = 0): string {
  let v = value.trim()
  if (depth > 8) return v
  v = v.replace(/var\((--[\w-]+)\)/g, (_, name: string) => resolve(vars[name] ?? 'transparent', vars, depth + 1))
  for (let pass = 0; pass < 4 && v.includes('color-mix('); pass++) {
    const next = v.replace(INNERMOST_MIX, (m) => mixColors(m, vars, depth))
    if (next === v) break
    v = next
  }
  return v === 'transparent' ? 'rgba(0, 0, 0, 0)' : v
}

/** Paint a translucent colour over an opaque one; overlays must be opaque in GPUIX. */
export function over(top: string, base: string): string {
  const t = parseColor(top)
  const b = parseColor(base)
  if (!t || !b) return top
  const ch = (i: number) => t[i] * t[3] + b[i] * (1 - t[3])
  return rgba([ch(0), ch(1), ch(2), 1])
}

const themeKeyOf = (def: KokoThemeDefinition | undefined): string => {
  if (!def || isDefaultKokoTheme(def)) return DEFAULT_THEME_ID
  const s = def.seed
  const syn = def.syntax ? JSON.stringify(def.syntax) : ''
  return `${def.id}|${def.variant}|${s.surface}|${s.ink}|${s.accent}|${s.contrast}|${s.semanticColors.diffAdded}|${s.semanticColors.diffRemoved}|${s.semanticColors.skill}|${syn}`
}

/** The desktop's opaque variables for a variant (`isMac: false`); the scope's material is applied over them. */
const opaqueCache: Partial<Record<ThemeVariant, Vars>> = {}
const opaqueCustomCache = new Map<string, Vars>()
function opaqueVars(variant: ThemeVariant, def?: KokoThemeDefinition): Vars {
  if (!def || isDefaultKokoTheme(def)) {
    return opaqueCache[variant] ??= (() => {
      const pack = {
        codeThemeId: DEFAULT_THEME_STATE.codeThemeIds[variant],
        theme: DEFAULT_THEME_STATE.chromeThemes[variant],
      }
      const base = buildThemeCssVariables(pack, variant, { electron: true, isMac: false, systemUiFont: true }).variables as Vars
      return { ...base, '--app-opaque-content-surface': base['--color-background-surface']! }
    })()
  }
  const key = `${variant}:${themeKeyOf(def)}`
  let cached = opaqueCustomCache.get(key)
  if (!cached) {
    const base = buildThemeCssVariables({ codeThemeId: 'koko', theme: def.seed }, variant, { electron: true, isMac: false, systemUiFont: true }).variables as Vars
    cached = { ...base, '--app-opaque-content-surface': base['--color-background-surface']! }
    opaqueCustomCache.set(key, cached)
    if (opaqueCustomCache.size > 32) opaqueCustomCache.delete(opaqueCustomCache.keys().next().value!)
  }
  return cached
}

// At 100% primary text is already black or white. The second half strengthens
// lower-emphasis text, icons and dividers without changing background opacity.
// The desktop emits resolved aliases, so update those alongside the base tokens.
function boostForegrounds(raw: Vars, variant: ThemeVariant, amount: number) {
  const target = variant === 'light' ? 0 : 255
  const strength = Math.min(1, amount / 100)
  const extra = Math.min(1, Math.max(0, amount / 100 - 1))
  const toward = (from: number, to: number) => from + (to - from) * strength
  const group = (token: string, maxAlpha: number, aliases: string[] = []) => {
    const color = parseColor(raw[token]!)
    if (!color) return
    const [r, g, b, a] = color
    const alpha = toward(a, Math.max(a, maxAlpha))
    const value = rgba([toward(r, target), toward(g, target), toward(b, target), alpha + (1 - alpha) * extra])
    for (const key of [token, ...aliases]) raw[key] = value
  }
  group('--color-text-foreground', 1, [
    '--foreground', '--card-foreground', '--popover-foreground', '--sidebar-foreground', '--sidebar-accent-foreground',
    '--color-token-foreground', '--color-token-input-foreground', '--color-token-list-active-selection-foreground',
  ])
  group('--color-text-foreground-secondary', 0.95, ['--muted-foreground', '--color-token-description-foreground'])
  group('--color-text-foreground-tertiary', 0.8, ['--color-token-disabled-foreground', '--color-token-input-placeholder-foreground'])
  group('--color-icon-primary', 1, ['--color-token-list-active-selection-icon-foreground'])
  group('--color-icon-secondary', 0.92)
  group('--color-icon-tertiary', 0.76)
  if (extra > 0) {
    for (const key of ['--color-border-light', '--color-border', '--color-border-heavy']) {
      const color = parseColor(raw[key]!)
      if (color) raw[key] = rgba([target, target, target, Math.min(1, color[3] * (1 + extra * 2))])
    }
  }
}

/**
 * Everything in a theme is the same at every glass opacity: the variables that follow it (`opacityVarsFor`) are left out of
 * `raw` and served by `materialFor`, which also carries the Surface opacity tints (`GlassTokens`). A slider step therefore
 * does not make a new `Theme`, and the views that read the theme do not render again.
 */
function build(variant: ThemeVariant, scope: WindowScope = 'none', contrast = false, reduceTransparency = false, contrastBoost = 0, def?: KokoThemeDefinition) {
  const defaultKoko = isDefaultKokoTheme(def)
  const opaque = opaqueVars(variant, def)
  const raw: Vars = { ...opaque, ...materialVars(variant, opaque, scope, 100, 100) }
  if (contrastBoost) boostForegrounds(raw, variant, contrastBoost)
  for (const name of opacityVarsFor(scope)) delete raw[name]
  const v = (name: string) => resolve(raw[name] ?? 'transparent', raw)
  const popover = v('--app-opaque-popover')
  const dense = scope === 'none' ? popover : v('--app-glass-dense-surface')
  const inkRgb: readonly [number, number, number] = defaultKoko
    ? (variant === 'dark' ? [252, 252, 252] : [13, 13, 13])
    : (parseHex(def!.seed.ink) ?? (variant === 'dark' ? [252, 252, 252] : [13, 13, 13]))
  const accentColor = defaultKoko
    ? (variant === 'dark' ? '#D8F795' : '#0169cc')
    : def!.seed.accent
  const syntaxSlots: SyntaxSlots | null = defaultKoko ? null : resolveSyntaxSlots(def)
  const terminalOverride: TerminalPalette | null = defaultKoko ? null : deriveTerminalPalette(def)
  return {
    variant,
    themeId: def?.id ?? DEFAULT_THEME_ID,
    isDefaultKoko: defaultKoko,
    inkRgb,
    accentColor,
    syntaxSlots,
    terminalOverride,
    /** Which surfaces are glass: none (Solid, Reduce transparency, Increase contrast), the sidebar only, or the whole window. */
    scope,
    // Task status colours, desktop styles/tasks.css:17–20 and 53–56.
    taskRun: variant === 'dark' ? 'oklch(0.72 0.13 255)' : 'oklch(0.55 0.17 258)',
    taskReview: variant === 'dark' ? 'oklch(0.8 0.13 78)' : 'oklch(0.68 0.15 68)',
    taskDone: variant === 'dark' ? 'oklch(0.7 0.1 152)' : 'oklch(0.58 0.12 152)',
    taskUrgent: variant === 'dark' ? 'oklch(0.7 0.15 42)' : 'oklch(0.62 0.17 40)',
    raw,
    v,
    /** A control or card fill. Never glass; page and pane backgrounds use `content`. */
    surface: v('--color-background-surface'),
    /** `--app-content-surface`: route content (workspace card, dock body, subagent page, terminal), clear on whole-window glass. Opaque otherwise, at every opacity. */
    content: v('--app-content-surface'),
    glass: {
      /** Tooltips, hover cards, toasts. */
      dense,
      /** The composer: whole window → dense (no transcript edge mask on GPUIX), else its own fill. */
      composer: scope === 'window' ? dense : variant === 'dark' ? v('--composer-surface') : '#ffffff',
      settingsCardBorder: v('--app-settings-card-border'),
    },
    surfaceUnder: v('--color-background-surface-under'),
    panel: v('--color-background-panel'),
    text: v('--color-text-foreground'),
    textSecondary: v('--color-text-foreground-secondary'),
    textTertiary: v('--color-text-foreground-tertiary'),
    /** Field placeholders: `placeholder:text-muted-foreground/72`, the desktop kit's inputs. */
    textPlaceholder: resolve('color-mix(in srgb, var(--color-text-foreground-secondary) 72%, transparent)', raw),
    iconPrimary: v('--color-icon-primary'),
    iconSecondary: v('--color-icon-secondary'),
    iconTertiary: v('--color-icon-tertiary'),
    border: v('--color-border'),
    borderLight: v('--color-border-light'),
    borderHeavy: v('--color-border-heavy'),
    /** `--app-surface-divider` (`kit.css:102`, set inside a layer the token build doesn't see): header and chrome row dividers. */
    surfaceDivider: resolve('color-mix(in srgb, var(--color-border) 60%, transparent)', raw),
    hover: v('--color-token-list-hover-background'),
    selected: v('--color-token-list-active-selection-background'),
    buttonSecondary: v('--color-background-button-secondary'),
    buttonSecondaryHover: v('--color-background-button-secondary-hover'),
    buttonTertiaryHover: v('--color-background-button-tertiary-hover'),
    buttonPrimary: v('--color-background-button-primary'),
    buttonPrimaryText: v('--color-text-button-primary'),
    inputGroupFill: variant === 'dark' ? resolve('color-mix(in srgb, var(--input) 32%, transparent)', raw) : v('--background'),
    composer: v('--composer-surface'),
    composerFocusBorder: v('--app-composer-focus-border'),
    // A content well (code block, tool output): on whole-window glass a translucent tint that darkens (lightens) what is under it, never an opaque slab.
    codeSurface: scope === 'window' ? (variant === 'dark' ? 'rgba(0, 0, 0, 0.22)' : 'rgba(13, 13, 13, 0.05)') : v('--app-chat-code-surface'),
    popover,
    link: v('--color-text-accent'),
    accentBlue: v('--color-accent-blue'),
    prMerged: variant === 'dark' ? '#C099FF' : '#7137BC',
    green: v('--color-accent-green'),
    red: v('--color-accent-red'),
    warning: v('--warning'),
    /** Switch track (`components/kit/switch.tsx`): accent when on; ink 20% over the opaque control fill when off. */
    switchOn: v('--color-text-accent'),
    switchOff: resolve('color-mix(in srgb, var(--color-text-foreground) 20%, var(--color-background-control-opaque))', raw),
    switchOffBorder: resolve('color-mix(in srgb, var(--color-text-foreground) 14%, transparent)', raw),
    /** `--runtime-full-access-accent` (`kit.css:2647-2652`). */
    fullAccess: variant === 'dark' ? '#fe8549' : '#e25505',
    /** `--app-card-edge` (`kit.css:139-150`): the border under Increase contrast. */
    cardEdge: contrast ? resolve('var(--color-border)', raw) : variant === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.10)',
    /** Problem surfaces (`kit/Problem.tsx`). */
    problem: problemTokens(variant, contrast, { card: v('--card'), info: v('--color-accent-blue'), warning: v('--warning'), red: v('--color-accent-red'), text: v('--color-text-foreground'), help: v('--color-text-foreground-secondary'), faint: v('--color-text-foreground-tertiary') }),
    /** Accessibility › Display, so a change re-renders every themed view (src/platform/material.ts). */
    contrast,
    reduceTransparency,
  }
}

/**
 * What a problem looks like (the tone colours, the tint steps of its icon card and row, the help and detail text) in one place, so
 * Increase contrast is a token and not a branch in the component: the tone edges rise from 22 % / 17 % to 40 %, the help text takes
 * full ink and the technical text steps up to 72 % (the neutral tone is weighted: `neutralFill`, `neutralEdge`). In dark the info and danger
 * tones are lifted to keep their glyphs legible on the tinted card. `cardBase` is the opaque colour the icon card's tint is laid over.
 */
function problemTokens(variant: ThemeVariant, contrast: boolean, c: { card: string; info: string; warning: string; red: string; text: string; help: string; faint: string }) {
  const dark = variant === 'dark'
  const ink = dark ? '252, 252, 252' : '13, 13, 13'
  return {
    // Dark lifts the blue and the red so their glyphs stay legible on the tinted card.
    info: dark ? '#3386d6' : c.info,
    warning: c.warning,
    danger: dark ? '#ff6b63' : c.red,
    /** The neutral glyph colour; its card, row and edges tint from the opaque `neutralInk`, weighted so the tint stays faint at rest and its edge rises under Increase contrast. */
    neutral: `rgba(${ink}, 0.42)`,
    neutralInk: `rgba(${ink}, 1)`,
    neutralFill: 0.42,
    neutralEdge: contrast ? 1 : 0.42,
    cardBase: c.card,
    iconFill: 0.11,
    iconEdge: contrast ? 0.4 : 0.22,
    backFill: 0.06,
    backEdge: 0.14,
    rowFill: 0.07,
    rowEdge: contrast ? 0.4 : 0.17,
    help: contrast ? c.text : c.help,
    detail: contrast ? `rgba(${ink}, 0.72)` : c.faint,
  }
}

export type Theme = ReturnType<typeof build>

export const THEMES: Record<ThemeVariant, Theme> = { dark: build('dark'), light: build('light') }

const derived = new Map<string, { boost: number; theme: Theme }>()
const MAX_DERIVED = 32
/**
 * Retain only the latest boost per scope and accessibility combination. Dragging the
 * contrast slider should not keep a full copy of the palette for every step.
 */
export function themeFor(variant: ThemeVariant, scope: WindowScope, contrast: boolean, reduceTransparency: boolean, boost = 0, def?: KokoThemeDefinition): Theme {
  const defaultKoko = isDefaultKokoTheme(def)
  if (defaultKoko && !boost && scope === 'none' && !contrast && !reduceTransparency) return THEMES[variant]
  const key = defaultKoko
    ? `${variant}:${scope}:${contrast}:${reduceTransparency}`
    : `${variant}:${scope}:${contrast}:${reduceTransparency}:${themeKeyOf(def)}`
  const cached = derived.get(key)
  if (cached?.boost === boost) return cached.theme
  const theme = build(variant, scope, contrast, reduceTransparency, boost, def)
  derived.set(key, { boost, theme })
  if (derived.size > MAX_DERIVED) derived.delete(derived.keys().next().value!)
  return theme
}
export const derivedThemeCount = () => derived.size

/**
 * The glass recipe of `platform/glass.ts`, resolved for one variant, scope and Surface opacity. Window scope only: in
 * Solid and Sidebar only `on` is false and the helpers return the call site's own fill, so every field here is the empty
 * string except the popover fallbacks of the frost fills.
 */
export interface GlassTokens {
  on: boolean
  /** Raised cards: settings, inbound message, edited files, task dock, notes. */
  raised: string
  raisedHover: string
  /** A header band inside a raised card. */
  band: string
  rim: string
  /** The 1px catch along a raised card's top edge. */
  highlight: string
  /** Frost fills: composer and pills; stacked request panels; menus, pickers and popover cards. */
  frost: string
  frostStacked: string
  frostMenu: string
  /** A frost pill under the pointer. */
  frostHover: string
  frostRim: string
  frostHighlight: string
  /** Light pills use a stronger rim: a white pill otherwise vanishes on the white plane. */
  pillRim: string
  /** The tint-only fallback for a frost class that does not blur, and that fill under the pointer. */
  denseFloat: string
  denseHover: string
  /** The segmented control's recessed track. */
  recess: string
  recessRim: string
  recessShade: string
}

/**
 * The surfaces that follow the glass opacities and the Surface opacity, read with `useMaterial()` (`ui.tsx`). Each is a
 * resolved rgba() string.
 */
export interface Material {
  /** Root coat shared by all regions. */
  frame: string
  /** Extra sidebar tint over the root, also used on the rail and title bar. */
  sidebar: string
  /** What the thread panel paints in the app shell: `sidebar`, or with `SINGLE_FILL` that coat already stacked on the shell. */
  panel: string
  /** The conversation card (workspace card, dock body, subagent page, terminal): whole window → the extra coat its opacity needs, else the opaque content. */
  content: string
  glass: GlassTokens
}

/** Stack a translucent colour on another: the one fill that paints the same pixels as the pair. */
export function stack(top: string, under: string): string {
  const t = parseColor(top)
  const u = parseColor(under)
  if (!t || !u) return top
  const alpha = t[3] + u[3] * (1 - t[3])
  if (alpha === 0) return 'rgba(0, 0, 0, 0)'
  const ch = (i: number) => (t[i] * t[3] + u[i] * u[3] * (1 - t[3])) / alpha
  return rgba([ch(0), ch(1), ch(2), alpha])
}

const materials = new Map<string, Material>()
const MAX_MATERIALS = 64
const INK: Record<ThemeVariant, [number, number, number]> = { dark: [252, 252, 252], light: [13, 13, 13] }
const rgbaOf = (rgb: readonly number[], alpha: number) => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`

function glassTokens(variant: ThemeVariant, scope: WindowScope, surfaceOpacity: number | null, popover: string, customTint?: { rgb: readonly [number, number, number]; inkRgb: readonly [number, number, number] }): GlassTokens {
  if (scope !== 'window') {
    return { on: false, raised: '', raisedHover: '', band: '', rim: '', highlight: '', frost: '', frostStacked: popover, frostMenu: popover, frostHover: '', frostRim: '', frostHighlight: '', pillRim: '', denseFloat: '', denseHover: '', recess: '', recessRim: '', recessShade: '' }
  }
  const r = glassRecipe(variant, surfaceScale(variant, surfaceOpacity ?? SURFACE_DEFAULT[variant]))
  const useCustomFrost = !!customTint
  const fill = (name: keyof typeof r) => {
    const base = r[name]
    if (useCustomFrost && (name === 'frost' || name === 'frostStacked' || name === 'frostMenu' || name === 'denseFloat')) {
      return rgbaOf(customTint!.rgb, base.alpha)
    }
    return rgbaOf(base.rgb, base.alpha)
  }
  const dark = variant === 'dark'
  const inkRgb = customTint?.inkRgb ?? INK[variant]
  return {
    on: true,
    raised: fill('raised'), raisedHover: fill('raisedHover'), band: fill('band'),
    rim: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(13, 13, 13, 0.08)',
    highlight: dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(255, 255, 255, 0.9)',
    frost: fill('frost'), frostStacked: fill('frostStacked'), frostMenu: fill('frostMenu'),
    frostHover: stack(rgbaOf(inkRgb, 0.06), fill('frost')),
    frostRim: dark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(13, 13, 13, 0.1)',
    frostHighlight: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.95)',
    pillRim: dark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(13, 13, 13, 0.14)',
    denseFloat: fill('denseFloat'),
    denseHover: stack(rgbaOf(inkRgb, 0.06), fill('denseFloat')),
    recess: dark ? 'rgba(0, 0, 0, 0.22)' : 'rgba(13, 13, 13, 0.06)',
    recessRim: dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(13, 13, 13, 0.08)',
    recessShade: dark ? 'rgba(0, 0, 0, 0.25)' : 'rgba(0, 0, 0, 0.06)',
  }
}

/**
 * The material for a scope and the opacities, memoized so the same inputs give the same object (and no render). Scope none
 * ignores them all; Sidebar only ignores the content opacity and the Surface opacity (its content is Solid). `desktop`
 * `none` (no desktop material behind the window on this OS, `platform/desktopMaterial.ts`) puts the frame coat on the
 * Solid frame colour, so the opaque window reads as glass over a solid backdrop.
 */
export function materialFor(variant: ThemeVariant, scope: WindowScope, sidebarOpacity: number, contentOpacity = 100, surfaceOpacity: number | null = null, desktop: DesktopMaterial = 'vibrancy', def?: KokoThemeDefinition): Material {
  const defaultKoko = isDefaultKokoTheme(def)
  const base = scope === 'none' ? `${variant}:none` : scope === 'sidebar' ? `${variant}:sidebar:${sidebarOpacity}` : `${variant}:window:${sidebarOpacity}:${contentOpacity}:${surfaceOpacity ?? ''}`
  const withDesktop = scope !== 'none' && desktop === 'none' ? `${base}:${desktop}` : base
  const key = defaultKoko ? withDesktop : `${withDesktop}:${themeKeyOf(def)}`
  let material = materials.get(key)
  if (material) return material
  const opaque = opaqueVars(variant, def)
  const raw: Vars = { ...opaque, ...materialVars(variant, opaque, scope, sidebarOpacity, contentOpacity) }
  const v = (name: string) => resolve(raw[name] ?? 'transparent', raw)
  // No desktop material behind the window on this OS (`platform/desktopMaterial.ts`): the window is opaque, so the frame
  // coat sits on the Solid frame colour instead of on whatever the cleared window would show (black or white).
  const frame = desktop === 'none' && scope !== 'none' ? over(v('--app-frame-surface'), resolve(opaque['--app-frame-surface'] ?? 'transparent', opaque)) : v('--app-frame-surface')
  const sidebar = v('--app-sidebar-surface')
  const popover = v('--app-opaque-popover')
  let customTint: { rgb: readonly [number, number, number]; inkRgb: readonly [number, number, number] } | undefined
  if (!defaultKoko && def) {
    const popParsed = parseColor(popover)
    const surfParsed = parseHex(def.seed.surface)
    const inkRgb = parseHex(def.seed.ink) ?? INK[variant]
    const rgb: readonly [number, number, number] = variant === 'dark'
      ? (popParsed ? [Math.round(popParsed[0]), Math.round(popParsed[1]), Math.round(popParsed[2])] : [46, 46, 46])
      : (surfParsed ? [Math.round(255 * 0.7 + surfParsed[0] * 0.3), Math.round(255 * 0.7 + surfParsed[1] * 0.3), Math.round(255 * 0.7 + surfParsed[2] * 0.3)] : [255, 255, 255])
    customTint = { rgb, inkRgb }
  }
  material = {
    frame,
    sidebar,
    panel: SINGLE_FILL && scope === 'sidebar' ? stack(sidebar, frame) : sidebar,
    content: v('--app-content-surface'),
    glass: glassTokens(variant, scope, surfaceOpacity, popover, customTint),
  }
  materials.set(key, material)
  if (materials.size > MAX_MATERIALS) materials.delete(materials.keys().next().value!)
  return material
}
export const materialCount = () => materials.size

export const FONT_UI = '.SystemUIFont'
/** Menlo on macOS, the bundled JetBrains Mono elsewhere (`platform/fonts.ts`). */
export const FONT_MONO = FONTS.mono
/** The code face's advance in em: what the code wrap and fixed-width columns compute with. */
export const MONO_ADVANCE = FONTS.monoAdvance
