// The thread panel as one flat list of rows for `<virtual-list>`, built with the
// desktop's rules (`views/Sidebar.tsx` `ThreadSidebar` + `ProjectItem`):
// projects in the reader's order, the coordinator first, pinned then recent
// threads, at most 8 top-level rows until "Show N more", working children
// nested under their parents, filters and the bell's attention view, then
// Recents (free chats). Inactive threads sit in each project's collapsed Older
// group (`packages/koko-client/src/older.ts`), and a project with archived
// threads ends with its Archived row.
import type { GoneCopy } from '../machines/merged.ts'
import { orderProjects, threadMatchesFilter } from '@/state/sidebarOrganize'
import { isSideChat } from '../dock/lineage.ts'
import { nestedThreadRows } from '../../../../packages/koko-client/src/threadRows.ts'
import { comparisonLabels } from '../../../../packages/koko-client/src/comparison.ts'
import { isChildThread, visibleSubagentThreads } from '../../../../packages/koko-client/src/subagents.ts'
import { descendantsOf, isChildWorking } from '../../../../packages/koko-client/src/delegations.ts'
import { attentionItems } from '../../../../packages/koko-client/src/threadAttention.ts'
import { inOlder } from '../../../../packages/koko-client/src/older.ts'
import { newestMentionAtByGroup } from '../../../../packages/koko-client/src/mentionReminders.ts'
import { compareSnoozed, isSnoozed } from '../../../../packages/koko-client/src/snooze.ts'
import { flatTree } from '../tree/geometry.ts'
import {
  FREE_CHAT_PROJECT_ID,
  isFreeChatProject,
  type Project,
  type ProviderKind,
  type Thread,
} from '../../../../packages/koko-client/src/types.ts'
import { navAttentionSignals, type ActivitySection, type NavState, type SidebarFilter } from '../nav/store.ts'
import { activityRows, settlementKey } from './activity.ts'
import { byRecentLiveDesktop } from '../liveProgress.ts'
import { frameRows } from './cards.ts'
import { worktreeClusters, worktreeFoldKey } from './worktreeGroups.ts'

export const MAX_PROJECT_THREADS = 8

export type Row = { frame?: 'first' | 'middle' | 'last' | 'only' } & (
  | { kind: 'message'; key: string; text: string; clearFilter?: boolean; showEmptyProjects?: boolean }
  | { kind: 'section'; key: string; section: ActivitySection; count: number; open: boolean; first: boolean }
  | {
      kind: 'project'
      key: string
      project: Project
      first: boolean
      open: boolean
      active: boolean
      collapsedThreads?: readonly Thread[]
      hasDraft: boolean
      hasCoordinator: boolean
      canMoveUp: boolean
      canMoveDown: boolean
    }
  /** A machine's copy of the project whose folder is gone there: add it again or remove it. */
  | { kind: 'gone-copy'; key: string; project: Project; copy: GoneCopy }
  | {
      kind: 'thread'
      key: string
      thread: Thread
      depth: number
      childCount: number
      childrenOpen: boolean
      nested: boolean
      activityProject?: Project | null
      /** The thread's own project name when it differs from the listed project's (a subfolder project under its repository). */
      activityProjectName?: string
      settle?: 'settle' | 'reopen'
      /** "Compare 1 of 3" for a live model-comparison run (#42); runs share one title. */
      compareLabel?: string
      /** Tree connectors (`flatTree`): the last of its siblings, and a bit per outer level whose stem runs on past it. */
      last?: boolean
      rails?: number
    }
  | { kind: 'child'; key: string; thread: Thread; depth: number; childCount: number; childrenOpen: boolean; last?: boolean; rails?: number; settled?: boolean }
  | { kind: 'more'; key: string; projectId: string; projectName?: string; count: number; showAll: boolean; older?: boolean }
  /** The Older group's disclosure; its threads follow while it is open. */
  | { kind: 'older'; key: string; projectId: string; open: boolean }
  /** A worktree's cluster inside its project when threads are grouped by worktree (#267); its threads follow while open. */
  | { kind: 'worktree'; key: string; projectId: string; cluster: string; label: string; count: number; open: boolean }
  /** The Snoozed group's disclosure; its threads follow while it is open. */
  | { kind: 'snoozed'; key: string; projectId: string; open: boolean }
  /** Opens the project's archived threads. */
  | { kind: 'archived'; key: string; projectId: string }
  | { kind: 'no-threads'; key: string }
  /** A space without projects: drag one onto it, or add a folder. `onlySpace` drops the drag hint. */
  | { kind: 'empty-space'; key: string; onlySpace: boolean }
  | { kind: 'recents'; key: string; open: boolean }
)

