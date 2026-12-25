// Pure math engine for the Interstellar-inspired Gargantua ASCII black hole.
// Supports both the fixed LUT renderer (`buildGargantuaLut` / `renderGargantuaFrame`)
// and the dynamic full-viewport B-roll + gravitational morph renderer
// (`buildGargantuaGrid` / `sampleBrollCamera` / `sampleMorphCamera` / `renderGargantuaCameraFrame`).
// Every frame buckets glyphs into 4 NBSP-aligned monospace strings (4 <text> layers total).

export const GARGANTUA_RAMP = ' .:-=+*#%@'
export const GARGANTUA_TICK_MS = 80 // 12.5 fps cinema cadence
export const GARGANTUA_MORPH_TICK_MS = 32 // ~31 fps during Hero <-> Agents gravitational snap
export const GARGANTUA_PHASE_STEP = 0.24

/** Monospace advance width ratio for `FONT_MONO` on GPUIX (tuned live against Orbital Capture). */
export const MONO_ADVANCE_RATIO = 0.602

export interface BackdropGridMetrics {
  fontSize: number
  lineHeight: number
  cellW: number
  cols: number
  rows: number
  gridW: number
  gridH: number
  gridAspect: number
  offsetLeft: number
  offsetTop: number
}

/**
 * Compute full-bleed monospace grid metrics for any window size.
 * Scales fontSize smoothly on large monitors so the grid always covers 100% of
 * (width, height) while staying near ~196 cols × ~68 rows (~11–13k cells max).
 */
export function computeBackdropGridMetrics(width: number, height: number): BackdropGridMetrics {
  const safeW = Math.max(320, width)
  const safeH = Math.max(240, height)
  const baseFont = safeW < 1040 ? 11 : 13
  const minFontForW = safeW / (196 * MONO_ADVANCE_RATIO)
  const minFontForH = safeH / (68 * 1.17)
  const fontSize = Math.max(baseFont, Math.ceil(Math.max(minFontForW, minFontForH) * 2) / 2)
  const lineHeight = Math.round(fontSize * 1.17 * 10) / 10
  const cellW = fontSize * MONO_ADVANCE_RATIO
  const cols = Math.ceil(safeW / cellW) + 2
  const rows = Math.ceil(safeH / lineHeight) + 1
  const gridW = cols * cellW
  const gridH = rows * lineHeight
  const gridAspect = gridW / gridH
  const offsetLeft = Math.round((safeW - gridW) / 2)
  const offsetTop = Math.round((safeH - gridH) / 2)
  return { fontSize, lineHeight, cellW, cols, rows, gridW, gridH, gridAspect, offsetLeft, offsetTop }
}

/** 4 luminance tiers from faint outer dust (0) to hot photon-ring core (3). */
export const GARGANTUA_PALETTE = {
  dark: ['#3C403A', '#869472', '#D8F795', '#FFFDF5'] as const,
  light: ['#BDBCB4', '#747E66', '#526D28', '#141414'] as const,
} as const

export type GargantuaLayers = readonly [string, string, string, string]

export interface GargantuaLut {
  readonly cols: number
  readonly rows: number
  readonly count: number
  readonly u: Float32Array
  readonly vFront: Float32Array
  readonly rad: Float32Array
  readonly ang: Float32Array
  readonly rTop: Float32Array
  readonly rBot: Float32Array
  readonly frontBase: Float32Array
  readonly photonBase: Float32Array
  readonly topArchBase: Float32Array
  readonly botArchBase: Float32Array
  readonly veilBase: Float32Array
  readonly backDoppler: Float32Array
  readonly starVal: Float32Array
}

export interface GargantuaOptions {
  cols: number
  rows: number
  tiltDeg?: number
  stars?: boolean
}

