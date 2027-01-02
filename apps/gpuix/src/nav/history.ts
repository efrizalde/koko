// Back and forward through the main views (`state/navHistory.ts` and
// `state/navigation.ts`). The stack rules below are the desktop's, line for line:
// its module type-imports the desktop store, which this app's typecheck cannot
// load, so it is mirrored here rather than imported. Keep the two in step.
//
// Every change of the main view is a step, recorded by one subscription rather
// than at each place that selects a view. Back/forward restore a step without
// adding one.
import { openSideThread, getDock } from '../dock/store.ts'
import { cancelSideNavigation, requestSideNavigation, sideOwner } from '../dock/sideNavigation.ts'
import { sidePaneId } from '../transcript/sideChatSelection.ts'
import { traceThreadClick } from '../perf/startup.ts'
import { useSyncExternalStore } from 'react'
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { machineMemoryKey } from '../../../../packages/koko-client/src/machineTarget.ts'
import { focusPane, getFocusedPaneId, getPane, getState, machineOfThreadId, machinesOfProject, ownProjectId, selectDraft, selectThread, subscribe } from '../state.ts'
import { cancelSearchJumpsExcept, getFind, jumpToSearchHit } from '../find/store.ts'
import type { SearchJumpTarget } from '../find/model.ts'
import { patchDraft } from '../composer/store.ts'
import { chooseMachine } from '../composer/machineTarget.ts'
import { machineHub, machineRows } from '../machines/index.ts'
import { orderProjects } from '../shared/state/sidebarOrganize.ts'
import { getSpaces } from '../spaces/store.ts'
import { lastUsedProjectId, recordProjectUse } from '../draft/recentProjects.ts'
import { resolveNewThreadScope } from './newThreadScope.ts'
import { getNav, setNav, subscribeNav, type NavEntry, type NavHistory, type Page } from './store.ts'
import { clearThreadUnread } from './manualUnread.ts'
import { loadView, saveView } from '../environments/workspace.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { focusTerminal } from '../terminal/focus.ts'
import { focusDocument } from '../tabs/documentFocus.ts'
import { activeTab } from '../tabs/model.ts'
import { getGroup, groupsOfThread } from '../split/store.ts'
import { dialogOpen } from '../dialogs/store.ts'
import { fullscreenLayerOpen } from '../shell/fullscreenLayer.ts'
import { navDialogOpen, navMenuOpen } from './overlayState.ts'
import { refocusTarget, takeThreadRowPress } from './openThreadFocus.ts'
import { closeGroup } from '../pals/groups.ts'

/** Not persisted: history starts fresh with each window. */
export const NAV_HISTORY_LIMIT = 50
export type NavMode = 'push' | 'replace'

export function navEntryKey(entry: NavEntry): string {
  switch (entry.kind) {
    case 'thread':
      return `thread:${entry.id}`
    case 'draft':
      return `draft:${entry.draft.projectId ?? ''}:${entry.draft.purpose ?? ''}`
    default:
      return entry.kind
  }
}

export function sameNavEntry(a: NavEntry | undefined, b: NavEntry | undefined): boolean {
  return !!a && !!b && navEntryKey(a) === navEntryKey(b)
}

/** Record a view change. Returns the same object when nothing changes. */
export function recordNavEntry(history: NavHistory, entry: NavEntry, mode: NavMode = 'push'): NavHistory {
  const { entries, index } = history
  const current = entries[index]
  if (sameNavEntry(current, entry)) return history
  // A draft is a scratch page: choosing another project's draft, or sending it, swaps it.
  const swap = current && (mode === 'replace' || (current.kind === 'draft' && entry.kind === 'draft'))
  if (swap) {
    const next = entries.slice()
    next[index] = entry
    if (sameNavEntry(next[index - 1], entry)) {
      next.splice(index, 1)
      return { entries: next, index: index - 1 }
    }
    if (sameNavEntry(next[index + 1], entry) && mode === 'replace') {
      next.splice(index, 1)
      return { entries: next, index }
    }
    return { entries: next, index }
  }
  const kept = entries.slice(0, index + 1)
  kept.push(entry)
  const overflow = Math.max(0, kept.length - NAV_HISTORY_LIMIT)
  return { entries: overflow ? kept.slice(overflow) : kept, index: kept.length - 1 - overflow }
}

