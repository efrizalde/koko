// Navigation and sidebar state that the thread panel, rail and title bar share:
// the page on screen, back/forward history, the open overlays, live child
// threads and activity, and the reader's sidebar preferences. App state
// (projects, threads, the open thread) stays in `state.ts`.
import { useSyncExternalStore } from 'react'
import { manualUnreadRecord, mergeUnread, type AttentionSignals, type ThreadPending } from '../../../../packages/koko-client/src/threadAttention.ts'
import type { MentionReminder } from '../../../../packages/koko-client/src/mentionReminders.ts'
import type {
  MachineId,
  ProviderKind,
  ProviderLimits,
  ProviderStatus,
  Thread,
  ThreadActivityState,
  ManualUnreadMark,
  ThreadId,
} from '../../../../packages/koko-client/src/types.ts'

/** Rail destinations (`views/NavRail.tsx`). Settings is an overlay, not a page. */
export type Page = 'home' | 'notes' | 'tasks' | 'schedules' | 'pulls' | 'usage'

/** A view the reader can go back to (`state/navHistory.ts` `NavEntry`). */
export type NavEntry =
  | { kind: 'thread'; id: ThreadId }
  | { kind: 'draft'; draft: { projectId?: string; purpose?: 'thread' | 'coordinator' } }
  | { kind: 'pulls' }
  | { kind: 'usage' }
  | { kind: 'notes' }
  | { kind: 'tasks' }
  | { kind: 'schedules' }

export interface NavHistory {
  /** Oldest first. */
  readonly entries: readonly NavEntry[]
  /** The entry on screen, or -1 before the first view. */
  readonly index: number
}

/** `state/sidebarOrganize.ts` `SidebarFilter`. */
export interface SidebarFilter {
  threads: 'all' | 'pinned' | 'working'
  agent: ProviderKind | null
  /** Show only threads carrying this tag (#307). */
  tag: string | null
}

export type ActivitySection = 'pinned' | 'active' | 'working' | 'snoozed' | 'settled'