export interface GargantuaCamera {
  /** Horizontal center offset in normalized grid coordinates (`0` is center). */
  centerX: number
  /** Vertical center offset in normalized grid coordinates (`0` is center, negative is up). */
  centerY: number
  /** Scale multiplier (`~1.1–1.9` fills the viewport; `~0.22` fits the Orbital Capture core). */
  zoom: number
  /** Camera roll angle in radians. */
  tiltRad: number
  /** Vertical viewing inclination (`0` edge-on, `+` high polar flyover, `-` under-disk). */
  inclination: number
  /** Accretion disk horizontal span half-width. */
  diskSpan: number
  /** Accretion disk thickness multiplier. */
  diskThick: number
  /** Overall brightness multiplier. */
  exposure: number
  /** Gravitational vortex swirl amount (`0` crisp Gargantua, `1` peak singularity knot). */
  swirlMorph: number
}

export interface GargantuaGrid {
  readonly cols: number
  readonly rows: number
  readonly count: number
  readonly gridAspect: number
  readonly sx: Float32Array
  readonly sy: Float32Array
  readonly starVal: Float32Array
}

export interface GargantuaGridOptions {
  cols: number
  rows: number
  gridAspect?: number
  stars?: boolean
}

const clamp = (value: number, lo: number, hi: number) => (value < lo ? lo : value > hi ? hi : value)
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const easeOutCubic = (t: number) => 1 - (1 - t) * (1 - t) * (1 - t)
const easeInCubic = (t: number) => t * t * t
const easeOutBack = (t: number, overshoot = 1.45) => {
  const c3 = overshoot + 1
  const x = t - 1
  return 1 + c3 * x * x * x + overshoot * x * x
}

const DEG = Math.PI / 180

interface BrollShot {
  readonly name: string
  readonly start: GargantuaCamera
  readonly end: GargantuaCamera
}

const SHOT_HOLD_SEC = 5.5
const SHOT_SWEEP_SEC = 1.8
export const BROLL_SHOT_STRIDE_SEC = SHOT_HOLD_SEC + SHOT_SWEEP_SEC

/** 4 Interstellar B-roll angles looping seamlessly across the full viewport. */
export const BROLL_SHOTS: readonly BrollShot[] = [
  {
    name: 'imax-horizon',
    start: {
      centerX: -0.05,
      centerY: -0.14,
      zoom: 1.32,
      tiltRad: 10 * DEG,
      inclination: 0.08,
      diskSpan: 1.75,
      diskThick: 1.08,
      exposure: 1.0,
      swirlMorph: 0,
    },
    end: {
      centerX: 0.04,
      centerY: -0.10,
      zoom: 1.44,
      tiltRad: 6 * DEG,
      inclination: 0.14,
      diskSpan: 1.75,
      diskThick: 1.08,
      exposure: 1.0,
      swirlMorph: 0,
    },
  },
  {
    name: 'limb-grazing',
    start: {
      centerX: 0.56,
      centerY: -0.04,
      zoom: 1.88,
      tiltRad: -9 * DEG,
      inclination: 0.03,
      diskSpan: 1.85,
      diskThick: 1.15,
      exposure: 1.02,
      swirlMorph: 0,
    },
    end: {
      centerX: 0.42,
      centerY: -0.10,
      zoom: 1.74,
      tiltRad: -6 * DEG,
      inclination: 0.08,
      diskSpan: 1.85,
      diskThick: 1.15,
      exposure: 1.02,
      swirlMorph: 0,
    },
  },
  {
    name: 'high-polar',
    start: {
      centerX: -0.02,
      centerY: -0.16,
      zoom: 1.10,
      tiltRad: 15 * DEG,
      inclination: 0.36,
      diskSpan: 1.65,
      diskThick: 1.0,
      exposure: 0.98,
      swirlMorph: 0,
    },
    end: {
      centerX: 0.03,
      centerY: -0.12,
      zoom: 1.22,
      tiltRad: 11 * DEG,
      inclination: 0.28,
      diskSpan: 1.65,
      diskThick: 1.0,
      exposure: 0.98,
      swirlMorph: 0,
    },
  },
  {
    name: 'under-disk',
    start: {
      centerX: -0.32,
      centerY: 0.14,
      zoom: 1.52,
      tiltRad: -12 * DEG,
      inclination: -0.24,
      diskSpan: 1.75,
      diskThick: 1.05,
      exposure: 0.98,
      swirlMorph: 0,
    },
    end: {
      centerX: -0.16,
      centerY: 0.04,
      zoom: 1.40,
      tiltRad: -8 * DEG,
      inclination: -0.15,
      diskSpan: 1.75,
      diskThick: 1.05,
      exposure: 0.98,
      swirlMorph: 0,
    },
  },
] as const

