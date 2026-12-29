import { load, save } from '../shell/persist.ts'
// Resize updates one preference, not every thread's tab list.
import { useSyncExternalStore } from 'react'
import { getState, localClient, machineOfThreadId, subscribe as subscribeApp, threadClientOrNull, threadSyncKey, useApp } from '../state.ts'
import { closeActiveTab, closeTerminal, fileTabBuffer, openTab, tabsInView } from '../tabs/open.ts'
import { getActiveRegion } from '../nav/focusRegions.ts'
import { fileTabActivity, getBuffer } from './fileBuffers.ts'
import { fileLeaveBlocked } from './leaveGuard.ts'
import { requestCloseDirty } from '../tabs/closeDirtyRequest.ts'
import { requestSideChatClose } from './sideDiscard.ts'
import type { Tab } from '../tabs/model.ts'
import { clampPanelWidth, flushSharedPanelWidth, getSharedPanelWidth, PANEL_WIDTH_DEFAULT, setSharedPanelWidthEnabled, setSharedPanelWidthValue, subscribeSharedPanelWidth } from './sharedWidth.ts'
import { getGroupsUi } from '../pals/groups.ts'
import { graphemePrefixWithinUnits } from '../../../../packages/koko-client/src/text.ts'

export type DockTab = 'agents' | 'swarm' | 'side' | 'activity' | 'changes' | 'explorer' | 'project' | 'map' | 'notes' | 'tasks' | 'review' | 'artifacts' | 'terminal' | 'preview' | 'links' | 'devices' | 'agent-browser'
  | `side:${string}` | `browser:${string}` | `terminal:${string}` | `file:${'thread' | 'project'}:${string}` | `diff:${string}`
