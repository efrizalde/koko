// The per-device "mask sensitive details" switch: display-only masking for
// sharing or recording the window. Stored with the app preferences
// (`platform/prefs.ts`), so it follows this device, not the account, and
// defaults off. When the saved preferences cannot be read, masking stays on
// rather than flashing secrets while the setting is unavailable; the load is
// synchronous, so there is no unmasked first frame either way.
import { useSyncExternalStore } from 'react'
import { reloadPrefs, writePref } from '../platform/prefs.ts'

const KEY = 'privacy.maskSensitive'

function load(): boolean {
  try {
    return reloadPrefs()[KEY] === true
  } catch {
    return true
  }
}

let enabled = load()
const listeners = new Set<() => void>()

export const maskSensitiveEnabled = (): boolean => enabled

export function useMaskSensitive(): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener) },
    () => enabled,
  )
}

export function setMaskSensitive(next: boolean) {
  if (next === enabled) return
  writePref(KEY, next)
  enabled = next
  for (const listener of listeners) listener()
}
