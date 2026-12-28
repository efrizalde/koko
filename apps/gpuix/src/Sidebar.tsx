// Native virtualization bounds paint; height-correct slots also bound rich
// React mounts while keeping logical row identities and scroll anchors.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { NO_STICKY_HEADER, SidebarWindow, STICKY_HEADER_HEIGHT, type SidebarWindowEntry, type StickyHeaderState } from './sidebar/Window.tsx'
import { observeElementBounds } from './native/layout.ts'
import { PATCHED_NATIVE } from './native/local-build.ts'
import { WIDE_SIDEBAR_PX } from './sidebar/threadRowCue.ts'
import { iconGap, markSlot, rowIndent } from './sidebar/marks.tsx'
import { Icon } from './icons.tsx'
import { N } from './nav/glyphs.ts'
import { newThread, openThread } from './nav/history.ts'
import { chordCaps, useCommandChord } from './nav/keybindings.ts'
import { ContextMenu, MenuItem, MenuLabel, muted } from './nav/overlay.tsx'
import { Kbd } from './kit/Kbd.tsx'
import { highlightRing } from './kit/highlightRing.ts'
import { getNav, setNav, useNav, type NavState } from './nav/store.ts'
import { openCurrentSessions } from './nav/sessionSource.ts'
import { activeMachineFilter, connectedRemoteNames, filterByMachine, MachineFilter, MachinesFooter } from './sidebar/MachineFilter.tsx'
import { buildRows, filterSummary, isFiltering, type Row, type SidebarInput } from './sidebar/model.ts'
import { sidebarFilterSpoken } from './sidebar/filterSpoken.ts'
import { planOpens, revealPlan } from './sidebar/reveal.ts'
import { cursorHome, focusableRowKeys, stepCursor } from './sidebar/cursor.ts'
import { noteRegionFocus, registerFocusRegion, useActiveRegion } from './nav/focusRegions.ts'
import type { RowKeyEvent, RowKeyboard } from './sidebar/rows.tsx'
import { attentionItems, belowFoldAttention, isUnread, manualUnreadRecord, type AttentionKind } from '../../../packages/koko-client/src/threadAttention.ts'
import { dismissAllAttention } from './nav/manualUnread.ts'
import { orderedMentionReminders } from '../../../packages/koko-client/src/mentionReminders.ts'
import { dismissGroupMentionReminders, jumpToMention } from './nav/mentions.ts'
import { BlockRow, inProjectBlock, setReorderContext } from './sidebar/reorder.tsx'
import { arrivingRows, markDisclosure, rowHeight } from './sidebar/motion.tsx'
import { useIconMotion, type IconMotion } from './motion/iconMotion.ts'
import { enterTransform, Rise } from './motion/kit.tsx'
import { Presence } from './motion/Presence.tsx'
import { pillExit } from './sidebar/pillExit.ts'
import { ARRIVAL_LEAD, TreeMotion, type TreeMotionState } from './tree/Tree.tsx'
import { pressRow } from './shell/motion.ts'
import {
  accent,
  ActivityHeader,
  SidebarMachines,
  SidebarWide,
  toggleActivitySection,
  accentActive,
  ChildRow,
  EmptySpaceRow,
  SidebarIconButton,
  MessageRow,
  MoreRow,
  NoThreadsRow,
  GoneCopyRow,
  OlderRow,
  SnoozedRow,
  toggleWorktreeFold,
  WorktreeRow,
  ArchivedRow,
  ProjectHeader,
  RecentsHeader,
  resting,
  rowPhase,
  SectionLabel,
  StickySectionHeader,
  ThreadRow,
} from './sidebar/rows.tsx'
import { getState, goneCopiesOf, loadMoreThreads, machinesOfProject, prefetchVisible, toggleProject as toggleProjectState, useApp, type StateThread } from './state.ts'
import { machineHub, useMachines } from './machines/index.ts'
import { useCurrentSpace, useCurrentSpaceId } from './spaces/current.ts'
import { inSpace } from '../../../packages/koko-client/src/spaces.ts'
import { useSpaces } from './spaces/store.ts'
import { isFreeChatProject } from '../../../packages/koko-client/src/types.ts'
import { Label, useTheme } from './ui.tsx'
import type { Theme } from './theme.ts'
import { A } from './motion/actionGlyphs.ts'
import { PalsSection } from './pals/PalsSection.tsx'
import { usePals } from './pals/store.ts'

// ChildRow reads live content. Only changes to placement, visibility or the leave timer need a new tree.
function childLayoutSelector() {
  let layout = getNav().children
  let seen = layout
  return ({ children }: NavState) => {
    if (children === seen) return layout
    const ids = Object.keys(children)
    if (ids.length !== Object.keys(seen).length || ids.some(id => {
      const before: StateThread | undefined = seen[id]
      const after: StateThread = children[id]!
      if (before === after) return false
      if (!before || before.project_id !== after.project_id || before.parent_thread_id !== after.parent_thread_id ||
        before.machineId !== after.machineId || before.status !== after.status) return true
      const a = before.subagent ?? before.delegation
      const b = after.subagent ?? after.delegation
      return !!before.subagent !== !!after.subagent || a?.status !== b?.status ||
        a?.started_at !== b?.started_at || a?.completed_at !== b?.completed_at
    })) layout = children
    seen = children
    return layout
  }
}

/** `useState(() => !isLaunching())` (`views/Sidebar.tsx`): the list's first appearance at launch is plain; a surface mounted later, by the rail or ⌘B, enters. */
const LAUNCH_MS = 3000
const surfaceEnters = () => performance.now() > LAUNCH_MS && !getNav().keyboardNav && !getNav().panelInstant

