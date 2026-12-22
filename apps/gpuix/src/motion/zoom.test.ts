import { expect, test } from 'bun:test'
import { clampAxis, fitView, isActual, isFit, limits, MAX_ACTUAL, panBy, percent, resolveView, stepZoom, toggleZoom, wheelFactor, zoomAt } from './zoom.ts'

const viewport = { width: 1000, height: 700 }

test('a normal image fits the viewport, never upscaled, centred', () => {
  const lim = limits({ width: 3240, height: 2594 }, viewport, 2)
  expect(lim.fit).toBeCloseTo(700 / 2594)
  const view = fitView({ width: 3240, height: 2594 }, viewport, lim)
  expect(view.y).toBe(0)
  expect(view.x).toBeCloseTo((1000 - 3240 * lim.fit) / 2)
  // A small image keeps its size and sits in the middle.
  const small = limits({ width: 200, height: 100 }, viewport)
  expect(small.fit).toBe(1)
  expect(fitView({ width: 200, height: 100 }, viewport, small)).toEqual({ z: 1, x: 400, y: 300 })
})

test('a very tall or very wide image opens whole and centred: nothing is cut off', () => {
  const tall = { width: 1620, height: 3240 }
  const lt = limits(tall, viewport, 2)
  expect(lt.fit).toBeCloseTo(700 / 3240)
  const vt = fitView(tall, viewport, lt)
  expect(vt.y).toBe(0)
  expect(vt.x).toBeCloseTo((1000 - 1620 * lt.fit) / 2)
  // A wide screenshot shows its right edge too: no sideways scroll to reach it.
  const wide = { width: 4000, height: 600 }
  const lw = limits(wide, viewport, 2)
  expect(lw.fit).toBeCloseTo(1000 / 4000)
  const vw = fitView(wide, viewport, lw)
  expect(vw.x).toBe(0)
  expect(vw.y).toBeCloseTo((700 - 600 * lw.fit) / 2)
  // `pad` keeps room around the fitted picture.
  const padded = limits(wide, viewport, 2, undefined, 24)
  expect(padded.fit).toBeCloseTo((1000 - 48) / 4000)
  expect(fitView(wide, viewport, padded).x).toBeCloseTo(24)
})

test('100% is actual device pixels and the range runs from fit to 800%', () => {
  const image = { width: 3240, height: 2594 }
  const lim = limits(image, viewport, 2)
  expect(lim.actual).toBe(0.5)
  expect(lim.max).toBe(0.5 * MAX_ACTUAL)
  expect(percent({ z: 0.5, x: 0, y: 0 }, lim)).toBe(100)
  expect(percent(fitView(image, viewport, lim), lim)).toBe(54)
  // An image smaller than 100%'s fit can still be viewed at 100%.
  const tiny = limits({ width: 300, height: 200 }, viewport, 2)
  expect(tiny.min).toBe(0.5)
  expect(tiny.fit).toBe(1)
})

test('zooming keeps the point under the pointer still', () => {
  const image = { width: 3240, height: 2594 }
  const lim = limits(image, viewport, 2)
  const start = fitView(image, viewport, lim)
  const anchor = { x: 600, y: 200 }
  // The image pixel under the anchor before and after.
  const before = { x: (anchor.x - start.x) / start.z, y: (anchor.y - start.y) / start.z }
  const next = zoomAt(start, 0.5, anchor, image, viewport, lim)
  expect(next.z).toBe(0.5)
  expect((anchor.x - next.x) / next.z).toBeCloseTo(before.x)
  expect((anchor.y - next.y) / next.z).toBeCloseTo(before.y)
})

test('a zoomed view stays inside the image edges, and an axis smaller than the viewport is centred', () => {
  const image = { width: 3240, height: 2594 }
  const lim = limits(image, viewport, 2)
  const zoomed = zoomAt(fitView(image, viewport, lim), 1, { x: 0, y: 0 }, image, viewport, lim)
  // Panning far right/down cannot pull the corner away, and far left/up stops at the opposite edge.
  expect(panBy(zoomed, 99999, 99999, image, viewport, lim)).toMatchObject({ x: 0, y: 0 })
  const far = panBy(zoomed, -99999, -99999, image, viewport, lim)
  expect(far.x).toBe(1000 - 3240)
  expect(far.y).toBe(700 - 2594)
  // Zoom out past the viewport size: centred again.
  expect(clampAxis(-50, 400, 1000)).toBe(300)
  expect(clampAxis(-50, 1400, 1000)).toBe(-50)
  expect(clampAxis(50, 1400, 1000)).toBe(0)
  expect(clampAxis(-900, 1400, 1000)).toBe(-400)
})

