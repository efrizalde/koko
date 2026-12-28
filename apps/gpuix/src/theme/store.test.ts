import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'koko-theme-store-'))
process.env.KOKO_CLIENT_CONFIG_DIR = dir
process.env.KOKO_DATA_DIR = dir

const store = await import('./store.ts')
const { findTheme } = await import('./catalog.ts')

afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(() => {
  for (const name of readdirSync(dir)) {
    rmSync(path.join(dir, name), { recursive: true, force: true })
  }
  store.reloadThemeStudio()
})

describe('theme studio store', () => {
  test('defaults to Koko Carbon / Koko Bone with no background', () => {
    expect(store.getResolvedThemeDef('dark').id).toBe('koko')
    expect(store.getResolvedThemeDef('light').id).toBe('koko')
    expect(store.getResolvedBackground('dark').kind).toBe('none')
    expect(store.getResolvedBackground('light').kind).toBe('none')
  })

  test('saves, reloads, and deletes custom themes cleanly', () => {
    const base = findTheme('koko', 'dark')
    const saved = store.saveCustomTheme(
      {
        ...base,
        id: 'emerald-carbon',
        name: 'Emerald Carbon',
        builtin: false,
        category: 'custom',
        seed: { ...base.seed, accent: '#6ee7b7' },
      },
      true,
    )
    expect(saved.customFile && existsSync(saved.customFile)).toBe(true)
    expect(store.getResolvedThemeDef('dark').id).toBe('emerald-carbon')

    store.reloadThemeStudio()
    expect(store.getResolvedThemeDef('dark').name).toBe('Emerald Carbon')
    expect(store.getResolvedThemeDef('dark').seed.accent).toBe('#6ee7b7')

    expect(store.deleteCustomTheme('emerald-carbon', 'dark')).toBe(true)
    expect(store.getResolvedThemeDef('dark').id).toBe('koko')
  })

  test('preview changes do not write to disk and revert cleanly', () => {
    const base = findTheme('koko', 'dark')
    store.setPreviewTheme('dark', { ...base, id: 'preview-only', name: 'Preview', builtin: false, category: 'custom' })
    expect(store.getResolvedThemeDef('dark').id).toBe('preview-only')
    expect(existsSync(path.join(dir, 'theme-studio.json'))).toBe(false)

    store.previewBackground('dark', { kind: 'live' })
    expect(store.getResolvedBackground('dark').kind).toBe('live')
    expect(existsSync(path.join(dir, 'theme-studio.json'))).toBe(false)

    store.clearThemeStudioPreviews()
    expect(store.getResolvedThemeDef('dark').id).toBe('koko')
    expect(store.getResolvedBackground('dark').kind).toBe('none')
  })

  test('persists background config independently per variant', () => {
    store.setBackground('dark', { kind: 'live', scope: 'window', scrimOpacity: 65 })
    store.setBackground('light', { kind: 'gradient', scope: 'draft' })
    store.reloadThemeStudio()
    expect(store.getResolvedBackground('dark')).toMatchObject({ kind: 'live', scope: 'window', scrimOpacity: 65 })
    expect(store.getResolvedBackground('light')).toMatchObject({ kind: 'gradient', scope: 'draft' })
  })
})

describe('broken theme escape (#270)', () => {
  test('reset returns both modes to the default and keeps custom themes', () => {
    const saved = store.saveCustomTheme({ ...findTheme('koko', 'dark'), id: 'unreadable', name: 'Unreadable', builtin: false, category: 'custom' }, true)
    store.selectTheme('light', 'koko')
    expect(store.getResolvedThemeDef('dark').id).toBe(saved.id)
    expect(store.resetThemesToDefault()).toBe(true)
    expect(store.getResolvedThemeDef('dark').id).toBe('koko')
    expect(store.getThemeStudio().customThemes.some(def => def.id === saved.id)).toBe(true)
    store.reloadThemeStudio()
    expect(store.getResolvedThemeDef('dark').id).toBe('koko')
    expect(store.resetThemesToDefault()).toBe(false)
  })
})
