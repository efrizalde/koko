// Shared primitives and the active theme. Sizes mirror the desktop kit: 28px
// rows and controls with a 10px radius, 14px UI text, SF Pro for UI and
// JetBrains Mono for code.
import { spawnSync } from 'node:child_process'
import './locale.ts'
import { createContext, useContext, type ReactNode } from 'react'
import type { StyleDesc } from '@gpuix/react'
import { useGpuix } from '@gpuix/react'
import { TWIN_K_PATH } from '../../../packages/koko-client/src/brand.ts'
import { firstStrongDirectionOf, majorityDirection } from '../../../packages/koko-client/src/textDirection.ts'
import { useAppearance } from './settings/appearance.ts'
import { installThemeFade } from './motion/themeFade.tsx'
import { useSyncWindowAppearance, useSystemVariant } from './shell/appearance.ts'
import { FONT_UI, THEMES, materialFor, themeFor, type Material, type Theme } from './theme.ts'
import { useAccessibilityDisplay } from './platform/material.ts'
import { resolveScope } from './platform/translucency.ts'
import { DESKTOP_MATERIAL } from './platform/desktopMaterial.ts'
import { useWindowMaterial } from './shell/windowMaterial.ts'
import { REDUCED_MOTION } from './platform/reducedMotion.ts'
import { readSystemVariant } from './platform/systemPrefs.ts'
import { Icon } from './icons.tsx'
import { reportIconVariant, savedIconSet } from './icons/iconSets.ts'
import { ensureActivePackLoaded } from './icons/iconPackStore.ts'
import { PROVIDER_IMAGES, PROVIDER_VECTORS } from './providerMarks.ts'
import { EASE } from './motion/tokens.ts'
import { maskSensitiveText } from './privacy/mask.ts'
import { useMaskSensitive } from './privacy/setting.ts'

function systemVariant(): 'dark' | 'light' {
  const forced = process.env.KOKO_APPEARANCE
  if (forced === 'dark' || forced === 'light') return forced
  // Windows (`AppsUseLightTheme`) and Linux (GNOME `color-scheme`) at launch; GPUI's appearance follows it live (`shell/windowChrome.ts`).
  if (process.platform !== 'darwin') return readSystemVariant() ?? 'light'
  const r = spawnSync('defaults', ['read', '-g', 'AppleInterfaceStyle'], { encoding: 'utf8' })
  return r.stdout?.trim() === 'Dark' ? 'dark' : 'light'
}

export const VARIANT = systemVariant()
/** Reduce Motion, followed live (`platform/reducedMotion.ts`). */
export { REDUCED_MOTION }
/** Strong ease-out for UI entering or moving (Emil Kowalski's `--ease-out`). */
export const EASE_OUT: [number, number, number, number] = [...EASE.out]

const ThemeContext = createContext<Theme>(THEMES[VARIANT])
// The surfaces that follow the glass opacities live apart from the theme: a slider step changes this value and re-renders its readers only.
const MaterialContext = createContext<Material>(materialFor(VARIANT, 'none', 100))
export const ThemeProvider = ({ children }: { children: ReactNode }) => {
  const prefs = useAppearance()
  // "System" follows macOS live (`shell/appearance.ts`); KOKO_APPEARANCE pins a variant.
  const system = useSystemVariant(VARIANT)
  const forced = process.env.KOKO_APPEARANCE === 'light' || process.env.KOKO_APPEARANCE === 'dark'
  const variant = forced ? VARIANT : prefs.theme === 'system' ? system : prefs.theme
  ensureActivePackLoaded(savedIconSet())
  reportIconVariant(variant)
  // The window material is per theme variant (`platform/translucency.ts`); Reduce transparency and Increase contrast win.
  const a11y = useAccessibilityDisplay()
  const material = prefs.window[variant]
  const scope = resolveScope(material, a11y)
  useSyncWindowAppearance(variant)
  useWindowMaterial(variant, material, scope)
  const theme = themeFor(variant, scope, a11y.increaseContrast, a11y.reduceTransparency, material.contrastBoost)
  const glass = materialFor(variant, scope, material.sidebarOpacity, material.contentOpacity, material.surfaceOpacity, DESKTOP_MATERIAL)
  installThemeFade(useGpuix()?.renderer)
  return <ThemeContext.Provider value={theme}><MaterialContext.Provider value={glass}>{children}</MaterialContext.Provider></ThemeContext.Provider>
}
export const useTheme = () => useContext(ThemeContext)
/** A subtree that reads a variant of the active theme (quiet text lifted on a frosted panel, `frostQuietTheme`). */
export const ThemeScope = ({ theme, children }: { theme: Theme; children: ReactNode }) => <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>
/** The frame, panel and content fills and the glass tints (`GlassTokens`), which follow the glass opacities; read the rest from `useTheme`. */
export const useMaterial = () => useContext(MaterialContext)