test('zoom is clamped to the range', () => {
  const image = { width: 3240, height: 2594 }
  const lim = limits(image, viewport, 2)
  const view = fitView(image, viewport, lim)
  expect(zoomAt(view, 100, { x: 500, y: 350 }, image, viewport, lim).z).toBe(lim.max)
  expect(zoomAt(view, 0.0001, { x: 500, y: 350 }, image, viewport, lim).z).toBe(lim.min)
})

test('steps land exactly on 100% and on fit when they would cross them', () => {
  const lim = limits({ width: 3240, height: 2594 }, viewport, 2)
  // fit is 0.27, actual 0.5: one step from fit is 0.3375, a second 0.42, a third crosses 0.5.
  let z = lim.fit
  const seen: number[] = []
  for (let i = 0; i < 4; i++) { z = stepZoom(z, 1, lim); seen.push(z) }
  expect(seen).toContain(lim.actual)
  expect(seen.indexOf(lim.actual)).toBe(2)
  // Out again from beyond 100% stops at 100%, then at fit.
  expect(stepZoom(0.55, -1, lim)).toBe(lim.actual)
  expect(stepZoom(0.3, -1, lim)).toBe(lim.fit)
  // The ends hold.
  expect(stepZoom(lim.fit, -1, lim)).toBe(lim.fit)
  expect(stepZoom(lim.max, 1, lim)).toBe(lim.max)
})

test('the toggle goes to actual pixels and back to fit', () => {
  const image = { width: 3240, height: 2594 }
  const lim = limits(image, viewport, 2)
  const fit = fitView(image, viewport, lim)
  expect(isFit(fit, lim)).toBe(true)
  expect(toggleZoom(fit, lim)).toBe(lim.actual)
  const actual = zoomAt(fit, lim.actual, { x: 500, y: 350 }, image, viewport, lim)
  expect(isActual(actual, lim)).toBe(true)
  expect(toggleZoom(actual, lim)).toBe(lim.fit)
  // From somewhere in between it goes to actual pixels.
  expect(toggleZoom({ z: 0.4, x: 0, y: 0 }, lim)).toBe(lim.actual)
})

test('a fitted view follows a window resize; a free one keeps its zoom and re-clamps', () => {
  const image = { width: 3240, height: 2594 }
  const small = { width: 600, height: 400 }
  const limSmall = limits(image, small, 2)
  expect(resolveView(null, image, small, limSmall).z).toBeCloseTo(400 / 2594)
  const free = { z: 0.5, x: -800, y: -900 }
  const resolved = resolveView(free, image, small, limSmall)
  expect(resolved.z).toBe(0.5)
  expect(resolved.x).toBe(-800)
  expect(resolved.y).toBe(-897)
  expect(resolveView({ z: 0.5, x: -99999, y: -99999 }, image, small, limSmall)).toMatchObject({ x: 600 - 1620, y: 400 - 1297 })
})

test('wheel zoom: scrolling one way zooms in, the other out, in bounded steps', () => {
  // GPUI's deltaY is positive toward the top (the wheel rolled up): that zooms in.
  expect(wheelFactor(10, true)).toBeGreaterThan(1)
  expect(wheelFactor(-10, true)).toBeLessThan(1)
  expect(wheelFactor(10000, true)).toBe(2)
  expect(wheelFactor(-10000, true)).toBe(0.5)
  expect(wheelFactor(1, false)).toBeGreaterThan(wheelFactor(1, true))
})

test('a fit range reads 100% at fit and clamps to 50–300% of fit', () => {
  const image = { width: 2400, height: 1600 }
  const lim = limits(image, viewport, 2, undefined, 24, { min: 0.5, max: 3 })
  const fit = fitView(image, viewport, lim)
  expect(percent(fit, lim)).toBe(100)
  expect(lim.min).toBeCloseTo(lim.fit * 0.5)
  expect(lim.max).toBeCloseTo(lim.fit * 3)
  expect(percent({ z: lim.max, x: 0, y: 0 }, lim)).toBe(300)
  expect(percent({ z: lim.min, x: 0, y: 0 }, lim)).toBe(50)
  // Steps stop at fit on the way through, and hold at both ends.
  expect(stepZoom(lim.fit * 0.9, 1, lim)).toBe(lim.fit)
  expect(stepZoom(lim.min, -1, lim)).toBe(lim.min)
  expect(stepZoom(lim.max, 1, lim)).toBe(lim.max)
  // Double click: fit to 200% of fit, anywhere else back to fit.
  expect(toggleZoom(fit, lim)).toBeCloseTo(lim.fit * 2)
  expect(toggleZoom({ z: lim.fit * 1.5, x: 0, y: 0 }, lim)).toBe(lim.fit)
})