type Document = Extract<Tab, { kind: 'file' | 'diff' | 'terminal' | 'review' | 'preview' }>
export function dockDocument(tab: DockTab | null): Document | null {
  if (!tab) return null
  if (tab === 'review') return { kind: 'review' }
  if (/^browser:[\w-]+$/.test(tab)) return { kind: 'preview' }
  const terminal = /^terminal:([^/\0]+)(?:\/([^/\0]+))?$/.exec(tab)
  if (terminal) return { kind: 'terminal', id: terminal[2] ?? terminal[1]!, machineId: terminal[2] ? terminal[1] : undefined }
  if (tab === 'diff:') return { kind: 'diff' }
  const file = /^(file:project|file:thread|diff):(.+)$/.exec(tab)
  if (!file || /^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|\0/i.test(file[2]!)) return null
  return file[1] === 'diff' ? { kind: 'diff', path: file[2]! } : { kind: 'file', path: file[2]!, root: file[1] === 'file:thread' ? 'thread' : 'project' }
}
export interface DockState {
  open: boolean
  tabs: DockTab[]
  tab: DockTab | null
  width: number
  instant: boolean
  labels?: Partial<Record<DockTab, string>>
  preview?: DockTab
}
const DEFAULT: DockState = { open: false, tabs: [], tab: null, width: PANEL_WIDTH_DEFAULT, instant: false }
const TABS: DockTab[] = ['agents', 'swarm', 'side', 'activity', 'changes', 'explorer', 'project', 'map', 'notes', 'tasks', 'artifacts', 'links', 'devices', 'agent-browser']
/** A renamed tab label, capped at 80 units without splitting a character. */
export function dockTabLabel(name: string): string {
  return graphemePrefixWithinUnits(name.trim(), 80)
}
export function sideThreadId(tab: DockTab | null) {
  return tab?.startsWith('side:') ? tab.slice(5) : null
}
function restoreChoice(item: Partial<DockState>, owner: string, legacy = false): DockState {
  const tabs = new Set<DockTab>()
  if (Array.isArray(item.tabs)) for (const tab of item.tabs) {
    if (typeof tab !== 'string') continue
    const side = sideThreadId(tab)
    if (TABS.includes(tab) || (side && side !== owner && /^[\w-]+$/.test(side)) || (!legacy && dockDocument(tab))) tabs.add(tab)
  }
  const width = typeof item.width === 'number' && Number.isFinite(item.width) ? clampPanelWidth(item.width) : DEFAULT.width
  const ordered = [...tabs]
  const labels = ordered.filter(id => typeof item.labels?.[id] === 'string').map(id => [id, dockTabLabel(item.labels![id]!)])
  return { open: item.open === true, tabs: ordered, tab: item.tab && tabs.has(item.tab) ? item.tab : ordered[0] ?? null, width, instant: false,
    ...(labels.length ? { labels: Object.fromEntries(labels) } : {}),
    ...(item.preview && tabs.has(item.preview) && /^(file|diff):/.test(item.preview) ? { preview: item.preview } : {}) }
}
export function restoreDockChoices(value: unknown): Map<string, DockState> {
  const restored = new Map<string, DockState>()
  if (!Array.isArray(value)) return restored
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[1] || typeof entry[1] !== 'object') continue
    const [key, item] = entry
    restored.set(key, restoreChoice(item, key, true))
  }
  return restored
}
/** Threads whose saved dock still had the terminal panel (saved before ADE-54). */
export function legacyTerminalThreads(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is [string, { tabs: unknown[] }] => Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1]?.tabs) && entry[1].tabs.includes('terminal')).map(([key]) => key)
}
const saved = load<unknown>('koko.dock.choices', null)
const choices = new Map<string, DockState>()
const storageKey = (key: string) => `koko.dock.thread.${key}`
const previous = restoreDockChoices(saved)
// Move live terminal panels to background tabs once the daemon connects.
const legacy = legacyTerminalThreads(saved)
if (legacy.length) {
  const off = subscribeApp(() => {
    const client = getState().status === 'open' ? localClient() : null
    // A listener must never throw into the app's emit: anything but a live client (a test stub) waits.
    if (typeof client?.call !== 'function') return
    off()
    save('koko.dock.choices', [...previous])
    // Background migration, not a user action: a thread whose machine is away simply keeps its saved choice.
    for (const threadId of legacy) {
      const owner = threadClientOrNull(threadId)
      if (!owner) continue
      void owner.call('terminals.list', { thread_id: threadId }).then(({ terminals }) => {
        for (const info of terminals) if (info.alive) openTab(threadId, { kind: 'terminal', id: info.id }, { activate: false, focus: false })
      }, () => {})
    }
  })
}
const listeners = new Set<() => void>()
const emit = () => { for (const listener of listeners) listener() }
// A shared-width change (this window, or another one telling us) re-widths every thread at once.
subscribeSharedPanelWidth(emit)
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export { subscribe as subscribeDock }
/** Dock states loaded this session, for following their terminals (#115). A thread never opened has none loaded. */
export const knownDockStates = (): DockState[] => [...choices.values()]
function ownerMachine(id: string | null) {
  if (!id) return undefined
  const state = getState()
  return state.selectedId === id ? state.selectedMachineId : machineOfThreadId(id)
}
const dockKey = (id: string | null, machine?: string) => id ? threadSyncKey(id, machine) : 'home'
/** The thread's own stored dock, width included, whether or not the shared width is in use. */
function getStoredDock(id: string | null, machine = ownerMachine(id)) {
  const key = dockKey(id, machine)
  const cached = choices.get(key)
  if (cached) return cached
  const item = load<Partial<DockState> | null>(storageKey(key), null)
  const restored = item ? restoreChoice(item, id ?? '') : !machine && previous.get(id ?? 'home')
  if (!restored) return DEFAULT
  choices.set(key, restored)
  return restored
}
const effective = new Map<string, { stored: DockState; width: number; state: DockState }>()
/**
 * The dock as shown: while the shared panel width is on (`sharedWidth.ts`), every thread shows
 * that width and its own stored width is left untouched underneath, ready to return when the
 * setting goes off. The derived state is cached so subscribers see a stable object.
 */
