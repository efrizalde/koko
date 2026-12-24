// Tier A procedural live background renderer.
// Renders into a compact 64x36 BGRA buffer (~9 KB/frame) bilinearly upscaled by GPUI,
// with 2x2 Bayer dithering to avoid gradient banding on dark carbon surfaces.
import type { ThemeVariant } from '../platform/translucency.ts'
import { mixHexColors, parseHex, type RgbTuple } from '../theme/catalog.ts'
import type { LivePresetId } from './model.ts'

export const LIVE_WIDTH = 64
export const LIVE_HEIGHT = 36
export const LIVE_BYTES = LIVE_WIDTH * LIVE_HEIGHT * 4

export interface LiveRenderParams {
  preset: LivePresetId
  variant: ThemeVariant
  timeSec: number
  /** 0 to 1 intensity multiplier. */
  intensity: number
  surfaceHex: string
  accentHex: string
  skillHex: string
  /** Optional smooth 0..1 energy while any agent runs. */
  agentEnergy?: number
  /** Optional smooth 0..1 energy while a thread waits for approval. */
  attentionEnergy?: number
}

const BAYER_2X2 = [
  [-0.75, 0.25],
  [0.75, -0.25],
] as const

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)
const clamp255 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v)
const smoothstep = (edge0: number, edge1: number, x: number) => {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

function rgbFromHex(hex: string, fallback: RgbTuple): RgbTuple {
  return parseHex(hex) ?? fallback
}

function lerpRgb(a: RgbTuple, b: RgbTuple, t: number): [number, number, number] {
  const k = clamp01(t)
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]
}

function addRgb(base: [number, number, number], tint: RgbTuple, weight: number) {
  const w = clamp01(weight)
  base[0] += (tint[0] - base[0]) * w
  base[1] += (tint[1] - base[1]) * w
  base[2] += (tint[2] - base[2]) * w
}

