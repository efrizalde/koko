// Extract balanced dark/light theme seeds from pixels, PNG/SVG files, gradients,
// or live presets.
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { unfilterRows } from '../pals/pngRows.ts'
import type { ChromeTheme, ThemeVariant } from '../shared/lib/kit/theme/theme.logic.ts'
import type { GradientBackground, LivePresetId } from '../background/model.ts'
import { LIVE_PRESETS } from '../background/model.ts'
import {
  ensureContrast,
  hexToHsl,
  hslToHex,
  parseHex,
  rgbToHex,
} from './catalog.ts'

export type ExtractedSeeds = Pick<ChromeTheme, 'surface' | 'ink' | 'accent' | 'semanticColors'>

function finalizeSeeds(hue: number, accentHsl: { h: number; s: number; l: number }, variant: ThemeVariant): ExtractedSeeds {
  const dark = variant === 'dark'
  const surface = dark
    ? hslToHex(hue, Math.min(20, Math.max(8, Math.round(accentHsl.s * 0.22))), 9)
    : hslToHex(hue, Math.min(22, Math.max(8, Math.round(accentHsl.s * 0.25))), 95)
  const rawInk = dark ? hslToHex(hue, 12, 94) : hslToHex(hue, 18, 10)
  const ink = ensureContrast(rawInk, surface, 10)
  const rawAccent = hslToHex(
    accentHsl.h,
    Math.min(82, Math.max(45, accentHsl.s)),
    dark ? Math.min(78, Math.max(60, accentHsl.l)) : Math.min(44, Math.max(30, accentHsl.l)),
  )
  const accent = ensureContrast(rawAccent, surface, 4.5)
  return {
    surface,
    ink,
    accent,
    semanticColors: {
      diffAdded: dark ? '#40c977' : '#008a38',
      diffRemoved: dark ? '#fa423e' : '#ba2623',
      skill: ensureContrast(hslToHex((accentHsl.h + 150) % 360, 62, dark ? 72 : 42), surface, 4.0),
    },
  }
}

export function extractThemeFromPixels(
  pixels: Uint8Array,
  width: number,
  height: number,
  format: 'rgba' | 'bgra',
  variant: ThemeVariant,
): ExtractedSeeds {
  const total = Math.max(1, width * height)
  const step = Math.max(1, Math.floor(total / 2048))
  const buckets = new Map<number, { count: number; satSum: number; r: number; g: number; b: number }>()
  let allR = 0
  let allG = 0
  let allB = 0
  let allCount = 0

  for (let p = 0; p < total; p += step) {
    const i = p * 4
    if (i + 3 >= pixels.length) break
    const a = pixels[i + 3]!
    if (a < 64) continue
    const r = format === 'bgra' ? pixels[i + 2]! : pixels[i]!
    const g = pixels[i + 1]!
    const b = format === 'bgra' ? pixels[i]! : pixels[i + 2]!
    allR += r
    allG += g
    allB += b
    allCount++
    const hsl = hexToHsl(rgbToHex([r, g, b]))
    const key = Math.floor(hsl.h / 20)
    const entry = buckets.get(key) ?? { count: 0, satSum: 0, r: 0, g: 0, b: 0 }
    entry.count++
    entry.satSum += hsl.s
    entry.r += r
    entry.g += g
    entry.b += b
    buckets.set(key, entry)
  }

  if (allCount === 0) {
    return finalizeSeeds(80, { h: 80, s: 70, l: variant === 'dark' ? 74 : 38 }, variant)
  }

  const avgHsl = hexToHsl(rgbToHex([allR / allCount, allG / allCount, allB / allCount]))
  let best = { score: -1, h: avgHsl.h, s: 58, l: variant === 'dark' ? 70 : 38 }
  for (const entry of buckets.values()) {
    const avgSat = entry.satSum / entry.count
    // Favor saturated yet well-represented hues so tiny noise pixels never hijack the theme.
    const score = avgSat * Math.sqrt(entry.count)
    if (score > best.score) {
      const rep = hexToHsl(rgbToHex([entry.r / entry.count, entry.g / entry.count, entry.b / entry.count]))
      best = { score, h: rep.h, s: rep.s, l: rep.l }
    }
  }
  return finalizeSeeds(avgHsl.h, { h: best.h, s: best.s, l: best.l }, variant)
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Decode 8-bit non-interlaced PNG (RGB, RGBA, Grayscale, Grayscale+Alpha, Indexed) to RGBA pixels. */
export function decodePngPixels(bytes: Uint8Array): { width: number; height: number; pixels: Uint8Array } | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.length < 33) return null
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) return null

  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat: Buffer[] = []
  let palette: Buffer | null = null

  let at = 8
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at)
    const kind = buf.toString('ascii', at + 4, at + 8)
    const dataStart = at + 8
    const dataEnd = dataStart + len
    if (dataEnd > buf.length) return null
    const chunk = buf.subarray(dataStart, dataEnd)
    if (kind === 'IHDR' && len >= 13) {
      width = chunk.readUInt32BE(0)
      height = chunk.readUInt32BE(4)
      bitDepth = chunk[8]!
      colorType = chunk[9]!
      interlace = chunk[12]!
    } else if (kind === 'PLTE') {
      palette = chunk
    } else if (kind === 'IDAT') {
      idat.push(chunk)
    } else if (kind === 'IEND') {
      break
    }
    at = dataEnd + 4
  }

  if (width <= 0 || height <= 0 || width > 8192 || height > 8192 || bitDepth !== 8 || interlace !== 0 || idat.length === 0) {
    return null
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0
  if (bpp === 0 || (colorType === 3 && !palette)) return null

  let raw: Buffer
  try {
    raw = inflateSync(Buffer.concat(idat))
  } catch {
    return null
  }

  const stride = width * bpp
  if (raw.length < height * (stride + 1)) return null
  const decoded = new Uint8Array(height * stride)
  let firstFiltered = 0
  while (firstFiltered < height && raw[firstFiltered * (stride + 1)] === 0) firstFiltered++
  // Retry from row zero if Wasm stops after writing a partial batch.
  const complete = firstFiltered < height && bpp >= 3 && decoded.length >= 256 * 1024 &&
    unfilterRows(raw, stride, bpp, height, (rows, first) => decoded.set(rows, first * stride))
  for (let y = 0; !complete && y < height; y++) {
    const rowStart = y * (stride + 1)
    const filter = raw[rowStart]!
    const outRow = y * stride
    if (filter === 0) {
      decoded.set(raw.subarray(rowStart + 1, rowStart + 1 + stride), outRow)
      continue
    }
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x]!
      const a = x >= bpp ? decoded[outRow + x - bpp]! : 0
      const b = y > 0 ? decoded[outRow - stride + x]! : 0
      const c = y > 0 && x >= bpp ? decoded[outRow - stride + x - bpp]! : 0
      let recon = val
      if (filter === 1) recon = (val + a) & 255
      else if (filter === 2) recon = (val + b) & 255
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 255
      else if (filter === 4) recon = (val + paeth(a, b, c)) & 255
      decoded[outRow + x] = recon
    }
  }

  if (colorType === 6) return { width, height, pixels: decoded }
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const o = i * 4
    if (colorType === 2) {
      const s = i * 3
      rgba[o] = decoded[s]!
      rgba[o + 1] = decoded[s + 1]!
      rgba[o + 2] = decoded[s + 2]!
      rgba[o + 3] = 255
    } else if (colorType === 4) {
      const s = i * 2
      const g = decoded[s]!
      rgba[o] = g
      rgba[o + 1] = g
      rgba[o + 2] = g
      rgba[o + 3] = decoded[s + 1]!
    } else if (colorType === 0) {
      const g = decoded[i]!
      rgba[o] = g
      rgba[o + 1] = g
      rgba[o + 2] = g
      rgba[o + 3] = 255
    } else if (colorType === 3 && palette) {
      const pi = decoded[i]! * 3
      rgba[o] = palette[pi] ?? 0
      rgba[o + 1] = palette[pi + 1] ?? 0
      rgba[o + 2] = palette[pi + 2] ?? 0
      rgba[o + 3] = 255
    }
  }
  return { width, height, pixels: rgba }
}