export interface NavState {
  page: Page
  usageTab: 'usage' | 'limits' | null
  settingsOpen: boolean
  /** Pull requests hide the thread panel; ⌘B peeks it there. */
  pullsPeek: boolean
  /** The last panel toggle came from the keyboard: it changes without motion. */
  panelInstant: boolean
  /** The last change came from a window shortcut (⌘K, ⌘N, ⌘[, ⌘], ⌘↑, ⌘,), not the
   *  pointer: what it opens or switches appears without motion. A press resets it. */
  keyboardNav: boolean
  history: NavHistory
  paletteOpen: boolean
  /** The Resume session dialog, scoped to a project or all of them. */
  sessions: { projectId: string | null; machineId?: MachineId } | null
  /** The Archived list of a project, opened from its last sidebar row. */
  archived: { projectId: string } | null
  /** Projects whose Older group the reader opened. Kept with the panel's other preferences. */
  olderOpen: Record<string, true>
  /** Projects whose Snoozed group the reader opened. Kept with the panel's other preferences. */
  snoozedOpen: Record<string, true>
  /** The last deadline wake each thread reminded about (`snooze_woke_at`), so a reminder fires at most once per snooze. */
  snoozeWokeSeen: Record<string, string>
  sidebarView: 'projects' | 'activity'
  /** Hide projects with no visible threads from the Projects view (#744). View-only:
   *  the project, its name and icon, its place in the order, and the new-thread
   *  picker are untouched, and a new or restored thread brings it back. Default off. */
  hideEmptyProjects: boolean
  /** Group each project's threads by worktree (#267). A view choice: off returns the plain list. */
  groupByWorktree: boolean
  /** Worktree clusters folded shut, by `worktreeFoldKey`. Kept across restarts. */
  worktreeFolded: Record<string, true>
  /** Projects an archive just emptied (#722): held in place so rows below do
   *  not jump under the pointer during cleanup. Intentional navigation
   *  (opening or creating a thread, switching project, page, or space, back
   *  or forward, sort, or filter) clears the hold in `setNav` and in the
   *  history recorder (`nav/history.ts`); repeated archives add to it. */
  heldProjects: string[]
  activityCollapsed: Partial<Record<ActivitySection, boolean>>
  settled: Record<string, { seq: number; at: number }>
  /** The Pals and Groups sidebar sections the reader folded (`pals/SectionToggle.tsx`). */
  palSectionsCollapsed: Partial<Record<'pals' | 'groups', boolean>>
  /** Projects whose thread list the reader expanded past the bounded rows ("Show more"). Shared so the visible
   *  sidebar order can be rebuilt outside the panel (`sidebar/visibleRows.ts`). */
  sidebarShowAll: Record<string, boolean>
  /** Threads whose children the reader expanded in the panel. Shared with `sidebarShowAll`'s readers. */
  sidebarExpanded: Record<string, boolean>
  /** The Hand off dialog for a thread, with the agent picked in the menu. */
  handoff: { threadId: ThreadId; target: ProviderKind | null } | null
  /** "Migrate to project…": the thread whose conversation moves to another project's folder. */
  migrate: { threadId: ThreadId } | null
  /** Provider subagent and delegated child threads, which `threads.list` leaves out. */
  children: Record<ThreadId, Thread>
  activity: Record<ThreadId, ThreadActivityState>
  /** What a thread's own waiting request asks for, and what its delegated agents wait on (`threads.list` activity). */
  pending: Record<ThreadId, ThreadPending>
  /** Turns that finished while the reader looked elsewhere (desktop "done" notifications). This device's own
   * marks, kept with the nav prefs; a manual mark is the daemon's (`manualUnread`). */
  automaticUnread: Record<ThreadId, true>
  /** Every device's manual "mark unread" marks from the daemon (#50), synced live. */
  manualUnread: NavManualUnreadMark[]
  /** What rows and attention read: `automaticUnread` plus every manual mark. Derived in `setNav`. */
  unread: Record<ThreadId, true>
  /** Personal `@you` reminders in group threads (#443): independent of `unread`, settled only by viewing or dismissing. */
  mentionReminders: MentionReminder[]
  /** Child rows the reader dismissed, or that finished and left. */
  dismissed: Record<ThreadId, true>
  providers: ProviderStatus[]
  /** `providers.list` has answered once for this daemon (it probes every agent CLI and can take seconds). */
  providersLoaded: boolean
  limits: ProviderLimits[]
  limitsRefreshing: ProviderKind[]
  filter: SidebarFilter
  /** The bell: only threads that need attention. */
  attentionFilter: boolean
  /** "Dismiss all": the event sequence each waiting or failed thread was dismissed at. */
  attentionDismissals: Record<ThreadId, number>
  /** The clock attention expiry is judged against; the attention clock (`nav/attentionClock.ts`) advances it at each expiry. */
  attentionNow: number
  /** The reader's project order; projects it does not name follow alphabetically. */
  projectOrder: string[]
  /** The sidebar lists one machine's threads when set (the "All machines" filter); null lists them all. Per window. */
  machineFilter: string | null
  /** Composer drafts by desktop key: `thread:<id>`, `project:<id>:…`, `free:main`. */
  composerDrafts: Record<string, true>
  version: string | null
  /** The active space (`spaces/current.ts`); null until one is chosen or the daemon has none. */
  spaceId: string | null
  /** The last view of each space, restored when switching back. */
  spaceViews: Record<string, NavEntry>
}

/** A manual mark plus the machine whose daemon holds it; absent for this window's daemon. */
export type NavManualUnreadMark = ManualUnreadMark & { machineId?: MachineId }

export const DEFAULT_FILTER: SidebarFilter = { threads: 'all', agent: null, tag: null }