export function findNavTarget(history: NavHistory, delta: -1 | 1, isValid: (entry: NavEntry) => boolean): number | null {
  const current = history.entries[history.index]
  for (let i = history.index + delta; i >= 0 && i < history.entries.length; i += delta) {
    const entry = history.entries[i]!
    if (isValid(entry) && !sameNavEntry(entry, current)) return i
  }
  return null
}

export function canMoveNavHistory(history: NavHistory, delta: -1 | 1, isValid: (entry: NavEntry) => boolean): boolean {
  return findNavTarget(history, delta, isValid) !== null
}

export function moveNavHistory(
  history: NavHistory,
  delta: -1 | 1,
  isValid: (entry: NavEntry) => boolean,
): { history: NavHistory; entry: NavEntry } | null {
  const target = findNavTarget(history, delta, isValid)
  if (target === null) return null
  const low = Math.min(history.index, target)
  const high = Math.max(history.index, target)
  const entries: NavEntry[] = []
  let removedBeforeTarget = 0
  history.entries.forEach((entry, i) => {
    const skipped = i > low && i < high && !isValid(entry)
    if (skipped) {
      if (i < target) removedBeforeTarget++
      return
    }
    entries.push(entry)
  })
  return { history: { entries, index: target - removedBeforeTarget }, entry: history.entries[target]! }
}

// ---- the store side (`state/navigation.ts`) ----

/** The view on screen, or null while nothing is chosen yet. */
export function currentEntry(): NavEntry | null {
  const page = getNav().page
  if (page !== 'home') return { kind: page }
  const s = getState()
  if (s.selectedId) return { kind: 'thread', id: s.selectedId }
  return { kind: 'draft', draft: s.draft }
}

/**
 * Whether a recorded view can still be shown. Deleted threads are skipped;
 * archived ones still open. Until the lists load nothing is dropped.
 */
export function isNavEntryValid(entry: NavEntry): boolean {
  const s = getState()
  const loaded = s.status === 'open' && (s.projects.length > 0 || s.threads.length > 0)
  if (entry.kind === 'thread') return !loaded || s.threads.some((t) => t.id === entry.id) || !!getNav().children[entry.id]
  if (entry.kind === 'draft') return !loaded || !entry.draft.projectId || s.projects.some((p) => p.id === entry.draft.projectId)
  return true
}

let restoring = false
let nextMode: NavMode = 'push'
let lastKey: string | null = null
/** Set once boot has chosen (or restored) a view; only then is the view remembered for this environment. */
let booted = false

/** Run a selection that is not the reader's own move (boot, a draft that became a thread). */
export function replaceNavigation(run: () => void) {
  const previous = nextMode
  nextMode = 'replace'
  try {
    run()
  } finally {
    nextMode = previous
  }
}

function record() {
  const entry = currentEntry()
  if (!entry) return
  const key = navEntryKey(entry)
  if (key === lastKey) return
  // A newer navigation cancels a search jump still resolving (#734).
  cancelSearchJumpsExcept(entry.kind === 'thread' ? entry.id : null)
  const previous = getNav().history.entries[getNav().history.index]
  const navigated = lastKey !== null
  lastKey = key
  // Any change of view is intentional navigation (opening or creating a
  // thread, switching project or page, back or forward, a space restore):
  // an archive hold (#722) ends here, whichever path selected the view, so
  // no caller can forget it. Archiving itself never changes the view, so
  // repeated archives keep holding. The first record is boot, not a move.
  if (navigated && getNav().heldProjects.length) setNav({ heldProjects: [] })
  if (entry.kind === 'thread') clearUnread(entry.id)
  if (booted) saveView(entry)
  if (restoring) return
  // A draft that was sent became this thread: the draft step is swapped, like `selectCreatedThread`.
  let mode = nextMode
  if (previous?.kind === 'draft' && entry.kind === 'thread') {
    const thread = getState().threads.find((t) => t.id === entry.id)
    if (thread && Date.now() - Date.parse(thread.created_at) < 15_000) mode = 'replace'
  }
  const history = recordNavEntry(getNav().history, entry, mode)
  if (history !== getNav().history) setNav({ history })
}

function clearUnread(id: string) {
  clearThreadUnread(id)
}