export function Sidebar({ returning = false }: { returning?: boolean }) {
  const allProjects = useApp((s) => s.projects)
  const everyThread = useApp((s) => s.threads)
  // A Pal's threads list under the Pal (`pals/PalsSection.tsx`), never as ordinary chats.
  const palThreadIds = usePals((s) => s.threadIds)
  const allThreads = useMemo(() => (palThreadIds.size ? everyThread.filter((thread) => !palThreadIds.has(thread.id)) : everyThread), [everyThread, palThreadIds])
  const chosen = useNav((s) => s.machineFilter)
  const machines = useMachines()
  const machineFilter = activeMachineFilter(machines, chosen)?.machineId ?? null
  const machineNames = useMemo(() => connectedRemoteNames(machines), [machines])
  const { projects, threads } = useMemo(() => filterByMachine(allProjects, allThreads, machineFilter, machineHub().localMachineId, machinesOfProject, isFreeChatProject), [allProjects, allThreads, machineFilter])
  const selectedId = useApp((s) => s.selectedId)
  const draft = useApp((s) => s.draft)
  const page = useNav((s) => s.page)
  const paletteOpen = useNav((s) => s.paletteOpen)
  const searchChord = useCommandChord('open-search')
  const collapsed = useApp((s) => s.collapsed)
  const selectChildren = useMemo(childLayoutSelector, [])
  const children = useNav(selectChildren)
  const sidebarView = useNav(s => s.sidebarView)
  const hideEmptyProjects = useNav(s => s.hideEmptyProjects)
  const heldProjects = useNav(s => s.heldProjects)
  const activityCollapsed = useNav(s => s.activityCollapsed)
  const settled = useNav(s => s.settled)
  const pending = useNav((s) => s.pending)
  const activity = useNav(s => s.sidebarView === 'activity' || s.filter.threads === 'working' ? s.activity : EMPTY_ACTIVITY)
  const unread = useNav((s) => s.unread)
  const manualUnread = useNav((s) => s.manualUnread)
  const manualRecord = useMemo(() => manualUnreadRecord(manualUnread), [manualUnread])
  const dismissed = useNav((s) => s.dismissed)
  const filter = useNav((s) => s.filter)
  const attentionFilter = useNav((s) => s.attentionFilter)
  const attentionDismissals = useNav((s) => s.attentionDismissals)
  const mentionReminders = useNav((s) => s.mentionReminders)
  const projectOrder = useNav((s) => s.projectOrder)
  const composerDrafts = useNav((s) => s.composerDrafts)
  const olderOpen = useNav((s) => s.olderOpen)
  const snoozedOpen = useNav((s) => s.snoozedOpen)
  const groupByWorktree = useNav((s) => s.groupByWorktree)
  const worktreeFolded = useNav((s) => s.worktreeFolded)
  // Advances at each failed-attention expiry so rows rebuild and markers clear live.
  const attentionNow = useNav((s) => s.attentionNow)
  const archivedCounts = useApp((s) => s.archivedCounts)
  const space = useCurrentSpace()
  const spaceCount = useSpaces((s) => s.spaces.length)
  const showAll = useNav((s) => s.sidebarShowAll)
  const omitted = useApp((s) => s.omitted)
  const expanded = useNav((s) => s.sidebarExpanded)

  const onHome = page === 'home'
  const rowInput = useMemo<SidebarInput>(
    () => ({
      projects,
      threads,
      selectedId: onHome ? selectedId : null,
      draft: onHome && !selectedId ? draft : null,
      collapsed,
      showAll,
      omitted,
      expanded,
      nav: { children, activity, unread, manualUnread, dismissed, filter, attentionFilter, projectOrder, composerDrafts, attentionDismissals, mentionReminders, olderOpen, snoozedOpen, sidebarView, hideEmptyProjects, groupByWorktree, worktreeFolded, heldProjects, activityCollapsed, settled, pending },
      archivedCounts,
      goneCopies: goneCopiesOf,
      now: Date.now(),
      space: { id: space?.id ?? null, count: spaceCount },
    }),
    [space, spaceCount, projects, threads, selectedId, draft, onHome, collapsed, showAll, omitted, expanded, children, activity, unread, manualUnread, dismissed, filter, attentionFilter, projectOrder, composerDrafts, attentionDismissals, mentionReminders, olderOpen, snoozedOpen, archivedCounts, attentionNow, sidebarView, hideEmptyProjects, groupByWorktree, worktreeFolded, heldProjects, activityCollapsed, settled, pending],
  )
  const rows = useMemo(() => buildRows(rowInput), [rowInput])
  const filterShowing = rows.filter((row) => row.kind === 'thread').length
  const filterEmpty = rows.find((row) => row.kind === 'message' && row.clearFilter)
  const filterSpoken = sidebarFilterSpoken(isFiltering(filter), filterSummary(filter), filterShowing, filterEmpty?.kind === 'message' ? filterEmpty.text : '')
  const toggleChildren = useCallback((id: string, open: boolean) => {
    markDisclosure()
    setNav((s) => ({ sidebarExpanded: { ...s.sidebarExpanded, [id]: open } }))
  }, [])
  const toggleOlder = useCallback((id: string) => {
    markDisclosure()
    const open = { ...getNav().olderOpen }
    if (open[id]) delete open[id]
    else open[id] = true
    setNav({ olderOpen: open })
  }, [])
  const toggleSnoozed = useCallback((id: string) => {
    markDisclosure()
    const open = { ...getNav().snoozedOpen }
    if (open[id]) delete open[id]
    else open[id] = true
    setNav({ snoozedOpen: open })
  }, [])
  const loadOlder = useCallback((id: string) => {
    void loadMoreThreads(id).catch((e) => console.error('[sidebar] Unable to load more threads:', e))
  }, [])
  const toggleMore = useCallback((id: string) => {
    markDisclosure()
    // Rows the bounded list left out load first; the project then stays open.
    if ((getState().omitted[id] ?? 0) > 0) {
      setNav((s) => ({ sidebarShowAll: { ...s.sidebarShowAll, [id]: true } }))
      void loadMoreThreads(id).catch((e) => console.error('[sidebar] Unable to load more threads:', e))
      return
    }
    setNav((s) => ({ sidebarShowAll: { ...s.sidebarShowAll, [id]: !s.sidebarShowAll[id] } }))
  }, [])
  const freeDraftSelected = onHome && !selectedId && !draft.projectId
  // The thread rows on screen get their first page fetched ahead (at most 6, two at a time; `state.ts`).
  const threadMap = useMemo(() => {
    const map = new Map<string, StateThread>()
    for (const row of rows) if (row.kind === 'thread' || row.kind === 'child') map.set(row.key, row.thread as StateThread)
    return map
  }, [rows])
  const threadRows = useRef(threadMap)
  threadRows.current = threadMap
  const [visibleKeys, setVisibleKeys] = useState<readonly string[]>([])
  const onVisibleRows = useCallback((keys: readonly string[]) => {
    setVisibleKeys((current) => (current.length === keys.length && current.every((key, index) => key === keys[index]) ? current : keys))
    prefetchVisible(keys.flatMap((key) => { const thread = threadRows.current.get(key); return thread ? [thread] : [] }))
  }, [])

  // Keep virtual row identities stable through disclosures. Only entering rows rise.
  const [seen, setSeen] = useState(rows)
  const [risen, setRisen] = useState<ReadonlySet<string>>(() => new Set())
  if (seen !== rows) {
    setSeen(rows)
    const arrivals = arrivingRows(seen, rows)
    const stillRisen = [...risen].filter((k) => threadMap.has(k))
    if (arrivals.length || stillRisen.length !== risen.size) setRisen(new Set([...stillRisen, ...arrivals]))
  }
  const effectiveSelectedId = onHome ? selectedId : null
  // Show current thread: hidden with no current thread, while searching
  // (the palette), or when the thread is outside the sidebar's current
  // scope. The plan names only the disclosures on its own path.
  const currentPlan = useMemo(
    () => (effectiveSelectedId && !paletteOpen ? revealPlan(rowInput, rows, effectiveSelectedId) : null),
    [rowInput, rows, effectiveSelectedId, paletteOpen],
  )
  const [listNode, setListNode] = useState<PublicInstance | null>(null)
  const [boxNode, setBoxNode] = useState<PublicInstance | null>(null)
  const [sidebarWide, setSidebarWide] = useState(false)
  setReorderContext(rows, listNode, boxNode)
  // The keyboard cursor (F6 lands here; ↑/↓ move without opening, Enter opens,
  // ←/→ fold and unfold, F2 and Shift+F10 live on the rows). The focused row
  // leases itself mounted, so the windowed list never drops it mid-navigation.
  const { renderer } = useGpuix()
  useEffect(() => {
    if (!PATCHED_NATIVE || !boxNode || !renderer) return
    return observeElementBounds(renderer, boxNode.id, ({ rect }) => {
      if (rect) setSidebarWide(rect.width >= WIDE_SIDEBAR_PX)
    })
  }, [renderer, boxNode])
  const [cursorKey, setCursorKey] = useState<string | null>(null)
  const rowRefs = useRef(new Map<string, PublicInstance>())
  const cursorKeys = useMemo(() => focusableRowKeys(rows), [rows])
  const cursorLive = useRef<{ rows: Row[]; cursorKeys: string[]; cursorKey: string | null; listNode: PublicInstance | null; boxNode: PublicInstance | null; entries: SidebarWindowEntry[] }>({ rows, cursorKeys, cursorKey, listNode, boxNode, entries: [] })
  cursorLive.current.rows = rows
  cursorLive.current.cursorKeys = cursorKeys
  cursorLive.current.cursorKey = cursorKey
  cursorLive.current.listNode = listNode
  cursorLive.current.boxNode = boxNode
  const focusRow = useCallback((key: string): boolean => {
    const live = cursorLive.current
    const index = live.rows.findIndex(row => row.key === key)
    const entry = index >= 0 ? live.entries[index] : undefined
    const scrollClearOfSticky = () => {
      if (!live.listNode || index < 0) return
      if (entry?.headerKey && entry.key !== entry.headerKey && index > 0) {
        const prev = live.entries[index - 1]
        if (prev?.key === entry.headerKey) renderer?.scrollToItem?.(live.listNode.id, index - 1, 0)
        else renderer?.scrollToItem?.(live.listNode.id, index - 1, Math.max(0, (prev?.height ?? 30) - STICKY_HEADER_HEIGHT))
        return
      }
      renderer?.scrollToItem?.(live.listNode.id, index)
    }
    const el = rowRefs.current.get(key)
    if (el) {
      renderer?.focusElement?.(el.id)
      if (entry?.headerKey && entry.key !== entry.headerKey && live.boxNode) {
        const boxBounds = renderer?.getElementBounds?.(live.boxNode.id)
        const elBounds = renderer?.getElementBounds?.(el.id)
        if (boxBounds && elBounds && elBounds.y < boxBounds.y + STICKY_HEADER_HEIGHT) {
          scrollClearOfSticky()
          return true
        }
      }
      renderer?.scrollIntoView?.(el.id)
      return true
    }
    // Not mounted: scroll its entry into the window, then focus once it mounts.
    if (index < 0 || !live.listNode) return false
    scrollClearOfSticky()
    setTimeout(() => { const mounted = rowRefs.current.get(key); if (mounted) renderer?.focusElement?.(mounted.id) }, 90)
    return true
  }, [renderer])
  const moveCursor = useCallback((key: string | null) => {
    if (!key) return
    setCursorKey(key)
    focusRow(key)
  }, [focusRow])
  const onCursorKey = useCallback((key: string, event: RowKeyEvent) => {
    const live = cursorLive.current
    const row = live.rows.find((r) => r.key === key)
    if (!row) return
    const toggleProjectRow = (id: string) => { markDisclosure(); toggleProjectState(id) }
    switch (event.key) {
      case 'down': moveCursor(stepCursor(live.cursorKeys, key, 1)); return
      case 'up': moveCursor(stepCursor(live.cursorKeys, key, -1)); return
      case 'home': moveCursor(live.cursorKeys[0] ?? null); return
      case 'end': moveCursor(live.cursorKeys[live.cursorKeys.length - 1] ?? null); return
      case 'enter':
        if (row.kind === 'thread' || row.kind === 'child') openThread(row.thread.id)
        else if (row.kind === 'project') toggleProjectRow(row.project.id)
        else if (row.kind === 'section') toggleActivitySection(row)
        else if (row.kind === 'more') (row.older ? loadOlder : toggleMore)(row.projectId)
        else if (row.kind === 'older') toggleOlder(row.projectId)
        else if (row.kind === 'snoozed') toggleSnoozed(row.projectId)
        else if (row.kind === 'worktree') toggleWorktreeFold(row.projectId, row.cluster)
        else if (row.kind === 'archived') setNav({ archived: { projectId: row.projectId } })
        return
      case 'right':
        if (row.kind === 'project' && !row.open) toggleProjectRow(row.project.id)
        else if (row.kind === 'section' && !row.open) toggleActivitySection(row)
        else if ((row.kind === 'thread' || row.kind === 'child') && row.childCount > 0 && !row.childrenOpen) toggleChildren(row.thread.id, true)
        else if (row.kind === 'older' && !row.open) toggleOlder(row.projectId)
        else if (row.kind === 'snoozed' && !row.open) toggleSnoozed(row.projectId)
        else if (row.kind === 'worktree' && !row.open) toggleWorktreeFold(row.projectId, row.cluster)
        return
      case 'left':
        if (row.kind === 'project' && row.open) toggleProjectRow(row.project.id)
        else if (row.kind === 'section' && row.open) toggleActivitySection(row)
        else if ((row.kind === 'thread' || row.kind === 'child') && row.childrenOpen) toggleChildren(row.thread.id, false)
        else if (row.kind === 'older' && row.open) toggleOlder(row.projectId)
        else if (row.kind === 'snoozed' && row.open) toggleSnoozed(row.projectId)
        else if (row.kind === 'worktree' && row.open) toggleWorktreeFold(row.projectId, row.cluster)
        return
    }
  }, [moveCursor, toggleChildren, toggleMore, toggleOlder, toggleSnoozed, loadOlder])
  const kb = useMemo<RowKeyboard>(() => ({
    onFocus: (key) => { setCursorKey(key); noteRegionFocus('sidebar') },
    onKey: onCursorKey,
    registerRef: (key, el) => { if (el) rowRefs.current.set(key, el); else rowRefs.current.delete(key) },
  }), [onCursorKey])
  useEffect(() => registerFocusRegion('sidebar', {
    focus: () => {
      const live = cursorLive.current
      const home = cursorHome(live.cursorKeys, live.cursorKey, getState().selectedId)
      if (!home) return false
      setCursorKey(home)
      return focusRow(home)
    },
    visible: () => getState().sidebarOpen && getNav().page === 'home' && !getNav().settingsOpen,
  }), [focusRow])
  // A pending reveal waits for the opened groups to list the row, then
  // scrolls only this list (never the transcript, never focus or selection)
  // and outlines the row briefly. Switching threads or searching cancels it.
  // The scroll is the list's instant jump and the outline is a static ring,
  // so Reduce Motion needs no separate path.
  const [revealedId, setRevealedId] = useState<string | null>(null)
  const [pendingReveal, setPendingReveal] = useState<{ id: string; scroll: boolean; nonce: number } | null>(null)
  const revealTimers = useRef<{ outline?: ReturnType<typeof setTimeout>; pending?: ReturnType<typeof setTimeout> }>({})
  const cancelReveal = useCallback(() => {
    clearTimeout(revealTimers.current.outline)
    clearTimeout(revealTimers.current.pending)
    setPendingReveal(null)
    setRevealedId(null)
  }, [])
  useEffect(() => { cancelReveal() }, [effectiveSelectedId, paletteOpen, cancelReveal])
  useEffect(() => () => {
    clearTimeout(revealTimers.current.outline)
    clearTimeout(revealTimers.current.pending)
  }, [])
  const revealCurrent = useCallback(() => {
    const id = effectiveSelectedId
    const plan = currentPlan
    if (!id || !plan) return
    if (planOpens(plan)) {
      markDisclosure()
      if (plan.projectId && getState().collapsed[plan.projectId]) toggleProjectState(plan.projectId)
      setNav((s) => ({
        ...(plan.group?.kind === 'older' ? { olderOpen: { ...s.olderOpen, [plan.group.projectId]: true } } : {}),
        ...(plan.group?.kind === 'snoozed' ? { snoozedOpen: { ...s.snoozedOpen, [plan.group.projectId]: true } } : {}),
        ...(plan.showAllProjectId ? { sidebarShowAll: { ...s.sidebarShowAll, [plan.showAllProjectId]: true } } : {}),
        ...(plan.activitySection ? { activityCollapsed: { ...s.activityCollapsed, [plan.activitySection]: false } } : {}),
        ...(plan.ancestors.length ? { sidebarExpanded: { ...s.sidebarExpanded, ...Object.fromEntries(plan.ancestors.map((ancestor) => [ancestor, true])) } } : {}),
      }))
    }
    clearTimeout(revealTimers.current.pending)
    revealTimers.current.pending = setTimeout(() => setPendingReveal(null), 2000)
    setPendingReveal((prev) => ({ id, scroll: planOpens(plan) || !visibleKeys.includes(id), nonce: (prev?.nonce ?? 0) + 1 }))
  }, [effectiveSelectedId, currentPlan, visibleKeys])
  useEffect(() => {
    if (!pendingReveal) return
    if (pendingReveal.id !== effectiveSelectedId) { setPendingReveal(null); return }
    const index = rows.findIndex((row) => (row.kind === 'thread' || row.kind === 'child') && row.thread.id === pendingReveal.id)
    if (index < 0 || !listNode) return
    // Two rows of context above it; an already visible row only outlines.
    if (pendingReveal.scroll) renderer?.scrollToItem?.(listNode.id, Math.max(0, index - 2))
    clearTimeout(revealTimers.current.pending)
    setPendingReveal(null)
    setRevealedId(pendingReveal.id)
    clearTimeout(revealTimers.current.outline)
    revealTimers.current.outline = setTimeout(() => setRevealedId(null), 1600)
  }, [pendingReveal, rows, listNode, renderer, effectiveSelectedId])
  const ctx: RowContext = { selectedId: effectiveSelectedId, revealedId, cursorKey, unread, composerDrafts, toggleChildren, toggleMore, toggleOlder, toggleSnoozed, loadOlder, kb }
  const entryCache = useRef(new Map<string, CachedRowEntry>())
  const entries = useMemo<SidebarWindowEntry[]>(() => {
    const keep = new Set<string>()
    let headerKey: string | undefined
    const next: SidebarWindowEntry[] = rows.map((row) => {
      if (row.kind === 'project' || row.kind === 'section') headerKey = row.open ? row.key : undefined
      else if (row.kind === 'recents') headerKey = undefined
      const key = row.key
      keep.add(key)
      const height = rowHeight(row)
      const pinned = row.kind === 'child' && effectiveSelectedId !== row.thread.id && rowPhase(row.thread) !== 'working'
      const isRisen = risen.has(key)
      const focused = cursorKey === key
      const rowSelected = row.kind === 'thread' || row.kind === 'child' ? effectiveSelectedId === row.thread.id : false
      const rowUnread = row.kind === 'thread' ? isUnread(row.thread, { unread, manualUnread: manualRecord }) : false
      const rowDraft = row.kind === 'thread' ? !!composerDrafts[`thread:${row.thread.id}`] : row.kind === 'project' ? row.hasDraft : false
      const rowRevealed = (row.kind === 'thread' || row.kind === 'child') && revealedId === row.thread.id
      const cached = entryCache.current.get(key)
      if (
        cached &&
        cached.entry.headerKey === headerKey &&
        cached.height === height &&
        cached.pinned === pinned &&
        cached.isRisen === isRisen &&
        cached.focused === focused &&
        cached.selected === rowSelected &&
        cached.unread === rowUnread &&
        cached.hasDraft === rowDraft &&
        cached.revealed === rowRevealed &&
        cached.kb === kb &&
        cached.toggleChildren === toggleChildren &&
        cached.toggleMore === toggleMore &&
        cached.toggleOlder === toggleOlder && cached.toggleSnoozed === toggleSnoozed &&
        cached.loadOlder === loadOlder &&
        sameSidebarRow(cached.row, row)
      ) {
        return cached.entry
      }
      const rowCtx: RowContext = {
        selectedId: rowSelected ? effectiveSelectedId : null,
        revealedId: rowRevealed ? revealedId : null,
        cursorKey: focused ? key : null,
        unread: rowUnread && row.kind === 'thread' ? { [row.thread.id]: true } : EMPTY_UNREAD,
        composerDrafts: rowDraft && row.kind === 'thread' ? { [`thread:${row.thread.id}`]: true } : EMPTY_DRAFTS,
        toggleChildren,
        toggleMore,
        toggleOlder,
        toggleSnoozed,
        loadOlder,
        kb,
      }
      const entry: SidebarWindowEntry = {
        key,
        headerKey,
        height,
        pinned,
        render: (firstMount) => isRisen
          ? <Rise kind="row" play={firstMount}><TreeMotion.Provider value={firstMount ? ARRIVE : null}>{blockRow(row, rowCtx)}</TreeMotion.Provider></Rise>
          : blockRow(row, rowCtx),
      }
      entryCache.current.set(key, {
        row,
        height,
        pinned,
        isRisen,
        focused,
        selected: rowSelected,
        unread: rowUnread,
        hasDraft: rowDraft,
        revealed: rowRevealed,
        kb,
        toggleChildren,
        toggleMore,
        toggleOlder,
        toggleSnoozed,
        loadOlder,
        entry,
      })
      return entry
    })
    for (const k of entryCache.current.keys()) if (!keep.has(k)) entryCache.current.delete(k)
    next.push(END_ENTRY)
    return next
  }, [rows, effectiveSelectedId, revealedId, cursorKey, unread, manualRecord, composerDrafts, risen, kb, toggleChildren, toggleMore, toggleOlder, toggleSnoozed, loadOlder])
  cursorLive.current.entries = entries
  const rowForKey = useCallback((key: string) => entryCache.current.get(key)?.row, [])
  const returnToHeader = useCallback((key: string) => {
    const index = entries.findIndex(entry => entry.key === key)
    if (listNode && index >= 0) renderer?.scrollToItem?.(listNode.id, index)
  }, [entries, listNode, renderer])
  const activeRegion = useActiveRegion()
  const keyboardNav = useNav((s) => s.keyboardNav)
  const newChatChord = useCommandChord('new-chat')
  const t = useTheme()
  // `sidebar-surface-enter`: the actions and the list rise 4px into place when the panel appears (not at launch, not from the keyboard).
  // After Settings the panel is already at full width. Include the header and
  // footer in one entrance instead of snapping them in around the rising rows.
  const [enter] = useState(() => returning ? 'panel' : surfaceEnters() ? 'rows' : null)
  // The below-the-fold pill (#50): waiting threads below the viewport take
  // precedence over unread ones; it tracks rows entering and leaving both
  // sets live, and once none remain below it shrinks into the thread it named.
  const belowFold = useMemo(() => {
    const visible = new Set(visibleKeys)
    const rowByKey = new Map(rows.map((row) => [row.key, row]))
    return belowFoldAttention(
      entries.map((entry) => {
        const row = rowByKey.get(entry.key)
        return { thread: row?.kind === 'thread' ? row.thread : null, visible: visible.has(entry.key) }
      }),
      { unread, manualUnread: manualRecord, attentionDismissals, pending, now: attentionNow },
    )
  }, [entries, rows, visibleKeys, unread, manualRecord, attentionDismissals, pending, attentionNow])
  const pill = useRef<PublicInstance | null>(null)
  const named = useRef('')
  if (belowFold) named.current = belowFold.threadId
  // Measured once, on the render where nothing is left below: the named row has just come into view.
  const nothingBelow = !belowFold
  const pillLeave = useMemo(() => {
    const boundsOf = (node: PublicInstance | null | undefined) => node ? renderer?.getElementBounds?.(node.id) : null
    return pillExit(boundsOf(pill.current), boundsOf(rowRefs.current.get(named.current)), boundsOf(boxNode))
  }, [nothingBelow])

  return (
    <div paintTransform={enter === 'panel' ? enterTransform('surface') : undefined}
      onMouseDown={() => noteRegionFocus('sidebar')} style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', ...(activeRegion === 'sidebar' && keyboardNav ? { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: t.v('--ring'), inset: true }] } : {}) }}>
      <div style={{ display: 'flex', alignItems: 'center', paddingTop: 8, paddingBottom: 4, paddingLeft: 6, paddingRight: 8 }}>
        <MachineFilter />
        {currentPlan && (
          <SidebarIconButton
            icon={N.revealCurrent}
            motion="revealCurrent"
            size="sm"
            glyph={15}
            label="Show current thread"
            tooltip="Show current thread"
            tooltipSide="bottom"
            onClick={revealCurrent}
            testId="sidebar-reveal-current"
          />
        )}
        <SidebarIconButton
          icon={N.search}
          motion="search"
          size="sm"
          glyph={15}
          label="Search"
          tooltip={[searchChord ? `Search (${chordCaps(searchChord).join('')})` : 'Search']}
          tooltipSide="bottom"
          onClick={() => setNav({ paletteOpen: true })}
          testId="sidebar-search"
        />
        <NotificationBell />
      </div>
      <Rise kind="surface" play={enter === 'rows'} style={{ flexGrow: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 6 }}>
        <PrimaryAction
          icon={N.newThread}
          motion="newThread"
          label="New chat"
          shortcut={newChatChord ? chordCaps(newChatChord) : undefined}
          active={freeDraftSelected}
          draft={!!composerDrafts['free:main']}
          onClick={() => newThread()}
          testId="new-chat"
        />
        <PrimaryAction icon={N.resume} motion="resume" label="Resume session" onClick={openCurrentSessions} testId="resume-session" />
      </div>
      <PalsSection />
      <SectionLabel text={space && spaceCount >= 2 ? space.name : undefined} />
      <div testId="sidebar-viewport" ref={setBoxNode} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative', overflow: 'hidden' }}>
        <div testId="sidebar-filter-announcer" role="status" aria-live="polite" aria-label={filterSpoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        <SidebarMachines.Provider value={machineNames}>
          <SidebarWide.Provider value={sidebarWide}>
            <StickyViewport key={sidebarView} returning={returning} entries={entries} list={listNode} box={boxNode} setList={setListNode} onVisible={onVisibleRows} rowForKey={rowForKey} onReturn={returnToHeader} />
          </SidebarWide.Provider>
        </SidebarMachines.Provider>
        <Presence show={!!belowFold} exit={pillLeave} style={{ position: 'absolute', bottom: 10, alignSelf: 'center' }}>
        {belowFold && (
          <div
            ref={pill}
            testId="sidebar-below-fold-pill"
            role="button"
            tabIndex={0}
            aria-label={belowFold.kind === 'waiting'
              ? `${belowFold.count} waiting for you below, first ${belowFold.title || 'Untitled'}. Scroll to it`
              : `${belowFold.count} unread below, first ${belowFold.title || 'Untitled'}. Scroll to it`}
            onClick={() => focusRow(belowFold.threadId)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') focusRow(belowFold.threadId) }}
            style={{
              display: 'flex', alignItems: 'center', gap: 6, maxWidth: 248,
              height: 26, paddingLeft: 10, paddingRight: 10, borderRadius: 999, cursor: 'pointer',
              backgroundColor: t.surface, borderWidth: 1, borderColor: t.border,
              boxShadow: [{ offsetX: 0, offsetY: 2, blurRadius: 8, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.18)' }],
            }}
          >
            <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: KIND_DOT[belowFold.kind === 'waiting' ? 'blocked' : 'done'](t) }} />
            <Label color={t.text} size={12} weight={500} truncate>
              {belowFold.kind === 'waiting'
                ? `${belowFold.count} waiting below · ${belowFold.title || 'Untitled'}`
                : `${belowFold.count} unread below · ${belowFold.title || 'Untitled'}`}
            </Label>
          </div>
        )}
        </Presence>
      </div>
      </Rise>
      <MachinesFooter />
    </div>
  )
}

/** Clips the sticky header's footprint out of the list without resizing the virtual list. */
function StickyViewport({
  returning,
  entries,
  list,
  box,
  setList,
  onVisible,
  rowForKey,
  onReturn,
}: {
  returning: boolean
  entries: SidebarWindowEntry[]
  list: PublicInstance | null
  box: PublicInstance | null
  setList: (node: PublicInstance | null) => void
  onVisible: (keys: readonly string[]) => void
  rowForKey: (key: string) => Row | undefined
  onReturn: (key: string) => void
}) {
  const [sticky, setSticky] = useState<StickyHeaderState>(NO_STICKY_HEADER)
  const row = sticky.key ? rowForKey(sticky.key) : undefined
  const active = row && (row.kind === 'project' || row.kind === 'section') && row.open ? row : null
  const clip = active ? sticky.clip : 0
  return (
    <>
      <div style={{ position: 'absolute', left: 0, right: 0, top: clip, bottom: 0, overflow: 'hidden' }}>
        <div style={{ position: 'absolute', left: 0, right: 0, top: -clip, bottom: 0, display: 'flex', flexDirection: 'column' }}>
          <SidebarWindow returning={returning} list={list} box={box} setList={setList} onVisible={onVisible} onSticky={setSticky} entries={entries} />
        </div>
      </div>
      {active && clip > 0 && (
        <StickySectionHeader sticky={active} top={clip - STICKY_HEADER_HEIGHT} onReturn={onReturn} />
      )}
    </>
  )
}

/** A child that just started: its connectors draw once the old last child's elbow has turned into a tee. */
const ARRIVE: TreeMotionState = { mode: 'enter', index: 0, count: 1, lead: ARRIVAL_LEAD, rise: 0 }
/** Project rows slide as a block while a project is dragged (`sidebar/reorder.tsx`). */
type RowContext = {
  selectedId: string | null
  revealedId: string | null
  cursorKey?: string | null
  unread: NavState['unread']
  composerDrafts: NavState['composerDrafts']
  toggleChildren: (id: string, open: boolean) => void
  toggleMore: (id: string) => void
  toggleOlder: (id: string) => void
  toggleSnoozed: (id: string) => void
  loadOlder: (id: string) => void
  kb?: RowKeyboard
}

type CachedRowEntry = {
  row: Row
  height: number | null
  pinned: boolean
  isRisen: boolean
  focused: boolean
  selected: boolean
  unread: boolean
  hasDraft: boolean
  revealed: boolean
  kb: RowKeyboard
  toggleChildren: (id: string, open: boolean) => void
  toggleMore: (id: string) => void
  toggleOlder: (id: string) => void
  toggleSnoozed: (id: string) => void
  loadOlder: (id: string) => void
  entry: SidebarWindowEntry
}

const EMPTY_ACTIVITY: NavState['activity'] = {}
const EMPTY_UNREAD: NavState['unread'] = {}
const EMPTY_DRAFTS: NavState['composerDrafts'] = {}
const END_ENTRY: SidebarWindowEntry = { key: '__end', height: 6, render: () => <div style={{ height: 6 }} /> }

function sameSidebarRow(a: Row, b: Row): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.key !== b.key || a.frame !== b.frame) return false
  switch (a.kind) {
    case 'message': return a.text === (b as typeof a).text && a.clearFilter === (b as typeof a).clearFilter && a.showEmptyProjects === (b as typeof a).showEmptyProjects
    case 'section': {
      const o = b as typeof a
      return a.open === o.open && a.count === o.count && a.first === o.first
    }
    case 'project': {
      const o = b as typeof a
      return a.project === o.project && a.first === o.first && a.open === o.open && a.active === o.active &&
        a.hasDraft === o.hasDraft && a.hasCoordinator === o.hasCoordinator &&
        a.collapsedThreads?.length === o.collapsedThreads?.length &&
        !a.collapsedThreads?.some((thread, i) => thread !== o.collapsedThreads?.[i]) &&
        a.canMoveUp === o.canMoveUp && a.canMoveDown === o.canMoveDown
    }
    case 'gone-copy': return a.project === (b as typeof a).project && a.copy === (b as typeof a).copy
    case 'thread': {
      const o = b as typeof a
      return a.thread === o.thread && a.depth === o.depth && a.childCount === o.childCount &&
        a.activityProject === o.activityProject && a.activityProjectName === o.activityProjectName && a.settle === o.settle &&
        a.childrenOpen === o.childrenOpen && a.nested === o.nested && a.last === o.last && a.rails === o.rails && a.compareLabel === o.compareLabel
    }
    case 'child': {
      const o = b as typeof a
      return a.thread === o.thread && a.depth === o.depth && a.childCount === o.childCount &&
        a.childrenOpen === o.childrenOpen && a.last === o.last && a.rails === o.rails && a.settled === o.settled
    }
    case 'more': {
      const o = b as typeof a
      return a.projectId === o.projectId && a.projectName === o.projectName && a.count === o.count && a.showAll === o.showAll && a.older === o.older
    }
    case 'older': return a.projectId === (b as typeof a).projectId && a.open === (b as typeof a).open
    case 'snoozed': return a.projectId === (b as typeof a).projectId && a.open === (b as typeof a).open
    case 'worktree': { const o = b as typeof a; return a.projectId === o.projectId && a.cluster === o.cluster && a.label === o.label && a.count === o.count && a.open === o.open }
    case 'archived': return a.projectId === (b as typeof a).projectId
    case 'no-threads': return true
    case 'empty-space': return a.onlySpace === (b as typeof a).onlySpace
    case 'recents': return a.open === (b as typeof a).open
  }
}