export function renderLiveFrame(
  out: Uint8Array,
  width: number,
  height: number,
  params: LiveRenderParams,
): void {
  const {
    preset,
    variant,
    timeSec,
    surfaceHex,
    accentHex,
    skillHex,
  } = params
  const dark = variant === 'dark'
  const energy = clamp01(params.agentEnergy ?? 0)
  const attention = clamp01(params.attentionEnergy ?? 0)
  const baseIntensity = clamp01(params.intensity)
  const effIntensity = clamp01(baseIntensity * (1 + energy * 0.35))
  const t = timeSec

  const surface = rgbFromHex(surfaceHex, dark ? [21, 21, 21] : [241, 240, 234])
  const accent = rgbFromHex(accentHex, dark ? [216, 247, 149] : [82, 109, 40])
  const skill = rgbFromHex(skillHex, dark ? [173, 123, 249] : [146, 79, 247])
  const lifted = rgbFromHex(mixHexColors(surfaceHex, accentHex, dark ? 0.16 : 0.12), surface)
  const deepSage = rgbFromHex(dark ? '#233815' : '#cddfb2', surface)
  const limeCore = rgbFromHex(dark ? '#d8f795' : '#658f24', accent)
  const warmAmber = rgbFromHex(dark ? '#d49a4a' : '#d2a25c', accent)
  const nebulaBlue = rgbFromHex(dark ? '#26445f' : '#c5d7ec', surface)
  const nebulaTeal = rgbFromHex(dark ? '#24584c' : '#c0dfd6', surface)
  const duskRose = rgbFromHex(dark ? '#5a3228' : '#ebd0c0', surface)
  const duskGold = rgbFromHex(dark ? '#b68a4c' : '#dec089', accent)

  // Precompute blob positions once per frame for `carbon-mesh`.
  const bx0 = 0.25 + 0.22 * Math.sin(t * 0.42)
  const by0 = 0.32 + 0.20 * Math.cos(t * 0.35)
  const bx1 = 0.75 + 0.18 * Math.cos(t * 0.31)
  const by1 = 0.28 + 0.22 * Math.sin(t * 0.47)
  const bx2 = 0.62 + 0.24 * Math.sin(t * 0.27 + 1.4)
  const by2 = 0.78 + 0.14 * Math.cos(t * 0.39 + 0.8)
  const bx3 = 0.20 + 0.18 * Math.cos(t * 0.51 + 2.1)
  const by3 = 0.72 + 0.18 * Math.sin(t * 0.33 + 1.9)

  const invW = width > 1 ? 1 / (width - 1) : 1
  const invH = height > 1 ? 1 / (height - 1) : 1

  let ptr = 0
  for (let y = 0; y < height; y++) {
    const ny = y * invH
    const ditherRow = BAYER_2X2[y & 1]!
    for (let x = 0; x < width; x++) {
      const nx = x * invW
      const c: [number, number, number] = [surface[0], surface[1], surface[2]]

      if (preset === 'lime-aurora') {
        const warp =
          Math.sin(nx * 3.4 + t * 0.45 + Math.cos(ny * 2.6 - t * 0.31) * 1.1) * 0.5 + 0.5
        const band =
          Math.sin((nx * 0.85 - ny * 1.15) * 4.2 + t * 0.36 + warp * 1.8) * 0.5 + 0.5
        const ribbon = smoothstep(0.32, 0.92, band)
        const glow = Math.pow(smoothstep(0.2, 1.0, warp * 0.65 + (1 - ny) * 0.35), 1.6)
        addRgb(c, deepSage, ribbon * (dark ? 0.62 : 0.42) * effIntensity)
        addRgb(c, limeCore, glow * ribbon * (dark ? 0.36 : 0.22) * effIntensity)
      } else if (preset === 'carbon-mesh') {
        const d0 = Math.exp(-(((nx - bx0) * (nx - bx0)) * 4.5 + ((ny - by0) * (ny - by0)) * 3.8))
        const d1 = Math.exp(-(((nx - bx1) * (nx - bx1)) * 4.2 + ((ny - by1) * (ny - by1)) * 4.2))
        const d2 = Math.exp(-(((nx - bx2) * (nx - bx2)) * 3.6 + ((ny - by2) * (ny - by2)) * 4.6))
        const d3 = Math.exp(-(((nx - bx3) * (nx - bx3)) * 5.0 + ((ny - by3) * (ny - by3)) * 3.8))
        addRgb(c, accent, d0 * (dark ? 0.30 : 0.24) * effIntensity)
        addRgb(c, skill, d1 * (dark ? 0.28 : 0.20) * effIntensity)
        addRgb(c, lifted, d2 * (dark ? 0.45 : 0.35) * effIntensity)
        addRgb(c, mixRgbSafe(accent, skill, 0.5), d3 * (dark ? 0.22 : 0.16) * effIntensity)
      } else if (preset === 'liquid-ink') {
        const qx = nx * 2.8 + Math.sin(ny * 3.1 + t * 0.42) * 0.65
        const qy = ny * 2.4 + Math.cos(nx * 2.9 - t * 0.37) * 0.65
        const fold =
          Math.sin(qx * 2.1 + Math.cos(qy * 2.4 + t * 0.29) * 1.4) *
          Math.cos(qy * 1.7 - Math.sin(qx * 1.9 - t * 0.34) * 1.2)
        const v = fold * 0.5 + 0.5
        const sheen = smoothstep(0.62, 0.98, v)
        addRgb(c, lifted, v * (dark ? 0.55 : 0.45) * effIntensity)
        addRgb(c, accent, sheen * (dark ? 0.34 : 0.22) * effIntensity)
      } else if (preset === 'deep-nebula') {
        const f1 = Math.sin(nx * 3.1 + t * 0.22) * Math.cos(ny * 2.5 - t * 0.19) * 0.5 + 0.5
        const f2 = Math.cos(nx * 4.7 - ny * 3.2 + t * 0.31) * 0.5 + 0.5
        const cx = 0.52 + 0.16 * Math.sin(t * 0.21)
        const cy = 0.46 + 0.14 * Math.cos(t * 0.26)
        const core = Math.exp(-(((nx - cx) * (nx - cx)) * 5.2 + ((ny - cy) * (ny - cy)) * 4.4))
        addRgb(c, nebulaBlue, f1 * (dark ? 0.68 : 0.45) * effIntensity)
        addRgb(c, nebulaTeal, f2 * (dark ? 0.42 : 0.32) * effIntensity)
        addRgb(c, accent, core * (dark ? 0.24 : 0.16) * effIntensity)
      } else if (preset === 'warm-dusk') {
        const breathe = 0.5 + 0.5 * Math.sin(t * 0.48)
        const horizon = Math.exp(-Math.pow((ny - (0.78 - breathe * 0.06)) * 2.7, 2))
        const arc = Math.exp(-Math.pow((nx - (0.5 + 0.18 * Math.sin(t * 0.24))) * 2.1, 2))
        const upper = smoothstep(0.0, 0.75, ny)
        addRgb(c, duskRose, upper * (dark ? 0.58 : 0.40) * effIntensity)
        addRgb(c, duskGold, horizon * arc * (dark ? 0.46 : 0.32) * effIntensity)
      } else {
        // `agent-pulse`: calm at idle, gentle flowing lime ribbons while agents run.
        const idleGlow = 0.08 + energy * 0.36
        const drift = Math.sin(nx * 3.6 - t * (0.28 + energy * 1.15) + ny * 1.8) * 0.5 + 0.5
        const radial = Math.exp(-(((nx - 0.5) * (nx - 0.5)) * 3.2 + ((ny - 0.5) * (ny - 0.5)) * 2.8))
        const pulse = 0.65 + 0.35 * Math.sin(t * (0.7 + energy * 1.8))
        addRgb(c, deepSage, (radial * 0.35 + drift * 0.22 * energy) * effIntensity)
        addRgb(c, limeCore, drift * radial * idleGlow * pulse * effIntensity * (dark ? 1 : 0.72))
      }

      // Subtle warm amber tide along the bottom edge when a thread awaits approval.
      if (attention > 0.01) {
        const edge = smoothstep(0.45, 1.0, ny) * (0.7 + 0.3 * Math.sin(t * 1.6 + nx * 2.5))
        addRgb(c, warmAmber, edge * attention * (dark ? 0.28 : 0.20))
      }

      const d = ditherRow[x & 1]!
      // BGRA byte order skips GPUI's per-pixel RGBA->BGRA swizzle.
      out[ptr++] = clamp255(Math.round(c[2] + d))
      out[ptr++] = clamp255(Math.round(c[1] + d))
      out[ptr++] = clamp255(Math.round(c[0] + d))
      out[ptr++] = 255
    }
  }
}