let started = false
let stops: (() => void)[] = []
/** Start recording history. Called once by the app shell. */
export function startNavHistory() {
  if (started) return
  started = true
  stops.push(subscribe(record), subscribeNav(record))
  // Boot picks the first project's draft (desktop `hydrate`); it is not a step to come back to.
  const stopBoot = subscribe(() => {
    const s = getState()
    if (!s.projects.length && !s.threads.length) return
    stopBoot()
    // Return to the view this environment was last showing, when it still exists (desktop `readWorkspace`).
    // An open thread comes back with the split view; the saved view adds the page it was left on.
    const saved = process.env.KOKO_GPUIX_THREAD ? null : loadView()
    const page = saved && saved.kind !== 'thread' && saved.kind !== 'draft'
    if (saved && (page || !(s.selectedId || s.draft.projectId)) && isNavEntryValid(saved)) { replaceNavigation(() => applyEntry(saved)); booted = true; record(); return }
    if (s.selectedId || s.draft.projectId || process.env.KOKO_GPUIX_THREAD) { booted = true; return }
    const first = s.projects[0]
    if (first) replaceNavigation(() => selectDraft(first.id))
    booted = true
  })
  stops.push(stopBoot)
  record()
}

export function applyEntry(entry: NavEntry) {
  if (entry.kind === 'thread') {
    setNav({ page: 'home' })
    if (getState().selectedId !== entry.id) void selectThread(entry.id)
  } else if (entry.kind === 'draft') {
    setNav({ page: 'home' })
    selectDraft(entry.draft.projectId, entry.draft.purpose)
  } else {
    setNav({ page: entry.kind as Page })
  }
}

function move(delta: -1 | 1): boolean {
  const moved = moveNavHistory(getNav().history, delta, isNavEntryValid)
  if (!moved) return false
  restoring = true
  try {
    setNav({ history: moved.history })
    applyEntry(moved.entry)
  } finally {
    restoring = false
  }
  lastKey = navEntryKey(moved.entry)
  return true
}

/** Close Settings if it is open, otherwise step to the nearest valid view. */
export function goBack(): boolean {
  if (getNav().settingsOpen) {
    setNav({ settingsOpen: false })
    return true
  }
  return move(-1)
}

/** Forward is not offered while Settings covers the view. */
export function goForward(): boolean {
  if (getNav().settingsOpen) return false
  return move(1)
}

// 0: neither, 1: back, 2: forward, 3: both. A primitive keeps subscribers quiet
// until an arrow actually changes.
function availability(): number {
  const nav = getNav()
  const back = nav.settingsOpen || canMoveNavHistory(nav.history, -1, isNavEntryValid)
  const forward = !nav.settingsOpen && canMoveNavHistory(nav.history, 1, isNavEntryValid)
  return (back ? 1 : 0) + (forward ? 2 : 0)
}

function subscribeBoth(notify: () => void) {
  const a = subscribe(notify)
  const b = subscribeNav(notify)
  return () => {
    a()
    b()
  }
}

/** Which arrows have somewhere to go. */
export function useNavigationAvailability(): { canBack: boolean; canForward: boolean } {
  const value = useSyncExternalStore(subscribeBoth, availability)
  return { canBack: (value & 1) !== 0, canForward: (value & 2) !== 0 }
}

// ---- the actions the panel, rail, palette and shortcuts share ----

/** Opening a thread is use: the next new chat starts in its project. */
function recordThreadUse(id: string, machineId?: string) {
  const machine = machineOfThreadId(id, machineId)
  const thread = getState().threads.find((t) => t.id === id && t.machineId === machine) ?? getNav().children[id]
  if (thread) recordProjectUse(ownProjectId(thread), machineHub().view().projects)
}

/**
 * Open a thread on Home (a history step like any other). With `jump` (a
 * search hit's matched message, #734) the thread opens at that message with
 * the match highlighted; a plain open supersedes any pending jump.
 */
