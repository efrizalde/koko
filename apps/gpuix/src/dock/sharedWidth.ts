// Shared right-panel width (#1116): an opt-in, per-device setting that keeps one dock width for
// every thread instead of each thread's own (`dock/store.ts` still stores the per-thread widths,
// and they come back when this is turned off). Off by default.
//
// The value lives with the app preferences (`platform/prefs.ts`), like interface size, so every
// window process on this device reads the same one: a window that changes it tells the others
// through the window registry (`windows/registry.ts`), and they re-read it without reopening.
// A narrow window only displays the shared width clamped to its own maximum (`dockGeometry`);
// the stored value is never rewritten to fit one window.
//
// Resizing is a drag, so the width applies in memory at once and the file write is debounced
// (flushed when the drag ends). A write storage rejects keeps the width for this session instead
// of snapping the panel back, and the next resize or drag end tries again. That tolerance is
// only for the width: turning the setting on or off writes first and lets a rejection surface,
// exactly like the neighbouring panel settings.
import { useSyncExternalStore } from 'react'
import { readPref, reloadPrefs, writePref } from '../platform/prefs.ts'

export const PANEL_WIDTH_MIN = 416
export const PANEL_WIDTH_MAX = 1600
export const PANEL_WIDTH_DEFAULT = 538
const PREF = 'panels.sharedWidth'
const WRITE_DELAY_MS = 400

export interface SharedPanelWidth {
  enabled: boolean
  /** The shared width, kept while the setting is off so turning it back on reuses it. */
  width: number | null
}

export const clampPanelWidth = (width: number): number =>
  Number.isFinite(width) ? Math.max(PANEL_WIDTH_MIN, Math.min(PANEL_WIDTH_MAX, width)) : PANEL_WIDTH_DEFAULT

export function normalizeSharedPanelWidth(value: unknown): SharedPanelWidth {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Partial<SharedPanelWidth>
  return {
    enabled: raw.enabled === true,
    width: typeof raw.width === 'number' && Number.isFinite(raw.width) ? clampPanelWidth(raw.width) : null,
  }
}

export interface SharedPanelWidthDeps {
  read: () => unknown
  write: (value: SharedPanelWidth) => void
  /** Tell the other window processes to re-read the saved value. */
  tell?: () => void
  schedule?: (fn: () => void, ms: number) => unknown
  cancel?: (handle: unknown) => void
}

export function createSharedPanelWidth(deps: SharedPanelWidthDeps) {
  let state = normalizeSharedPanelWidth(deps.read())
  let dirty = false
  let timer: unknown
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of [...listeners]) listener() }
  const tell = () => { try { deps.tell?.() } catch { /* the saved value is what matters; a missed tell is picked up on activation */ } }
  const schedule = deps.schedule ?? ((fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle })
  const cancel = deps.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const stopTimer = () => { if (timer !== undefined) { cancel(timer); timer = undefined } }

  /** Write a pending width now (the drag ended). A rejected write keeps the session width and stays pending. */
  function flush() {
    stopTimer()
    if (!dirty) return
    try {
      deps.write(state)
    } catch {
      return // kept for the session; the next resize or drag end retries
    }
    dirty = false
    tell()
  }

  return {
    get: (): SharedPanelWidth => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    /**
     * Turn sharing on or off. The first turn-on seeds the shared width from `seed` (the current
     * thread's own width, so the panel does not jump); later turn-ons reuse the kept width.
     * Writes first, like the other panel settings: a rejection leaves the setting unchanged.
     */
    setEnabled(next: boolean, seed?: number) {
      if (next === state.enabled && (!next || state.width !== null)) return
      const value: SharedPanelWidth = { enabled: next, width: state.width ?? clampPanelWidth(seed ?? PANEL_WIDTH_DEFAULT) }
      stopTimer()
      deps.write(value)
      dirty = false
      state = value
      emit()
      tell()
    },
    /** A resize while sharing is on: applies at once, saves shortly after (or at `flush`). */
    setWidth(width: number) {
      if (!state.enabled) return
      const next = clampPanelWidth(width)
      if (next === state.width) return
      state = { ...state, width: next }
      dirty = true
      emit()
      stopTimer()
      timer = schedule(flush, WRITE_DELAY_MS)
    },
    flush,
    /** Adopt the value another window saved. A pending local width gives way to it. */
    reload(value: unknown) {
      const next = normalizeSharedPanelWidth(value)
      if (next.enabled === state.enabled && next.width === state.width) return
      stopTimer()
      dirty = false
      state = next
      emit()
    },
  }
}

const shared = createSharedPanelWidth({
  read: () => readPref<unknown>(PREF, undefined),
  write: (value) => writePref(PREF, value),
  tell: () => tellSiblings?.(),
})

let tellSiblings: (() => void) | null = null

export const getSharedPanelWidth = shared.get
export const subscribeSharedPanelWidth = shared.subscribe
export const setSharedPanelWidthEnabled = shared.setEnabled
export const setSharedPanelWidthValue = shared.setWidth
export const flushSharedPanelWidth = shared.flush

export function useSharedPanelWidthEnabled(): boolean {
  return useSyncExternalStore(shared.subscribe, () => shared.get().enabled)
}

/**
 * Follow the other window processes (`windows/registry.ts`): told when one changes the setting
 * or the width, and re-reading on activation in case a tell was missed, like interface size.
 */
export function installSharedPanelWidthSiblings(
  siblings: { tell: () => void; listen: (listener: () => void) => void },
  onActive?: (listener: () => void) => () => void,
) {
  tellSiblings = siblings.tell
  const follow = () => {
    try { shared.reload(reloadPrefs()[PREF]) } catch { /* an unreadable prefs file keeps this window's value */ }
  }
  siblings.listen(follow)
  onActive?.(follow)
}