const initialNav: NavState = {
  page: 'home',
  usageTab: null,
  settingsOpen: false,
  pullsPeek: false,
  panelInstant: false,
  keyboardNav: false,
  history: { entries: [], index: -1 },
  paletteOpen: false,
  sessions: null,
  archived: null,
  olderOpen: {},
  snoozedOpen: {},
  snoozeWokeSeen: {},
  sidebarView: 'projects',
  hideEmptyProjects: false,
  groupByWorktree: false,
  worktreeFolded: {},
  heldProjects: [],
  activityCollapsed: {},
  settled: {},
  palSectionsCollapsed: {},
  sidebarShowAll: {},
  sidebarExpanded: {},
  handoff: null,
  migrate: null,
  children: {},
  activity: {},
  pending: {},
  automaticUnread: {},
  manualUnread: [],
  unread: {},
  mentionReminders: [],
  dismissed: {},
  providers: [],
  providersLoaded: false,
  limits: [],
  limitsRefreshing: [],
  filter: DEFAULT_FILTER,
  attentionFilter: false,
  attentionDismissals: {},
  attentionNow: Date.now(),
  projectOrder: [],
  machineFilter: null,
  composerDrafts: {},
  version: null,
  spaceId: null,
  spaceViews: {},
}
let nav = initialNav
const listeners = new Set<() => void>()

export const getNav = () => nav

/** The signals the shared attention model reads, from one nav state: every surface builds them here so grouping matches. */
export function navAttentionSignals(
  state: Pick<NavState, 'unread' | 'attentionDismissals'> & Partial<Pick<NavState, 'manualUnread' | 'pending' | 'attentionNow'>> = nav,
): AttentionSignals {
  return {
    unread: state.unread,
    manualUnread: manualUnreadRecord(state.manualUnread),
    attentionDismissals: state.attentionDismissals,
    pending: state.pending,
    now: state.attentionNow,
  }
}

export function setNav(patch: Partial<NavState> | ((s: NavState) => Partial<NavState>)) {
  const given = typeof patch === 'function' ? patch(nav) : patch
  // `unread` is derived: writers set `automaticUnread` or `manualUnread`, and
  // the union rows read is rebuilt here so no writer can clear one kind by
  // writing the other. A patch naming `unread` alone is read as automatic
  // (older callers and fixtures).
  const next: Partial<NavState> = { ...given }
  if (next.automaticUnread === undefined && next.unread !== undefined) next.automaticUnread = next.unread
  if (next.automaticUnread !== undefined || next.manualUnread !== undefined) {
    const merged = mergeUnread(next.automaticUnread ?? nav.automaticUnread, next.manualUnread ?? nav.manualUnread)
    const same = Object.keys(merged).length === Object.keys(nav.unread).length
      && Object.keys(merged).every((id) => nav.unread[id])
    next.unread = same ? nav.unread : merged
  }
  // Changing sort, filter, view, machine, or space is intentional navigation:
  // an archive hold (#722) ends and live ordering resumes at once.
  const releasesHold = (['filter', 'attentionFilter', 'hideEmptyProjects', 'sidebarView', 'machineFilter', 'projectOrder', 'spaceId'] as const)
    .some((key) => next[key] !== undefined && next[key] !== nav[key])
  if (releasesHold && next.heldProjects === undefined && nav.heldProjects.length) next.heldProjects = []
  let changed = false
  for (const key in next) if (next[key as keyof NavState] !== nav[key as keyof NavState]) changed = true
  if (!changed) return
  nav = { ...nav, ...next }
  for (const l of listeners) l()
}

/** A pointer press: later navigation and overlays animate again (`keyboardNav`). */
export function pointerNav() {
  if (nav.keyboardNav) setNav({ keyboardNav: false })
}

export function subscribeNav(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useNav<T>(select: (s: NavState) => T): T {
  return useSyncExternalStore(subscribeNav, () => select(nav))
}

/** The sidebar's draft marks, replaced whole from the drafts store (`composer/drafts.ts`): one source, so
 *  a draft a reload restored is listed again and a sent draft leaves no stale pencil. */
export function setComposerDrafts(composerDrafts: Record<string, true>) {
  const current = nav.composerDrafts
  const keys = Object.keys(composerDrafts)
  if (keys.length === Object.keys(current).length && keys.every((key) => current[key])) return
  setNav({ composerDrafts })
}

