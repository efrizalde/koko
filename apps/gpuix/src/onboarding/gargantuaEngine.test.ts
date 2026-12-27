import { describe, expect, test } from 'bun:test'
import {
  BROLL_LOOP_SEC,
  buildGargantuaGrid,
  buildGargantuaLut,
  computeBackdropGridMetrics,
  renderGargantuaCameraFrame,
  renderGargantuaFrame,
  sampleBannerCamera,
  sampleBrollCamera,
  sampleMorphCamera,
  tetherGlyphs,
  type GargantuaCamera,
} from './gargantuaEngine.ts'

describe('gargantuaEngine', () => {
  test('renders 4 equal-sized aligned layers with no overlapping non-blank cells', () => {
    const lut = buildGargantuaLut({ cols: 60, rows: 18 })
    const layers = renderGargantuaFrame(lut, 0.4)
    expect(layers).toHaveLength(4)

    const split = layers.map((layer) => layer.split('\n'))
    for (const rows of split) {
      expect(rows).toHaveLength(18)
      for (const row of rows) expect(row).toHaveLength(60)
    }

    let litCells = 0
    for (let r = 0; r < 18; r++) {
      for (let c = 0; c < 60; c++) {
        let nonBlank = 0
        for (let t = 0; t < 4; t++) {
          if (split[t]![r]![c] !== '\u00A0') nonBlank++
        }
        expect(nonBlank).toBeLessThanOrEqual(1)
        litCells += nonBlank
      }
    }
    // Must draw a clear black hole silhouette with glyphs across all 4 luminance tiers.
    expect(litCells).toBeGreaterThan(120)
    for (let t = 0; t < 4; t++) {
      expect(layers[t]!.replace(/[\u00A0\n]/g, '').length).toBeGreaterThan(0)
    }
  })

  test('phase advance animates accretion filaments while keeping LUT pure', () => {
    const lut = buildGargantuaLut({ cols: 56, rows: 16 })
    const a = renderGargantuaFrame(lut, 0)
    const b = renderGargantuaFrame(lut, 1.2)
    expect(a.join('|')).not.toBe(b.join('|'))
  })

  test('stays well within the frame budget for an 84x28 grid', () => {
    const lut = buildGargantuaLut({ cols: 84, rows: 28 })
    const start = performance.now()
    for (let i = 0; i < 20; i++) renderGargantuaFrame(lut, i * 0.24)
    const meanMs = (performance.now() - start) / 20
    expect(meanMs).toBeLessThan(8)
  })

  test('tetherGlyphs steps cleanly across ticks', () => {
    expect(tetherGlyphs(0, 4)).toEqual(['·', ':', '-', '='])
    expect(tetherGlyphs(1, 4)).toEqual([':', '-', '=', '+'])
  })

  test('sampleBrollCamera loops continuously with finite bounds across all 4 shots', () => {
    const first = sampleBrollCamera(0)
    const wrapped = sampleBrollCamera(BROLL_LOOP_SEC)
    expect(wrapped.centerX).toBeCloseTo(first.centerX, 5)
    expect(wrapped.centerY).toBeCloseTo(first.centerY, 5)
    expect(wrapped.zoom).toBeCloseTo(first.zoom, 5)

    for (let s = 0; s <= BROLL_LOOP_SEC; s += 0.5) {
      const cam = sampleBrollCamera(s)
      expect(Number.isFinite(cam.centerX)).toBe(true)
      expect(Number.isFinite(cam.centerY)).toBe(true)
      expect(cam.zoom).toBeGreaterThan(0.8)
      expect(cam.swirlMorph).toBe(0)
    }
  })

  test('sampleMorphCamera hits endpoints cleanly and peaks swirl in the middle', () => {
    const from = sampleBrollCamera(0)
    const to: GargantuaCamera = {
      centerX: -0.45,
      centerY: 0.02,
      zoom: 0.22,
      tiltRad: (6 * Math.PI) / 180,
      inclination: 0.06,
      diskSpan: 1.62,
      diskThick: 1.0,
      exposure: 1.0,
      swirlMorph: 0,
    }
    const start = sampleMorphCamera(from, to, 0)
    const mid = sampleMorphCamera(from, to, 0.44)
    const knot = sampleMorphCamera(from, to, 0.46)
    const pop = sampleMorphCamera(from, to, 0.78)
    const end = sampleMorphCamera(from, to, 1)

    expect(start).toEqual(from)
    expect(end).toEqual(to)
    expect(mid.swirlMorph).toBeGreaterThan(0.95)
    expect(knot.zoom).toBeLessThan(to.zoom)
    expect(mid.exposure).toBeGreaterThan(1.4)
    expect(pop.zoom).toBeGreaterThan(to.zoom)
    expect(mid.centerX).toBeCloseTo(to.centerX, 2)
  })

  test('renderGargantuaCameraFrame aligns 4 layers and meets B-roll & core perf budgets', () => {
    const grid = buildGargantuaGrid({ cols: 184, rows: 60, gridAspect: 1.56, stars: true })
    const brollCam = sampleBrollCamera(1.0)
    const layers = renderGargantuaCameraFrame(grid, brollCam, 0.5, true)
    expect(layers).toHaveLength(4)
    for (const layer of layers) {
      const rows = layer.split('\n')
      expect(rows).toHaveLength(60)
      for (const row of rows) expect(row).toHaveLength(184)
    }

    const coreCam: GargantuaCamera = {
      centerX: -0.46,
      centerY: 0.02,
      zoom: 0.22,
      tiltRad: (6 * Math.PI) / 180,
      inclination: 0.06,
      diskSpan: 1.62,
      diskThick: 1.0,
      exposure: 1.0,
      swirlMorph: 0,
    }

    // Warm up JIT once before measuring.
    renderGargantuaCameraFrame(grid, brollCam, 0.2, true)
    renderGargantuaCameraFrame(grid, coreCam, 0.2, false)

    const t0 = performance.now()
    for (let i = 0; i < 15; i++) renderGargantuaCameraFrame(grid, brollCam, i * 0.24, true)
    const brollMeanMs = (performance.now() - t0) / 15
    expect(brollMeanMs).toBeLessThan(12)

    const t1 = performance.now()
    for (let i = 0; i < 20; i++) renderGargantuaCameraFrame(grid, coreCam, i * 0.24, false)
    const coreMeanMs = (performance.now() - t1) / 20
    expect(coreMeanMs).toBeLessThan(4)
  })

  test('sampleBannerCamera stays centered, bounded, and calm across time', () => {
    for (const compact of [false, true]) {
      const seenZooms = new Set<number>()
      for (let s = 0; s <= 24; s += 2) {
        const cam = sampleBannerCamera(s, compact)
        expect(Number.isFinite(cam.centerX)).toBe(true)
        expect(Number.isFinite(cam.centerY)).toBe(true)
        expect(Math.abs(cam.centerX)).toBeLessThanOrEqual(0.04)
        expect(cam.centerY).toBeGreaterThanOrEqual(0.009)
        expect(cam.centerY).toBeLessThanOrEqual(0.051)
        expect(cam.swirlMorph).toBe(0)
        seenZooms.add(Number(cam.zoom.toFixed(4)))
      }
      expect(seenZooms.size).toBeGreaterThan(3)
    }

    const dialog0 = sampleBannerCamera(0, false)
    const compact0 = sampleBannerCamera(0, true)
    expect(dialog0.zoom).toBeGreaterThan(compact0.zoom)
    expect(dialog0.diskSpan).toBeGreaterThan(compact0.diskSpan)
  })

  test('renderGargantuaCameraFrame meets dialog and compact banner perf budgets', () => {
    const dialogGrid = buildGargantuaGrid({ cols: 116, rows: 20, gridAspect: (116 * 8 * 0.602) / (20 * 9.2), stars: true })
    const compactGrid = buildGargantuaGrid({ cols: 74, rows: 17, gridAspect: (74 * 7.5 * 0.602) / (17 * 8.6), stars: true })
    const dialogCam = sampleBannerCamera(0, false)
    const compactCam = sampleBannerCamera(0, true)

    renderGargantuaCameraFrame(dialogGrid, dialogCam, 0.2, true)
    renderGargantuaCameraFrame(compactGrid, compactCam, 0.2, true)

    const t0 = performance.now()
    for (let i = 0; i < 40; i++) renderGargantuaCameraFrame(dialogGrid, dialogCam, i * 0.24, true)
    const dialogMeanMs = (performance.now() - t0) / 40
    expect(dialogMeanMs).toBeLessThan(3)

    const t1 = performance.now()
    for (let i = 0; i < 40; i++) renderGargantuaCameraFrame(compactGrid, compactCam, i * 0.24, true)
    const compactMeanMs = (performance.now() - t1) / 40
    expect(compactMeanMs).toBeLessThan(2)
  })

  test('computeBackdropGridMetrics covers 100% of every desktop and fullscreen viewport within cell budget', () => {
    const viewports = [
      [1280, 800],
      [1440, 900],
      [1920, 1080],
      [1920, 1200],
      [2560, 1440],
      [3440, 1440],
    ] as const
    for (const [w, h] of viewports) {
      const m = computeBackdropGridMetrics(w, h)
      // Must cover edge-to-edge with zero right/bottom clipping.
      expect(m.gridW).toBeGreaterThanOrEqual(w)
      expect(m.gridH).toBeGreaterThanOrEqual(h)
      expect(m.offsetLeft).toBeLessThanOrEqual(0)
      expect(m.offsetTop).toBeLessThanOrEqual(0)
      expect(m.offsetLeft + m.gridW).toBeGreaterThanOrEqual(w - 1)
      expect(m.offsetTop + m.gridH).toBeGreaterThanOrEqual(h - 1)
      // Must stay within ~14k cells so 12.5 fps rendering remains effortless on 2K/4K/ultrawide displays.
      expect(m.cols * m.rows).toBeLessThanOrEqual(14200)
    }
  })
})