/** The ink colour at an opacity, like Tailwind's `text-foreground/58`. */
export function ink(t: Theme, alpha: number): string {
  const [r, g, b] = t.variant === 'dark' ? [252, 252, 252] : [13, 13, 13]
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/**
 * A truncated name or title is laid out in its own direction: a right-to-left
 * name aligns to its start (the right edge of its own box, never flipping the
 * row around it) and a single-line cut takes the visual start, which is the
 * logical end, so the opening words survive and the ellipsis falls where the
 * name ends. Left-to-right and untruncated text get no style at all.
 */
export function truncatedDirectionStyle(children: unknown, singleLine = true): StyleDesc {
  if (firstStrongDirectionOf(children) !== 'rtl') return {}
  return singleLine ? { textAlign: 'right', textOverflow: 'ellipsis-start' } : { textAlign: 'right' }
}

/**
 * A block of prose follows most of its own words: mostly Arabic or Hebrew
 * prose aligns to the right edge of its own box, even when it opens with an
 * English term. Left-to-right and undecided prose gets no style at all, so
 * it renders exactly as before. The box around it never flips.
 */
export function proseDirectionStyle(text: string): StyleDesc {
  return majorityDirection(text) === 'rtl' ? { textAlign: 'right' } : {}
}

export function Label({
  children,
  color,
  size = 14,
  lineHeight,
  weight,
  font = FONT_UI,
  truncate,
  style,
  paintAnimation,
  ref,
}: {
  children: ReactNode
  color: string
  size?: number
  lineHeight?: number
  weight?: number
  font?: string
  truncate?: boolean
  style?: StyleDesc
  ref?: import('react').Ref<import('@gpuix/react').PublicInstance>
  /** `shimmer` with `highlight`: a band of that colour sweeps across the text (`.t-shimmer`); without it, a brightness pulse. `hue`: a hue loop. */
  paintAnimation?: { kind: 'shimmer' | 'pop' | 'hue'; cycleMs: number; delayMs?: number; highlight?: string }
}) {
  // Clipped by the truncate prop, a line clamp, or an explicit ellipsis: the
  // text then follows its own direction (see `truncatedDirectionStyle`). A
  // caller's own alignment still wins; the ellipsis side does not, since
  // "ellipsis" for a right-to-left name means its logical end.
  // Masking for sharing/recording (`privacy/setting.ts`): a plain string label paints its
  // detected secrets, emails, and codes as bullets. Display only; the caller's text is untouched.
  const masking = useMaskSensitive()
  const shown = masking && typeof children === 'string' ? maskSensitiveText(children) : children
  const clipped = truncate || style?.lineClamp != null || style?.textOverflow === 'ellipsis'
  const direction = clipped
    ? truncatedDirectionStyle(shown, truncate || style?.lineClamp === 1 || (style?.textOverflow === 'ellipsis' && style?.lineClamp == null))
    : {}
  return (
    <text ref={ref}
      {...(paintAnimation ? { paintAnimation } : {})}
      style={{
        color,
        // UI labels also appear in anchored overlays outside the app root.
        userSelect: 'none',
        fontSize: size,
        fontFamily: font,
        ...(lineHeight ? { lineHeight } : {}),
        ...(weight ? { fontWeight: weight } : {}),
        ...(truncate
          ? { whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', minWidth: 0, flexShrink: 1 }
          : {}),
        ...direction,
        ...style,
        ...(direction.textOverflow ? { textOverflow: direction.textOverflow } : {}),
      }}
    >
      {shown}
    </text>
  )
}

export function ProviderMark({ kind, size = 14, tone = 'default' }: { kind: string; size?: number; tone?: 'default' | 'header' }) {
  const t = useTheme()
  const style = { width: size, height: size, flexShrink: 0, pointerEvents: 'none' as const }
  if (kind === 'opencode') return <img src={PROVIDER_IMAGES.opencode[t.variant]} objectFit="contain" style={style} />
  if (kind === 'omp' || kind === 'antigravity') return <img src={PROVIDER_IMAGES[kind]} objectFit="contain" style={style} />
  const source = PROVIDER_VECTORS[kind]
  if (source) return <svg source={source} style={{ ...style, color: kind === 'claude-code' || kind === 'claudeAgent' ? '#D97757' : kind === 'codex' && tone === 'header' ? t.textSecondary : t.text, opacity: kind === 'codex' && tone === 'header' ? 0.85 : 1 }} />
  return <Icon name="bot" size={size} color={t.iconSecondary} />
}

export const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><path d="${TWIN_K_PATH}" fill="none" stroke="#000" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/></svg>`

/** `claude-opus-5-5` → `Opus 5.5`; other ids are shown as the harness reports them. */
export function modelLabel(model: string | null | undefined): string {
  if (!model) return 'Default model'
  const claude = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/)
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
  return model
    .split('-')
    .map((part) => (/^gpt$/i.test(part) ? 'GPT' : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('-')
}

export function clockDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rs = s % 60
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h}h ${rm}m` : `${h}h`
}

