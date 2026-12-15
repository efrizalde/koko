// File-tab preferences, kept with the rest of the UI state (`shell/persist.ts`):
// whether long lines wrap, and the Markdown preview outline's depth and visibility.
import { useSyncExternalStore } from 'react'
import { load, save } from '../shell/persist.ts'

const listeners = new Set<() => void>()
const emit = () => { for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

const WRAP = 'koko.files.wrap'
let wrap: boolean | null = null
const readWrap = () => (wrap ??= load<boolean>(WRAP, true))

/** "Wrap lines" (on by default): code in file tabs wraps at the editor's width; off, long lines scroll sideways. */
export function useWrapLines(): boolean {
  return useSyncExternalStore(subscribe, readWrap)
}
export function setWrapLines(on: boolean) {
  wrap = on
  save(WRAP, on)
  emit()
}

export interface OutlinePrefs {
  /** Deepest heading level the outline lists, 1-6. */
  depth: number
  hidden: boolean
}

const OUTLINE = 'koko.files.outline'
let outline: OutlinePrefs | null = null
const readOutline = (): OutlinePrefs => {
  if (!outline) {
    const stored = load<Partial<OutlinePrefs>>(OUTLINE, {})
    outline = {
      depth: Number.isInteger(stored.depth) ? Math.min(6, Math.max(1, stored.depth!)) : 6,
      hidden: stored.hidden === true,
    }
  }
  return outline
}

/** The Markdown preview outline: shown by default, listing headings to H6 until the reader narrows it. */
export function useOutlinePrefs(): OutlinePrefs {
  return useSyncExternalStore(subscribe, readOutline)
}
export function setOutlinePrefs(patch: Partial<OutlinePrefs>) {
  outline = { ...readOutline(), ...patch }
  save(OUTLINE, outline)
  emit()
}