function extractHexColorsFromSvg(svg: string): Uint8Array | null {
  const colors: [number, number, number][] = []
  for (const m of svg.matchAll(/#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)) {
    const rgb = parseHex(m[0])
    if (rgb) colors.push(rgb)
  }
  if (!colors.length) return null
  const out = new Uint8Array(colors.length * 4)
  colors.forEach(([r, g, b], idx) => {
    out[idx * 4] = r
    out[idx * 4 + 1] = g
    out[idx * 4 + 2] = b
    out[idx * 4 + 3] = 255
  })
  return out
}

export function extractThemeFromImageFile(filePath: string, variant: ThemeVariant): ExtractedSeeds | null {
  try {
    const bytes = readFileSync(filePath)
    if (filePath.toLowerCase().endsWith('.svg')) {
      const pixels = extractHexColorsFromSvg(bytes.toString('utf8'))
      return pixels ? extractThemeFromPixels(pixels, pixels.length / 4, 1, 'rgba', variant) : null
    }
    const decoded = decodePngPixels(bytes)
    if (!decoded) return null
    return extractThemeFromPixels(decoded.pixels, decoded.width, decoded.height, 'rgba', variant)
  } catch {
    return null
  }
}

export function extractThemeFromGradient(gradient: GradientBackground, variant: ThemeVariant): ExtractedSeeds {
  const pixels = new Uint8Array(gradient.stops.length * 4)
  gradient.stops.forEach((stop, idx) => {
    const rgb = parseHex(stop) ?? [128, 128, 128]
    pixels[idx * 4] = rgb[0]
    pixels[idx * 4 + 1] = rgb[1]
    pixels[idx * 4 + 2] = rgb[2]
    pixels[idx * 4 + 3] = 255
  })
  return extractThemeFromPixels(pixels, gradient.stops.length, 1, 'rgba', variant)
}

export function extractThemeFromLivePreset(preset: LivePresetId, variant: ThemeVariant): ExtractedSeeds {
  const meta = LIVE_PRESETS.find((item) => item.id === preset) ?? LIVE_PRESETS[0]!
  const stops = meta.swatch[variant]
  const pixels = new Uint8Array(stops.length * 4)
  stops.forEach((hex, idx) => {
    const rgb = parseHex(hex) ?? [128, 128, 128]
    pixels[idx * 4] = rgb[0]
    pixels[idx * 4 + 1] = rgb[1]
    pixels[idx * 4 + 2] = rgb[2]
    pixels[idx * 4 + 3] = 255
  })
  return extractThemeFromPixels(pixels, stops.length, 1, 'rgba', variant)
}