export function getDock(id: string | null, machine = ownerMachine(id)) {
  const stored = getStoredDock(id, machine)
  const shared = getSharedPanelWidth()
  if (!shared.enabled || shared.width === null || stored.width === shared.width) return stored
  const key = dockKey(id, machine)
  const cached = effective.get(key)
  if (cached && cached.stored === stored && cached.width === shared.width) return cached.state
  const state = { ...stored, width: shared.width }
  effective.set(key, { stored, width: shared.width, state })
  return state
}
/** Turn the shared panel width on or off, seeding it from the current thread's own width. */
export function setSharePanelWidth(next: boolean) {
  setSharedPanelWidthEnabled(next, getStoredDock(getState().selectedId).width)
}
export function useDock(id: string | null) {
  const machine = useApp(s => s.selectedId === id ? s.selectedMachineId : undefined)
  return useSyncExternalStore(subscribe, () => getDock(id, machine))
}
export function setDock(id: string | null, patch: Partial<DockState>, machine = ownerMachine(id)) {
  const key = dockKey(id, machine)
  // While sharing is on, a resize writes the shared width, never the thread's own stored width.
  if (patch.width !== undefined && getSharedPanelWidth().enabled) {
    setSharedPanelWidthValue(patch.width)
    const { width: _shared, ...rest } = patch
    if (!Object.keys(rest).length) return
    patch = rest
  }
  const current = getStoredDock(id, machine)
  const next = { ...current, ...patch }
  if (next.tabs === current.tabs && next.tab === current.tab && next.open === current.open && next.width === current.width && next.instant === current.instant && next.labels === current.labels && next.preview === current.preview) return
  if (next.tabs !== current.tabs) {
    if (next.preview && !next.tabs.includes(next.preview)) delete next.preview
    if (next.labels) next.labels = Object.fromEntries(Object.entries(next.labels).filter(([key]) => next.tabs.includes(key as DockTab)))
  }
  choices.set(key, next)
  save(storageKey(key), { ...next, instant: false })
  emit()
}
export function toggleDock(instant = false) {
  const openGroupId = getGroupsUi().open?.groupId
  const id = openGroupId ? `pal-group:${openGroupId}` : getState().selectedId
  setDock(id, { open: !getDock(id).open, instant })
}
/** Leaving the dock's active file tab for another (#296): a failed/conflicted draft, or a pending autosave
 *  flush, blocks or defers the switch; `proceed` re-runs it once the draft is settled. */
function guardDockSwitch(id: string | null, to: DockTab, proceed: () => void): boolean {
  const current = getDock(id)
  if (!current.tab || current.tab === to) return false
  return fileLeaveBlocked(dirtyDockBuffer(id, current.tab), () => {
    if (getDock(id).tab === current.tab) proceed()
  })
}

