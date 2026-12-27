// Background model, curated presets, normalization, and effective window state.
// Keeps desktop glass rules intact when background is none or OS accessibility overrides apply.
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import type { AccessibilityDisplay } from '../platform/material.ts'
import { resolveScope, type ThemeVariant, type VariantMaterial, type WindowScope } from '../platform/translucency.ts'

export type BackgroundKind = 'none' | 'gradient' | 'image' | 'live'
export type BackgroundScope = 'sidebar' | 'window' | 'draft'
export type ImageFit = 'cover' | 'contain' | 'fill'
export type LivePresetId =
  | 'lime-aurora'
  | 'carbon-mesh'
  | 'liquid-ink'
  | 'deep-nebula'
  | 'warm-dusk'
  | 'agent-pulse'

export interface GradientBackground {
  id: string
  label: string
  angle: number
  stops: [string, string] | [string, string, string]
}

export interface ImageBackground {
  /** Path to the managed copy inside `gpuixConfigDir()/backgrounds/`. */
  path: string
  label: string
  fit: ImageFit
}

export interface LiveBackground {
  preset: LivePresetId
  /** Percent speed multiplier (25 to 200). */
  speed: number
  /** Percent color intensity (10 to 100). */
  intensity: number
  /** Subtle ambient motion response while agents run or wait for approval. */
  reactive: boolean
  /** Pause animation ticks while the window is unfocused. */
  pauseWhenUnfocused: boolean
}

export interface BackgroundConfig {
  kind: BackgroundKind
  scope: BackgroundScope
  /** Visual strength of the background layer itself (0 to 100). */
  opacity: number
  /** Readability tint opacity painted over the background (0 to 95). */
  scrimOpacity: number
  /** Blur radius applied to the image or live layer (0 to 40 px). */
  blur: number
  gradient: GradientBackground
  image: ImageBackground | null
  live: LiveBackground
}

export const GRADIENT_PRESETS: Record<ThemeVariant, readonly GradientBackground[]> = {
  dark: [
    { id: 'koko-lime-glow', label: 'Koko Lime Glow', angle: 135, stops: ['#10140d', '#1f2b15', '#364a1c'] },
    { id: 'obsidian-mist', label: 'Obsidian Mist', angle: 150, stops: ['#0e1116', '#181c24', '#262d3d'] },
    { id: 'forest-night', label: 'Forest Night', angle: 140, stops: ['#0e1612', '#172920', '#234232'] },
    { id: 'dusk-ember', label: 'Dusk Ember', angle: 130, stops: ['#181214', '#2b1c20', '#4a2e22'] },
  ],
  light: [
    { id: 'koko-lime-glow', label: 'Koko Lime Mist', angle: 135, stops: ['#f6f8f1', '#e8f0d8', '#d8e8b9'] },
    { id: 'bone-horizon', label: 'Bone Horizon', angle: 145, stops: ['#f8f7f3', '#eceae1', '#dedcd0'] },
    { id: 'morning-sage', label: 'Morning Sage', angle: 140, stops: ['#f3f7f4', '#e0ece4', '#c9ded2'] },
    { id: 'paper-apricot', label: 'Paper Apricot', angle: 130, stops: ['#faf5f0', '#f1e4d6', '#e6cfbc'] },
  ],
}

export interface LivePresetMeta {
  id: LivePresetId
  name: string
  description: string
  defaultReactive: boolean
  swatch: Record<ThemeVariant, [string, string, string]>
}