export function openThread(id: string, machineId?: string, jump?: SearchJumpTarget | null, ownerHint?: string) {
  recordThreadUse(id, machineId)
  const machine = machineOfThreadId(id, machineId)
  const thread = getState().threads.find(t => t.id === id && t.machineId === machine)
  const owner = thread ? sideOwner(thread) : ownerHint
  if (!owner || owner === id) return openThreadInMain(id, machineId, jump)
  // Opening a side thread is navigation too, even when its owner is already
  // on screen and the recorded view does not change (#722).
  if (getNav().heldProjects.length) setNav({ heldProjects: [] })

  cancelSideNavigation()
  takeThreadRowPress(id)
  cancelSearchJumpsExcept(null)
  setNav({ page: 'home', settingsOpen: false })
  const hosts = groupsOfThread(owner).filter(pane => getPane(pane)?.machineId === machine)
  if (hosts.length) {
    if (!hosts.includes(getFocusedPaneId())) focusPane(hosts[0]!)
  } else if (getState().selectedId !== owner || getState().selectedMachineId !== machine) void selectThread(owner, machineId)
  if (getState().selectedId !== owner || getState().selectedMachineId !== machine) return

  const host = getFocusedPaneId()
  const pane = sidePaneId(host, owner, id)
  openSideThread(owner, id, machine)
  requestSideNavigation(pane, () => {
    const dock = getDock(owner, machine)
    if (getFocusedPaneId() !== host || getState().selectedId !== owner || getState().selectedMachineId !== machine ||
        !dock.open || dock.tab !== `side:${id}` || getNav().page !== 'home' || getNav().settingsOpen) return
    if (jump) jumpToSearchHit(pane, id, jump)
    else if (!navDialogOpen() && !dialogOpen() && !fullscreenLayerOpen() && !getFind(pane)) focusThreadComposer(pane)
  })
}

/** Explicit promotion and “Open in main” bypass side-chat routing. */
export function openThreadInMain(id: string, machineId?: string, jump?: SearchJumpTarget | null) {
  recordThreadUse(id, machineId)
  closeGroup()
  cancelSideNavigation()
  traceThreadClick(id)
  // Opening a thread is intentional navigation: an archive hold (#722) ends.
  setNav({ page: 'home', settingsOpen: false, heldProjects: [] })
  const rowPress = takeThreadRowPress(id)
  // Already open (#771): no selection change, so no focus-on-entry would run
  // and the keyboard would stay on the sidebar row. Return it to the surface
  // opening the thread would focus, in the pane already showing it. A search
  // jump keeps its own landing instead.
  const leaves = groupsOfThread(id)
  if (!jump && rowPress?.ordinary !== false && (getState().selectedId === id || leaves.length)) {
    const paneId = leaves.includes(getFocusedPaneId()) ? getFocusedPaneId() : leaves[0] ?? getFocusedPaneId()
    const tab = leaves.length ? activeTab(getGroup(paneId)) : null
    const target = refocusTarget({
      leaves: leaves.length ? leaves : [paneId],
      focusedPaneId: getFocusedPaneId(),
      activeTab: tab ? { kind: tab.kind, ...(tab.kind === 'terminal' ? { terminalId: tab.id } : {}) } : null,
      pressedTerminalId: rowPress?.terminalId ?? null,
    })
    if (target) {
      focusPane(target.paneId)
      // After the gesture settles: a menu or palette that opened the thread
      // closes first, and a dialog, find bar or layer that owns the keyboard
      // by then is never stolen from.
      queueMicrotask(() => {
        const nav = getNav()
        if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen || nav.sessions || nav.archived || nav.handoff) return
        if (navMenuOpen() || navDialogOpen() || dialogOpen() || fullscreenLayerOpen() || getFind(target.paneId)) return
        if (getState().selectedId !== id) return
        if (target.kind === 'terminal') focusTerminal(target.terminalId)
        else if (target.kind === 'document') focusDocument(target.paneId)
        else focusThreadComposer(target.paneId)
      })
    }
  } else if (getState().selectedId !== id) void selectThread(id, machineId)
  if (jump) {
    // Selection is synchronous unless leaving the current thread is blocked;
    // then the deferred switch opens the thread plainly rather than jumping late.
    if (getState().selectedId === id) jumpToSearchHit(getFocusedPaneId(), id, jump)
  } else {
    cancelSearchJumpsExcept(null)
  }
}

/** The project of the thread on screen (the focused pane's), or null for none or a free chat. */
function currentThreadProjectId(): string | null {
  const s = getState()
  const id = s.selectedId
  if (!id) return null
  const thread = s.threads.find((t) => t.id === id) ?? getNav().children[id] ?? (s.open.thread?.id === id ? s.open.thread : undefined)
  if (!thread) return null
  const projectId = ownProjectId(thread)
  return projectId && !isFreeChatProject(projectId) && s.projects.some((p) => p.id === projectId) ? projectId : null
}