export const BROLL_LOOP_SEC = BROLL_SHOTS.length * BROLL_SHOT_STRIDE_SEC

function lerpCamera(a: GargantuaCamera, b: GargantuaCamera, t: number): GargantuaCamera {
  return {
    centerX: lerp(a.centerX, b.centerX, t),
    centerY: lerp(a.centerY, b.centerY, t),
    zoom: lerp(a.zoom, b.zoom, t),
    tiltRad: lerp(a.tiltRad, b.tiltRad, t),
    inclination: lerp(a.inclination, b.inclination, t),
    diskSpan: lerp(a.diskSpan, b.diskSpan, t),
    diskThick: lerp(a.diskThick, b.diskThick, t),
    exposure: lerp(a.exposure, b.exposure, t),
    swirlMorph: lerp(a.swirlMorph, b.swirlMorph, t),
  }
}

/** Sample the continuous 4-shot Interstellar B-roll camera at `elapsedSec`. */
export function sampleBrollCamera(elapsedSec: number): GargantuaCamera {
  const safe = Number.isFinite(elapsedSec) ? elapsedSec : 0
  const mod = ((safe % BROLL_LOOP_SEC) + BROLL_LOOP_SEC) % BROLL_LOOP_SEC
  const idx = Math.floor(mod / BROLL_SHOT_STRIDE_SEC) % BROLL_SHOTS.length
  const local = mod - idx * BROLL_SHOT_STRIDE_SEC
  const shot = BROLL_SHOTS[idx]!
  if (local <= SHOT_HOLD_SEC) {
    return lerpCamera(shot.start, shot.end, clamp(local / SHOT_HOLD_SEC, 0, 1))
  }
  const next = BROLL_SHOTS[(idx + 1) % BROLL_SHOTS.length]!
  const sweepT = easeInOutCubic(clamp((local - SHOT_HOLD_SEC) / SHOT_SWEEP_SEC, 0, 1))
  return lerpCamera(shot.end, next.start, sweepT)
}

/** Sample the calm ~18 s breathing camera for compact and dialog banners. */
export function sampleBannerCamera(elapsedSec: number, compact = false): GargantuaCamera {
  const safe = Number.isFinite(elapsedSec) ? elapsedSec : 0
  const w1 = Math.sin(safe * 0.34)
  const w2 = Math.cos(safe * 0.22)
  return {
    centerX: w1 * 0.035,
    centerY: 0.03 + w2 * 0.02,
    zoom: (compact ? 1.24 : 1.38) + w1 * 0.035,
    tiltRad: (7 + w2 * 2.2) * DEG,
    inclination: 0.08 + w1 * 0.04,
    diskSpan: compact ? 1.75 : 2.05,
    diskThick: 1.12,
    exposure: 1.02,
    swirlMorph: 0,
  }
}

/**
 * Sample the high-velocity two-beat gravitational whip-collapse between `from` and `to`:
 * - Beat 1 (0 -> 0.46): snaps center rapidly onto `to`, accelerates swirl to 1.0, contracts to tight singularity knot with exposure flash.
 * - Beat 2 (0.46 -> 1.0): holds center locked on `to`, unwinds swirl cleanly with quintic decay, and pops zoom open via elastic overshoot.
 */