function blockRow(row: Row, ctx: RowContext) {
  return inProjectBlock(row) ? <BlockRow key={row.key} id={row.key} frame={row.frame}>{renderRow(row, ctx)}</BlockRow> : renderRow(row, ctx)
}

function renderRow(row: Row, ctx: RowContext) {
  const focused = ctx.cursorKey === row.key
  switch (row.kind) {
    case 'section':
      return <ActivityHeader row={row} kb={ctx.kb} cursorFocused={focused} />
    case 'message':
      return <MessageRow key={row.key} text={row.text} clearFilter={row.clearFilter} showEmptyProjects={row.showEmptyProjects} />
    case 'project':
      return (
        <ProjectHeader
          key={row.key}
          project={row.project}
          first={row.first}
          open={row.open}
          active={row.active}
          collapsedThreads={row.collapsedThreads}
          hasDraft={row.hasDraft}
          hasCoordinator={row.hasCoordinator}
          canMoveUp={row.canMoveUp}
          canMoveDown={row.canMoveDown}
          kb={ctx.kb}
          cursorFocused={focused}
        />
      )
    case 'gone-copy':
      return <GoneCopyRow key={row.key} project={row.project} copy={row.copy} />
    case 'thread':
      return (
        <ThreadRow
          key={row.key}
          thread={row.thread}
          depth={row.depth}
          childCount={row.childCount}
          childrenOpen={row.childrenOpen}
          nested={row.nested}
          activityProject={row.activityProject}
          activityProjectName={row.activityProjectName}
          settle={row.settle}
          compareLabel={row.compareLabel}
          last={row.last}
          rails={row.rails}
          selected={ctx.selectedId === row.thread.id}
          revealed={ctx.revealedId === row.thread.id}
          unread={!!ctx.unread[row.thread.id]}
          hasDraft={!!ctx.composerDrafts[`thread:${row.thread.id}`]}
          onToggleChildren={ctx.toggleChildren}
          kb={ctx.kb}
          cursorFocused={focused}
        />
      )
    case 'child':
      return (
        <ChildRow
          key={row.key}
          thread={row.thread}
          depth={row.depth}
          childCount={row.childCount}
          childrenOpen={row.childrenOpen}
          settled={row.settled}
          last={row.last}
          rails={row.rails}
          selected={ctx.selectedId === row.thread.id}
          revealed={ctx.revealedId === row.thread.id}
          onToggleChildren={ctx.toggleChildren}
          kb={ctx.kb}
          cursorFocused={focused}
        />
      )
    case 'more':
      return <MoreRow key={row.key} projectId={row.projectId} projectName={row.projectName} count={row.count} showAll={row.showAll} older={row.older} onToggle={row.older ? ctx.loadOlder : ctx.toggleMore} kb={ctx.kb} cursorFocused={focused} />
    case 'older':
      return <OlderRow key={row.key} projectId={row.projectId} open={row.open} onToggle={ctx.toggleOlder} kb={ctx.kb} cursorFocused={focused} />
    case 'worktree':
      return <WorktreeRow key={row.key} rowKey={row.key} projectId={row.projectId} cluster={row.cluster} label={row.label} count={row.count} open={row.open} kb={ctx.kb} cursorFocused={focused} />
    case 'snoozed':
      return <SnoozedRow key={row.key} projectId={row.projectId} open={row.open} onToggle={ctx.toggleSnoozed} kb={ctx.kb} cursorFocused={focused} />
    case 'archived':
      return <ArchivedRow key={row.key} projectId={row.projectId} kb={ctx.kb} cursorFocused={focused} />
    case 'no-threads':
      return <NoThreadsRow key={row.key} />
    case 'empty-space':
      return <EmptySpaceRow key={row.key} onlySpace={row.onlySpace} />
    case 'recents':
      return <RecentsHeader key={row.key} open={row.open} />
  }
}

