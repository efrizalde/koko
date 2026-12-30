// Your message color (#270), desktop store: the pick lives in the app
// preferences (`platform/prefs.ts`), so it follows this device, not the
// account or the theme. The presets and the contrast convergence are shared
// with the phone in `packages/koko-client/src/ownBubbleColor.ts`.
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'
import { normalizeOwnBubbleColor } from '../../../../packages/koko-client/src/ownBubbleColor.ts'

export {
  OWN_BUBBLE_PRESETS,
  convergeOwnBubbleFill,
  normalizeOwnBubbleColor,
  ownBubbleFill,
  ownBubblePresetFor,
  type OwnBubblePreset,
} from '../../../../packages/koko-client/src/ownBubbleColor.ts'

const KEY = 'transcript.ownBubbleColor'
let chosen = normalizeOwnBubbleColor(readPref<unknown>(KEY, null))
const listeners = new Set<() => void>()

export function useOwnBubbleColor(): string | null {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener) },
    () => chosen,
  )
}

export function setOwnBubbleColor(next: string | null) {
  const normalized = normalizeOwnBubbleColor(next)
  if (normalized === chosen) return
  chosen = normalized
  writePref(KEY, normalized)
  for (const listener of listeners) listener()
}