export function sampleMorphCamera(from: GargantuaCamera, to: GargantuaCamera, rawT: number): GargantuaCamera {
  const t = clamp(rawT, 0, 1)
  if (t <= 0) return { ...from }
  if (t >= 1) return { ...to }

  const knotZoom = Math.min(from.zoom, to.zoom) * 0.66
  const peakExposure = Math.max(to.exposure, 1.48)

  if (t <= 0.46) {
    const k = t / 0.46
    const centerEase = easeOutCubic(k)
    const collapseEase = easeInCubic(k * 0.72 + Math.min(1, k) * 0.28)
    const swirlEase = Math.sin((Math.PI / 2) * clamp(t / 0.44, 0, 1))
    const shapeEase = easeInOutCubic(k * 0.65)
    return {
      centerX: lerp(from.centerX, to.centerX, centerEase),
      centerY: lerp(from.centerY, to.centerY, centerEase),
      zoom: lerp(from.zoom, knotZoom, collapseEase),
      tiltRad: lerp(from.tiltRad, to.tiltRad, shapeEase),
      inclination: lerp(from.inclination, to.inclination, shapeEase),
      diskSpan: lerp(from.diskSpan, to.diskSpan, shapeEase),
      diskThick: lerp(from.diskThick, to.diskThick, shapeEase),
      exposure: lerp(from.exposure, peakExposure, swirlEase),
      swirlMorph: clamp(swirlEase, 0, 1),
    }
  }

  const k = (t - 0.46) / 0.54
  const unwindLeft = Math.max(0, 1 - k / 0.78)
  const swirlMorph = unwindLeft * unwindLeft * unwindLeft
  const zoomPop = easeOutBack(k, 1.45)
  const shapeEase = easeInOutCubic(0.32 + k * 0.68)
  const flashFade = easeOutCubic(clamp(k / 0.7, 0, 1))
  return {
    centerX: to.centerX,
    centerY: to.centerY,
    zoom: lerp(knotZoom, to.zoom, zoomPop),
    tiltRad: lerp(from.tiltRad, to.tiltRad, shapeEase),
    inclination: lerp(from.inclination, to.inclination, shapeEase),
    diskSpan: lerp(from.diskSpan, to.diskSpan, shapeEase),
    diskThick: lerp(from.diskThick, to.diskThick, shapeEase),
    exposure: lerp(peakExposure, to.exposure, flashFade),
    swirlMorph: clamp(swirlMorph, 0, 1),
  }
}

/** Precompute screen-space coordinates and sparse stars once per grid resize. */
export function buildGargantuaGrid({ cols, rows, gridAspect, stars = true }: GargantuaGridOptions): GargantuaGrid {
  const safeCols = Math.max(1, cols | 0)
  const safeRows = Math.max(1, rows | 0)
  const count = safeCols * safeRows
  const aspect = gridAspect ?? safeCols / (safeRows * 2.04)
  const sx = new Float32Array(count)
  const sy = new Float32Array(count)
  const starVal = new Float32Array(count)

  for (let r = 0; r < safeRows; r++) {
    const y = ((r + 0.5) / safeRows - 0.5) * 2.0
    const rowBase = r * safeCols
    for (let c = 0; c < safeCols; c++) {
      const idx = rowBase + c
      sx[idx] = ((c + 0.5) / safeCols - 0.5) * 2.0 * aspect
      sy[idx] = y
      if (stars) {
        const hash = ((c * 73856093) ^ (r * 19349663) ^ 4219) & 0xffff
        if (hash % 211 === 0) starVal[idx] = hash % 5 === 0 ? 0.16 : 0.115
      }
    }
  }

  return { cols: safeCols, rows: safeRows, count, gridAspect: aspect, sx, sy, starVal }
}

