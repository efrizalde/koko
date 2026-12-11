// The panel-duration setting (#271): normalization, scaling through the shared helper, per-device
// persistence, and the Reduce Motion composition. `KOKO_CLIENT_CONFIG_DIR` is set before the module
// loads, so nothing touches the real preferences.
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'koko-panel-duration-'))
process.env.KOKO_CLIENT_CONFIG_DIR = dir
delete process.env.KOKO_PANEL_DURATION_MS
const { normalizePanelDuration, panelDuration, panelDurationMs, panelsInstant, previewPanelDurationMs, setPanelDurationMs, PANEL_DURATION_DEFAULT_MS } = await import('./panelDuration.ts')
const { setReducedMotion } = await import('../platform/reducedMotion.ts')

const saved = () => JSON.parse(readFileSync(path.join(dir, 'app.json'), 'utf8')) as Record<string, unknown>
afterAll(() => { setReducedMotion(false); rmSync(dir, { recursive: true, force: true }) })

test('normalize clamps to 0–400, rounds, and falls back to the default', () => {
  expect(normalizePanelDuration(0)).toBe(0)
  expect(normalizePanelDuration(400)).toBe(400)
  expect(normalizePanelDuration(-5)).toBe(0)
  expect(normalizePanelDuration(999)).toBe(400)
  expect(normalizePanelDuration(260.6)).toBe(261)
  expect(normalizePanelDuration(Number.NaN)).toBe(PANEL_DURATION_DEFAULT_MS)
  expect(normalizePanelDuration('fast')).toBe(PANEL_DURATION_DEFAULT_MS)
  expect(normalizePanelDuration(undefined)).toBe(PANEL_DURATION_DEFAULT_MS)
})

test('the default reproduces today’s panel timings exactly', () => {
  previewPanelDurationMs(PANEL_DURATION_DEFAULT_MS)
  expect(panelDuration(0.26)).toBe(0.26)
  expect(panelDuration(0.2)).toBe(0.2)
  expect(panelDuration(0.3)).toBe(0.3)
  expect(panelsInstant()).toBe(false)
})

test('durations scale proportionally, keeping the open/close asymmetry', () => {
  previewPanelDurationMs(130)
  expect(panelDuration(0.26)).toBeCloseTo(0.13)
  expect(panelDuration(0.2)).toBeCloseTo(0.1)
  expect(panelDuration(0.3)).toBeCloseTo(0.15)
  previewPanelDurationMs(400)
  expect(panelDuration(0.26)).toBeCloseTo(0.4)
  expect(panelDuration(0.2)).toBeCloseTo(0.2 * 400 / 260)
  previewPanelDurationMs(PANEL_DURATION_DEFAULT_MS)
})

test('0 ms makes panels instant, with no scaled duration left', () => {
  previewPanelDurationMs(0)
  expect(panelDuration(0.26)).toBe(0)
  expect(panelDuration(0.3)).toBe(0)
  expect(panelsInstant()).toBe(true)
  previewPanelDurationMs(PANEL_DURATION_DEFAULT_MS)
})

test('Reduce Motion wins over the slider, whatever it says', () => {
  previewPanelDurationMs(400)
  setReducedMotion(true)
  expect(panelsInstant()).toBe(true)
  setReducedMotion(false)
  expect(panelsInstant()).toBe(false)
  previewPanelDurationMs(PANEL_DURATION_DEFAULT_MS)
})

test('the value persists per device; a preview does not write', () => {
  setPanelDurationMs(120)
  expect(panelDurationMs()).toBe(120)
  expect(saved()['motion.panelDurationMs']).toBe(120)
  previewPanelDurationMs(300)
  expect(panelDurationMs()).toBe(300)
  expect(saved()['motion.panelDurationMs']).toBe(120)
  setPanelDurationMs(PANEL_DURATION_DEFAULT_MS)
  expect(saved()['motion.panelDurationMs']).toBe(PANEL_DURATION_DEFAULT_MS)
})