export function chooseTab(id: string | null, tab: DockTab, instant?: boolean) {
  if (guardDockSwitch(id, tab, () => chooseTab(id, tab, instant))) return
  const current = getDock(id)
  setDock(id, { instant: instant ?? current.instant, tab, tabs: current.tabs.includes(tab) ? current.tabs : [...current.tabs, tab] })
}
export function openSwarmPanel(threadId: string, machineId?: string) {
  const current = getDock(threadId, machineId)
  setDock(threadId, { open: true, tab: 'swarm', tabs: current.tabs.includes('swarm') ? current.tabs : [...current.tabs, 'swarm'] }, machineId)
}
export function openSideThread(ownerId: string, targetId: string, machine = ownerMachine(ownerId)) {
  if (ownerId === targetId) return
  const tab: DockTab = `side:${targetId}`
  if (guardDockSwitch(ownerId, tab, () => openSideThread(ownerId, targetId, machine))) return
  const { tabs } = getDock(ownerId, machine)
  setDock(ownerId, { open: true, tab, tabs: tabs.includes(tab) ? tabs : [...tabs, tab] }, machine)
}
export function finishSideChat(ownerId: string, targetId: string, machine: string | undefined) {
  const current = getDock(ownerId, machine)
  if (!current.tabs.includes('side')) return
  const side: DockTab = `side:${targetId}`
  const tabs = current.tabs.filter(tab => tab !== side).map(tab => tab === 'side' ? side : tab)
  setDock(ownerId, { tabs, tab: current.tab === 'side' ? side : current.tab }, machine)
}
export function dirtyDockBuffer(id: string | null, tab: DockTab) {
  if (!tab.startsWith('file:')) return null
  const doc = dockDocument(tab)
  const key = doc && fileTabBuffer(id, doc)
  return key && getBuffer(key)?.dirty ? key : null
}
/** The buffer key behind a dock file tab, dirty or not (its tab's save state reads from it). */
export function dockBufferKey(id: string | null, tab: DockTab) {
  if (!tab.startsWith('file:')) return null
  const doc = dockDocument(tab)
  return doc ? fileTabBuffer(id, doc) : null
}
export function openDockFile(id: string, tab: `file:${'thread' | 'project'}:${string}` | `diff:${string}`, preview = false) {
  if (guardDockSwitch(id, tab, () => openDockFile(id, tab, preview))) return
  const current = getDock(id)
  if (current.tabs.includes(tab)) {
    setDock(id, { tab, preview: !preview && current.preview === tab ? undefined : current.preview })
    return
  }
  const replace = preview && current.preview && !dirtyDockBuffer(id, current.preview)
  const tabs = replace ? current.tabs.map(t => t === current.preview ? tab : t) : [...current.tabs, tab]
  setDock(id, { tab, tabs, preview: preview ? tab : current.preview })
}
export function closeFocusedTab() {
  if (tabsInView() && getActiveRegion() === 'dock') {
    const id = getState().selectedId
    const dock = getDock(id)
    if (dock.open && dock.tab) { closeTab(id, dock.tab); return true }
  }
  return closeActiveTab()
}
export function closeTab(id: string | null, tab: DockTab, machine = ownerMachine(id)) {
  const current = getDock(id, machine)
  if (!current.tabs.includes(tab)) return
  // An unused side chat discards on close instead of staying listed empty
  // (#51). The open pane decides; it archives first, then closes this tab.
  const sideId = sideThreadId(tab)
  if (id && sideId && requestSideChatClose(id, sideId, machine)) return
  // A save or reload in flight keeps its tab: the close slot spins, and ⌘W waits with it.
  const activity = fileTabActivity(dockBufferKey(id, tab))
  if (activity === 'saving' || activity === 'reloading') return
  const buffer = dirtyDockBuffer(id, tab)
  const doc = dockDocument(tab)
  if (buffer && doc?.kind === 'file') {
    requestCloseDirty({ buffer, name: doc.path.split('/').pop()!, close: () => closeTab(id, tab, machine) })
    return
  }
  if (doc?.kind === 'terminal' && id) closeTerminal(id, doc)
  const tabs = current.tabs.filter((t) => t !== tab)
  setDock(id, { tabs, tab: current.tab === tab ? tabs[Math.min(current.tabs.indexOf(tab), tabs.length - 1)] ?? null : current.tab }, machine)
}

export function moveTab(id: string | null, tab: DockTab, to: number) {
  const current = getDock(id)
  const tabs = current.tabs.filter((t) => t !== tab)
  tabs.splice(Math.max(0, Math.min(tabs.length, to)), 0, tab)
  setDock(id, { tabs })
}

export const DOCK_MIN = 416 // desktop App.tsx: RIGHT_DOCK_MIN_WIDTH
/** `sidebarWidth` is the thread panel's current width, 0 while it is closed. */
export function dockGeometry(windowWidth: number, sidebarWidth: number, preferred: number) {
  const available = Math.max(0, windowWidth - 52 - 8 - sidebarWidth)
  const overlay = available < DOCK_MIN + 320
  const max = Math.max(0, overlay ? available : available - 320)
  return { overlay, max, width: Math.min(max, Math.max(DOCK_MIN, preferred)) }
}

export interface DockDrag { id: string | null; x: number; width: number; max: number }
let drag: DockDrag | null = null
export function startDockDrag(value: DockDrag) { drag = value; emit() }
export function finishDockDrag() { if (drag) { drag = null; flushSharedPanelWidth(); emit() } }
export function useDockDrag() { return useSyncExternalStore(subscribe, () => drag) }
export function moveDockDrag(x: number) {
  // `drag.width` is the preferred width, which a narrow window may display clamped to `drag.max`:
  // dragging wider there must not shrink the stored (possibly shared) width down to that maximum,
  // and dragging narrower reduces the preference itself.
  if (drag) setDock(drag.id, { width: Math.min(Math.max(drag.max, drag.width), Math.max(DOCK_MIN, drag.width + drag.x - x)) })
}
