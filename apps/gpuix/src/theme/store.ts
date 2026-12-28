// Persistent store for active theme IDs, custom theme JSON files (`themes/*.json`),
// and per-variant background configs (`theme-studio.json`).
// Kept separate from `appearance.ts` so its v3 schema stays unchanged.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { useSyncExternalStore } from 'react'
import {
  defaultBackgroundConfig,
  normalizeBackgroundConfig,
  type BackgroundConfig,
} from '../background/model.ts'
import { snapshotBeforeThemeChange } from '../motion/themeFade.tsx'
import { gpuixConfigDir } from '../platform/os.ts'
import { normalizeChromeTheme, type ThemeVariant } from '../shared/lib/kit/theme/theme.logic.ts'
import {
  DEFAULT_THEME_ID,
  findTheme,
  isValidHex6,
  themeSlug,
  type KokoThemeDefinition,
  type SyntaxSlots,
} from './catalog.ts'

export interface ThemeStudioState {
  version: 1
  activeThemeIds: Record<ThemeVariant, string>
  customThemes: KokoThemeDefinition[]
  backgrounds: Record<ThemeVariant, BackgroundConfig>
}

const stateFile = () => path.join(gpuixConfigDir(), 'theme-studio.json')
export const customThemesDir = () => path.join(gpuixConfigDir(), 'themes')

function defaultState(): ThemeStudioState {
  return {
    version: 1,
    activeThemeIds: { dark: DEFAULT_THEME_ID, light: DEFAULT_THEME_ID },
    customThemes: [],
    backgrounds: {
      dark: defaultBackgroundConfig('dark'),
      light: defaultBackgroundConfig('light'),
    },
  }
}

function atomicWrite(target: string, contents: string) {
  mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, contents, 'utf8')
  renameSync(tmp, target)
}

function parseCustomThemeFile(filePath: string): KokoThemeDefinition | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (!raw || typeof raw !== 'object') return null
    const variant: ThemeVariant = raw.variant === 'light' ? 'light' : 'dark'
    const seedRaw = raw.seed && typeof raw.seed === 'object' ? (raw.seed as Record<string, unknown>) : null
    if (!seedRaw) return null
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 48) : path.basename(filePath, '.json')
    const id = typeof raw.id === 'string' && raw.id.trim() ? themeSlug(raw.id) : themeSlug(name)
    const syntax =
      raw.syntax && typeof raw.syntax === 'object'
        ? (Object.fromEntries(
            Object.entries(raw.syntax as Record<string, unknown>).flatMap(([k, v]) =>
              typeof v === 'string' && isValidHex6(v) ? [[k, v.trim().toLowerCase()]] : [],
            ),
          ) as Partial<SyntaxSlots>)
        : undefined
    return {
      id,
      name,
      variant,
      category: 'custom',
      builtin: false,
      ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim().slice(0, 120) } : {}),
      seed: normalizeChromeTheme(seedRaw, variant),
      ...(syntax && Object.keys(syntax).length ? { syntax } : {}),
      customFile: filePath,
    }
  } catch {
    return null
  }
}

function loadCustomThemes(): KokoThemeDefinition[] {
  const dir = customThemesDir()
  if (!existsSync(dir)) return []
  const items: KokoThemeDefinition[] = []
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const parsed = parseCustomThemeFile(path.join(dir, name))
      if (parsed) items.push(parsed)
    }
  } catch {
    return []
  }
  return items.sort((a, b) => a.name.localeCompare(b.name))
}

function loadFromDisk(): ThemeStudioState {
  const base = defaultState()
  const customThemes = loadCustomThemes()
  const file = stateFile()
  if (!existsSync(file)) return { ...base, customThemes }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const ids = raw.activeThemeIds && typeof raw.activeThemeIds === 'object' ? (raw.activeThemeIds as Record<string, unknown>) : {}
    const bgs = raw.backgrounds && typeof raw.backgrounds === 'object' ? (raw.backgrounds as Record<string, unknown>) : {}
    return {
      version: 1,
      activeThemeIds: {
        dark: typeof ids.dark === 'string' && ids.dark.trim() ? ids.dark.trim() : DEFAULT_THEME_ID,
        light: typeof ids.light === 'string' && ids.light.trim() ? ids.light.trim() : DEFAULT_THEME_ID,
      },
      customThemes,
      backgrounds: {
        dark: normalizeBackgroundConfig(bgs.dark, 'dark'),
        light: normalizeBackgroundConfig(bgs.light, 'light'),
      },
    }
  } catch {
    return { ...base, customThemes }
  }
}

