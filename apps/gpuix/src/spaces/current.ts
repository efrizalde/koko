// The active space (`docs/specs/spaces.md` §7.2–7.3). Client state: the daemon has no
// current space. Views follow projects, so opening anything that lives in another
// space makes that space active. A space remembers its chat (thread or draft), never
// a page: switching keeps the page and swaps the chat behind it, so Home always
// shows the active space.
import { useMemo, useSyncExternalStore } from 'react'
import { orderProjects } from '@/state/sidebarOrganize'
import { inSpace, spaceOfProject } from '../../../../packages/koko-client/src/spaces.ts'
import { isFreeChatProject, type Project, type Space, type SpaceId } from '../../../../packages/koko-client/src/types.ts'
import { currentEntry, goPage, isNavEntryValid, sameNavEntry, selectChat } from '../nav/history.ts'
import { getNav, setNav, subscribeNav, type NavEntry } from '../nav/store.ts'
import { getState, subscribe, useApp } from '../state.ts'
import { toast } from '../shell/toasts.tsx'
import { shouldMoveAfterDeleteSpace } from './deleteSpaceSpoken.ts'
import { getSpaces, subscribeSpaces } from './store.ts'

/**
 * The space to scope to. Null when the daemon has no spaces (the feature is off). While
 * the first `spaces.list` is in flight the persisted id scopes the sidebar already.
 */
export function currentSpaceId(): SpaceId | null {
  const { supported, spaces } = getSpaces()
  const saved = getNav().spaceId
  if (supported === false) return null
  if (supported === null) return saved
  if (saved && spaces.some((space) => space.id === saved)) return saved
  return spaces[0]?.id ?? null
}

function subscribeAll(listener: () => void) {
  const stops = [subscribeNav(listener), subscribeSpaces(listener)]
  return () => { for (const stop of stops) stop() }
}

export function useCurrentSpaceId(): SpaceId | null {
  return useSyncExternalStore(subscribeAll, currentSpaceId)
}

export function useCurrentSpace(): Space | null {
  const id = useCurrentSpaceId()
  const spaces = useSyncExternalStore(subscribeSpaces, () => getSpaces().spaces)
  return useMemo(() => spaces.find((space) => space.id === id) ?? null, [spaces, id])
}

/** The projects of the active space (all of them when the feature is off). Lookups by id keep using `state.projects`. */
export function useSpaceProjects(): Project[] {
  const projects = useApp((s) => s.projects)
  const spaceId = useCurrentSpaceId()
  return useMemo(() => scopedProjects(projects, spaceId), [projects, spaceId])
}

export function scopedProjects(projects: readonly Project[], spaceId: SpaceId | null): Project[] {
  return spaceId === null ? [...projects] : projects.filter((project) => isFreeChatProject(project.id) || project.space_id === spaceId)
}

/** The active space for non-React callers: this space's projects. */
export function spaceProjects(): Project[] {
  return scopedProjects(getState().projects, currentSpaceId())
}

/** Whether an item of `projectId` shows in the active space (null project, free chat and unknown projects always do). */
export const inCurrentSpace = (projectId: string | null | undefined) => inSpace(projectId, getState().projects, currentSpaceId())

// ---- switching ----

const switched = new Set<() => void>()
/** Called after a switch settles; the thread panel scrolls to its top. */
export function onSpaceSwitched(listener: () => void): () => void {
  switched.add(listener)
  return () => switched.delete(listener)
}

let switching = false

/**
 * Advances when the reader moves to another space, by tile, keyboard, or the
 * follow rule, and remembers that switch target. The stale-saved fallback
 * write in `reconcile` changes neither: nobody switched. Async completions
 * capture both to tell a deliberate switch during their call from an
 * automatic fallback, even when adoption has already overwritten the saved
 * id with the rail fallback.
 */
let spaceNavigationGeneration = 0
let lastDeliberateSpaceId: SpaceId | null = null
export const getSpaceNavigationGeneration = () => spaceNavigationGeneration
export const getSpaceNavigationSnapshot = () => ({ generation: spaceNavigationGeneration, spaceId: lastDeliberateSpaceId })
function noteDeliberateSwitch(id: SpaceId) {
  spaceNavigationGeneration++
  lastDeliberateSpaceId = id
}

/**
 * Settle navigation after a space delete succeeds. The press snapshot carries
 * the generation at Delete; the current snapshot carries the last deliberate
 * switch target, preserved across the store adoption and reconcile fallback
 * that run before this is called.
 */
