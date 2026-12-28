// Pure model for desktop Notes tabs: one pinned gallery tab ('gallery') followed
// by unique open note IDs in strip order. `active === null` means the pinned
// gallery tab is active; otherwise `active` is guaranteed to be in `tabs`.

export const NOTES_GALLERY_TAB = 'gallery'

export interface NotesTabsState {
  tabs: string[]
  active: string | null
}

export const EMPTY_NOTES_TABS: NotesTabsState = { tabs: [], active: null }

export function openNoteTab(state: NotesTabsState, id: string): NotesTabsState {
  if (!id) return state
  if (state.tabs.includes(id)) {
    return state.active === id ? state : { tabs: state.tabs, active: id }
  }
  return { tabs: [...state.tabs, id], active: id }
}

export function selectNoteTab(state: NotesTabsState, id: string | null): NotesTabsState {
  if (id === null || id === NOTES_GALLERY_TAB) {
    return state.active === null ? state : { tabs: state.tabs, active: null }
  }
  if (!state.tabs.includes(id)) return state
  return state.active === id ? state : { tabs: state.tabs, active: id }
}

export function closeNoteTab(state: NotesTabsState, id: string): NotesTabsState {
  const at = state.tabs.indexOf(id)
  if (at < 0) return state
  const tabs = state.tabs.filter((_, index) => index !== at)
  const active = state.active !== id
    ? state.active
    : tabs[at] ?? tabs[at - 1] ?? null
  return { tabs, active }
}

export function closeOtherNoteTabs(state: NotesTabsState, keepId: string | null): NotesTabsState {
  if (keepId === null || keepId === NOTES_GALLERY_TAB) {
    return state.tabs.length === 0 && state.active === null ? state : EMPTY_NOTES_TABS
  }
  if (!state.tabs.includes(keepId)) return state
  if (state.tabs.length === 1 && state.active === keepId) return state
  return { tabs: [keepId], active: keepId }
}

export function closeNoteTabsToRight(state: NotesTabsState, id: string): NotesTabsState {
  const at = state.tabs.indexOf(id)
  if (at < 0 || at === state.tabs.length - 1) return state
  const tabs = state.tabs.slice(0, at + 1)
  const active = state.active !== null && !tabs.includes(state.active) ? id : state.active
  return { tabs, active }
}

export function closeAllNoteTabs(): NotesTabsState {
  return EMPTY_NOTES_TABS
}

export function replaceNoteTab(state: NotesTabsState, oldId: string, newId: string): NotesTabsState {
  if (!newId || oldId === newId) return state
  const at = state.tabs.indexOf(oldId)
  if (at < 0) return state
  const tabs: string[] = []
  for (const id of state.tabs) {
    const next = id === oldId ? newId : id
    if (!tabs.includes(next)) tabs.push(next)
  }
  const active = state.active === oldId ? newId : state.active
  return { tabs, active }
}

export function pruneNoteTabs(state: NotesTabsState, validIds: ReadonlySet<string>): NotesTabsState {
  const tabs = state.tabs.filter((id) => validIds.has(id))
  if (tabs.length === state.tabs.length) {
    return state.active === null || tabs.includes(state.active) ? state : { tabs, active: null }
  }
  if (state.active === null || tabs.includes(state.active)) {
    return { tabs, active: state.active }
  }
  const oldIndex = state.tabs.indexOf(state.active)
  let remainingBefore = 0
  for (let i = 0; i < oldIndex; i++) {
    if (validIds.has(state.tabs[i]!)) remainingBefore++
  }
  const active = tabs[remainingBefore] ?? tabs[remainingBefore - 1] ?? null
  return { tabs, active }
}

export function cycleNoteTabs(state: NotesTabsState, delta: 1 | -1): NotesTabsState {
  if (state.tabs.length === 0) return state
  const order: (string | null)[] = [null, ...state.tabs]
  const at = Math.max(0, order.indexOf(state.active))
  const next = order[(at + delta + order.length) % order.length]!
  return next === state.active ? state : { tabs: state.tabs, active: next }
}

export function numberNoteTab(state: NotesTabsState, n: number): NotesTabsState {
  if (n === 1) return selectNoteTab(state, null)
  if (n === 9) {
    const last = state.tabs.at(-1)
    return last ? selectNoteTab(state, last) : state
  }
  if (n >= 2 && n <= 8) {
    const target = state.tabs[n - 2]
    return target ? selectNoteTab(state, target) : state
  }
  return state
}

export function reopenNoteTabAt(state: NotesTabsState, id: string, index: number): NotesTabsState {
  if (!id) return state
  if (state.tabs.includes(id)) return selectNoteTab(state, id)
  const tabs = state.tabs.slice()
  const at = Math.max(0, Math.min(tabs.length, index))
  tabs.splice(at, 0, id)
  return { tabs, active: id }
}

export function readNotesTabs(raw: unknown, legacyLastOpenId: string | null): NotesTabsState {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const candidate = raw as { tabs?: unknown; active?: unknown }
    if (Array.isArray(candidate.tabs)) {
      const seen = new Set<string>()
      const tabs: string[] = []
      for (const entry of candidate.tabs) {
        if (typeof entry !== 'string' || !entry || seen.has(entry)) continue
        seen.add(entry)
        tabs.push(entry)
      }
      const active = typeof candidate.active === 'string' && seen.has(candidate.active) ? candidate.active : null
      return { tabs, active }
    }
  }
  if (typeof legacyLastOpenId === 'string' && legacyLastOpenId) {
    return { tabs: [legacyLastOpenId], active: legacyLastOpenId }
  }
  return EMPTY_NOTES_TABS
}
