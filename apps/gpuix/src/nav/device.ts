// This installation's device id, for state the daemon scopes per device
// (manual unread marks, #50). Made once and kept with the app preferences,
// so a restart is the same device and another computer is not.
import { randomUUID } from 'node:crypto'
import { readPref, writePref } from '../platform/prefs.ts'

let cached: string | undefined

export function desktopDeviceId(): string {
  if (cached) return cached
  const saved = readPref<string>('deviceId', '')
  if (saved) return (cached = saved)
  cached = `desktop-${randomUUID()}`
  try {
    writePref('deviceId', cached)
  } catch {
    // A read-only home costs a fresh id next launch, nothing more.
  }
  return cached
}
