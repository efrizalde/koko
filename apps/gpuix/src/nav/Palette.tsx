import { Working, WorkingGlyph } from '../kit/Working.tsx'
import { sideOwner } from '../dock/sideNavigation.ts'
import { setAppearance } from '../settings/appearance.ts'
import { listThemesForVariant } from '../theme/catalog.ts'
import { selectTheme, setBackground, useThemeStudio } from '../theme/store.ts'
import { StatusGlyph } from '../tasks/Glyphs.tsx'
import { quickAdd, openTask, useTasks } from '../tasks/store.ts'
import { toggleDock } from '../dock/store.ts'
import { splitFocusedPane, useSplitRoot } from '../split/store.ts'
import { closeFocusedPane } from '../tabs/open.ts'
import { STATUS_LABEL } from '@/state/tasksModel'
// Search palette (⌘K, the sidebar's search button): `views/Palette.tsx`. One
// input over grouped results: suggested commands, threads (the 40 most recent
// to browse, the full active list once a query is typed, title matches ahead
// of project-name-only matches), projects. Status tabs (Active / Archived /
// All, `paletteTabs.ts`) scope the thread results, opening on Active every time; Ctrl+Tab steps between them.
// Beside them a machine filter (`paletteMachines.ts`, once several machines
// are paired) scopes the same thread results to all machines or one named
// machine; Ctrl+M opens its menu and steps the choice, ←/→ step it while the
// menu is open, and the search field keeps focus throughout, so typing, ↑/↓
// and the status tabs keep working with the menu open. Thread rows name
// their machine while the scope spans machines. Archived threads browse
// without a query and are fetched once per open and scope from the machines
// in scope; opening one views it, never un-archives it. Typing filters by
// label and keywords; ↑/↓ move the highlight, Enter runs it, Escape closes
// the machine menu first, then the palette. Opened from the search button it
// fades in like the desktop's command dialog; opened with ⌘K it appears at
// once. It closes at once.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { relativeTime } from '@/lib/format'
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { matchSearchText, prepareSearchQuery, prepareSearchText, type SearchMatchRange } from '../../../../packages/koko-client/src/searchText.ts'
import { HighlightedLabel } from '../kit/HighlightedLabel.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { useEscapeLayer } from '../kit/AlertDialog.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine } from '../machines/index.ts'
import {
  matchesPaletteMachine,
  nextPaletteMachineFilter,
  paletteMachineOptions,
  paletteMachineScope,
  paletteMachineStep,
  paletteThreadMachineId,
  showPaletteMachineNames,
  type PaletteMachineFilter,
} from './paletteMachines.ts'
import { rowHighlightStyle } from '../kit/highlightRing.ts'
import { paletteSpoken } from './paletteSpoken.ts'
import {
  DEFAULT_PALETTE_TAB,
  PALETTE_ARCHIVED_LIMIT,
  PALETTE_STATUS_TABS,
  activePaletteThreads,
  paletteThreadId,
  byPaletteActivity,
  mergeArchivedPaletteThreads,
  nextPaletteStatusTab,
  paletteStatusCounts,
  paletteTabStep,
  type PaletteHit,
  paletteMessageHits,
  type PaletteStatusTab,
} from './paletteTabs.ts'
import { rankPaletteMatches, visiblePaletteThreads } from './paletteSearch.ts'
import { NotesOverlays } from '../notes/Overlays.tsx'
import { newNote, openNote, openQuickNote, useNotes } from '../notes/store.ts'
import { Icon, ICONS } from '../icons.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { clientFor, getClient, getFocusedPaneId, projectClientOrNull, useApp, useMachines } from '../state.ts'
import { supportsProjectRoots } from '../../../../packages/koko-client/src/projectRoots.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { renameProjectInline } from '../sidebar/renameProject.ts'
import { GROUP_COPY, isGroupProject } from '../../../../packages/koko-client/src/groups.ts'
import { addGroup, addRepository, cloneProject, cloneSupported } from '../groups/add.ts'
import { useGroupsSupported } from '../groups/store.ts'
import { showDialog } from '../dialogs/store.ts'
import { PROJECT_RENAME_COPY } from '../../../../packages/koko-client/src/projectName.ts'
import { SPACE_COPY, inSpace } from '../../../../packages/koko-client/src/spaces.ts'
import { switchSpace, useCurrentSpaceId } from '../spaces/current.ts'
import { openSpaceEditor } from '../spaces/ui.ts'
import { useSpaces } from '../spaces/store.ts'
import { SpaceLogo } from '../spaces/SpaceLogo.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { useThreadPalAvatar } from '../pals/threadAvatar.tsx'
import { G } from '../composer/glyphs.ts'
import { N } from './glyphs.ts'
import { canMoveNavHistory, goBack, goForward, goPage, isNavEntryValid, newThread, openThread } from './history.ts'
import { searchJumpTarget } from '../find/model.ts'
import { goToNextAttention, markThreadUnread } from './attention.ts'
import { setThreadSettled, wakeThread } from './actions.ts'
import { isSnoozed } from '../../../../packages/koko-client/src/snooze.ts'
import { toastProblem } from '../problems/toast.ts'
import { chordCaps, commandChord } from './keybindings.ts'
import { SWITCHER_COMMAND, switchToPreviousThread, switcherList } from './threadSwitcher.ts'
import { canMarkUnread } from '../../../../packages/koko-client/src/threadAttention.ts'
import { copyActiveSurface } from './copySurfaceAction.ts'
import { Dialog, muted } from './overlay.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { isEmacsCtrl, shortcutCaps } from '../platform/keys.ts'
import { getNav, setNav, useNav } from './store.ts'
import { openCurrentSessions } from './sessionSource.ts'
import { A } from '../motion/actionGlyphs.ts'

interface Item {
  id: string
  label: string
  keywords: string
  snippet?: string
  /** Label highlight ranges for the current query, when the label matched. */
  ranges?: SearchMatchRange[]
  group: 'Suggested' | 'Threads' | 'Notes' | 'Tasks' | 'Projects' | 'Themes'
  /** Thread rows only: this is the open thread, painted with the current-row background. */
  current?: boolean
  icon: ReactNode
  meta?: ReactNode
  /** Thread rows only: last activity, for the All tab's mixed order. */
  updated_at?: string
  run: () => void
}