/** Rows that finished and left (or were dismissed). A child that works again (a delegated child re-woken by a message)
 *  comes back: a dismissal ends that child's last run, not the child. */
export function dismissedChildren(nav: Pick<NavState, 'dismissed' | 'children'>, selectedId?: string | null): Set<string> {
  const ids = new Set<string>()
  for (const id of Object.keys(nav.dismissed)) {
    // The child being viewed stays listed, even if this window dismissed it earlier (a remote one finishes while another window holds it open).
    if (id === selectedId) continue
    const child = nav.children[id]
    if (!child || !isChildWorking(child)) ids.add(id)
  }
  return ids
}

export function isFiltering(filter: SidebarFilter) {
  return filter.threads !== 'all' || filter.agent !== null || filter.tag !== null
}

const PROVIDER_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'pi',
  omp: 'Oh My Pi',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  'grok-build': 'Grok Build',
  muse: 'Muse Code',
  acp: 'ACP agent',
}
export const providerLabel = (kind: string) => PROVIDER_LABEL[kind] ?? kind

/** "Pinned", "Codex", "urgent", or "Pinned Codex · urgent". */
export function filterSummary(filter: SidebarFilter): string {
  const agent = filter.agent ? providerLabel(filter.agent) : null
  const threads = filter.threads === 'pinned' ? 'Pinned' : filter.threads === 'working' ? 'Working' : null
  const head = [threads, agent].filter(Boolean).join(' ')
  return [head || null, filter.tag].filter(Boolean).join(' · ')
}

export function filterEmptyText(filter: SidebarFilter): string {
  const agent = filter.agent ? `${providerLabel(filter.agent)} ` : ''
  if (filter.tag) return `No ${agent}threads tagged ${filter.tag}`
  if (filter.threads === 'pinned') return `No pinned ${agent}threads`
  if (filter.threads === 'working') return `No ${agent}threads are working`
  return `No ${agent}threads`
}

export interface SidebarInput {
  projects: Project[]
  /** Top-level, unarchived threads, pinned first then most recent. */
  threads: Thread[]
  selectedId: string | null
  draft: { projectId?: string; purpose?: string } | null
  collapsed: Record<string, boolean>
  showAll: Record<string, boolean>
  /** Settled threads per project the bounded list left out; they count in "Show N more" and load when it is pressed. */
  omitted?: Record<string, number>
  expanded: Record<string, boolean>
  nav: Pick<
    NavState,
    'children' | 'activity' | 'unread' | 'dismissed' | 'filter' | 'attentionFilter' | 'projectOrder' | 'composerDrafts' | 'attentionDismissals'
  > & Partial<Pick<NavState, 'pending' | 'manualUnread' | 'olderOpen' | 'snoozedOpen' | 'sidebarView' | 'hideEmptyProjects' | 'groupByWorktree' | 'worktreeFolded' | 'heldProjects' | 'settled' | 'activityCollapsed' | 'mentionReminders'>>
  /** Archived threads per project; a project with some ends with an Archived row. */
  archivedCounts?: Record<string, number>
  /** Copies of a project whose folder is gone on their machine (`machines/merged.ts`). */
  goneCopies?: (projectId: string) => readonly GoneCopy[]
  now: number
  /** The active space; null when the daemon has no spaces. */
  space?: { id: string | null; count: number }
}