/** Build the reusable per-cell lensing lookup table once for a given grid size. */
export function buildGargantuaLut({ cols, rows, tiltDeg = 6.0, stars = true }: GargantuaOptions): GargantuaLut {
  const count = cols * rows
  const uArr = new Float32Array(count)
  const vFrontArr = new Float32Array(count)
  const radArr = new Float32Array(count)
  const angArr = new Float32Array(count)
  const rTopArr = new Float32Array(count)
  const rBotArr = new Float32Array(count)
  const frontBase = new Float32Array(count)
  const photonBase = new Float32Array(count)
  const topArchBase = new Float32Array(count)
  const botArchBase = new Float32Array(count)
  const veilBase = new Float32Array(count)
  const backDoppler = new Float32Array(count)
  const starVal = new Float32Array(count)

  const tilt = tiltDeg * DEG
  const ct = Math.cos(tilt)
  const st = Math.sin(tilt)
  const aspect = cols / (rows * 2.04)
  const rs = 0.345

  for (let r = 0; r < rows; r++) {
    const ny = ((r + 0.5) / rows - 0.5) * 2.0
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c
      const nx = ((c + 0.5) / cols - 0.5) * 2.0 * aspect
      const u = nx * ct + ny * st
      const v = -nx * st + ny * ct
      const rad = Math.hypot(u, v)
      const ang = Math.atan2(v, u)

      uArr[idx] = u
      radArr[idx] = rad
      angArr[idx] = ang

      // Relativistic Doppler beaming: approaching left limb burns hotter and denser.
      const doppler = 1.0 + 0.46 * clamp(-u / 0.85, -0.48, 1.0)
      const vFront = v - 0.04 * Math.exp(-(u * u) / 0.36)
      vFrontArr[idx] = vFront

      const absU = Math.abs(u)
      const diskThick = 0.044 + 0.036 * Math.min(1.4, absU)
      const radialEnv = Math.exp(-Math.pow(absU / 1.62, 2.35))
      const isco = 1.0 + 0.38 * Math.exp(-Math.pow((absU - 0.42) / 0.18, 2))
      frontBase[idx] = Math.exp(-Math.pow(vFront / diskThick, 2)) * radialEnv * isco * doppler * 1.14

      if (rad >= rs) {
        photonBase[idx] = Math.exp(-Math.pow((rad - (rs + 0.022)) / 0.033, 2))
        if (v < 0.1) {
          const rTop = Math.hypot(u * 0.9, (v + 0.045) * 1.02)
          const archW = 0.118 * (1.0 + 0.25 * Math.exp(-(u * u) / 0.3))
          rTopArr[idx] = rTop
          topArchBase[idx] = Math.exp(-Math.pow((rTop - 0.47) / archW, 2)) * 0.96
        }
        if (v > -0.05) {
          const rBot = Math.hypot(u * 0.94, (v - 0.035) * 1.12)
          rBotArr[idx] = rBot
          botArchBase[idx] = Math.exp(-Math.pow((rBot - 0.43) / 0.08, 2)) * 0.7
        }
        veilBase[idx] = Math.exp(-Math.pow((rad - 0.56) / 0.32, 2)) * Math.exp(-Math.pow(v / 0.35, 2)) * 0.24
        backDoppler[idx] = 0.78 + 0.28 * clamp(-u / 0.9, -0.4, 1.0)
      }

      if (stars && rad > 0.82) {
        const hash = ((c * 73856093) ^ (r * 19349663) ^ 4219) & 0xffff
        if (hash % 137 === 0) starVal[idx] = hash % 3 === 0 ? 0.15 : 0.11
      }
    }
  }

  return {
    cols,
    rows,
    count,
    u: uArr,
    vFront: vFrontArr,
    rad: radArr,
    ang: angArr,
    rTop: rTopArr,
    rBot: rBotArr,
    frontBase,
    photonBase,
    topArchBase,
    botArchBase,
    veilBase,
    backDoppler,
    starVal,
  }
}

const NBSP = '\u00A0'
const RS = 0.345
const RAMP_MAX = GARGANTUA_RAMP.length - 1

/**
 * Evaluate one dynamic camera frame (used by the Hero B-roll and the Hero <-> Agents morph).
 * Uses a squared-radius early exit and avoids `Math.pow` inside the inner loop.
 */
