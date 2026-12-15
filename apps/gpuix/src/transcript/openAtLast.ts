// The per-device "open at your last message" switch (#532): off by default, so
// opening is exactly as before. On, a cold open anchors on the reader's last
// message when the reply below it is taller than the viewport; a saved
// scrolled-up place and a notification-driven open both win over it. Stored
// with the app preferences (`platform/prefs.ts`), like the math switch.
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'

const KEY = 'transcript.openAtLastMessage'
let enabled = readPref<boolean>(KEY, false)
const listeners = new Set<() => void>()

export function useOpenAtLastMessage(): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener) },
    () => enabled,
  )
}

export function setOpenAtLastMessage(next: boolean) {
  if (next === enabled) return
  enabled = next
  writePref(KEY, next)
  for (const listener of listeners) listener()
}

/** Threads a notification is opening right now: those opens land as today. */
const notificationOpens = new Map<string, number>()
export function markNotificationOpen(threadId: string) {
  notificationOpens.set(threadId, Date.now())
}
/** Consume a notification-open mark for `threadId` (fresh marks only). */
export function takeNotificationOpen(threadId: string): boolean {
  const at = notificationOpens.get(threadId)
  if (at === undefined) return false
  notificationOpens.delete(threadId)
  return Date.now() - at < 10_000
}
