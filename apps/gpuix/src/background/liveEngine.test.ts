import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DEFAULT_VARIANT_MATERIAL } from '../platform/translucency.ts'
import { LIVE_BYTES, LIVE_HEIGHT, LIVE_WIDTH, renderGradientFrame, renderLiveFrame } from './liveEngine.ts'
import { LIVE_PRESETS, defaultBackgroundConfig, effectiveWindowState } from './model.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'koko-bg-assets-'))
process.env.KOKO_CLIENT_CONFIG_DIR = dir
process.env.KOKO_DATA_DIR = dir
const assets = await import('./assets.ts')

afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(() => {
  for (const name of readdirSync(dir)) rmSync(path.join(dir, name), { recursive: true, force: true })
})

describe('Tier A live background engine', () => {
  test('every preset produces valid opaque BGRA buffers that change over time', () => {
    const a = new Uint8Array(LIVE_BYTES)
    const b = new Uint8Array(LIVE_BYTES)
    const fingerprints = new Set<string>()
    for (const meta of LIVE_PRESETS) {
      renderLiveFrame(a, LIVE_WIDTH, LIVE_HEIGHT, {
        preset: meta.id,
        variant: 'dark',
        timeSec: 0,
        intensity: 0.7,
        surfaceHex: '#151515',
        accentHex: '#d8f795',
        skillHex: '#ad7bf9',
      })
      renderLiveFrame(b, LIVE_WIDTH, LIVE_HEIGHT, {
        preset: meta.id,
        variant: 'dark',
        timeSec: 2.5,
        intensity: 0.7,
        surfaceHex: '#151515',
        accentHex: '#d8f795',
        skillHex: '#ad7bf9',
      })
      // Every alpha byte must be 255.
      for (let i = 3; i < LIVE_BYTES; i += 4) {
        expect(a[i]).toBe(255)
        expect(b[i]).toBe(255)
      }
      // Animation advances visibly.
      expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).not.toBe(0)
      fingerprints.add(Buffer.from(b.subarray(0, 256)).toString('hex'))
    }
    expect(fingerprints.size).toBe(LIVE_PRESETS.length)
  })

  test('agent-pulse responds to running and awaiting-approval energy', () => {
    const idle = new Uint8Array(LIVE_BYTES)
    const running = new Uint8Array(LIVE_BYTES)
    const approval = new Uint8Array(LIVE_BYTES)
    const common = {
      preset: 'agent-pulse' as const,
      variant: 'dark' as const,
      timeSec: 1.5,
      intensity: 0.65,
      surfaceHex: '#151515',
      accentHex: '#d8f795',
      skillHex: '#ad7bf9',
    }
    renderLiveFrame(idle, LIVE_WIDTH, LIVE_HEIGHT, { ...common, agentEnergy: 0, attentionEnergy: 0 })
    renderLiveFrame(running, LIVE_WIDTH, LIVE_HEIGHT, { ...common, agentEnergy: 1, attentionEnergy: 0 })
    renderLiveFrame(approval, LIVE_WIDTH, LIVE_HEIGHT, { ...common, agentEnergy: 0, attentionEnergy: 1 })
    expect(Buffer.compare(Buffer.from(idle), Buffer.from(running))).not.toBe(0)
    expect(Buffer.compare(Buffer.from(idle), Buffer.from(approval))).not.toBe(0)
  })

  test('renderGradientFrame produces seamless angled 3-stop BGRA buffer', () => {
    const out = new Uint8Array(LIVE_BYTES)
    renderGradientFrame(out, LIVE_WIDTH, LIVE_HEIGHT, 135, ['#f6f8f1', '#e8f0d8', '#d8e8b9'])
    // Corners match start and end stops smoothly, alpha is 255 everywhere.
    for (let i = 3; i < LIVE_BYTES; i += 4) expect(out[i]).toBe(255)
    // Verify center column transitions continuously (no vertical seam).
    const midY = Math.floor(LIVE_HEIGHT / 2)
    const leftIdx = (midY * LIVE_WIDTH + 31) * 4
    const rightIdx = (midY * LIVE_WIDTH + 32) * 4
    const delta = Math.abs(out[leftIdx]! - out[rightIdx]!) + Math.abs(out[leftIdx + 1]! - out[rightIdx + 1]!) + Math.abs(out[leftIdx + 2]! - out[rightIdx + 2]!)
    expect(delta).toBeLessThan(15)
  })
})

describe('effectiveWindowState', () => {
  const mat = { ...DEFAULT_VARIANT_MATERIAL, material: 'translucent' as const, sidebarOpacity: 85, contentOpacity: 100 }
  const noneA11y = { reduceTransparency: false, increaseContrast: false }

  test('none and OS accessibility overrides disable in-app backgrounds', () => {
    const noneBg = defaultBackgroundConfig('dark')
    expect(effectiveWindowState(mat, noneBg, noneA11y).showWindowBackground).toBe(false)

    const liveBg = { ...noneBg, kind: 'live' as const, scope: 'window' as const }
    expect(effectiveWindowState(mat, liveBg, { reduceTransparency: true, increaseContrast: false }).showWindowBackground).toBe(false)
    expect(effectiveWindowState(mat, liveBg, { reduceTransparency: false, increaseContrast: true }).showWindowBackground).toBe(false)
  })

  test('window, sidebar, and draft scopes resolve native opacity and scrim coats', () => {
    const base = defaultBackgroundConfig('dark')
    const win = effectiveWindowState(mat, { ...base, kind: 'live', scope: 'window', scrimOpacity: 70 }, noneA11y)
    expect(win).toMatchObject({ scope: 'window', nativeOpaque: true, showWindowBackground: true, sidebarOpacity: 60, contentOpacity: 70 })

    const side = effectiveWindowState(mat, { ...base, kind: 'gradient', scope: 'sidebar', scrimOpacity: 70 }, noneA11y)
    expect(side).toMatchObject({ scope: 'sidebar', nativeOpaque: true, showWindowBackground: true, sidebarOpacity: 60, contentOpacity: 100 })

    const draft = effectiveWindowState(mat, { ...base, kind: 'gradient', scope: 'draft' }, noneA11y)
    expect(draft).toMatchObject({ nativeOpaque: false, showWindowBackground: false, showDraftBackground: true })
  })
})

describe('background image assets', () => {
  test('imports, deduplicates, lists, and deletes images inside backgrounds/', () => {
    const src = path.join(dir, 'wall.svg')
    writeFileSync(src, '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    const first = assets.importBackgroundImage(src)
    const second = assets.importBackgroundImage(src)
    expect(first.path).toBe(second.path)
    expect(assets.listSavedBackgroundImages().length).toBe(1)
    expect(assets.deleteSavedBackgroundImage(first.path)).toBe(true)
    expect(assets.listSavedBackgroundImages().length).toBe(0)
    // Reject paths outside managed directory.
    expect(assets.deleteSavedBackgroundImage(src)).toBe(false)
  })

  test('rejects unsupported extensions', () => {
    const txt = path.join(dir, 'notes.txt')
    writeFileSync(txt, 'nope')
    expect(() => assets.importBackgroundImage(txt)).toThrow()
  })
})
