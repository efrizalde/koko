// The appearance file: v3 schema, migration of the old switch, per-variant independence, and the env pins.
// `KOKO_CLIENT_CONFIG_DIR` is set before the module loads, so nothing touches the real preferences.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'koko-appearance-'))
process.env.KOKO_CLIENT_CONFIG_DIR = dir
process.env.KOKO_DATA_DIR = dir
delete process.env.KOKO_WINDOW_MATERIAL
delete process.env.KOKO_WINDOW_OPACITY
delete process.env.KOKO_WINDOW_CONTENT_OPACITY
delete process.env.KOKO_WINDOW_SURFACE_OPACITY
delete process.env.KOKO_WINDOW_BLUR
const { appearance, migrate, previewWindowMaterial, resolvedAppearance, setAppearance, setWindowMaterial, resolveMaterialPatch } = await import('./appearance.ts')
const { DEFAULT_VARIANT_MATERIAL } = await import('../platform/translucency.ts')
const { LAUNCH_VARIANT } = await import('../platform/launchVariant.ts')

const files = () => readdirSync(dir).filter((f) => f.startsWith('appearance-'))
const saved = () => JSON.parse(readFileSync(path.join(dir, files()[0]!), 'utf8'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(() => { for (const f of files()) rmSync(path.join(dir, f)) })

describe('migrate', () => {
  test('first launch', () => {
    expect(migrate(undefined)).toEqual({ theme: 'system', window: { dark: DEFAULT_VARIANT_MATERIAL, light: DEFAULT_VARIANT_MATERIAL } })
  })
  test('migrates the shared contrast into both themes, respecting explicit zero', () => {
    const migrated = migrate({ version: 3, contrastBoost: 43.8 })
    expect(migrated.window.light.contrastBoost).toBe(44)
    expect(migrated.window.dark.contrastBoost).toBe(44)
    const { window } = migrate({ version: 3, contrastBoost: 80, window: { light: { contrastBoost: 0 }, dark: { contrastBoost: 120 } } })
    expect(window.light.contrastBoost).toBe(0)
    expect(window.dark.contrastBoost).toBe(120)
    expect(migrate({ version: 3, contrastBoost: 250 }).window.light.contrastBoost).toBe(200)
  })
  test('the old switch on keeps whole-window glass, and the theme survives', () => {
    const m = migrate({ theme: 'dark', translucent: true })
    expect(m.theme).toBe('dark')
    expect(m.window.dark).toEqual({ ...DEFAULT_VARIANT_MATERIAL, material: 'translucent', sidebarOpacity: 90, contentOpacity: 90, lastContentOpacity: 90, blur: 64 })
    expect(m.window.light).toEqual(m.window.dark)
  })
  test('the old switch off follows the default; a bad theme falls back to system', () => {
    const m = migrate({ theme: 'sepia', translucent: false })
    expect(m.theme).toBe('system')
    expect(m.window.dark).toEqual(DEFAULT_VARIANT_MATERIAL)
  })
  test('version 2 becomes version 3 in memory: opacity is the sidebar opacity, Sidebar only is content 100', () => {
    const m = migrate({ version: 2, theme: 'light', window: { light: { material: 'solid', opacity: 3, blur: 0, sidebarOnly: 1 }, dark: { material: 'translucent', opacity: 60, blur: 20, sidebarOnly: false } } })
    expect(m.window.light).toEqual({ ...DEFAULT_VARIANT_MATERIAL, material: 'solid', sidebarOpacity: 15, contentOpacity: DEFAULT_VARIANT_MATERIAL.contentOpacity, lastContentOpacity: 15, blur: 1 })
    expect(m.window.dark).toEqual({ ...DEFAULT_VARIANT_MATERIAL, material: 'translucent', sidebarOpacity: 60, contentOpacity: 60, lastContentOpacity: 60, blur: 20 })
    expect(files()).toEqual([])
  })
})

describe('writing', () => {
  test('setWindowMaterial writes v3 without `translucent` and leaves the other variant alone', () => {
    const before = appearance().window.light
    setWindowMaterial('dark', { material: 'solid', sidebarOpacity: 40 })
    expect(appearance().window.dark).toMatchObject({ material: 'solid', sidebarOpacity: 40 })
    expect(appearance().window.light).toEqual(before)
    const file = saved()
    expect(file.version).toBe(3)
    expect(file).not.toHaveProperty('translucent')
    expect(file.window.dark.sidebarOpacity).toBe(40)
    expect(file.window.light).toEqual(before)
  })
  test('values are normalized on the way in', () => {
    setWindowMaterial('light', { sidebarOpacity: 140, blur: 99, surfaceOpacity: 5 })
    expect(appearance().window.light).toMatchObject({ sidebarOpacity: 100, blur: 64, surfaceOpacity: 5 })
    setWindowMaterial('light', { blur: null })
    expect(appearance().window.light.blur).toBeNull()
  })
  test('each theme remembers zero opacity independently, including after Sidebar only', () => {
    const dark = appearance().window.dark
    const clear = { sidebarOpacity: 0, contentOpacity: 0, surfaceOpacity: 0 }
    setWindowMaterial('light', clear)
    setWindowMaterial('light', { sidebarOnly: true })
    setWindowMaterial('light', { sidebarOnly: false })
    const prefs = migrate(saved())
    expect(prefs.window.light).toMatchObject(clear)
    expect(prefs.window.dark).toEqual(dark)
  })
  test('previewWindowMaterial changes the app but not the file', () => {
    setWindowMaterial('dark', { sidebarOpacity: 70 })
    const text = readFileSync(path.join(dir, files()[0]!), 'utf8')
    previewWindowMaterial('dark', { sidebarOpacity: 33 })
    expect(appearance().window.dark.sidebarOpacity).toBe(33)
    expect(readFileSync(path.join(dir, files()[0]!), 'utf8')).toBe(text)
    setWindowMaterial('dark', { sidebarOpacity: 33 })
    expect(saved().window.dark.sidebarOpacity).toBe(33)
  })
  test('a preview alone creates no file', () => {
    previewWindowMaterial('light', { sidebarOpacity: 20 })
    expect(files()).toEqual([])
  })
  test('contrast and Clear preview, save and reset independently per theme', () => {
    previewWindowMaterial('light', { contrastBoost: 55 })
    expect(appearance().window.light.contrastBoost).toBe(55)
    expect(files()).toEqual([])
    setWindowMaterial('light', { contrastBoost: 175, clearBackdrop: true })
    setWindowMaterial('dark', { contrastBoost: 33, clearBackdrop: false })
    setAppearance({ theme: 'dark' })
    expect(migrate(saved()).window.light).toMatchObject({ contrastBoost: 175, clearBackdrop: true })
    setWindowMaterial('light', { contrastBoost: 0 })
    expect(migrate(saved()).window.light).toMatchObject({ contrastBoost: 0, clearBackdrop: true })
    expect(migrate(saved()).window.dark).toMatchObject({ contrastBoost: 33, clearBackdrop: false })
    setWindowMaterial('light', { blur: null })
    expect(migrate(saved()).window.light.clearBackdrop).toBe(false)
  })
  test('setAppearance saves the theme and the window map together', () => {
    setAppearance({ theme: 'light' })
    expect(saved()).toMatchObject({ version: 3, theme: 'light' })
    expect(appearance().theme).toBe('light')
    expect(resolvedAppearance()).toBe('light')
    setAppearance({ theme: 'dark' })
    expect(resolvedAppearance()).toBe('dark')
    setAppearance({ theme: 'system' })
    expect(resolvedAppearance()).toBe(LAUNCH_VARIANT)
  })
})

describe('the Sidebar only preset and the sliders (§5.5)', () => {
  const start = () => setWindowMaterial('dark', { contentOpacity: 80, lastContentOpacity: 80 })
  test('switching Sidebar only on remembers the content opacity, off restores it', () => {
    start()
    setWindowMaterial('dark', { sidebarOnly: true })
    expect(appearance().window.dark).toMatchObject({ contentOpacity: 100, lastContentOpacity: 80 })
    setWindowMaterial('dark', { sidebarOnly: false })
    expect(appearance().window.dark).toMatchObject({ contentOpacity: 80, lastContentOpacity: 80 })
  })
  test('off without anything remembered restores 90', () => {
    setWindowMaterial('light', { contentOpacity: 100, lastContentOpacity: 90 })
    setWindowMaterial('light', { sidebarOnly: false })
    expect(appearance().window.light.contentOpacity).toBe(90)
  })
  test('dragging content opacity below 100 turns the preset off and is remembered; 100 turns it on', () => {
    start()
    previewWindowMaterial('dark', { contentOpacity: 55 })
    expect(appearance().window.dark).toMatchObject({ contentOpacity: 55, lastContentOpacity: 55 })
    previewWindowMaterial('dark', { contentOpacity: 100 })
    expect(appearance().window.dark).toMatchObject({ contentOpacity: 100, lastContentOpacity: 55 })
  })
  test('the sidebar opacity never changes the preset', () => {
    setWindowMaterial('dark', { contentOpacity: 100 })
    setWindowMaterial('dark', { sidebarOpacity: 40 })
    expect(appearance().window.dark.contentOpacity).toBe(100)
  })
  test('the pure rule', () => {
    const m = { ...DEFAULT_VARIANT_MATERIAL, contentOpacity: 70, lastContentOpacity: 70 }
    expect(resolveMaterialPatch(m, { sidebarOnly: true })).toEqual({ contentOpacity: 100, lastContentOpacity: 70 })
    expect(resolveMaterialPatch({ ...m, contentOpacity: 100 }, { sidebarOnly: false })).toEqual({ contentOpacity: 70 })
    expect(resolveMaterialPatch(m, { sidebarOnly: false })).toEqual({})
  })
})

describe('env pins', () => {
  const script = path.join(dir, 'pin.ts')
  writeFileSync(script, `import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
const a = await import(${JSON.stringify(path.join(import.meta.dir, 'appearance.ts'))})
a.setWindowMaterial('dark', { sidebarOpacity: 60 })
const dir = process.env.KOKO_CLIENT_CONFIG_DIR!
const file = readdirSync(dir).find((f) => f.startsWith('appearance-'))!
console.log(JSON.stringify({ shown: a.appearance().window, file: JSON.parse(readFileSync(path.join(dir, file), 'utf8')).window }))
`)
  const run = (env: Record<string, string>) => {
    for (const f of files()) rmSync(path.join(dir, f))
    const result = Bun.spawnSync(['bun', script], { cwd: dir, env: { ...process.env, KOKO_CLIENT_CONFIG_DIR: dir, KOKO_DATA_DIR: dir, ...env } })
    if (result.exitCode) throw Error(result.stderr.toString())
    return JSON.parse(result.stdout.toString().trim().split('\n').at(-1)!) as { shown: Record<string, unknown>; file: Record<string, unknown> }
  }
  test('override both variants and are never persisted', () => {
    const { shown, file } = run({ KOKO_WINDOW_MATERIAL: 'sidebar', KOKO_WINDOW_OPACITY: '50', KOKO_WINDOW_BLUR: 'auto' })
    expect(shown.dark).toEqual({ ...DEFAULT_VARIANT_MATERIAL, material: 'translucent', sidebarOpacity: 50, contentOpacity: 100, blur: null })
    expect(shown.light).toEqual({ ...DEFAULT_VARIANT_MATERIAL, material: 'translucent', sidebarOpacity: 50, contentOpacity: 100, blur: null })
    // The pin stays over the saved opacity of 60; the file holds the saved value only.
    expect(file.dark).toMatchObject({ sidebarOpacity: 60, blur: DEFAULT_VARIANT_MATERIAL.blur, contentOpacity: DEFAULT_VARIANT_MATERIAL.contentOpacity })
  })
  test('window and solid', () => {
    expect(run({ KOKO_WINDOW_MATERIAL: 'window' }).shown.light).toMatchObject({ material: 'translucent', sidebarOpacity: DEFAULT_VARIANT_MATERIAL.sidebarOpacity, contentOpacity: 90 })
    expect(run({ KOKO_WINDOW_MATERIAL: 'solid' }).shown.dark).toMatchObject({ material: 'solid' })
    expect(run({ KOKO_WINDOW_BLUR: '7', KOKO_WINDOW_OPACITY: '999' }).shown.dark).toMatchObject({ blur: 7, sidebarOpacity: 100 })
  })
  test('window uses the sidebar opacity for the content unless pinned separately', () => {
    expect(run({ KOKO_WINDOW_MATERIAL: 'window', KOKO_WINDOW_OPACITY: '70' }).shown.dark).toMatchObject({ sidebarOpacity: 70, contentOpacity: 70 })
    expect(run({ KOKO_WINDOW_MATERIAL: 'window', KOKO_WINDOW_OPACITY: '70', KOKO_WINDOW_CONTENT_OPACITY: '40' }).shown.dark).toMatchObject({ sidebarOpacity: 70, contentOpacity: 40 })
    expect(run({ KOKO_WINDOW_MATERIAL: 'sidebar', KOKO_WINDOW_CONTENT_OPACITY: '40' }).shown.dark).toMatchObject({ contentOpacity: 100 })
    expect(run({ KOKO_WINDOW_SURFACE_OPACITY: '80' }).shown.dark).toMatchObject({ surfaceOpacity: 80 })
  })
})

test('GNOME renders the Window note and hides blur controls with a saved radius', () => {
  const script = path.join(dir, 'gnome.ts')
  writeFileSync(script, `import React from ${JSON.stringify(import.meta.resolve('react'))}
import ${JSON.stringify(import.meta.resolve('@gpuix/react'))}
import { mock } from 'bun:test'
Object.defineProperty(process, 'platform', { value: 'linux' })
process.env.KOKO_APPEARANCE = 'dark'
process.env.XDG_CURRENT_DESKTOP = 'GNOME'
process.env.XDG_SESSION_TYPE = 'wayland'
mock.module(${JSON.stringify(path.join(import.meta.dir, '../native/local-build.ts'))}, () => ({ INTERCEPT_CHORDS: false, chordKeys: chords => [...chords], PATCHED_NATIVE: false, BACKDROP_BLUR: false, EDGE_FADE: false, MARKDOWN_STREAM: false, EXTENDED_ARIA: false, WINDOW_MATERIALS: [], LINUX_DESKTOP_MATERIAL: { translucent: true, blur: false } }))
const { appearance, setWindowMaterial } = await import(${JSON.stringify(path.join(import.meta.dir, 'appearance.ts'))})
const fresh = Object.values(appearance().window).map(m => m.material)
setWindowMaterial('dark', { material: 'translucent', blur: 64, sidebarOpacity: 15, contentOpacity: 40, surfaceOpacity: 0 })
React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.H = {
  useState: v => [typeof v === 'function' ? v() : v, () => {}], useRef: v => ({ current: v }),
  useContext: c => c._currentValue, useSyncExternalStore: (_, snapshot) => snapshot(),
  useMemo: f => f(), useEffect: () => {},
}
const { Appearance } = await import(${JSON.stringify(path.join(import.meta.dir, 'Appearance.tsx'))})
const all = []
function walk(node) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach(walk); return }
  all.push(node); walk(node.props?.children)
}
walk(Appearance({ page: 'theme' }))
const themeOrder = all.filter(n => ['WindowMaterialSection', 'ThemePicker'].includes(n.type?.name)).map(n => n.type.name)
const section = all.find(n => n.type?.name === 'WindowMaterialSection')
const variantTab = (() => {
  const local = []
  function w(node) { if (!node || typeof node !== 'object') return; if (Array.isArray(node)) { node.forEach(w); return } local.push(node); w(node.props?.children); w(node.props?.titleAccessory) }
  w(section.type(section.props))
  return local.some(n => n.props?.testId === 'settings-window-variant')
})()
all.length = 0
walk(Appearance({ page: 'interface' }))
const hasInterfaceSize = all.some(n => n.type?.name === 'InterfaceSize')
all.length = 0
walk(section.type(section.props))
const collapsed = !all.some(n => n.props?.testId === 'settings-contrast-dark')
all.find(n => n.props?.testId === 'settings-advanced-dark').props.onToggle()
all.length = 0
walk(section.type(section.props))
const max = all.find(n => n.props?.testId === 'settings-contrast-dark').props.max
const sliders = ['sidebar', 'content', 'surface'].map(key => {
  const { min, value, valueLabel } = all.find(n => n.props?.testId === 'settings-' + key + '-opacity-dark').props
  return { min, value, valueLabel }
})
const row = all.find(n => n.props?.title === 'Window')
const description = row.props.description
walk(row.type(row.props))
console.log(JSON.stringify({ fresh, themeOrder, variantTab, hasInterfaceSize, collapsed, max, description, sliders, renderedNote: all.some(n => n.props?.children === description), ids: all.map(n => n.props?.testId).filter(Boolean), unavailable: (await import(${JSON.stringify(path.join(import.meta.dir, '../shell/windowMaterial.ts'))})).blurUnavailable() }))
`)
  // Isolated process: the platform and React dispatcher cannot leak to other tests.
  for (const f of files()) rmSync(path.join(dir, f))
  const result = Bun.spawnSync(['bun', script], { env: { ...process.env, KOKO_CLIENT_CONFIG_DIR: dir, KOKO_DATA_DIR: dir, KOKO_WINDOW_MATERIAL: '', KOKO_WINDOW_BLUR: '' } })
  if (result.exitCode) throw Error(result.stderr.toString())
  const shown = JSON.parse(result.stdout.toString().trim().split('\n').at(-1)!)
  expect(shown.fresh).toEqual(['solid', 'solid'])
  expect(shown.themeOrder).toEqual(['WindowMaterialSection', 'ThemePicker'])
  expect(shown.variantTab).toBe(true)
  expect(shown.hasInterfaceSize).toBe(true)
  expect(shown.collapsed).toBe(true)
  expect(shown.max).toBe(200)
  expect(shown.renderedNote).toBe(true)
  expect(shown.description).toBe("This desktop can't blur, so the background shows through sharply. You can try the Blur my Shell extension.")
  expect(shown.ids).toContain('settings-sidebar-opacity-dark')
  expect(shown.sliders).toEqual([{ min: 0, value: 15, valueLabel: '15%' }, { min: 0, value: 40, valueLabel: '40%' }, { min: 0, value: 0, valueLabel: '0%' }])
  expect(shown.ids).not.toContain('settings-blur-dark')
  expect(shown.ids).not.toContain('settings-blur-auto-dark')
  expect(shown.unavailable).toBe(false)
})