export const LIVE_PRESETS: readonly LivePresetMeta[] = [
  {
    id: 'lime-aurora',
    name: 'Koko Lime Aurora',
    description: 'Slow diagonal lime and sage bands.',
    defaultReactive: false,
    swatch: { dark: ['#151515', '#2a3d14', KOKO_COLORS.lime], light: ['#f1f0ea', '#dcebc1', '#526d28'] },
  },
  {
    id: 'carbon-mesh',
    name: 'Theme Mesh',
    description: 'Soft color orbs pulled from your theme.',
    defaultReactive: false,
    swatch: { dark: ['#151515', '#2d3b22', '#8f72c7'], light: ['#f1f0ea', '#d6e3f4', '#c9dec2'] },
  },
  {
    id: 'liquid-ink',
    name: 'Liquid Ink',
    description: 'Gentle fluid folds tinted with accent.',
    defaultReactive: false,
    swatch: { dark: ['#111412', '#1d3224', '#a8d573'], light: ['#f2f3ef', '#dce6dc', '#6b8e3e'] },
  },
  {
    id: 'deep-nebula',
    name: 'Quiet Nebula',
    description: 'Drifting mist with a soft glowing core.',
    defaultReactive: false,
    swatch: { dark: ['#0e1118', '#1d2738', '#4f7a6d'], light: ['#f3f5f8', '#dbe4f0', '#c4d8e2'] },
  },
  {
    id: 'warm-dusk',
    name: 'Warm Horizon',
    description: 'Low breathing horizon glow.',
    defaultReactive: false,
    swatch: { dark: ['#161311', '#31231b', '#c6a56b'], light: ['#f8f3ec', '#ecddc7', '#d8b787'] },
  },
  {
    id: 'agent-pulse',
    name: 'Living Workbench',
    description: 'Calm at rest, drifts while agents run.',
    defaultReactive: true,
    swatch: { dark: ['#151515', '#2e4418', KOKO_COLORS.lime], light: ['#f1f0ea', '#d9ebc0', '#5a8022'] },
  },
]

const LIVE_IDS = new Set<LivePresetId>(LIVE_PRESETS.map((item) => item.id))
const HEX6_RE = /^#[0-9a-fA-F]{6}$/

const clampInt = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value !== 'number' || !Number.isFinite(value) ? fallback : Math.round(Math.min(max, Math.max(min, value)))

const normalizeHex = (value: unknown, fallback: string): string =>
  typeof value === 'string' && HEX6_RE.test(value.trim()) ? value.trim().toLowerCase() : fallback

export function defaultBackgroundConfig(variant: ThemeVariant): BackgroundConfig {
  const preset = GRADIENT_PRESETS[variant][0]!
  return {
    kind: 'none',
    scope: 'window',
    opacity: 100,
    scrimOpacity: variant === 'dark' ? 68 : 74,
    blur: 12,
    gradient: { id: preset.id, label: preset.label, angle: preset.angle, stops: [...preset.stops] as GradientBackground['stops'] },
    image: null,
    live: {
      preset: 'lime-aurora',
      speed: 100,
      intensity: 85,
      reactive: true,
      pauseWhenUnfocused: true,
    },
  }
}

