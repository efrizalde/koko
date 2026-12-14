// The pending "Save changes?" request for a file tab with unsaved edits (ADE-61), also raised when leaving a
// draft whose save failed or conflicted (#296): `close` is then the blocked navigation, run only after the
// reader saves, overwrites, reloads, or explicitly discards. UI-free, so `open.ts` (loaded by fixtures
// before any React or native module) can raise it; `CloseDirty.tsx` shows it.
import { useSyncExternalStore } from 'react'

export type CloseDirtyRequest = { buffer: string; name: string } & ({ leafId: string; key: string } | { close: () => void })
let pending: CloseDirtyRequest | null = null
const listeners = new Set<() => void>()

export function requestCloseDirty(request: CloseDirtyRequest | null) { pending = request; for (const listener of listeners) listener() }
export function useCloseDirtyRequest() {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => pending)
}