/** Agents to filter by: the ones that have threads, plus the chosen one. */
export function threadAgents(threads: readonly Thread[], filter: SidebarFilter): ProviderKind[] {
  const kinds = new Set<ProviderKind>()
  for (const thread of threads) kinds.add(thread.provider.kind)
  if (filter.agent) kinds.add(filter.agent)
  return [...kinds].sort((a, b) => providerLabel(a).localeCompare(providerLabel(b)))
}

export function buildRows(input: SidebarInput): Row[] {
  const { nav } = input
  // Keep requests reachable from the bell even when their chat lives in the dock.
  const roots = nav.attentionFilter ? input.threads : input.threads.filter(thread => !isSideChat(thread))
  const filtering = isFiltering(nav.filter)
  const rows: Row[] = []

  // The attention signals every row decision reads, judged at the build's clock so failed claims expire on time.
  const signals = { ...navAttentionSignals(nav), mentions: newestMentionAtByGroup(nav.mentionReminders ?? []), now: input.now }

  // Threads the bell and the filter both allow; null when neither is on.
  let shown: Set<string> | null = null
  if (nav.attentionFilter || filtering) {
    const attention = nav.attentionFilter ? new Set([...attentionItems(input.threads, signals).map((i) => i.thread.id), ...(nav.mentionReminders ?? []).map((r) => r.group_id)]) : null
    shown = new Set()
    for (const thread of roots) {
      if (attention && !attention.has(thread.id)) continue
      if (filtering && !threadMatchesFilter(thread, nav.filter, nav.activity[thread.id])) continue
      shown.add(thread.id)
    }
  }

  if (nav.sidebarView === 'activity') {
    const activity = activityRows({ ...input, threads: roots }, shown, dismissedChildren(nav, input.selectedId))
    if (activity.length) return withCompareLabels(withTree(activity), input.threads)
    const text = filtering ? filterEmptyText(nav.filter) : nav.attentionFilter ? "You're all caught up. No threads need attention." : 'No activity yet'
    return [{ kind: 'message', key: '__activity-empty', text, clearFilter: filtering }]
  }

  const byProject = new Map<string, Thread[]>()
  const free: Thread[] = []
  for (const thread of roots) {
    if (isFreeChatProject(thread.project_id)) {
      if (!shown || shown.has(thread.id)) free.push(thread)
      continue
    }
    const list = byProject.get(thread.project_id) ?? []
    // Group by the displayed project: a remote checkout can have a different coordinator_project_id.
    if (thread.coordinator_project_id) list.unshift(thread)
    else list.push(thread)
    byProject.set(thread.project_id, list)
  }
  const childrenByProject = new Map<string, Thread[]>()
  for (const child of Object.values(nav.children)) {
    const list = childrenByProject.get(child.project_id) ?? []
    list.push(child)
    childrenByProject.set(child.project_id, list)
  }
  const draftProjects = new Set<string>()
  for (const key of Object.keys(nav.composerDrafts)) {
    if (!key.startsWith('project:')) continue
    const end = key.indexOf(':', 8)
    if (end > 8) draftProjects.add(key.slice(8, end))
  }
  const dismissed = dismissedChildren(nav, input.selectedId)

  const spaceId = input.space?.id ?? null
  const ordered = orderProjects(input.projects.filter((p) => !isFreeChatProject(p.id) && (spaceId === null || p.space_id === spaceId)), nav.projectOrder)
  // "Hide empty projects" (#744): with no filter or bell narrowing the list, a
  // project with nothing to show leaves the panel until a thread appears in
  // it. Threads the bounded list left out, a draft being written there, a
  // gone copy awaiting a decision, and visible child threads all count as
  // something to show; archived threads alone do not. The project record,
  // its order, and the new-thread picker never change.
  const hasVisibleContent = (project: Project) =>
    (byProject.get(project.id)?.length ?? 0) > 0 ||
    (input.omitted?.[project.id] ?? 0) > 0 ||
    draftProjects.has(project.id) ||
    input.draft?.projectId === project.id ||
    (input.goneCopies?.(project.id)?.length ?? 0) > 0 ||
    visibleSubagentThreads(childrenByProject.get(project.id) ?? [], { selectedId: input.selectedId, dismissed, now: input.now }).length > 0
  // An archive hold (#722) keeps a just-emptied project in its place under
  // hide-empty and under a filter, so cleanup never reshuffles rows under
  // the pointer. Project order itself is the reader's, never activity based.
  const held = new Set(nav.heldProjects ?? [])
  const visibleProjects = shown
    ? // The draft's project stays too: new-thread releases the hold (#722),
      // and its header must not vanish under a filter in the same click.
      ordered.filter((p) => held.has(p.id) || p.id === input.draft?.projectId || byProject.get(p.id)?.some((t) => shown!.has(t.id)))
    : nav.hideEmptyProjects
      ? ordered.filter((p) => held.has(p.id) || hasVisibleContent(p))
      : ordered

  if (ordered.length === 0) {
    if (spaceId !== null) rows.push({ kind: 'empty-space', key: '__empty-space', onlySpace: (input.space?.count ?? 0) < 2 })
    else rows.push({ kind: 'message', key: '__none', text: 'No projects yet. Add a folder to see its threads here.' })
  } else if (shown && shown.size === 0 && nav.attentionFilter && !filtering) {
    rows.push({ kind: 'message', key: '__caught-up', text: "You're all caught up. No threads need attention." })
  } else if (!shown && nav.hideEmptyProjects && visibleProjects.length === 0) {
    rows.push({ kind: 'message', key: '__empty-hidden', text: 'No projects with threads here. Empty projects are hidden.', showEmptyProjects: true })
  } else if (filtering && visibleProjects.length === 0) {
    rows.push({ kind: 'message', key: '__filtered', text: `${filterEmptyText(nav.filter)}${free.length > 0 ? ' in projects' : ''}.`, clearFilter: true })
  } else {
    visibleProjects.forEach((project, index) => {
      const threads = byProject.get(project.id) ?? []
      const open = shown ? true : !input.collapsed[project.id]
      rows.push({
        kind: 'project',
        key: project.id,
        project,
        first: index === 0,
        open,
        active: !input.selectedId && input.draft?.projectId === project.id,
        collapsedThreads: !open && threads.length ? threads : undefined,
        hasDraft: draftProjects.has(project.id),
        hasCoordinator: !!threads[0]?.coordinator_project_id,
        canMoveUp: index > 0,
        canMoveDown: index < visibleProjects.length - 1,
      })
      if (!open) return

      const shownChildren = visibleSubagentThreads(childrenByProject.get(project.id) ?? [], {
        selectedId: input.selectedId,
        dismissed,
        now: input.now,
      })
      const withChildren = new Set(shownChildren.map((t) => t.parent_thread_id))
      const defaultOpen = (thread: Thread) => withChildren.has(thread.id)
      // Inactive threads go to the Older group, below the rest. Filters and the bell list every match together.
      const recent: Thread[] = []
      const older: Thread[] = []
      const snoozed: Thread[] = []
      for (const thread of threads) {
        if (shown) {
          if (shown.has(thread.id)) recent.push(thread)
        } else if (!thread.coordinator_project_id && isSnoozed(thread, input.now) && thread.status !== 'awaiting-approval' && !nav.pending?.[thread.id]) snoozed.push(thread)
        else if (!thread.coordinator_project_id && inOlder(thread, signals)) older.push(thread)
        else recent.push(thread)
      }
      snoozed.sort(compareSnoozed)
      const olderIds = new Set(older.map((t) => t.id))
      const childById = new Map(shownChildren.map((c) => [c.id, c]))
      const childRoot = (child: Thread) => {
        let id = child.parent_thread_id
        for (let hops = 0; id && hops < 16; hops++) {
          if (olderIds.has(id)) return true
          id = childById.get(id)?.parent_thread_id ?? null
        }
        return false
      }
      const olderChildren = older.length ? shownChildren.filter(childRoot) : []
      const olderChildSet = olderChildren.length ? new Set(olderChildren) : null
      const recentChildren = olderChildSet ? shownChildren.filter((c) => !olderChildSet.has(c)) : shownChildren
      let nested
      if (shown) {
        const allowed = new Set(recent.map((t) => t.id))
        for (let grew = true; grew; ) {
          grew = false
          for (const child of shownChildren) {
            if (!allowed.has(child.id) && child.parent_thread_id && allowed.has(child.parent_thread_id)) {
              allowed.add(child.id)
              recent.push(child)
              grew = true
            }
          }
        }
        nested = nestedThreadRows(recent, input.expanded, input.selectedId ?? undefined, defaultOpen)
      } else {
        nested = nestedThreadRows([...recent, ...recentChildren], input.expanded, input.selectedId ?? undefined, defaultOpen)
      }

      const threadStart = rows.length
      if (!shown) for (const copy of input.goneCopies?.(project.id) ?? []) rows.push({ kind: 'gone-copy', key: `${project.id}:gone:${copy.machineId}`, project, copy })
      // Grouped by worktree (#267): the main checkout's threads keep the usual list and limit; each worktree follows as
      // its own cluster. Filters and the bell list every match flat, so grouping applies only to the plain list.
      const grouped = nav.groupByWorktree && !shown ? worktreeClusters(nested) : null
      const listed = grouped ? grouped.main : nested
      const topRows = listed.filter((row) => !isChildThread(row.thread)).length
      const showAll = !!input.showAll[project.id] || !!shown
      let counted = 0
      let cutting = false
      const busyRoots = new Set(shownChildren.filter(isChildWorking).map((child) => child.parent_thread_id))
      const settleOf = (thread: Thread): 'settle' | 'reopen' | undefined => {
        if (thread.coordinator_project_id) return undefined
        if (olderIds.has(thread.id) || nav.settled?.[settlementKey(thread as Thread & { machineId?: string })]) return 'reopen'
        const canSettle = thread.status !== 'running' && thread.status !== 'awaiting-approval' && thread.status !== 'archived'
          && !nav.pending?.[thread.id] && !nav.activity[thread.id] && !busyRoots.has(thread.id)
        return canSettle ? 'settle' : undefined
      }
      const pushRow = (row: (typeof nested)[number]) =>
        rows.push(
          isChildThread(row.thread)
            ? { kind: 'child', key: row.thread.id, thread: row.thread, depth: row.depth, childCount: row.childCount, childrenOpen: row.open }
            : { kind: 'thread', key: row.thread.id, thread: row.thread, depth: row.depth, childCount: row.childCount, childrenOpen: row.open, nested: true, settle: settleOf(row.thread) },
        )
      for (const row of listed) {
        if (!showAll) {
          if (isChildThread(row.thread)) {
            if (cutting) continue
          } else {
            cutting = counted >= MAX_PROJECT_THREADS
            if (cutting) continue
            counted += 1
          }
        }
        pushRow(row)
      }
      // The threads the bounded list left out are the oldest settled ones: with an Older group they load from there.
      const left = input.omitted?.[project.id] ?? 0
      const leftInOlder = older.length > 0 ? left : 0
      const leftHere = left - leftInOlder
      if (!shown && (topRows > MAX_PROJECT_THREADS || leftHere > 0)) {
        // Opened, with rows still on the daemon: the row offers those next instead of "Show less".
        const open = !!input.showAll[project.id]
        const count = open && leftHere > 0 ? leftHere : Math.max(0, topRows - MAX_PROJECT_THREADS) + leftHere
        rows.push({ kind: 'more', key: `${project.id}:more`, projectId: project.id, count, showAll: open && leftHere === 0 })
      }
      for (const cluster of grouped?.clusters ?? []) {
        // The open chat's cluster stays open, so selecting or revealing a thread never lands on a hidden row.
        const holdsSelected = cluster.rows.some((row) => row.thread.id === input.selectedId)
        const open = holdsSelected || !nav.worktreeFolded?.[worktreeFoldKey(project.id, cluster.key)]
        rows.push({ kind: 'worktree', key: `${project.id}:worktree:${cluster.key}`, projectId: project.id, cluster: cluster.key, label: cluster.label, count: cluster.count, open })
        if (open) for (const row of cluster.rows) pushRow(row)
      }
      if (snoozed.length > 0) {
        const snoozedOpen = !!nav.snoozedOpen?.[project.id]
        rows.push({ kind: 'snoozed', key: `${project.id}:snoozed`, projectId: project.id, open: snoozedOpen })
        if (snoozedOpen) for (const thread of snoozed) rows.push({ kind: 'thread', key: thread.id, thread, depth: 0, childCount: 0, childrenOpen: false, nested: true })
      }
      if (older.length > 0) {
        const olderOpen = !!nav.olderOpen?.[project.id]
        rows.push({ kind: 'older', key: `${project.id}:older`, projectId: project.id, open: olderOpen })
        if (olderOpen) {
          for (const row of nestedThreadRows([...older, ...olderChildren], input.expanded, input.selectedId ?? undefined, defaultOpen)) pushRow(row)
          if (leftInOlder > 0) rows.push({ kind: 'more', key: `${project.id}:older-more`, projectId: project.id, count: leftInOlder, showAll: false, older: true })
        }
      }
      if (threads.length === 0) rows.push({ kind: 'no-threads', key: `${project.id}:empty` })
      if (!shown && (input.archivedCounts?.[project.id] ?? 0) > 0) rows.push({ kind: 'archived', key: `${project.id}:archived`, projectId: project.id })
      frameRows(rows, threadStart)
    })
  }

  const freeDraftSelected = !input.selectedId && !!input.draft && !input.draft.projectId
  if (free.length > 0 || (!nav.attentionFilter && freeDraftSelected)) {
    const open = shown ? true : !input.collapsed[FREE_CHAT_PROJECT_ID]
    rows.push({ kind: 'recents', key: '__recents', open })
    if (open) {
      const recent = [...free].sort(byRecentLiveDesktop).slice(0, MAX_PROJECT_THREADS)
      const children = visibleSubagentThreads(childrenByProject.get(FREE_CHAT_PROJECT_ID) ?? [], {
        selectedId: input.selectedId, dismissed, now: input.now,
      })
      const visible = recent.flatMap(root => descendantsOf(children, root.id))
      const busy = new Set(visible.filter(isChildWorking).map(child => child.parent_thread_id))
      for (const { thread, depth, childCount, open: childrenOpen } of nestedThreadRows([...recent, ...visible], input.expanded, input.selectedId ?? undefined, () => true)) {
        if (isChildThread(thread)) {
          if (depth > 0) rows.push({ kind: 'child', key: thread.id, thread, depth, childCount, childrenOpen })
          continue
        }
        rows.push({
          kind: 'thread', key: thread.id, thread, depth, childCount, childrenOpen, nested: false,
          settle: thread.older_at || nav.settled?.[settlementKey(thread as Thread & { machineId?: string })] ? 'reopen'
            : thread.status !== 'running' && thread.status !== 'awaiting-approval' && !nav.pending?.[thread.id] && !nav.activity[thread.id] && !busy.has(thread.id) ? 'settle' : undefined,
        })
      }
    }
  }
  return withCompareLabels(withTree(rows), input.threads)
}

/** Stamp each live comparison run's row with its place in the set, oldest first. */
function withCompareLabels(rows: Row[], threads: readonly Thread[]): Row[] {
  const labels = comparisonLabels(threads)
  if (labels.size) for (const row of rows) if (row.kind === 'thread') row.compareLabel = labels.get(row.thread.id)
  return rows
}

/** Connector facts for nested rows; every other row (headers, "Show more", Recents) closes the open levels. */
function withTree(rows: Row[]): Row[] {
  const tree = flatTree(rows.map((row) => (row.kind === 'child' || (row.kind === 'thread' && row.nested) ? row.depth : 0)))
  rows.forEach((row, i) => {
    if (row.kind !== 'child' && !(row.kind === 'thread' && row.nested)) return
    row.last = tree[i]!.last
    row.rails = tree[i]!.continues.reduce((bits, on, level) => (on ? bits | (1 << level) : bits), 0)
  })
  return rows
}