export function normalizeBackgroundConfig(value: unknown, variant: ThemeVariant): BackgroundConfig {
  const fallback = defaultBackgroundConfig(variant)
  if (!value || typeof value !== 'object') return fallback
  const v = value as Record<string, unknown>

  const kind: BackgroundKind =
    v.kind === 'none' || v.kind === 'gradient' || v.kind === 'image' || v.kind === 'live' ? v.kind : fallback.kind
  const scope: BackgroundScope =
    v.scope === 'sidebar' || v.scope === 'window' || v.scope === 'draft' ? v.scope : fallback.scope

  const rawGrad = v.gradient && typeof v.gradient === 'object' ? (v.gradient as Record<string, unknown>) : {}
  const rawStops = Array.isArray(rawGrad.stops) ? rawGrad.stops : fallback.gradient.stops
  const s0 = normalizeHex(rawStops[0], fallback.gradient.stops[0])
  const s1 = normalizeHex(rawStops[1], fallback.gradient.stops[1])
  const stops: GradientBackground['stops'] =
    rawStops.length >= 3 && typeof rawStops[2] === 'string' && HEX6_RE.test(rawStops[2].trim())
      ? [s0, s1, rawStops[2].trim().toLowerCase()]
      : [s0, s1]

  const gradient: GradientBackground = {
    id: typeof rawGrad.id === 'string' && rawGrad.id.trim() ? rawGrad.id.trim().slice(0, 48) : fallback.gradient.id,
    label: typeof rawGrad.label === 'string' && rawGrad.label.trim() ? rawGrad.label.trim().slice(0, 48) : fallback.gradient.label,
    angle: clampInt(rawGrad.angle, 0, 360, fallback.gradient.angle),
    stops,
  }

  let image: ImageBackground | null = null
  if (v.image && typeof v.image === 'object') {
    const rawImg = v.image as Record<string, unknown>
    if (typeof rawImg.path === 'string' && rawImg.path.trim()) {
      const fit: ImageFit = rawImg.fit === 'cover' || rawImg.fit === 'contain' || rawImg.fit === 'fill' ? rawImg.fit : 'cover'
      image = {
        path: rawImg.path,
        label: typeof rawImg.label === 'string' && rawImg.label.trim() ? rawImg.label.trim().slice(0, 80) : 'Custom image',
        fit,
      }
    }
  }

  const rawLive = v.live && typeof v.live === 'object' ? (v.live as Record<string, unknown>) : {}
  const preset: LivePresetId =
    typeof rawLive.preset === 'string' && LIVE_IDS.has(rawLive.preset as LivePresetId)
      ? (rawLive.preset as LivePresetId)
      : fallback.live.preset

  return {
    kind: kind === 'image' && !image ? 'none' : kind,
    scope,
    opacity: clampInt(v.opacity, 0, 100, fallback.opacity),
    scrimOpacity: clampInt(v.scrimOpacity, 0, 95, fallback.scrimOpacity),
    blur: clampInt(v.blur, 0, 40, fallback.blur),
    gradient,
    image,
    live: {
      preset,
      speed: clampInt(rawLive.speed, 25, 200, fallback.live.speed),
      intensity: clampInt(rawLive.intensity, 10, 100, fallback.live.intensity),
      reactive: typeof rawLive.reactive === 'boolean' ? rawLive.reactive : fallback.live.reactive,
      pauseWhenUnfocused: typeof rawLive.pauseWhenUnfocused === 'boolean' ? rawLive.pauseWhenUnfocused : fallback.live.pauseWhenUnfocused,
    },
  }
}

export interface EffectiveWindowState {
  scope: WindowScope
  nativeOpaque: boolean
  showWindowBackground: boolean
  showDraftBackground: boolean
  sidebarOpacity: number
  contentOpacity: number
}

export function effectiveWindowState(
  material: VariantMaterial,
  bg: BackgroundConfig,
  a11y: Pick<AccessibilityDisplay, 'reduceTransparency' | 'increaseContrast'>,
): EffectiveWindowState {
  const hasBg = bg.kind !== 'none' && (bg.kind !== 'image' || !!bg.image)
  if (!hasBg || a11y.reduceTransparency || a11y.increaseContrast) {
    return {
      scope: resolveScope(material, a11y),
      nativeOpaque: false,
      showWindowBackground: false,
      showDraftBackground: false,
      sidebarOpacity: material.sidebarOpacity,
      contentOpacity: material.contentOpacity,
    }
  }
  if (bg.scope === 'draft') {
    return {
      scope: resolveScope(material, a11y),
      nativeOpaque: false,
      showWindowBackground: false,
      showDraftBackground: true,
      sidebarOpacity: material.sidebarOpacity,
      contentOpacity: material.contentOpacity,
    }
  }
  const sidebarOpacity = Math.max(0, Math.min(96, bg.scrimOpacity - 10))
  if (bg.scope === 'sidebar') {
    return {
      scope: 'sidebar',
      nativeOpaque: true,
      showWindowBackground: true,
      showDraftBackground: false,
      sidebarOpacity,
      contentOpacity: 100,
    }
  }
  return {
    scope: 'window',
    nativeOpaque: true,
    showWindowBackground: true,
    showDraftBackground: false,
    sidebarOpacity,
    contentOpacity: bg.scrimOpacity,
  }
}
