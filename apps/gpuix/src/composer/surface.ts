import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'
import { backdropAllowed } from '../platform/material.ts'
import { FROST_ENABLED } from '../platform/translucency.ts'
import { EDGE_FADE } from '../native/local-build.ts'
import type { GlassTokens } from '../theme.ts'

export const COMPOSER_SHAPES = ['attached', 'flat', 'legacy'] as const
export type ComposerShape = typeof COMPOSER_SHAPES[number]
const key = 'composer.shape'
const saved = readPref<string>(key, 'attached')
let shape: ComposerShape = COMPOSER_SHAPES.find(value => value === saved) ?? 'attached'
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export const useComposerShape = () => useSyncExternalStore(subscribe, () => shape)
export function setComposerShape(next: ComposerShape) {
  if (shape === next) return
  writePref(key, next)
  shape = next
  for (const listener of listeners) listener()
}

const blurKey = 'composer.translucent'
let translucent = readPref(blurKey, true)
export const useTranslucentComposer = () => useSyncExternalStore(subscribe, () => translucent)
export function setTranslucentComposer(value: boolean) {
  if (translucent === value) return
  writePref(blurKey, value)
  translucent = value
  for (const listener of listeners) listener()
}

export const COMPOSER_RADIUS = 14
export const COMPOSER_JOINT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><path fill="currentColor" d="M0 0H14V14A14 14 0 0 0 0 0Z"/></svg>'

// The 36px footer sits 16px above the pane bottom. Fade only transcript ink,
// keeping the open space between the controls free of a painted backdrop.
export const composerFade = EDGE_FADE ? { bottom: 56, insetBottom: 43 } : undefined

const idle = { blur: 5, radius: COMPOSER_RADIUS }
const typing = { blur: 8, radius: COMPOSER_RADIUS }

export function useComposerSurface(glass: GlassTokens, solid: string, dark: boolean, writing: boolean) {
  const shape = useComposerShape()
  const blur = useTranslucentComposer() && backdropAllowed() && FROST_ENABLED.has('composer')
  const tint = glass.on ? glass.frostMenu : dark ? 'rgba(49, 49, 50, 0.82)' : 'rgba(255, 255, 255, 0.86)'
  return {
    attached: shape === 'attached',
    legacy: shape === 'legacy',
    editor: blur ? writing ? typing : idle : undefined,
    fill: blur ? tint : solid,
  }
}
