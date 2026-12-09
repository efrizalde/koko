// The per-device math switch (#75): whether replies and Markdown previews typeset formulas. On by
// default; off restores the plain-text rendering exactly (no splitting, no rewriting, math fences
// read as code). Stored with the app preferences (`platform/prefs.ts`), so it follows this device,
// not the account.
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'

const KEY = 'markdown.math'
let enabled = readPref<boolean>(KEY, true)
const listeners = new Set<() => void>()

export function useMathEnabled(): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener) },
    () => enabled,
  )
}

export function setMathEnabled(next: boolean) {
  if (next === enabled) return
  enabled = next
  writePref(KEY, next)
  for (const listener of listeners) listener()
}