export function completeDeletedSpaceNavigation(input: {
  pinnedId: SpaceId
  movedTo: SpaceId
  wasActive: boolean
  pressGeneration: number
}): boolean {
  const current = getSpaceNavigationSnapshot()
  const shouldMove = shouldMoveAfterDeleteSpace({
    wasActive: input.wasActive,
    pressGeneration: input.pressGeneration,
    currentGeneration: current.generation,
    currentSpaceId: getNav().spaceId,
    deliberateSpaceId: current.spaceId,
    pinnedId: input.pinnedId,
    movedTo: input.movedTo,
  })
  const spaceViews = { ...getNav().spaceViews }
  delete spaceViews[input.pinnedId]
  setNav({ spaceViews, ...(shouldMove ? { spaceId: input.movedTo } : {}) })
  return shouldMove
}

/** The switch target whose indicator is showing, after the delay below. Null for fast switches. */
let switchIndicator: SpaceId | null = null
const switchIndicatorListeners = new Set<() => void>()
function setSwitchIndicator(id: SpaceId | null) {
  if (switchIndicator === id) return
  switchIndicator = id
  for (const listener of switchIndicatorListeners) listener()
}
export const getSwitchIndicator = () => switchIndicator
export function useSwitchIndicator(): SpaceId | null {
  return useSyncExternalStore(
    (listener) => { switchIndicatorListeners.add(listener); return () => switchIndicatorListeners.delete(listener) },
    () => switchIndicator,
  )
}
export const SWITCH_INDICATOR_DELAY_MS = 150

/** The newest switch; an older one settling must not clear its indicator. */
let switchGeneration = 0

/**
 * Run one switch with feedback: the indicator appears only if the work is still
 * running after the delay, and a failure rolls back and says to try again. A
 * rollback that returns false was skipped because the reader already moved on,
 * so it stays quiet. The work itself owns terminals and workspace trees;
 * neither is touched here.
 */
export async function runSwitchFeedback(id: SpaceId, work: () => void | Promise<void>, rollback: () => boolean | void | Promise<boolean | void>): Promise<boolean> {
  const generation = ++switchGeneration
  const timer = setTimeout(() => { if (generation === switchGeneration) setSwitchIndicator(id) }, SWITCH_INDICATOR_DELAY_MS)
  try {
    await work()
    return true
  } catch {
    let rolledBack = true
    try {
      rolledBack = (await rollback()) !== false
    } catch {
      // The restore itself failed; the toast below is still the honest signal.
    }
    if (rolledBack) toast.error('Could not switch project', { description: 'Try again.' })
    return false
  } finally {
    clearTimeout(timer)
    if (generation === switchGeneration) setSwitchIndicator(null)
  }
}

/** The project a view belongs to, when it has one. */
function entryProject(entry: NavEntry): string | undefined {
  if (entry.kind === 'draft') return entry.draft.projectId
  if (entry.kind !== 'thread') return undefined
  const s = getState()
  const thread = s.threads.find((t) => t.id === entry.id) ?? getNav().children[entry.id] ?? (s.open.thread?.id === entry.id ? s.open.thread : undefined)
  return thread?.project_id
}

/** Whether a view may be shown in `spaceId`: pages and free chat always, projects only in their own space. */
function entryBelongs(entry: NavEntry, spaceId: SpaceId): boolean {
  return inSpace(entryProject(entry), getState().projects, spaceId)
}

/** The first project of a space in the reader's order, or undefined when it has none. */
function firstProjectOf(spaceId: SpaceId): Project | undefined {
  const projects = getState().projects.filter((p) => !isFreeChatProject(p.id) && p.space_id === spaceId)
  return orderProjects(projects, getNav().projectOrder)[0]
}

/** The chat behind any page: the selected thread, else the draft. */
function chatEntry(): NavEntry {
  const s = getState()
  return s.selectedId ? { kind: 'thread', id: s.selectedId } : { kind: 'draft', draft: s.draft }
}

/** The chat a space shows: the one it last had (when it still exists and belongs), else its first project's draft, else a free chat. */
function chatOf(spaceId: SpaceId): NavEntry | undefined {
  const remembered = getNav().spaceViews[spaceId]
  if (remembered && (remembered.kind === 'thread' || remembered.kind === 'draft') && isNavEntryValid(remembered) && entryBelongs(remembered, spaceId)) return remembered
  const first = firstProjectOf(spaceId)
  return first ? { kind: 'draft', draft: { projectId: first.id } } : undefined
}

/** Select `chat` without letting `reconcile` react to the intermediate state. */
function selectQuietly(chat: NavEntry | undefined) {
  switching = true
  try {
    selectChat(chat)
  } finally {
    switching = false
  }
}

