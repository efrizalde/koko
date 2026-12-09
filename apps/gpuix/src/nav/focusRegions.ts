// F6 focus regions: the workspace's major areas cycle in a stable order —
// sidebar, conversation, composer, then the dock when it is open; in Settings,
// the section list and the content pane. Each area registers how to take focus
// (and whether it is on screen); several panes may register the same area, and
// the cycle takes the first registration that accepts. The area that last held
// focus is remembered, so the cycle continues from where the reader is, and
// each area keeps its own place (the sidebar's cursor row, the composer's
// caret, the dock's active tab) for when focus returns.
import { useSyncExternalStore } from 'react'
import { getNav } from './store.ts'

export type FocusRegionId = 'sidebar' | 'conversation' | 'composer' | 'dock' | 'settings-sections' | 'settings-content'

export interface FocusRegion {
  /** Take keyboard focus; false when this registration cannot (a background pane, an unmounted row). */
  focus: () => boolean
  /** On screen now; a hidden area is skipped, never focused blind. */
  visible: () => boolean
}

const HOME_ORDER: FocusRegionId[] = ['sidebar', 'conversation', 'composer', 'dock']
const SETTINGS_ORDER: FocusRegionId[] = ['settings-sections', 'settings-content']

const regions = new Map<FocusRegionId, Set<FocusRegion>>()
const listeners = new Set<() => void>()
let active: FocusRegionId | null = null

function emit() {
  for (const listener of listeners) listener()
}

export function registerFocusRegion(id: FocusRegionId, region: FocusRegion): () => void {
  let set = regions.get(id)
  if (!set) regions.set(id, (set = new Set()))
  set.add(region)
  return () => {
    set.delete(region)
    if (set.size === 0) regions.delete(id)
  }
}

/** An area reports that focus landed inside it (a click, a row taking focus), so the cycle continues from there. */
export function noteRegionFocus(id: FocusRegionId) {
  if (active === id) return
  active = id
  emit()
}

export function getActiveRegion(): FocusRegionId | null {
  return active
}

/** The area holding focus, for its keyboard focus ring. */
export function useActiveRegion(): FocusRegionId | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => active,
  )
}

/** The next visible area after `current` in `order`, wrapping; `current` itself when it is the only one. Pure: the cycle's order logic. */
export function nextRegionId(order: readonly FocusRegionId[], visible: ReadonlySet<FocusRegionId>, current: FocusRegionId | null, direction: 1 | -1): FocusRegionId | null {
  const shown = order.filter((id) => visible.has(id))
  if (!shown.length) return null
  const at = current ? shown.indexOf(current) : -1
  if (at < 0) return direction === 1 ? shown[0]! : shown[shown.length - 1]!
  return shown[(at + direction + shown.length) % shown.length]!
}

/** F6 / Shift+F6: move focus to the next (or previous) visible area. Returns whether focus moved. */
export function cycleFocusRegion(direction: 1 | -1): boolean {
  const order = getNav().settingsOpen ? SETTINGS_ORDER : HOME_ORDER
  const visible = new Set<FocusRegionId>()
  for (const id of order) {
    for (const region of regions.get(id) ?? []) if (region.visible()) visible.add(id)
  }
  if (!visible.size) return false
  // Try each area in cycle order until one accepts focus: a pane that cannot
  // take it (background pane, row not mounted yet) must not swallow the key.
  let current = active
  for (let step = 0; step < visible.size; step++) {
    const id = nextRegionId(order, visible, current, direction)
    if (!id) return false
    for (const region of regions.get(id) ?? []) {
      if (region.visible() && region.focus()) {
        noteRegionFocus(id)
        return true
      }
    }
    current = id
  }
  return false
}