/** yellow = waiting on you, red = failed, blue = finished (`NotificationBell` `KIND_DOT`). */
const KIND_DOT: Record<AttentionKind, (t: Theme) => string> = {
  blocked: (t) => (t.variant === 'dark' ? 'rgba(255, 223, 32, 0.9)' : '#f0b100'),
  failed: (t) => (t.variant === 'dark' ? 'rgba(255, 100, 103, 0.9)' : '#fb2c36'),
  done: (t) => (t.variant === 'dark' ? 'rgba(81, 162, 255, 0.9)' : '#2b7fff'),
}

/** The bell filters the panel to threads that need attention; right-click to dismiss. */
function NotificationBell() {
  const t = useTheme()
  const allThreads = useApp((s) => s.threads)
  const everyProject = useApp((s) => s.projects)
  const spaceId = useCurrentSpaceId()
  const palThreadIds = usePals((s) => s.threadIds)
  // The bell covers the active space; the rail's dots cover the others. A Pal's threads stay out: its row carries their marks.
  const threads = useMemo(() => allThreads.filter((thread) => !palThreadIds.has(thread.id) && inSpace(thread.project_id, everyProject, spaceId)), [allThreads, everyProject, spaceId, palThreadIds])
  const unread = useNav((s) => s.unread)
  const manualUnread = useNav((s) => s.manualUnread)
  const attentionDismissals = useNav((s) => s.attentionDismissals)
  const pending = useNav((s) => s.pending)
  const attentionNow = useNav((s) => s.attentionNow)
  const active = useNav((s) => s.attentionFilter)
  const mentionReminders = useNav((s) => s.mentionReminders)
  const mentions = useMemo(() => orderedMentionReminders(mentionReminders), [mentionReminders])
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const items = useMemo(() => attentionItems(threads, { unread, manualUnread: manualUnreadRecord(manualUnread), attentionDismissals, pending, now: attentionNow }), [threads, unread, manualUnread, attentionDismissals, pending, attentionNow])
  const top = items[0]?.kind
  const toggle = () => setNav({ attentionFilter: !getNav().attentionFilter })
  const dismissAll = () => dismissAllAttention(items)
  return (
    <div
      style={{ display: 'flex' }}
      onAuxClick={(e) => {
        if (e.isRightClick || e.button === 2) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 })
      }}
    >
      <div style={{ position: 'relative', display: 'flex' }}>
      <SidebarIconButton
        icon={N.bell}
        motion="bell"
        size="sm"
        glyph={15}
        active={active}
        label={active ? 'Show all threads' : 'Show threads that need attention'}
        tooltip={active ? 'Show all threads' : mentions.length > 0 ? `${mentions.length} mention${mentions.length === 1 ? '' : 's'} of you` : items.length > 0 ? `${items.length} need attention` : 'Threads that need attention'}
        tooltipSide="bottom"
        onClick={toggle}
        testId="sidebar-bell"
      />
        {(top || mentions.length > 0) && <div style={{ position: 'absolute', top: 2, right: 2, width: 6, height: 6, borderRadius: 3, backgroundColor: top ? KIND_DOT[top](t) : KIND_DOT.done(t), pointerEvents: 'none' }} />}
      </div>
      {menuAt && (
        <ContextMenu at={menuAt} onClose={() => setMenuAt(null)} width={mentions.length > 0 ? 320 : 224}>
          {mentions.length > 0 && <MenuLabel>Mentions of you</MenuLabel>}
          {mentions.map((reminder) => {
            const thread = threads.find((t) => t.id === reminder.group_id)
            return (
              <MenuItem
                key={reminder.id}
                id={`mention-${reminder.id}`}
                icon={A.mentionJump}
                motion="mentionJump"
                label={reminder.preview}
                description={thread?.title || 'Group thread'}
                testId={`mention-reminder-${reminder.id}`}
                onSelect={() => jumpToMention(reminder)}
              />
            )
          })}
          {[...new Set(mentions.map((r) => r.group_id))].map((groupId) => (
            <MenuItem
              key={`dismiss-${groupId}`}
              id={`mention-dismiss-${groupId}`}
              icon={N.dismissMentions}
              motion="dismissMentions"
              label={`Dismiss mentions in ${threads.find((t) => t.id === groupId)?.title || 'this group'}`}
              keepOpen
              onSelect={() => dismissGroupMentionReminders(groupId)}
            />
          ))}
          <MenuLabel>Notifications</MenuLabel>
          <MenuItem id="toggle" icon={A.notifications} motion="notifications" label={active ? 'Show all threads' : 'Show notifications'} onSelect={toggle} />
          <MenuItem id="dismiss" icon={N.check} motion="dismissAll" label="Dismiss all" disabled={items.length === 0} onSelect={dismissAll} />
        </ContextMenu>
      )}
    </div>
  )
}