/**
 * Make `id` the active space. The page stays (Tasks shows the new space's tasks);
 * the chat behind it becomes the one the space last showed, or its first project's
 * draft, or a free chat. Nothing about a switch animates.
 */
export function switchSpace(id: SpaceId, via: 'pointer' | 'keyboard'): boolean {
  const { spaces } = getSpaces()
  if (id === currentSpaceId() || !spaces.some((space) => space.id === id)) return false
  noteDeliberateSwitch(id)
  const previous = currentSpaceId()
  const chat = chatEntry()
  const before = getNav()
  const spaceViews = { ...before.spaceViews }
  if (previous && entryBelongs(chat, previous)) spaceViews[previous] = chat
  const target: NavEntry = chatOf(id) ?? { kind: 'draft', draft: {} }
  let ok = false
  void runSwitchFeedback(id, async () => {
    if (via === 'keyboard') setNav({ keyboardNav: true })
    let load: Promise<void>
    switching = true
    try {
      setNav({ spaceId: id, spaceViews, settingsOpen: false, paletteOpen: false })
      load = selectChat(target)
    } finally {
      switching = false
    }
    ok = true
    // The switch lands when the target chat record loads. Until then the
    // delayed indicator can show, and a failed read rolls back below.
    await load
  }, async () => {
    // The reader already moved on while the record loaded; never yank them back.
    if (currentSpaceId() !== id || !sameNavEntry(chatEntry(), target)) return false
    // The deliberate target did not stick; completions must see where the reader is again.
    lastDeliberateSpaceId = previous
    let load: Promise<void>
    switching = true
    try {
      setNav({ spaceId: before.spaceId, spaceViews: before.spaceViews, settingsOpen: before.settingsOpen, paletteOpen: before.paletteOpen, keyboardNav: before.keyboardNav })
      load = selectChat(chat)
    } finally {
      switching = false
    }
    await load
    return true
  })
  if (!ok) return false
  for (const listener of switched) listener()
  return true
}

/** A space tile or shortcut: another space switches; the active one goes to its Home. */
export function activateSpace(id: SpaceId, via: 'pointer' | 'keyboard'): boolean {
  if (switchSpace(id, via)) return true
  if (id !== currentSpaceId()) return false
  if (via === 'keyboard') setNav({ keyboardNav: true })
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen) goPage('home')
  return true
}

/** The space of the open view when it is not the active one. */
function followTarget(): SpaceId | null {
  const effective = currentSpaceId()
  const entry = currentEntry()
  if (!entry) return null
  const projectId = entryProject(entry)
  if (!projectId) return null
  const target = spaceOfProject(getState().projects, projectId)
  if (!target || target === effective) return null
  // Without a loaded list (null) the persisted id is only a hint; with one, the target must exist.
  const { supported, spaces } = getSpaces()
  if (supported === false) return null
  if (supported === true && !spaces.some((space) => space.id === target)) return null
  return target
}

// What `reconcile` reads. The app store changes many times a second while a turn streams; skip those that touch none of it.
let seen: unknown[] = []
const unchanged = (next: unknown[]) => next.length === seen.length && next.every((value, index) => value === seen[index])

/** Keep the active space and the open view in step, and remember each space's last view. */
function reconcile() {
  if (switching) return
  const s = getState()
  const inputs = [getNav(), getSpaces(), s.selectedId, s.draft, s.threads, s.projects, s.open.thread]
  if (unchanged(inputs)) return
  seen = inputs
  const target = followTarget()
  if (target) {
    noteDeliberateSwitch(target)
    setNav({ spaceId: target })
    return
  }
  // The effective id may be a fallback (a stale saved one): write it back so it persists.
  const effective = currentSpaceId()
  if (effective && getSpaces().supported === true && getNav().spaceId !== effective) setNav({ spaceId: effective })
  if (!effective) return
  // Behind a page the chat must stay in this space, or Home would pull another one in.
  let chat = chatEntry()
  if (getNav().page !== 'home' && !entryBelongs(chat, effective)) {
    selectQuietly(chatOf(effective))
    chat = chatEntry()
  }
  if (entryBelongs(chat, effective) && !sameNavEntry(getNav().spaceViews[effective], chat)) {
    setNav({ spaceViews: { ...getNav().spaceViews, [effective]: chat } })
  }
}

let stops: (() => void)[] = []
/** Start following the view. Called once by the app shell. */
export function startSpaces() {
  if (stops.length) return
  stops = [subscribe(reconcile), subscribeNav(reconcile), subscribeSpaces(reconcile)]
  reconcile()
}