function mixRgbSafe(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const m = lerpRgb(a, b, t)
  return [m[0], m[1], m[2]]
}

/**
 * Render an angled 2- or 3-stop linear gradient into a compact Bayer-dithered BGRA buffer.
 * GPUI's native linear-gradient accepts only two stops; using a 64x36 buffer removes seams
 * and banding on diagonal multi-stop gradients across every platform.
 */
export function renderGradientFrame(
  out: Uint8Array,
  width: number,
  height: number,
  angleDeg: number,
  stops: readonly [string, string] | readonly [string, string, string],
): void {
  const c0 = rgbFromHex(stops[0], [21, 21, 21])
  const c1 = rgbFromHex(stops[1], [40, 40, 40])
  const c2 = stops.length === 3 ? rgbFromHex(stops[2], c1) : c1
  const rad = (angleDeg * Math.PI) / 180
  // CSS angle: 0 deg points up (0, -1), 90 deg points right (1, 0).
  const dx = Math.sin(rad)
  const dy = -Math.cos(rad)
  const span = Math.abs(dx) + Math.abs(dy) || 1
  const invW = width > 1 ? 1 / (width - 1) : 1
  const invH = height > 1 ? 1 / (height - 1) : 1

  let ptr = 0
  for (let y = 0; y < height; y++) {
    const py = y * invH - 0.5
    const ditherRow = BAYER_2X2[y & 1]!
    for (let x = 0; x < width; x++) {
      const px = x * invW - 0.5
      const t = clamp01((px * dx + py * dy) / span + 0.5)
      const rgb =
        stops.length === 3
          ? t <= 0.5
            ? lerpRgb(c0, c1, t * 2)
            : lerpRgb(c1, c2, (t - 0.5) * 2)
          : lerpRgb(c0, c1, t)
      const d = ditherRow[x & 1]!
      out[ptr++] = clamp255(Math.round(rgb[2] + d))
      out[ptr++] = clamp255(Math.round(rgb[1] + d))
      out[ptr++] = clamp255(Math.round(rgb[0] + d))
      out[ptr++] = 255
    }
  }
}