export function renderGargantuaCameraFrame(
  grid: GargantuaGrid,
  camera: GargantuaCamera,
  phase: number,
  showStars = true,
): GargantuaLayers {
  const { cols, rows, sx, sy, starVal } = grid
  const lines0 = new Array<string>(rows)
  const lines1 = new Array<string>(rows)
  const lines2 = new Array<string>(rows)
  const lines3 = new Array<string>(rows)

  const invZoom = 1 / Math.max(0.05, camera.zoom)
  const ct = Math.cos(camera.tiltRad)
  const st = Math.sin(camera.tiltRad)
  const cx = camera.centerX
  const cy = camera.centerY
  const inc = camera.inclination
  const absInc = inc < 0 ? -inc : inc
  const incCurve = inc * 0.42
  const diskSpan = Math.max(0.8, camera.diskSpan)
  const invDiskSpan = 1 / diskSpan
  const diskThickMul = Math.max(0.4, camera.diskThick)
  const exposure = Math.max(0.2, camera.exposure)
  const swirl = clamp(camera.swirlMorph, 0, 1)
  const hasSwirl = swirl > 0.002
  const hasInclinedPlane = absInc > 0.08
  const planeBlend = hasInclinedPlane ? clamp((absInc - 0.08) / 0.28, 0, 1) * 0.65 : 0
  const invPlaneY = 1 / Math.max(0.16, absInc * 0.92 + 0.14)
  const topBias = clamp(1.0 + inc * 0.72, 0.58, 1.38)
  const botBias = clamp(1.0 - inc * 0.85, 0.56, 1.36)

  const maxR = diskSpan + 0.55
  const maxR2 = maxR * maxR

  const p24 = phase * 2.4
  const p39 = phase * 3.9
  const p16 = phase * 1.6
  const p18 = phase * 1.8
  const p45 = phase * 4.5
  const swirlPinch = 1 + 0.35 * swirl
  const swirlSpin = swirl * 1.4

  for (let r = 0; r < rows; r++) {
    let s0 = ''
    let s1 = ''
    let s2 = ''
    let s3 = ''
    const base = r * cols
    for (let c = 0; c < cols; c++) {
      const i = base + c
      const dx = (sx[i]! - cx) * invZoom
      const dy = (sy[i]! - cy) * invZoom
      const r2 = dx * dx + dy * dy

      if (r2 > maxR2) {
        const sv = showStars ? starVal[i]! : 0
        if (sv >= 0.085) {
          const gi = Math.min(RAMP_MAX, (sv * RAMP_MAX + 0.35) | 0)
          const ch = GARGANTUA_RAMP[gi]!
          if (ch !== ' ') {
            s0 += ch; s1 += NBSP; s2 += NBSP; s3 += NBSP
            continue
          }
        }
        s0 += NBSP; s1 += NBSP; s2 += NBSP; s3 += NBSP
        continue
      }

      let u = dx * ct + dy * st
      let v = -dx * st + dy * ct
      let rad = Math.sqrt(r2)
      let ang = Math.atan2(v, u)

      let vortexBoost = 0
      if (hasSwirl) {
        const twist = swirl * (4.6 / (rad + 0.34)) + swirlSpin
        const twC = Math.cos(twist)
        const twS = Math.sin(twist)
        const su = (u * twC - v * twS) * swirlPinch
        const sv = (u * twS + v * twC) * swirlPinch
        u = su
        v = sv
        rad = rad * swirlPinch
        ang = Math.atan2(v, u)
        const ringDelta = (rad - (0.38 + 0.14 * (1 - swirl))) / 0.14
        const armWave = 0.65 + 0.35 * Math.sin(ang * 3.0 - rad * 9.0 + p45)
        vortexBoost = swirl * 1.05 * Math.exp(-ringDelta * ringDelta) * armWave
      }

      const absU = u < 0 ? -u : u
      const uNorm = absU * invDiskSpan
      const u2 = u * u
      const arcShift = (0.04 + incCurve * 0.16) * Math.exp(-u2 * 2.78)
      const vFront = v - arcShift

      const diskThick = (0.044 + 0.036 * (absU < 1.4 ? absU : 1.4)) * diskThickMul
      const invThick = 1 / diskThick
      const vd = vFront * invThick
      const radialEnv = Math.exp(-uNorm * uNorm * (0.72 + 0.46 * uNorm))
      const iscoD = (absU - 0.42) * 5.5556
      const isco = 1.0 + 0.38 * Math.exp(-iscoD * iscoD)
      const doppler = 1.0 + 0.46 * clamp(-u * 1.1765, -0.48, 1.0)
      let fb = Math.exp(-vd * vd) * radialEnv * isco * doppler * 1.14

      if (hasInclinedPlane) {
        const er = Math.sqrt(uNorm * uNorm + (v * invPlaneY * invDiskSpan) * (v * invPlaneY * invDiskSpan))
        const ringD = (er - 0.62) / 0.28
        const inclinedDisk = Math.exp(-ringD * ringD) * (er > 0.22 ? 1 : er * 4.5) * doppler * planeBlend
        if (inclinedDisk > fb) fb = inclinedDisk
      }

      let frontVal = 0
      if (fb > 0.03) {
        const swirl1 = 0.74 + 0.26 * Math.sin(u * 8.5 - p24 + 1.8 * Math.sin(vFront * 14.0))
        const swirl2 = 0.84 + 0.16 * Math.cos(u * 15.5 - p39 + absU * 3.2)
        frontVal = fb * swirl1 * swirl2
      }

      let val: number
      if (rad < RS) {
        val = frontVal * 0.96 + vortexBoost * 0.55
      } else {
        const pDelta = (rad - (RS + 0.022)) / 0.033
        const pb = Math.exp(-pDelta * pDelta)
        let backVal = 0

        const vRad = (rad - 0.56) * 3.125
        const vY = v * 2.857
        const vb = Math.exp(-vRad * vRad) * Math.exp(-vY * vY) * 0.24
        backVal = vb

        if (pb > 0.02) {
          const p = pb * (0.88 + 0.12 * Math.sin(ang * 3.0 + p16))
          if (p > backVal) backVal = p
        }
        if (v < 0.12) {
          const rTop = Math.sqrt(u * 0.9 * (u * 0.9) + (v + 0.045) * 1.02 * ((v + 0.045) * 1.02))
          const archW = 0.118 * (1.0 + 0.25 * Math.exp(-u2 * 3.333))
          const tDelta = (rTop - 0.47) / archW
          const tb = Math.exp(-tDelta * tDelta) * 0.96 * topBias
          if (tb > 0.02) {
            const ta = tb * (0.78 + 0.22 * Math.sin(ang * 5.0 + rTop * 13.0 + p18))
            if (ta > backVal) backVal = ta
          }
        }
        if (v > -0.06) {
          const rBot = Math.sqrt(u * 0.94 * (u * 0.94) + (v - 0.035) * 1.12 * ((v - 0.035) * 1.12))
          const bDelta = (rBot - 0.43) * 12.5
          const bb = Math.exp(-bDelta * bDelta) * 0.7 * botBias
          if (bb > 0.02) {
            const ba = bb * (0.78 + 0.22 * Math.cos(ang * 4.0 - rBot * 11.0 + p16))
            if (ba > backVal) backVal = ba
          }
        }

        backVal *= 0.78 + 0.28 * clamp(-u * 1.111, -0.4, 1.0)
        const hi = frontVal > backVal ? frontVal : backVal
        const lo = frontVal > backVal ? backVal : frontVal
        val = hi + 0.16 * lo + vortexBoost
      }

      val *= exposure
      if (val < 0.06 && showStars && rad > 0.78 && starVal[i]! > 0) val = starVal[i]!
      if (val < 0.085) {
        s0 += NBSP; s1 += NBSP; s2 += NBSP; s3 += NBSP
        continue
      }
      if (val > 1) val = 1
      const glyphIndex = Math.min(RAMP_MAX, (val * RAMP_MAX + 0.35) | 0)
      const ch = GARGANTUA_RAMP[glyphIndex]!
      if (ch === ' ') {
        s0 += NBSP; s1 += NBSP; s2 += NBSP; s3 += NBSP
        continue
      }
      if (val >= 0.76) {
        s0 += NBSP; s1 += NBSP; s2 += NBSP; s3 += ch
      } else if (val >= 0.46) {
        s0 += NBSP; s1 += NBSP; s2 += ch; s3 += NBSP
      } else if (val >= 0.22) {
        s0 += NBSP; s1 += ch; s2 += NBSP; s3 += NBSP
      } else {
        s0 += ch; s1 += NBSP; s2 += NBSP; s3 += NBSP
      }
    }
    lines0[r] = s0
    lines1[r] = s1
    lines2[r] = s2
    lines3[r] = s3
  }

  return [lines0.join('\n'), lines1.join('\n'), lines2.join('\n'), lines3.join('\n')]
}