/** The recovery path for a theme that makes the window unreadable: back to the default theme in both modes. Custom
 * themes and backgrounds are kept, so the person can fix or delete the broken one afterwards. */
export function resetThemesToDefault() {
  if (state.activeThemeIds.dark === DEFAULT_THEME_ID && state.activeThemeIds.light === DEFAULT_THEME_ID && !previewThemes.dark && !previewThemes.light) return false
  snapshotBeforeThemeChange()
  const next: ThemeStudioState = { ...state, activeThemeIds: { dark: DEFAULT_THEME_ID, light: DEFAULT_THEME_ID } }
  persistState(next)
  state = next
  previewThemes = {}
  emit()
  return true
}

let state: ThemeStudioState = loadFromDisk()
// Launching with `--reset-theme` (or KOKO_RESET_THEME=1) starts on the default theme, for a theme too broken to use the shortcut.
if (process.argv.includes('--reset-theme') || process.env.KOKO_RESET_THEME === '1') {
  state = { ...state, activeThemeIds: { dark: DEFAULT_THEME_ID, light: DEFAULT_THEME_ID } }
  try { persistState(state) } catch (error) { console.warn('[theme] could not save the reset theme choice', error) }
}
let previewThemes: Partial<Record<ThemeVariant, KokoThemeDefinition>> = {}
let previewBackgrounds: Partial<Record<ThemeVariant, BackgroundConfig>> = {}
let snapshotVersion = 0
const listeners = new Set<() => void>()
const emit = () => {
  snapshotVersion++
  for (const listener of listeners) listener()
}

function persistState(next: ThemeStudioState) {
  const payload = {
    version: 1,
    activeThemeIds: next.activeThemeIds,
    backgrounds: next.backgrounds,
  }
  atomicWrite(stateFile(), JSON.stringify(payload, null, 2))
}

/** Reload from disk (used by tests after changing `KOKO_CLIENT_CONFIG_DIR`). */
export function reloadThemeStudio(): ThemeStudioState {
  state = loadFromDisk()
  previewThemes = {}
  previewBackgrounds = {}
  emit()
  return state
}

export const getThemeStudio = (): ThemeStudioState => state

export function getResolvedThemeDef(variant: ThemeVariant): KokoThemeDefinition {
  const preview = previewThemes[variant]
  if (preview) return preview
  return findTheme(state.activeThemeIds[variant], variant, state.customThemes)
}

export function getResolvedBackground(variant: ThemeVariant): BackgroundConfig {
  return previewBackgrounds[variant] ?? state.backgrounds[variant]
}

export function selectTheme(variant: ThemeVariant, id: string) {
  const target = findTheme(id, variant, state.customThemes)
  if (state.activeThemeIds[variant] !== target.id) snapshotBeforeThemeChange()
  const next: ThemeStudioState = {
    ...state,
    activeThemeIds: { ...state.activeThemeIds, [variant]: target.id },
  }
  persistState(next)
  state = next
  delete previewThemes[variant]
  emit()
}