/** New chat / Resume session (`PrimaryAction`): ⌘N appears on hover. */
function PrimaryAction({
  icon,
  motion,
  label,
  shortcut,
  active,
  draft,
  onClick,
  testId,
}: {
  icon: string
  motion: IconMotion
  label: string
  shortcut?: string[]
  active?: boolean
  draft?: boolean
  onClick: () => void
  testId?: string
}) {
  const t = useTheme()
  const iconMotionTransform = useIconMotion()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  return (
    <div
      testId={testId}
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onClick={onClick}
      onKeyDown={(e) => {
        const k = e.key?.toLowerCase()
        if (k === 'enter' || k === 'space' || e.key === ' ') {
          e.preventDefault?.()
          onClick()
        }
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: iconGap,
        height: 28,
        paddingLeft: rowIndent(0),
        paddingRight: 8,
        borderRadius: 8,
        cursor: 'pointer',
        ...(active ? { backgroundColor: accentActive(t) } : hover || focused ? { backgroundColor: accent(t) } : {}),
        ...(focused ? { boxShadow: highlightRing(t) } : {}),
        ...pressRow(t, active ? accentActive(t) : accent(t)),
      }}
    >
      <div style={markSlot} paintTransform={iconMotionTransform?.(motion, hover || focused || !!active)}>
        <Icon source={icon} size={14} color={active ? t.text : resting(t)} />
      </div>
      <Label color={active ? t.text : resting(t)} truncate style={{ flexGrow: 1 }}>
        {label}
      </Label>
      {draft && !(shortcut && (hover || focused)) && <Icon source={N.pencil} size={12} color={muted(t, 0.65)} />}
      {shortcut && (hover || focused) && <Kbd keys={shortcut} />}
    </div>
  )
}