export function Palette() {
  const open = useNav((s) => s.paletteOpen)
  return <><NotesOverlays />{open && <PaletteDialog />}</>
}

function PaletteDialog() {
  const t = useTheme()
  const { renderer } = useGpuix()
  const notes = useNotes((s) => s.notes)
  const listed = useApp((s) => s.threads)
  const palAvatar = useThreadPalAvatar()
  // Agents other machines run for a thread here are not in the list but can be found and opened by title.
  const childrenNav = useNav((s) => s.children)
  const threads = useMemo(() => {
    const remote = Object.values(childrenNav).filter((child): child is typeof child & { machineId: string } => !!(child as { machineId?: string }).machineId)
    return remote.length ? [...listed, ...remote] : listed
  }, [listed, childrenNav])
  const projects = useApp((s) => s.projects)
  const history = useNav((s) => s.history)
  const settingsOpen = useNav((s) => s.settingsOpen)
  const page = useNav((s) => s.page)
  const taskMap = useTasks((s) => s.tasks)
  const spaceId = useCurrentSpaceId()
  const spaces = useSpaces((s) => s.spaces)
  const spacesOn = useSpaces((s) => s.supported === true)
  const current = spaces.find((space) => space.id === spaceId) ?? null
  // The project of the open thread, or of the draft on the home screen.
  const renamable = useApp((s) => {
    const id = s.selectedId ? s.threads.find((x) => x.id === s.selectedId)?.project_id : s.draft.projectId
    return id && !isFreeChatProject(id) ? (s.projects.find((p) => p.id === id) ?? null) : null
  })
  const selectedId = useApp((s) => s.selectedId)
  const pending = useNav((s) => s.pending)
  const selectedThread = selectedId ? threads.find((thread) => thread.id === selectedId) : undefined
  const selectedSettled = useNav((s) => !!(selectedId && (selectedThread?.older_at || s.settled[selectedId] || Object.keys(s.settled).some((key) => key.endsWith(`:${selectedId}`)))))
  const canMark = !!selectedThread && canMarkUnread(selectedThread, { pending })
  // Where "Add a secret" writes: the open thread's workspace, or the draft project's folder.
  const secretProjectId = useApp((s) => (!s.selectedId && s.draft.projectId && !isFreeChatProject(s.draft.projectId) ? s.draft.projectId : null))
  const inSplit = useSplitRoot().kind === 'split'
  const groupsOn = useGroupsSupported()
  const studio = useThemeStudio()
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  // The dialog mounts per open, so the tab (and the archived cache below)
  // resets to Active on every open.
  const [tab, setTabState] = useState<PaletteStatusTab>(DEFAULT_PALETTE_TAB)
  const setTab = (next: PaletteStatusTab) => {
    setTabState(next)
    setHighlight(0)
  }
  const machines = useMachines()
  const onlineRemote = machines.filter((machine) => !machine.isLocal && !machine.offline).map((machine) => machine.machineId)
  const onlineKey = onlineRemote.join(',')
  // The machine scope, reset with the tab on every open. The chosen name is
  // kept beside the id so the filter can still say which machine it is
  // scoped to after that machine leaves the list.
  const [machineFilter, setMachineFilterState] = useState<PaletteMachineFilter>(null)
  const [machineFilterName, setMachineFilterName] = useState('')
  const [machineMenuOpen, setMachineMenuOpen] = useState(false)
  // Escape closes the machine menu before the palette, wherever focus is.
  useEscapeLayer(machineMenuOpen)
  const machineOptions = useMemo(() => paletteMachineOptions(machines), [machines])
  const localMachineId = machines.find((machine) => machine.isLocal)?.machineId
  // Against every machine, not just the offered ones: scoped to the one
  // machine left after another is unpaired is not a gone machine.
  const machineScope = paletteMachineScope(machineFilter, machines)
  const selectedMachineName = machineScope.selected?.name ?? machineFilterName
  const setMachineFilter = (next: PaletteMachineFilter) => {
    setMachineFilterState(next)
    setMachineFilterName(next ? (machines.find((machine) => machine.machineId === next)?.name ?? machineFilterName) : '')
    setHighlight(0)
  }
  const searchRef = useRef<PublicInstance | null>(null)
  const focusSearch = () => { if (searchRef.current) renderer?.focusElement?.(searchRef.current.id) }
  // Keep local title matches instant. Search each status separately so a busy
  // archive cannot consume all the active results, or vice versa.
  const term = query.trim()
  const searchHistory = !!term || tab !== 'active'
  const historyKey = JSON.stringify([localMachineId, machineFilter, onlineKey, term])
  const [historyHits, setHistoryHits] = useState<{ key: string; entries: PaletteHit[]; done: boolean } | null>(null)
  const historyCache = useRef(new Map<string, Promise<PaletteHit[]>[]>())
  useEffect(() => {
    if (!searchHistory) return
    let live = true
    const cache = historyCache.current
    const timer = setTimeout(() => {
      let pending = cache.get(historyKey)
      if (!pending) {
        const targets: { machineId?: string; call: (archived: boolean) => Promise<{ threads: PaletteHit[] }> }[] = []
        const params = (archived: boolean) => ({ all_projects: true, query: term || null, include_archived: archived, archived_only: archived, limit: PALETTE_ARCHIVED_LIMIT })
        const local = getClient()
        if (local && matchesPaletteMachine(machineFilter, undefined, localMachineId)) targets.push({ call: (archived) => local.call('threads.search', params(archived)) })
        for (const machineId of onlineKey ? onlineKey.split(',') : []) {
          if (!matchesPaletteMachine(machineFilter, machineId, localMachineId)) continue
          try {
            const remote = clientFor(machineId)
            targets.push({ machineId, call: (archived) => remote.call('threads.search', params(archived)) })
          } catch { /* went away between listing and asking */ }
        }
        pending = targets.flatMap(({ machineId, call }) => (term ? [false, true] : [true]).map(async (archived) => {
          const { threads } = await call(archived)
          return threads.map((hit) => ({ ...hit, machineId }))
        }))
        if (pending.length) {
          // Bound history retained while typing, including the excerpts.
          if (cache.size >= 8) cache.delete(cache.keys().next().value!)
          cache.set(historyKey, pending)
        }
      }
      // Show each machine's results immediately, even if another is slow.
      let left = pending.length
      let entries: PaletteHit[] = []
      const publish = (hits: PaletteHit[]) => {
        if (!live) return
        entries = entries.concat(hits)
        setHistoryHits({ key: historyKey, entries, done: --left <= 0 })
      }
      if (!left) publish([])
      for (const request of pending) {
        void request.then(publish, () => {
          if (cache.get(historyKey) === pending) cache.delete(historyKey)
          publish([])
        })
      }
    }, term && !cache.has(historyKey) ? 180 : 0)
    return () => { live = false; clearTimeout(timer) }
  }, [term, searchHistory, onlineKey, historyKey, machineFilter, localMachineId])
  const rowRefs = useRef(new Map<number, PublicInstance>())
  // The pointer's last position over the list: results streaming in (or the
  // list scrolling) under a stationary pointer must not steal the keyboard
  // highlight, so hover only moves it when the pointer actually moved.
  const pointerAt = useRef<{ x: number; y: number } | null>(null)
  // Closing hands the keyboard back to the composer, where typing continues.
  const close = () => {
    setNav({ paletteOpen: false })
    if (getNav().page === 'home' && !getNav().settingsOpen) focusThreadComposer(getFocusedPaneId())
  }

  const { groups, counts, historyLoaded } = useMemo(() => {
    const kbd = (keys: string[]) => <Kbd keys={keys} />
    const projectName = (id: string) => (isFreeChatProject(id) ? 'Free chat' : (projects.find((p) => p.id === id)?.name ?? ''))
    const preparedQuery = prepareSearchQuery(query)
    const q = preparedQuery.folded
    // While the scope spans machines every thread row names its machine, the
    // local one included, as secondary text beside the project name.
    const showMachineNames = showPaletteMachineNames(machineFilter, machineOptions)
    const machineMeta = (ownerMachineId: string | undefined) => {
      if (!showMachineNames) return null
      const owner = paletteThreadMachineId(ownerMachineId, localMachineId)
      const name = machines.find((machine) => machine.machineId === owner)?.name ?? 'Another machine'
      return (
        <div testId={`palette-thread-machine-${owner ?? 'unknown'}`} aria-label={`On ${name}`} style={{ display: 'flex', alignItems: 'center', gap: 5, maxWidth: 128, flexShrink: 1, minWidth: 0 }}>
          {owner && <MachineBadge glyph={glyphOfMachine(owner)} size={14} />}
          <Label color={muted(t, 0.79)} size={12} truncate>{name}</Label>
        </div>
      )
    }
    // Every other space, then "New space…" (§7.11): Space 1 to Space 8 and Space 9 for the last, hints reading the chords in force, as on the rail.
    const spaceCommands = (): Item[] => [
      ...spaces.flatMap((space, index): Item[] => space.id === spaceId ? [] : [{
        id: `space:${space.id}`,
        label: SPACE_COPY.switchTo(space.name),
        keywords: `switch space ${space.name}`,
        group: 'Suggested',
        icon: <SpaceLogo space={space} size={16} />,
        meta: spaces.length >= 2 && (index < 8 || (index === spaces.length - 1 && spaces.length > 8)) && commandChord(`space-${index === spaces.length - 1 && spaces.length > 8 ? 9 : index + 1}`) ? kbd(chordCaps(commandChord(`space-${index === spaces.length - 1 && spaces.length > 8 ? 9 : index + 1}`)!)) : undefined,
        run: () => { switchSpace(space.id, 'pointer') },
      }]),
      ...(current ? [{ id: 'space-rename', label: SPACE_COPY.paletteRename, keywords: 'rename edit space name color icon', group: 'Suggested' as const, icon: <Icon source={A.renameSpace} size={15} color={muted(t, 1)} />, run: () => openSpaceEditor({ anchor: current.id, mode: 'edit', still: true }) }] : []),
      { id: 'space-new', label: SPACE_COPY.paletteNew, keywords: 'new space create group projects', group: 'Suggested', icon: <Icon source={N.plus} size={15} color={muted(t, 1)} />, run: () => openSpaceEditor({ anchor: 'plus', mode: 'create', still: true }) },
    ]
    const actions: Item[] = [
      {
        id: 'resume',
        label: 'Resume session',
        keywords: 'resume sessions import saved external conversation',
        group: 'Suggested',
        icon: <Icon source={N.resume} size={15} color={muted(t, 1)} />,
        run: openCurrentSessions,
      },
      {
        id: 'new',
        label: 'New thread',
        keywords: 'new thread create',
        group: 'Suggested',
        icon: <Icon source={N.newThread} size={15} color={muted(t, 1)} />,
        meta: page === 'notes' || !commandChord('new-chat') ? undefined : kbd(chordCaps(commandChord('new-chat')!)),
        run: () => newThread(),
      },
      // Notes and Tasks have no dock.
      ...(page === 'notes' || page === 'tasks'
        ? []
        : [{ id: 'dock', label: 'Toggle right sidebar', keywords: 'panel dock changes terminal', group: 'Suggested' as const, icon: <Icon source={N.panelRight} size={15} color={muted(t, 1)} />, meta: commandChord('toggle-dock') ? kbd(chordCaps(commandChord('toggle-dock')!)) : undefined, run: () => toggleDock() }]),
      ...(selectedId && page === 'home'
        ? [{ id: 'split', label: 'Split right', keywords: 'split pane thread column', group: 'Suggested' as const, icon: <Icon source={N.splitRight} size={15} color={muted(t, 1)} />, meta: commandChord('split-right') ? kbd(chordCaps(commandChord('split-right')!)) : undefined, run: () => void splitFocusedPane('horizontal') }]
        : []),
      // Runs after the palette closes, so the pane closes while the tabs are on screen.
      ...(inSplit && page === 'home' && !settingsOpen
        ? [{ id: 'close-pane', label: 'Close pane', keywords: 'close pane split group column', group: 'Suggested' as const, icon: <Icon source={A.closePane} size={15} color={muted(t, 1)} />, meta: commandChord('close-pane') ? kbd(chordCaps(commandChord('close-pane')!)) : undefined, run: () => void closeFocusedPane() }]
        : []),
      ...(settingsOpen || canMoveNavHistory(history, -1, isNavEntryValid)
        ? [{ id: 'go-back', label: 'Go back', keywords: 'back previous history navigate return', group: 'Suggested' as const, icon: <Icon source={N.arrowLeft} size={15} color={muted(t, 1)} />, meta: commandChord('go-back') ? kbd(chordCaps(commandChord('go-back')!)) : undefined, run: () => void goBack() }]
        : []),
      ...(page === 'home' && switcherList().entries.length > 1
        ? [{ id: 'recent-thread', label: 'Switch to recent thread', keywords: 'recent previous switch bounce thread mru', group: 'Suggested' as const, icon: <Icon source={A.recentThread} size={15} color={muted(t, 1)} />, meta: commandChord(SWITCHER_COMMAND) ? kbd(chordCaps(commandChord(SWITCHER_COMMAND)!)) : undefined, run: () => void switchToPreviousThread() }]
        : []),
      ...(!settingsOpen && canMoveNavHistory(history, 1, isNavEntryValid)
        ? [{ id: 'go-forward', label: 'Go forward', keywords: 'forward next history navigate', group: 'Suggested' as const, icon: <Icon source={N.arrowRight} size={15} color={muted(t, 1)} />, meta: commandChord('go-forward') ? kbd(chordCaps(commandChord('go-forward')!)) : undefined, run: () => void goForward() }]
        : []),
      ...(selectedThread && page === 'home' && !selectedThread.coordinator_project_id && selectedThread.status !== 'running' && selectedThread.status !== 'awaiting-approval' && selectedThread.status !== 'archived'
        ? [{
            id: 'settle-thread',
            label: selectedSettled ? 'Reopen thread' : 'Settle thread',
            keywords: 'settle reopen done shelf inactive thread',
            group: 'Suggested' as const,
            icon: <Icon source={selectedSettled ? N.backToParent : N.circleCheck} size={15} color={muted(t, 1)} />,
            run: () => void setThreadSettled(selectedThread, !selectedSettled).catch((e) => toastProblem(e, { action: selectedSettled ? 'reopen the thread' : 'settle the thread', projectId: selectedThread.project_id })),
          }]
        : []),
      // Snooze the open thread from the palette too (#47): the same dialog the
      // shortcut opens, so presets, custom times and advance-to-next match
      // every other entry point. A snoozed thread wakes in one step instead.
      ...(selectedThread && page === 'home' && selectedThread.status !== 'archived'
        ? [{
            id: 'snooze-thread',
            label: isSnoozed(selectedThread) ? 'Wake thread' : 'Snooze thread',
            keywords: 'snooze wake later remind tomorrow sleep defer thread',
            group: 'Suggested' as const,
            icon: <Icon source={isSnoozed(selectedThread) ? N.wake : N.moon} size={15} color={muted(t, 1)} />,
            meta: isSnoozed(selectedThread) || !commandChord('snooze-thread') ? undefined : kbd(chordCaps(commandChord('snooze-thread')!)),
            run: () => isSnoozed(selectedThread)
              ? void wakeThread(selectedThread).catch((e) => toastProblem(e, { action: 'wake the thread', projectId: selectedThread.project_id }))
              : showDialog({ kind: 'snooze', threadId: selectedThread.id }),
          }]
        : []),
      ...(selectedId && canMark && page === 'home'
        ? [{ id: 'mark-unread', label: 'Mark thread unread', keywords: 'unread mark flag later revisit attention', group: 'Suggested' as const, icon: <Icon source={N.markUnread} size={15} color={muted(t, 1)} />, meta: commandChord('mark-thread-unread') ? kbd(chordCaps(commandChord('mark-thread-unread')!)) : undefined, run: () => markThreadUnread(selectedId) }]
        : []),
      ...(page === 'home'
        ? [{ id: 'next-attention', label: 'Next thread needing attention', keywords: 'attention next waiting approval failed unread triage', group: 'Suggested' as const, icon: <Icon source={A.nextAttention} size={15} color={muted(t, 1)} />, meta: commandChord('next-attention') ? kbd(chordCaps(commandChord('next-attention')!)) : undefined, run: () => void goToNextAttention() }]
        : []),
      ...(page === 'home' || page === 'pulls'
        ? [{ id: 'copy-surface', label: 'Copy link or path of this surface', keywords: 'copy link url path reference clipboard share surface page pull request file diff commit thread', group: 'Suggested' as const, icon: <Icon source={A.copySurface} size={15} color={muted(t, 1)} />, meta: commandChord('copy-surface') ? kbd(chordCaps(commandChord('copy-surface')!)) : undefined, run: () => void copyActiveSurface() }]
        : []),
      ...(spacesOn ? spaceCommands() : []),
      ...(renamable
        ? [{ id: 'project-rename', label: PROJECT_RENAME_COPY.palette, keywords: `rename project name ${renamable.name}`, group: 'Suggested' as const, icon: <Icon source={A.rename} size={15} color={muted(t, 1)} />, run: () => renameProjectInline(renamable.id) }]
        : []),
      ...(selectedId || secretProjectId
        ? [{ id: 'secret-add', label: 'Add a secret to this workspace', keywords: 'add secret api key token password credential env store private', group: 'Suggested' as const, icon: <Icon source={G.key} size={15} color={muted(t, 1)} />, run: () => showDialog(selectedId ? { kind: 'secret', threadId: selectedId } : { kind: 'secret', projectId: secretProjectId! }) }]
        : []),
      // Sheet 1: the keyboard path to both kinds of project is one step.
      { id: 'project-add', label: GROUP_COPY.paletteAddProject, keywords: 'add project folder repository open', group: 'Suggested', icon: <Icon source={N.folder} size={15} color={muted(t, 1)} />, run: () => void addRepository(renderer) },
      ...(groupsOn
        ? [{ id: 'project-add-group', label: GROUP_COPY.paletteAddGroup, keywords: 'add group repositories multi repo monorepo folder', group: 'Suggested' as const, icon: <Icon source={N.folders} size={15} color={muted(t, 1)} />, run: () => void addGroup(renderer) }]
        : []),
      ...(cloneSupported()
        ? [{ id: 'project-clone', label: 'Clone a repository from its address', keywords: 'clone git url address repository download new project', group: 'Suggested' as const, icon: <Icon source={A.cloneRepository} size={15} color={muted(t, 1)} />, run: cloneProject }]
        : []),
      ...(renamable && supportsProjectRoots(projectClientOrNull(renamable.id)?.info?.features)
        ? [{ id: 'project-folders', label: 'Add projects or folders to this project', keywords: `folders roots multi repo add directory ${renamable.name}`, group: 'Suggested' as const, icon: <Icon source={N.folderAdd} size={15} color={muted(t, 1)} />, run: () => showDialog({ kind: 'folders', projectId: renamable.id }) }]
        : []),
      ...(renamable && isGroupProject(renamable)
        ? [{ id: 'project-repositories', label: GROUP_COPY.paletteEditRepositories, keywords: `repositories members group ${renamable.name}`, group: 'Suggested' as const, icon: <Icon source={N.repo} size={15} color={muted(t, 1)} />, run: () => showDialog({ kind: 'repositories', projectId: renamable.id }) }]
        : []),
      {
        id: 'settings',
        label: 'Settings',
        keywords: 'settings preferences',
        group: 'Suggested',
        icon: <Icon source={N.settings} size={15} color={muted(t, 1)} />,
        meta: kbd(['⌘', ',']),
        run: () => setNav({ settingsOpen: true }),
      },
    ]
    // Active threads only, from every machine: an archived row that reached
    // the list (a remote child, a stale copy) never lists on the default tab.
    const historyPage = historyHits?.key === historyKey ? historyHits : null
    const historyLoaded = !!historyPage?.done
    const messages = paletteMessageHits(historyPage?.entries ?? [])
    const sortedThreads = activePaletteThreads(threads, messages)
      .filter((thread) => matchesPaletteMachine(machineFilter, thread.machineId, localMachineId))
      .filter((thread) => inSpace(thread.project_id, projects, spaceId))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    // Browsing keeps its recent slice; a query filters every active thread
    // the palette holds, so an older title match still appears.
    const threadItems: Item[] = visiblePaletteThreads(sortedThreads, !!q)
      .map((thread) => ({
        // Thread ids are unique per machine only, as in the archived rows.
        id: paletteThreadId(thread),
        label: thread.title || 'Untitled',
        keywords: `${thread.title} ${projectName(thread.project_id)}`,
        group: 'Threads',
        current: thread.id === selectedId,
        updated_at: thread.updated_at,
        icon: thread.status === 'running' ? <WorkingGlyph /> : palAvatar(thread.id, 15) ?? <ProviderMark kind={thread.provider.kind} size={15} />,
        meta: (
          <>
            {machineMeta(thread.machineId)}
            <div style={{ display: 'flex', width: 96, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={12} truncate>
                {projectName(thread.project_id)}
              </Label>
            </div>
            <div style={{ display: 'flex', width: 40, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={10}>
                {relativeTime(thread.updated_at)}
              </Label>
            </div>
          </>
        ),
        run: () => openThread(thread.id, thread.machineId),
      }))
    const taskItems: Item[] = [
      { id: 'task-new', label: 'New task', keywords: 'new task create todo add', group: 'Tasks', icon: <Icon source={A.newTask} size={15} color={muted(t, 1)} />, run: () => { goPage('tasks'); quickAdd() } },
      { id: 'task-open', label: 'Open Tasks', keywords: 'tasks open list board todo', group: 'Tasks', icon: <Icon source={N.tasks} size={15} color={muted(t, 1)} />, run: () => goPage('tasks') },
      ...Object.values(taskMap)
        .filter((task) => inSpace(task.project_id, projects, spaceId))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, 50)
        .map((task): Item => ({
          id: `task:${task.id}`,
          label: task.title || 'Untitled',
          keywords: `${task.key} ${task.key.replace('-', ' ')} ${STATUS_LABEL[task.status]}`,
          group: 'Tasks',
          icon: <StatusGlyph status={task.status} />,
          meta: <Label color={muted(t, 0.79)} size={10}>{task.key}</Label>,
          run: () => { goPage('tasks'); openTask(task.id) },
        })),
    ]
    const activeThemeId = studio.activeThemeIds[t.variant]
    const themeSwatch = (surface: string, accent: string) => (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 15, height: 15, borderRadius: 4, backgroundColor: surface, borderWidth: 1, borderColor: t.border }}>
        <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
      </div>
    )
    const themeItems: Item[] = [
      {
        id: 'theme',
        label: 'Toggle theme',
        keywords: 'theme dark light appearance switch mode toggle',
        group: 'Themes',
        icon: <Icon source={t.variant === 'dark' ? N.sun : N.moon} size={15} color={muted(t, 1)} />,
        meta: <Label color={muted(t, 0.79)} size={10}>{t.variant === 'dark' ? 'Switch to light' : 'Switch to dark'}</Label>,
        run: () => setAppearance({ theme: t.variant === 'dark' ? 'light' : 'dark' }),
      },
      ...listThemesForVariant(t.variant, studio.customThemes).map((def): Item => ({
        id: `theme-preset:${def.variant}:${def.id}`,
        label: `Theme: ${def.name}`,
        keywords: `theme color palette ${def.name} ${def.id} ${def.category}`,
        group: 'Themes',
        current: def.id === activeThemeId,
        icon: themeSwatch(def.seed.surface, def.seed.accent),
        meta: def.id === activeThemeId ? <Label color={muted(t, 0.79)} size={10}>Active</Label> : undefined,
        run: () => selectTheme(def.variant, def.id),
      })),
      {
        id: 'background-live-aurora',
        label: 'Live background: Koko Lime Aurora',
        keywords: 'background live animated aurora koko lime glow',
        group: 'Themes',
        icon: themeSwatch(t.surface, '#d8f795'),
        run: () => setBackground(t.variant, { kind: 'live', live: { ...studio.backgrounds[t.variant].live, preset: 'lime-aurora' } }),
      },
      ...(studio.backgrounds[t.variant].kind !== 'none'
        ? [{
            id: 'background-clear',
            label: 'Clear background',
            keywords: 'background clear remove solid none wallpaper live',
            group: 'Themes' as const,
            icon: themeSwatch(t.surface, t.textTertiary),
            run: () => setBackground(t.variant, { kind: 'none' }),
          }]
        : []),
    ]
    const projectItems: Item[] = projects
      .filter((p) => !isFreeChatProject(p.id) && inSpace(p.id, projects, spaceId))
      .map((p) => ({
        id: `project:${p.id}`,
        label: p.name,
        keywords: `${p.name} ${p.path}`,
        group: 'Projects',
        icon: <Icon source={N.folderOpen} size={15} color={muted(t, 1)} />,
        meta: (
          <div style={{ display: 'flex', minWidth: 0, flexShrink: 1, justifyContent: 'flex-end' }}>
            <Label color={muted(t, 0.79)} size={12} truncate>
              {p.path}
            </Label>
          </div>
        ),
        run: () => newThread(p.id),
      }))
    const noteItems: Item[] = [
      { id: 'note-new', label: 'New note', keywords: 'new note create write notes', group: 'Notes', icon: <Icon source={A.newNote} size={15} color={muted(t, 1)} />, meta: page === 'notes' ? kbd(['⌘', 'N']) : undefined, run: () => void newNote() },
      { id: 'note-capture', label: 'Capture note…', keywords: 'quick note capture jot write notes', group: 'Notes', icon: <Icon source={A.captureNote} size={15} color={muted(t, 1)} />, meta: kbd(['⌘', '⇧', 'N']), run: openQuickNote },
      { id: 'note-open', label: 'Open Notes', keywords: 'notes open list pages', group: 'Notes', icon: <Icon source={N.note} size={15} color={muted(t, 1)} />, run: () => goPage('notes') },
      ...notes.filter((n) => !n.deleted_at && inSpace(n.project_id, projects, spaceId)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 50).map((note): Item => ({ id: `note:${note.id}`, label: note.title || 'Untitled', keywords: `${note.title} ${note.preview}`, group: 'Notes', icon: <Icon source={N.note} size={15} color={muted(t, 1)} />, run: () => openNote(note.id) })),
    ]
    const all = [...actions, ...threadItems, ...noteItems, ...taskItems, ...projectItems, ...themeItems]
    // The daemons matched these on their title or messages, so they skip the
    // label filter. A project the sidebar does not list (another machine's,
    // or one since removed) just leaves the project name blank: opening the
    // thread views it where it lives and reports nothing missing.
    const archivedItems: Item[] = historyPage
      ? mergeArchivedPaletteThreads(historyPage.entries).filter(({ thread, machineId }) => matchesPaletteMachine(machineFilter, machineId, localMachineId) && inSpace(thread.project_id, projects, spaceId)).map((entry) => { const { thread, machineId } = entry; return ({
        id: machineId ? `thread:${machineId}:${thread.id}` : `thread:${thread.id}`,
        label: thread.title || 'Untitled',
        keywords: '',
        snippet: entry.matched_seq != null ? entry.snippet ?? undefined : undefined,
        group: 'Threads' as const,
        current: thread.id === selectedId,
        updated_at: thread.updated_at,
        // The Archived pill already names the state, so a Pal row keeps its avatar here.
        icon: palAvatar(thread.id, 15) ?? <Icon source={N.archive} size={15} color={muted(t, 1)} />,
        meta: (
          <>
            <div style={{ display: 'flex', alignItems: 'center', height: 18, paddingLeft: 6, paddingRight: 6, borderRadius: 9, borderWidth: 1, borderColor: t.border, flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={10}>Archived</Label>
            </div>
            {machineMeta(machineId)}
            <div style={{ display: 'flex', width: 96, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={12} truncate>
                {projectName(thread.project_id)}
              </Label>
            </div>
            <div style={{ display: 'flex', width: 40, justifyContent: 'flex-end', flexShrink: 0 }}>
              <Label color={muted(t, 0.79)} size={10}>
                {relativeTime(thread.updated_at)}
              </Label>
            </div>
          </>
        ),
        // Viewing an archived thread never un-archives it; its page offers that.
        // A message hit opens at the matched message; a title hit opens plainly.
        run: () => openThread(thread.id, machineId, searchJumpTarget(entry, query), sideOwner(thread)),
      }) })
      : []
    // Accent-insensitive matching over label and keywords, ranked in
    // paletteSearch.ts: exact accents first, and thread title matches
    // ahead of project-name-only matches inside each accent tier.
    const archivedMatched: Item[] = archivedItems.map((item) => {
      const labelMatch = q ? matchSearchText(prepareSearchText(item.label), preparedQuery) : null
      return { ...item, ranges: labelMatch?.ranges }
    })
    const activeMatched: Item[] = q ? rankPaletteMatches(all, preparedQuery) : all
    if (q && messages.size) {
      // A project-name match can also have a message hit. Upgrade the row
      // in place, keeping the local title ranking and a single jump target.
      const listed = new Map(activeMatched.map((item) => [item.id, item]))
      for (const item of threadItems) {
        const hit = messages.get(item.id)
        if (!hit) continue
        const row = listed.get(item.id) ?? item
        row.snippet = hit.snippet ?? undefined
        row.run = () => openThread(hit.thread.id, hit.machineId, searchJumpTarget(hit, query), sideOwner(hit.thread))
        if (!listed.has(item.id)) activeMatched.push(row)
      }
    }
    // With a query the tabs count their thread matches, exactly the rows each
    // tab lists; without one they stay bare.
    const counts = q
      ? paletteStatusCounts(activeMatched.filter((item) => item.group === 'Threads').length, archivedMatched.length)
      : null
    const order: Item['group'][] = ['Suggested', 'Threads', 'Notes', 'Tasks', 'Projects', 'Themes']
    const grouped = (items: Item[]) => order.map((group) => ({ group, items: items.filter((item) => item.group === group) })).filter((g) => g.items.length > 0)
    if (tab === 'archived') return { groups: grouped(archivedMatched), counts, historyLoaded }
    if (tab === 'all') {
      // Both statuses in one Threads group, mixed by activity; the other
      // groups keep their usual order. Browsing bounds the mix like each
      // status alone; a query lists every match its count promises.
      const mixed = byPaletteActivity([
        ...activeMatched.filter((item) => item.group === 'Threads').map((item) => ({ ...item, updated_at: item.updated_at ?? '' })),
        ...archivedMatched.map((item) => ({ ...item, updated_at: item.updated_at ?? '' })),
      ])
      const threadRows = q ? mixed : mixed.slice(0, PALETTE_ARCHIVED_LIMIT)
      const rest = activeMatched.filter((item) => item.group !== 'Threads')
      return { groups: grouped([...rest, ...threadRows]), counts, historyLoaded }
    }
    return { groups: grouped(activeMatched), counts, historyLoaded }
  }, [historyHits, historyKey, notes, threads, projects, taskMap, spaceId, spaces, spacesOn, selectedId, selectedThread, selectedSettled, canMark, secretProjectId, inSplit, history, settingsOpen, page, query, tab, t, renamable, groupsOn, renderer, machineFilter, machineOptions, machines, localMachineId, studio.versionKey, palAvatar])

  const flat = groups.flatMap((g) => g.items)
  const active = Math.min(highlight, Math.max(0, flat.length - 1))
  const run = (item: Item | undefined) => {
    if (!item) return
    close()
    if (item.id !== 'settings' && item.id !== 'go-back' && item.id !== 'go-forward') setNav({ settingsOpen: false })
    item.run()
  }
  // Keys can arrive faster than renders: step from the latest highlight, not this render's.
  const latest = useRef(active)
  latest.current = active
  const move = (step: 1 | -1) => {
    if (!flat.length) return
    const next = (latest.current + step + flat.length) % flat.length
    latest.current = next
    setHighlight(next)
    const el = rowRefs.current.get(next)
    if (el) renderer?.scrollIntoView?.(el.id)
  }

  // The empty line is spoken word for word through the live region below,
  // so it is named once here instead of written twice.
  const emptyText = machineScope.gone
    ? `No threads from ${selectedMachineName}. Show all machines to keep searching.`
    : machineScope.offline && searchHistory
      ? `${selectedMachineName} is offline. Connect it to search messages and archived threads.`
      : tab === 'archived' && !query.trim()
        ? machineFilter ? `No archived threads on ${selectedMachineName}.` : 'No archived threads.'
        : machineFilter
          ? `No matches on ${selectedMachineName}. Try another phrase or show all machines.`
          : 'No matches. Try a title, a message, or a project name.'
  const spoken = paletteSpoken({ query, results: flat.length, loadingArchived: flat.length === 0 && searchHistory && !historyLoaded, emptyText })

  let index = -1
  return (
    // The desktop's CommandDialogPopup has no backdrop filter; here the card frosts like a menu on whole-window glass (the dialog path).
    <Dialog onClose={close} width={672} variant="palette" testId="palette" instant={getNav().keyboardNav}>
      <div
        style={{ display: 'flex', flexDirection: 'column', minHeight: 0, paddingLeft: 0, paddingRight: 0 }}
        onKeyDown={(e) => {
          // The machine chord and the menu's Escape live here, above every
          // control in the palette, so they work wherever focus is and the
          // search field never has to give it up. Escape closes the menu
          // first; the dialog's own Escape stands down while it is open.
          const machineStep = paletteMachineStep(e)
          if (machineStep && machineOptions.length > 0) {
            e.preventDefault()
            if (!machineMenuOpen) setMachineMenuOpen(true)
            else setMachineFilter(nextPaletteMachineFilter(machineOptions, machineFilter, machineStep))
            focusSearch()
          } else if (e.key === 'escape' && machineMenuOpen) {
            e.preventDefault()
            e.stopPropagation?.()
            setMachineMenuOpen(false)
            focusSearch()
          }
        }}
      >
        <div style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}>
          <SearchField
            ref={searchRef}
            bare
            autoFocus
            label="Search the palette"
            size="lg"
            value={query}
            testId="palette-input"
            placeholder="Search threads, messages, notes, tasks, projects, and commands"
            shell={{ height: 36, paddingLeft: 10, paddingRight: 10 }}
            style={{ fontSize: 15 }}
            onChange={(value) => {
              setQuery(value)
              setHighlight(0)
            }}
            onSubmit={() => run(flat[active])}
            onKeyDown={(e) => {
              const key = e.key ?? ''
              const step = paletteTabStep(e)
              // With the machine menu open, Escape is the menu's (handled
              // above) and ←/→ step the machine choice; typing, ↑/↓ and
              // Ctrl+Tab keep their usual work either way.
              if (key === 'escape') { if (!machineMenuOpen) close() }
              else if (step) setTab(nextPaletteStatusTab(tab, step))
              else if (machineMenuOpen && (key === 'left' || key === 'right') && !e.modifiers?.ctrl && !e.modifiers?.cmd && !e.modifiers?.alt && !e.modifiers?.shift) {
                e.preventDefault()
                setMachineFilter(nextPaletteMachineFilter(machineOptions, machineFilter, key === 'right' ? 1 : -1))
              }
              else if (key === 'down' || (key === 'n' && isEmacsCtrl(e.modifiers))) move(1)
              else if (key === 'up' || (key === 'p' && isEmacsCtrl(e.modifiers))) move(-1)
            }}
          />
        </div>
        <div testId="palette-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingBottom: 8 }}>
          <Segmented
            testId="palette-status-tabs"
            aria-label="Thread status"
            size="sm"
            tone="neutral"
            options={PALETTE_STATUS_TABS.map((entry) => ({
              value: entry.value,
              label: entry.label,
              ...(counts ? { count: entry.value === 'active' || historyLoaded ? counts[entry.value] : undefined } : {}),
            }))}
            value={tab}
            onChange={(value) => setTab(value as PaletteStatusTab)}
          />
          {machineOptions.length > 0 && (
            <PickerChip
              testId="palette-machine-filter"
              size="sm"
              square
              neutral
              truncate
              maxWidth={220}
              open={machineMenuOpen}
              selected={machineFilter !== null}
              label={machineFilter === null ? 'Filter threads by machine: all machines' : `Filter threads by machine: ${selectedMachineName}${machineScope.offline ? ', offline' : machineScope.gone ? ', no longer listed' : ''}`}
              lead={machineFilter ? <MachineBadge glyph={glyphOfMachine(machineFilter)} size={14} /> : undefined}
              secondary={machineScope.offline ? 'offline' : machineScope.gone ? 'gone' : undefined}
              onClick={() => { setMachineMenuOpen((open) => !open); focusSearch() }}
            >
              {machineFilter === null ? 'All machines' : selectedMachineName}
            </PickerChip>
          )}
          <div style={{ display: 'flex', flexGrow: 1 }} />
          {machineOptions.length > 0 && <Kbd keys={['⌃', 'M']} />}
          <Kbd keys={['⌃', 'Tab']} />
        </div>
        {machineMenuOpen && machineOptions.length > 0 && (
          <div testId="palette-machine-menu" role="group" aria-label="Show threads from" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingLeft: 16, paddingRight: 16, paddingBottom: 8 }}>
            <PickerChip
              testId="palette-machine-option-all"
              size="sm"
              neutral
              selected={machineFilter === null}
              label="Show threads from all machines"
              chevron={false}
              onClick={() => { setMachineFilter(null); setMachineMenuOpen(false); focusSearch() }}
            >
              All machines
            </PickerChip>
            {machineOptions.map((option) => (
              <PickerChip
                key={option.machineId}
                testId={`palette-machine-option-${option.machineId}`}
                size="sm"
                neutral
                truncate
                maxWidth={220}
                selected={machineFilter === option.machineId}
                label={`Show threads from ${option.name}${option.offline ? ', offline' : ''}`}
                lead={<MachineBadge glyph={glyphOfMachine(option.machineId)} size={14} />}
                secondary={option.offline ? 'offline' : option.isLocal ? 'this computer' : undefined}
                chevron={false}
                onClick={() => { setMachineFilter(option.machineId); setMachineMenuOpen(false); focusSearch() }}
              >
                {option.name}
              </PickerChip>
            ))}
          </div>
        )}
        {(machineScope.offline || machineScope.gone) && (
          <div testId="palette-machine-away" style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingBottom: 8 }}>
            <Label color={muted(t, 0.79)} size={12} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
              {machineScope.gone
                ? `${selectedMachineName} is no longer in your machines.`
                : `${selectedMachineName} is offline. Its saved threads still list; archived search needs it online.`}
            </Label>
            <PickerChip
              testId="palette-machine-show-all"
              size="sm"
              neutral
              chevron={false}
              label="Show threads from all machines"
              onClick={() => { setMachineFilter(null); setMachineMenuOpen(false); focusSearch() }}
            >
              Show all
            </PickerChip>
          </div>
        )}
        {flat.length === 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 40, paddingBottom: 40 }}>
            {searchHistory && !historyLoaded ? <Working size={14} label={query.trim() ? 'Searching messages' : 'Loading archived threads'} /> : <Label color={muted(t, 0.79)}>{emptyText}</Label>}
          </div>
        ) : (
          <div testId="palette-list" role="listbox" aria-label="Palette results" style={{ display: 'flex', flexDirection: 'column', maxHeight: 384, minHeight: 0, flexShrink: 1, overflowY: 'scroll', paddingLeft: 6, paddingRight: 6, paddingBottom: 6 }}>
            {groups.map((group, groupIndex) => (
              <div key={group.group} style={{ display: 'flex', flexDirection: 'column' }}>
                {groupIndex > 0 && <div style={{ height: 1, marginTop: 5, marginBottom: 5, marginLeft: 8, marginRight: 8, backgroundColor: t.border }} />}
                <div style={{ display: 'flex', paddingLeft: 12, paddingTop: groupIndex === 0 ? 0 : 6, paddingBottom: 6 }}>
                  <Label color={muted(t, 1)} size={12} weight={500}>
                    {group.group}
                  </Label>
                </div>
                {group.items.map((item) => {
                  index += 1
                  const at = index
                  return (
                    <div
                      key={item.id}
                      ref={(el) => {
                        if (el) rowRefs.current.set(at, el)
                        else rowRefs.current.delete(at)
                      }}
                      testId={`palette-item-${item.id}`}
                      role="option"
                      aria-selected={at === active}
                      onMouseMove={(e) => {
                        const moved = e.x === undefined || e.y === undefined || !pointerAt.current || pointerAt.current.x !== e.x || pointerAt.current.y !== e.y
                        if (e.x !== undefined && e.y !== undefined) pointerAt.current = { x: e.x, y: e.y }
                        if (moved && active !== at) setHighlight(at)
                      }}
                      onClick={() => run(item)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        minHeight: 28,
                        paddingLeft: 10,
                        paddingRight: 10,
                        paddingTop: item.group === 'Threads' ? 8 : 6,
                        paddingBottom: item.group === 'Threads' ? 8 : 6,
                        borderRadius: 10,
                        cursor: 'pointer',
                        ...rowHighlightStyle(t, { highlighted: at === active, current: item.current }),
                      }}
                    >
                      <div style={{ display: 'flex', width: 20, height: 20, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{item.icon}</div>
                      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
                        <HighlightedLabel text={item.label} ranges={item.ranges} color={t.text} lineHeight={20} />
                        {item.snippet && <Label truncate size={12} color={muted(t, 0.79)}>{item.snippet.replace(/\s+/g, ' ')}</Label>}
                      </div>
                      {item.meta}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  )
}