/**
 * Evaluate one animation frame into 4 aligned monospace strings (one per color tier).
 * Uses NBSP so GPUIX never collapses leading spaces or blank top rows across tiers.
 */
export function renderGargantuaFrame(lut: GargantuaLut, phase: number): GargantuaLayers {
  const { cols, rows, u, vFront, rad, ang, rTop, rBot, frontBase, photonBase, topArchBase, botArchBase, veilBase, backDoppler, starVal } = lut
  const lines0 = new Array<string>(rows)
  const lines1 = new Array<string>(rows)
  const lines2 = new Array<string>(rows)
  const lines3 = new Array<string>(rows)

  const p24 = phase * 2.4
  const p39 = phase * 3.9
  const p16 = phase * 1.6
  const p18 = phase * 1.8

  for (let r = 0; r < rows; r++) {
    let s0 = ''
    let s1 = ''
    let s2 = ''
    let s3 = ''
    const base = r * cols
    for (let c = 0; c < cols; c++) {
      const i = base + c
      const fb = frontBase[i]!
      let frontVal = 0
      if (fb > 0.03) {
        const ui = u[i]!
        const swirl1 = 0.74 + 0.26 * Math.sin(ui * 8.5 - p24 + 1.8 * Math.sin(vFront[i]! * 14.0))
        const swirl2 = 0.84 + 0.16 * Math.cos(ui * 15.5 - p39 + Math.abs(ui) * 3.2)
        frontVal = fb * swirl1 * swirl2
      }

      let val: number
      if (rad[i]! < RS) {
        val = frontVal * 0.96
      } else {
        const pb = photonBase[i]!
        const tb = topArchBase[i]!
        const bb = botArchBase[i]!
        const vb = veilBase[i]!
        let backVal = vb
        if (pb > 0.02 || tb > 0.02 || bb > 0.02) {
          const a = ang[i]!
          if (pb > 0.02) {
            const p = pb * (0.88 + 0.12 * Math.sin(a * 3.0 + p16))
            if (p > backVal) backVal = p
          }
          if (tb > 0.02) {
            const ta = tb * (0.78 + 0.22 * Math.sin(a * 5.0 + rTop[i]! * 13.0 + p18))
            if (ta > backVal) backVal = ta
          }
          if (bb > 0.02) {
            const ba = bb * (0.78 + 0.22 * Math.cos(a * 4.0 - rBot[i]! * 11.0 + p16))
            if (ba > backVal) backVal = ba
          }
        }
        backVal *= backDoppler[i]!
        const hi = frontVal > backVal ? frontVal : backVal
        const lo = frontVal > backVal ? backVal : frontVal
        val = hi + 0.16 * lo
      }

      if (val < 0.06 && starVal[i]! > 0) val = starVal[i]!
      if (val < 0.085) {
        s0 += NBSP
        s1 += NBSP
        s2 += NBSP
        s3 += NBSP
        continue
      }
      if (val > 1) val = 1
      const glyphIndex = Math.min(RAMP_MAX, (val * RAMP_MAX + 0.35) | 0)
      const ch = GARGANTUA_RAMP[glyphIndex]!
      if (ch === ' ') {
        s0 += NBSP
        s1 += NBSP
        s2 += NBSP
        s3 += NBSP
        continue
      }
      if (val >= 0.76) {
        s0 += NBSP; s1 += NBSP; s2 += NBSP; s3 += ch
      } else if (val >= 0.46) {
        s0 += NBSP; s1 += NBSP; s2 += ch; s3 += NBSP
      } else if (val >= 0.22) {
        s0 += NBSP; s1 += ch; s2 += NBSP; s3 += NBSP
      } else {
        s0 += ch; s1 += NBSP; s2 += NBSP; s3 += NBSP
      }
    }
    lines0[r] = s0
    lines1[r] = s1
    lines2[r] = s2
    lines3[r] = s3
  }

  return [lines0.join('\n'), lines1.join('\n'), lines2.join('\n'), lines3.join('\n')]
}

const STREAM = ['·', ':', '-', '=', '+'] as const

/** Animated stepped ASCII stream glyphs flowing inward along an orbital tether. */
export function tetherGlyphs(tick: number, count: number): string[] {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    out.push(STREAM[(i + tick) % STREAM.length]!)
  }
  return out
}