/** The active Space's id, mirroring `currentSpaceId` in `spaces/current.ts` (that module imports this one). */
function activeSpaceId(): string | null {
  const { supported, spaces } = getSpaces()
  const saved = getNav().spaceId
  if (supported === false) return null
  if (supported === null) return saved
  if (saved && spaces.some((space) => space.id === saved)) return saved
  return spaces[0]?.id ?? null
}

/** The sidebar's machine filter, when it still names a known machine. */
function activeMachineFilter(): string | null {
  const filter = getNav().machineFilter
  return filter && machineRows(machineHub()).some((machine) => machine.machineId === filter) ? filter : null
}

/**
 * `newThread()` (`state/nav.ts`): an explicit project's draft, or a generic New
 * Thread in the current scope (Option A: the thread on screen's project, then
 * the project last opened or written in, then the active Space, then the
 * machine filter, then a free chat). The draft's headline picker shows the
 * resolved project, and a matching machine filter pins the draft's machine
 * so the chip shows it too.
 */
export function newThread(projectId?: string, purpose?: 'thread' | 'coordinator') {
  closeGroup()
  // Creating a thread is intentional navigation: an archive hold (#722) ends.
  // The draft itself keeps its project visible under hide-empty.
  setNav({ page: 'home', heldProjects: [] })
  if (projectId) { void selectDraft(projectId, purpose); return }
  const s = getState()
  const spaceId = activeSpaceId()
  const machineFilter = activeMachineFilter()
  const local = machineHub().localMachineId
  const onMachine = (id: string) => {
    if (!machineFilter) return false
    const machines = machinesOfProject(id)
    return machines.length ? machines.includes(machineFilter) : machineFilter === local
  }
  const ordered = orderProjects(s.projects.filter((p) => !isFreeChatProject(p.id)), getNav().projectOrder)
  const inSpace = spaceId ? ordered.filter((p) => p.space_id === spaceId) : ordered
  const scope = resolveNewThreadScope({
    threadProjectId: currentThreadProjectId(),
    recentProjectId: lastUsedProjectId(inSpace, machineHub().view().projects),
    spaceProjectIds: spaceId ? inSpace.map((p) => p.id) : [],
    machineFilter,
    machineProjectIds: ordered.filter((p) => onMachine(p.id)).map((p) => p.id),
    projectOnMachine: onMachine,
  })
  if (scope.projectId) selectDraft(scope.projectId, purpose)
  else if (purpose) {
    selectDraft(undefined, purpose)
    patchDraft({ projectId: null, worktree: null, baseBranch: null })
  } else selectFreeDraft()
  if (scope.projectId && scope.machineId) {
    const logical = machineHub().view().projects.find((item) => item.instances.some((instance) => instance.project.id === scope.projectId))
    if (logical) chooseMachine(machineMemoryKey(logical), scope.machineId)
  }
}

/**
 * Put a chat view (a thread or a project's draft, else a free chat) behind the
 * current page without changing the page. Spaces keep their chat this way. The
 * promise settles when its record has loaded, so a switch can wait on it.
 */
export function selectChat(entry: NavEntry | undefined): Promise<void> {
  closeGroup()
  if (entry?.kind === 'thread') {
    if (getState().selectedId !== entry.id) return selectThread(entry.id)
    return Promise.resolve()
  }
  if (entry?.kind === 'draft' && entry.draft.projectId) return selectDraft(entry.draft.projectId, entry.draft.purpose)
  return selectFreeDraft()
}

/** `selectFreeDraft`: without a project the composer would fall back to the most recent one. */
function selectFreeDraft(): Promise<void> {
  closeGroup()
  const done = selectDraft()
  patchDraft({ projectId: null, worktree: null, baseBranch: null })
  return done
}

/**
 * The rail's destinations (`NavRail.tsx` `go` + `selectHome`). From Settings,
 * Home returns to the workspace; from another page, to the chat it left; on
 * Home itself, Home starts a free chat.
 */
export function goPage(page: Page) {
  const nav = getNav()
  setNav({ settingsOpen: false })
  if (page !== 'home') return setNav({ page })
  if (nav.settingsOpen && nav.page === 'home') return
  if (nav.page === 'home') { void selectFreeDraft(); return }
  const s = getState()
  if (s.selectedId && !s.threads.some((t) => t.id === s.selectedId) && !getNav().children[s.selectedId]) selectDraft()
  setNav({ page: 'home' })
}