export function saveCustomTheme(def: KokoThemeDefinition, activate = true): KokoThemeDefinition {
  const id = themeSlug(def.id || def.name)
  const dir = customThemesDir()
  const filePath = def.customFile && path.dirname(path.resolve(def.customFile)) === path.resolve(dir)
    ? def.customFile
    : path.join(dir, `${def.variant}-${id}.json`)
  const saved: KokoThemeDefinition = {
    id,
    name: def.name.trim().slice(0, 48) || 'Custom theme',
    variant: def.variant,
    category: 'custom',
    builtin: false,
    ...(def.description ? { description: def.description.trim().slice(0, 120) } : {}),
    seed: normalizeChromeTheme(def.seed, def.variant),
    ...(def.syntax && Object.keys(def.syntax).length ? { syntax: def.syntax } : {}),
    customFile: filePath,
  }
  const serialized = {
    id: saved.id,
    name: saved.name,
    variant: saved.variant,
    ...(saved.description ? { description: saved.description } : {}),
    seed: saved.seed,
    ...(saved.syntax ? { syntax: saved.syntax } : {}),
  }
  atomicWrite(filePath, JSON.stringify(serialized, null, 2))
  const others = state.customThemes.filter((item) => !(item.id === saved.id && item.variant === saved.variant))
  const customThemes = [...others, saved].sort((a, b) => a.name.localeCompare(b.name))
  const next: ThemeStudioState = {
    ...state,
    customThemes,
    activeThemeIds: activate ? { ...state.activeThemeIds, [saved.variant]: saved.id } : state.activeThemeIds,
  }
  if (activate) {
    snapshotBeforeThemeChange()
    persistState(next)
  }
  state = next
  delete previewThemes[saved.variant]
  emit()
  return saved
}

export function deleteCustomTheme(id: string, variant?: ThemeVariant): boolean {
  const target = state.customThemes.find((item) => item.id === id && (!variant || item.variant === variant))
  if (!target) return false
  if (target.customFile && existsSync(target.customFile)) {
    try {
      rmSync(target.customFile, { force: true })
    } catch {
      // Proceed to detach from memory even if the file vanished.
    }
  }
  const customThemes = state.customThemes.filter((item) => !(item.id === target.id && item.variant === target.variant))
  const resetActive = state.activeThemeIds[target.variant] === target.id
  if (resetActive) snapshotBeforeThemeChange()
  const next: ThemeStudioState = {
    ...state,
    customThemes,
    activeThemeIds: resetActive ? { ...state.activeThemeIds, [target.variant]: DEFAULT_THEME_ID } : state.activeThemeIds,
  }
  if (resetActive) persistState(next)
  state = next
  if (previewThemes[target.variant]?.id === target.id) delete previewThemes[target.variant]
  emit()
  return true
}

function mergeBg(base: BackgroundConfig, patch: Partial<BackgroundConfig>, variant: ThemeVariant): BackgroundConfig {
  return normalizeBackgroundConfig(
    {
      ...base,
      ...patch,
      gradient: patch.gradient ? { ...base.gradient, ...patch.gradient } : base.gradient,
      live: patch.live ? { ...base.live, ...patch.live } : base.live,
      image: patch.image === undefined ? base.image : patch.image,
    },
    variant,
  )
}

export function setBackground(variant: ThemeVariant, patch: Partial<BackgroundConfig>) {
  const base = state.backgrounds[variant]
  const nextBg = mergeBg(base, patch, variant)
  const next: ThemeStudioState = {
    ...state,
    backgrounds: { ...state.backgrounds, [variant]: nextBg },
  }
  persistState(next)
  state = next
  delete previewBackgrounds[variant]
  emit()
}

export function previewBackground(variant: ThemeVariant, patch: Partial<BackgroundConfig>) {
  const base = previewBackgrounds[variant] ?? state.backgrounds[variant]
  previewBackgrounds = { ...previewBackgrounds, [variant]: mergeBg(base, patch, variant) }
  emit()
}

export function resetBackground(variant: ThemeVariant) {
  const next: ThemeStudioState = {
    ...state,
    backgrounds: { ...state.backgrounds, [variant]: defaultBackgroundConfig(variant) },
  }
  persistState(next)
  state = next
  delete previewBackgrounds[variant]
  emit()
}

export function setPreviewTheme(variant: ThemeVariant, def: KokoThemeDefinition | null) {
  if (def === null) {
    if (!(variant in previewThemes)) return
    const next = { ...previewThemes }
    delete next[variant]
    previewThemes = next
  } else {
    previewThemes = { ...previewThemes, [variant]: def }
  }
  emit()
}

export function clearThemeStudioPreviews() {
  if (!Object.keys(previewThemes).length && !Object.keys(previewBackgrounds).length) return
  previewThemes = {}
  previewBackgrounds = {}
  emit()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useThemeStudio(): ThemeStudioState & { versionKey: number } {
  const key = useSyncExternalStore(subscribe, () => snapshotVersion)
  return { ...state, versionKey: key }
}
