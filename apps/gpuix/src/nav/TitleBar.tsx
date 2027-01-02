import { Spinner } from '../kit/Spinner.tsx'
import { splitFocusedPane, splitPane, closePane, maximizePane, canSplitPane, useSplitRoot, useGroup, collectThreadPanes } from '../split/store.ts'
import { toastProblem } from '../problems/toast.ts'
import { isLowerLeaf, usePaneNarrower, usePaneRects } from '../split/Workspace.tsx'
import { GroupStrip, useThreadRecord } from '../tabs/Strip.tsx'
import { useThreadPalAvatar } from '../pals/threadAvatar.tsx'
import { openTab } from '../tabs/open.ts'
import { openFind } from '../find/store.ts'
import { useEditableFocusNote, useKeyboardOwnerRef } from '../platform/editableFocus.ts'
import { useInlineRename } from '../platform/inlineRename.ts'
import { useWindowWidth } from '../shell/layout.ts'
import { TasksBar } from '../tasks/Header.tsx'
import { SchedulesBar } from '../schedules/SchedulesPage.tsx'
import { NotesBar } from '../notes/EditorBar.tsx'
import { showDialog } from '../dialogs/store.ts'
import { forkTargetsOf } from '../fork/targets.ts'
import type { StateThread } from '../machines/merged.ts'
import { MachinePill } from '../machines/ThreadMachine.tsx'
import { ThreadContextChips } from '../coordinator/Header.tsx'
import { latestRotation, refreshContext } from '../coordinator/rotation.ts'
import { formatTokens, ROTATION_COPY } from '../../../../packages/koko-client/src/rotation.ts'
// The window title bar (`views/chrome.tsx` + the thread `Header` in
// `views/Thread.tsx`): the sidebar toggle, Koko menu and back/forward (or New thread while
// the panel is closed) after the traffic lights, then the route header over the
// content column: provider mark, title (double-click renames), Hand off, the ⋯
// thread menu, and the panel toggles. On Windows and Linux the window's own
// buttons take the traffic lights' place (`WindowControls.tsx`): the leading
// chrome starts and the trailing toggles end where they leave room.
import { SettingsBreadcrumb } from '../settings/Breadcrumb.tsx'
import { EnvironmentTrigger } from '../environment/Panel.tsx'
import { ISLAND } from '../MatrixLoader.tsx'
import { openSwarmPanel, toggleDock, useDock } from '../dock/store.ts'
import { useSwarm } from '../dock/swarmStore.ts'
import { swarmChipLabel, swarmHasWorking } from '../../../../packages/koko-client/src/swarm.ts'
import { motion, useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useMemo, useRef, useState, type ReactNode } from 'react'
import { useEditMenu } from '../kit/EditMenu.tsx'
import { Swap, SwapOnChange } from '../motion/kit.tsx'
import { isChildThread } from '../../../../packages/koko-client/src/subagents.ts'
import { subagentPhase, subagentTypeLabel } from '../../../../packages/koko-client/src/subagents.ts'
import { THREAD_GOAL_FEATURE, WORKTREE_MERGE_FEATURE, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { WorkingGlyph } from '../kit/Working.tsx'
import { Shimmer } from '../transcript/motion.tsx'
import { loadProviders } from './live.ts'
import { useAddProject } from '../sidebar/rows.tsx'
import { UI_ZOOM_STEPS, availableSteps, resetZoom, useUiZoom, zoomIn, zoomOut } from '../shell/uiZoom.ts'
import { IconButton } from '../kit/IconButton.tsx'
import type { IconMotion } from '../motion/iconMotion.ts'
import { callThread, getState, set, threadClientOrNull, useApp, usePaneAccess, focusPane, getFocusedPaneId } from '../state.ts'
import { ink, Label, LOGO_SVG, ProviderMark, useTheme } from '../ui.tsx'
import { archiveThread, togglePin, updateThread } from './actions.ts'
import { SnoozeMenuItems } from '../sidebar/snoozeMenu.tsx'
import { N } from './glyphs.ts'
import { goBack, goForward, newThread, openThread, useNavigationAvailability } from './history.ts'
import { Menu, MenuItem, MenuSeparator, MenuSub, muted, Tip } from './overlay.tsx'
import { eventHint, requestRowJump, useThreadEvents } from '../transcript/eventLines.ts'
import { getNav, setNav, useNav } from './store.ts'
import { chordCaps, useCommandChord } from './keybindings.ts'
import { parentMachineOf } from './remoteChildren.ts'
import { providerLabel } from '../sidebar/model.ts'
import { useSidebarDragging, useSidebarWidth } from '../shell/layout.ts'
import { drawerSlide, fadeTo } from '../shell/motion.ts'
import { isMacKeys, SHORTCUT } from '../platform/keys.ts'
import { useWindowControlsLayout, WindowControls } from './WindowControls.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { usePalForThread } from '../pals/store.ts'
import { PalTitleActions } from '../pals/PalTitleActions.tsx'
import { ThreadParticipantsPopover } from '../pals/ThreadParticipantsPopover.tsx'
import { GroupTitleActions } from '../pals/GroupChat.tsx'
import { useGroup as usePalGroup, useGroupsUi } from '../pals/groups.ts'
import { threadPalParticipants, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'

export const TITLEBAR = 46
export const RAIL = 52
export const SIDEBAR = 256
const APP_MENU_WIDTH = 88
const DIVIDER_GAP = 2
const navActionsWidth = (panelOpen: boolean) => panelOpen ? 56 : 28

/** Notes and Usage have no thread panel. Pull requests allow a temporary peek;
 *  Tasks use their own sidebar. The saved Home preference is unchanged. */
export function usePanelOpen(): boolean {
  const sidebarOpen = useApp((s) => s.sidebarOpen)
  const page = useNav((s) => s.page)
  const peek = useNav((s) => s.pullsPeek)
  if (page === 'notes' || page === 'usage') return false
  if (page === 'pulls') return peek
  return sidebarOpen
}

/** 28px square chrome control with a 16px glyph: the kit `IconButton`, with the tooltip and the dim that eases for a disabled one. */
function ChromeIcon({
  icon,
  motion,
  label,
  tooltip,
  onClick,
  disabled,
  glyph = 16,
  pressed,
  testId,
  decorative = false,
  size = 28,
}: {
  size?: number
  decorative?: boolean
  icon: string
  motion: IconMotion
  label: string
  tooltip?: string
  onClick?: () => void
  disabled?: boolean
  glyph?: number
  pressed?: boolean
  testId?: string
}) {
  // Back and forward dim while there is nowhere to go; the opacity eases so a step does not flicker them (`transition-opacity duration-150`).
  const dim = fadeTo(disabled ? 0.4 : 1)
  const button = (
    <div paintTransform={dim.paintTransform} style={{ display: 'flex', flexShrink: 0, ...dim.style }}>
      <IconButton testId={testId} icon={icon} motion={motion} label={label} glyph={glyph} size={size === 28 ? 'md' : 'sm'} active={pressed} onClick={disabled ? undefined : onClick} style={{ pointerEvents: decorative || disabled ? 'none' : 'auto', cursor: disabled ? 'default' : 'pointer' }} />
    </div>
  )
  // A disabled control shows no tooltip, as a disabled button gets no pointer events on the web.
  return tooltip && !disabled ? (
    <Tip label={tooltip} side="bottom">
      {button}
    </Tip>
  ) : (
    button
  )
}

export function TitleBar({ panelOpen, panelSlideOpen, instant }: { panelOpen: boolean; panelSlideOpen: boolean; instant: boolean }) {
  const splitRoot = useSplitRoot()
  const t = useTheme()
  const page = useNav((s) => s.page)
  const settingsOpen = useNav((s) => s.settingsOpen)
  const { canBack, canForward } = useNavigationAvailability()
  const sidebarWidth = useSidebarWidth()
  const panelChord = useCommandChord('toggle-thread-panel')
  const backChord = useCommandChord('go-back')
  const forwardChord = useCommandChord('go-forward')
  const resizing = useSidebarDragging()
  const { leading, trailing } = useWindowControlsLayout()
  // The title column rides the panel slide, so it follows the slide's start (a frame after the panel's
  // content mounts on open), not the toggle itself.
  const showNavigation = !settingsOpen && page !== 'notes' && page !== 'usage'
  const showDivider = (showNavigation && !panelOpen) || (!settingsOpen && page === 'notes')
  const menuEnd = leading + APP_MENU_WIDTH + (showDivider ? 1 + 2 * DIVIDER_GAP : 0)
  const navEnd = menuEnd + (showNavigation ? 28 + navActionsWidth(panelOpen) : 0)
  const titleStart = panelSlideOpen ? Math.max(RAIL + sidebarWidth, navEnd) : navEnd
  const toggle = () => {
    setNav({ panelInstant: false })
    if (getNav().page === 'pulls') setNav({ pullsPeek: !getNav().pullsPeek })
    else set({ sidebarOpen: !getState().sidebarOpen })
  }
  return (
    // A cached island (native/README.md): replays while the rest of the window animates.
    <div {...ISLAND} windowDrag testId="titlebar-drag" style={{ display: 'flex', width: '100%', height: TITLEBAR, flexShrink: 0, position: 'relative' }}>
      <div style={{ position: 'absolute', left: leading, top: 0, height: TITLEBAR, display: 'flex', alignItems: 'center' }}>
        {showNavigation && (
          <ChromeIcon icon={N.layoutSidebar} motion="toggleSidebar" label="Toggle thread sidebar" tooltip={`Toggle sidebar${panelChord ? ` (${chordCaps(panelChord).join('')})` : ''}`} onClick={toggle} testId="sidebar-toggle" />
        )}
        <AppMenu />
        {showDivider && (
          <div style={{ width: 1, height: 16, marginLeft: DIVIDER_GAP, marginRight: DIVIDER_GAP, backgroundColor: ink(t, 0.18) }} />
        )}
        {showNavigation && (
          <NavSwap panelOpen={panelOpen} instant={instant}>
            {panelOpen ? (
              <>
                <ChromeIcon icon={N.arrowLeft} motion="back" label="Back" tooltip={`Back${backChord ? ` (${chordCaps(backChord).join('')})` : ''}`} disabled={!canBack} onClick={() => goBack()} testId="nav-back" />
                <ChromeIcon icon={N.arrowRight} motion="forward" label="Forward" tooltip={`Forward${forwardChord ? ` (${chordCaps(forwardChord).join('')})` : ''}`} disabled={!canForward} onClick={() => goForward()} testId="nav-forward" />
              </>
            ) : (
              <ChromeIcon icon={N.newThread} motion="newThread" label="New thread" tooltip="New thread" onClick={() => newThread()} testId="titlebar-new-thread" />
            )}
          </NavSwap>
        )}
      </div>
      {panelOpen && !settingsOpen && RAIL + sidebarWidth > navEnd && (
        // The 1×20 tick at the content column's leading edge.
        <div style={{ position: 'absolute', left: RAIL + sidebarWidth, top: 13, width: 1, height: 20, backgroundColor: t.variant === 'dark' ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.10)' }} />
      )}
      {settingsOpen && <SettingsBreadcrumb />}
      {!settingsOpen && page === 'home' && splitRoot.kind === 'split' ? (
        // Split (ADE-67): only the toggles, in the room `SplitStrips` leaves them. A drag region painted over the strips
        // takes every press there first (bubble order is topmost first) and moves the window instead.
        <>
          <SplitStrips panelOpen={panelOpen} minLeft={navEnd} />
          <div testId="split-toggles" style={{ position: 'absolute', top: 0, right: 8 + trailing, height: TITLEBAR, display: 'flex', alignItems: 'center', gap: 8, paddingRight: 12 }}>
            <PanelToggles />
          </div>
        </>
      ) : (
        <motion.div
          windowDrag
          initial={false}
          animate={{ left: titleStart }}
          transition={instant || resizing ? { duration: 0 } : drawerSlide(panelSlideOpen)}
          style={{ position: 'absolute', top: 0, right: 8 + trailing, height: TITLEBAR, display: 'flex', alignItems: 'center', gap: 8, paddingLeft: page === 'notes' ? 0 : 20, paddingRight: 12 }}
        >
          {!settingsOpen && page === 'home' && <ThreadHeader />}
          {!settingsOpen && page === 'notes' && <NotesBar />}
          {!settingsOpen && page === 'tasks' && <TasksBar />}
          {!settingsOpen && page === 'schedules' && <SchedulesBar />}
        </motion.div>
      )}
      <WindowControls side="left" />
      <WindowControls side="right" />
    </div>
  )
}

type AgentCheck = { state: 'idle' } | { state: 'checking' } | { state: 'done'; ready: number }

/** Interface size (#292): Zoom in / Zoom out / Actual size, open while stepping, disabled at either end.
 *  Hints read the chords in force (#35) and hide when unassigned. */
function ZoomMenuItems() {
  const { zoom, display } = useUiZoom()
  const steps = availableSteps(display)
  const zoomInChord = useCommandChord('zoom-in')
  const zoomOutChord = useCommandChord('zoom-out')
  const actualSizeChord = useCommandChord('actual-size')
  return <>
    <MenuSeparator />
    <MenuItem id="zoom-in" icon={N.zoomIn} motion="zoomIn" label="Zoom in" shortcut={zoomInChord ? chordCaps(zoomInChord).join('') : undefined} keepOpen disabled={zoom >= steps[steps.length - 1]} onSelect={zoomIn} />
    <MenuItem id="zoom-out" icon={N.zoomOut} motion="zoomOut" label="Zoom out" shortcut={zoomOutChord ? chordCaps(zoomOutChord).join('') : undefined} keepOpen disabled={zoom <= UI_ZOOM_STEPS[0]} onSelect={zoomOut} />
    <MenuItem id="actual-size" icon={N.actualSize} motion="actualSize" label="Actual size" shortcut={actualSizeChord ? chordCaps(actualSizeChord).join('') : undefined} disabled={zoom === 1} onSelect={resetZoom} />
  </>
}

function AppMenu() {
  const t = useTheme()
  const version = useNav((s) => s.version)
  const [check, setCheck] = useState<AgentCheck>({ state: 'idle' })
  const [open, setOpen] = useState(false)
  const addProject = useAddProject()
  const settingsChord = useCommandChord('open-settings')
  const searchChord = useCommandChord('open-search')
  const reloadAgents = async () => {
    if (check.state === 'checking') return
    setCheck({ state: 'checking' })
    try {
      const providers = await loadProviders(true)
      setCheck({ state: 'done', ready: providers.filter((p) => p.available).length })
    } catch {
      setCheck({ state: 'idle' })
    }
  }
  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next && check.state === 'done') setCheck({ state: 'idle' })
      }}
      minWidth={224}
      testId="app-menu"
      rootStyle={{ width: APP_MENU_WIDTH, flexShrink: 0 }}
      trigger={() => (
        <Button variant="ghost" size="md" icon={LOGO_SVG} motion="appMenu" chevron label="Koko menu" style={{ width: APP_MENU_WIDTH, gap: 4, paddingLeft: 4, paddingRight: 4 }}>
          <Label color={t.text} size={17} weight={700} style={{ pointerEvents: 'none' }}>
            Koko
          </Label>
        </Button>
      )}
    >
      <MenuItem id="add" icon={N.folderAdd} motion="folderAdd" label="Add project" onSelect={() => void addProject()} />
      <MenuItem id="settings" icon={N.settings} motion="settings" label="Settings" shortcut={settingsChord ? chordCaps(settingsChord).join('') : undefined} onSelect={() => setNav({ settingsOpen: true })} />
      <MenuItem id="commands" icon={N.command} motion="commands" label="Commands and shortcuts" shortcut={searchChord ? chordCaps(searchChord).join('') : undefined} onSelect={() => setNav({ paletteOpen: true })} />
      {/* macOS has these in the View menu of the menu bar (`ui_zoom.rs`). */}
      {!isMacKeys() && <ZoomMenuItems />}
      <MenuSeparator />
      <MenuItem
        id="reload"
        motion="reloadAgents"
        iconNode={
          // `IconSwap`: refresh ↔ spinner ↔ check cross-swap in the menu's icon slot.
          <SwapOnChange kind="icon" active={check.state} style={{ width: 16, height: 16 }}>
            {check.state === 'checking' ? <Spinner size={16} label="Checking" /> : <Icon source={check.state === 'idle' ? N.refresh : N.circleCheck} size={16} color={ink(t, 0.8)} />}
          </SwapOnChange>
        }
        label="Reload agents"
        keepOpen
        detail={check.state === 'checking' ? 'Checking…' : check.state === 'done' ? (check.ready === 1 ? '1 ready' : `${check.ready} ready`) : undefined}
        onSelect={() => void reloadAgents()}
      />
      <MenuItem id="agent-settings" icon={N.agentSettings} motion="agentSettings" label="Agent settings" onSelect={() => setNav({ settingsOpen: true })} />
      <MenuSeparator />
      <MenuItem id="about" icon={N.info} motion="about" label="About Koko" detail={version ?? undefined} onSelect={() => setNav({ settingsOpen: true })} />
    </Menu>
  )
}

function NavSwap({ panelOpen, instant, children }: { panelOpen: boolean; instant: boolean; children: ReactNode }) {
  const style = { width: navActionsWidth(panelOpen), height: 28, justifyContent: 'flex-start' } as const
  const active = panelOpen ? 'history' : 'new-thread'
  // The first state shows without motion; each later swap plays unless it came from ⌘B.
  const [shown, setShown] = useState({ active, play: false })
  if (shown.active !== active) setShown({ active, play: !instant })
  return (
    <div style={{ display: 'flex', ...style }}>
      {!shown.play || shown.active !== active ? (
        <div key={active} style={{ display: 'flex', alignItems: 'center', ...style }}>
          {children}
        </div>
      ) : (
        <Swap active={active} style={style}>
          {children}
        </Swap>
      )}
    </div>
  )
}

/**
 * `TextSwap` on the header title: a rename (or the agent's first title) rises in from 4px below with a 2px blur while the old title
 * leaves up and out (250 / 150 ms). Opening another thread does not swap: the desktop remounts the header per thread, so a new
 * `threadId` starts a fresh swap whose first title paints plainly (⌘[ / ⌘] included).
 */
function TitleSwap({ threadId, title, children }: { threadId: string; title: string; children: ReactNode }) {
  return (
    <SwapOnChange
      key={threadId}
      active={title}
      style={{ minWidth: 0, flexShrink: 1, justifyContent: 'flex-start' }}
      innerStyle={{ minWidth: 0, flexShrink: 1, justifyContent: 'flex-start' }}
      leavingStyle={{ right: 0 }}
    >
      {children}
    </SwapOnChange>
  )
}

/** The thread on screen, from the lists, the child threads, or the open transcript. */
function useSelectedThread(): Thread | null {
  const selectedId = useApp((s) => s.selectedId)
  const listed = useApp((s) => (s.selectedId ? s.threads.find((th) => th.id === s.selectedId) : undefined))
  const child = useNav((s) => (selectedId ? s.children[selectedId] : undefined))
  const open = useApp((s) => (s.open.thread?.id === selectedId ? s.open.thread : null))
  return listed ?? child ?? open ?? null
}

/** The chain above a thread, topmost first (`subagentAncestors`). */
function ancestorsOf(thread: Thread): Thread[] {
  const chain: Thread[] = []
  const seen = new Set([thread.id])
  let parentId = thread.parent_thread_id
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parent = getState().threads.find((t) => t.id === parentId) ?? getNav().children[parentId]
    if (!parent) break
    chain.unshift(parent)
    parentId = parent.parent_thread_id
  }
  return chain
}

/** Whether the thread's machine has persistent goals (#114); an older daemon hides the chip and the menu item. */
function goalSupported(thread: Thread): boolean {
  return !!threadClientOrNull(thread.id, (thread as StateThread).machineId)?.info?.features?.includes(THREAD_GOAL_FEATURE)
}
function mergeSupported(thread: Thread): boolean {
  return !!threadClientOrNull(thread.id, (thread as StateThread).machineId)?.info?.features?.includes(WORKTREE_MERGE_FEATURE)
}

function openGoal(thread: Thread) {
  showDialog({ kind: 'goal', threadId: thread.id, ...((thread as StateThread).machineId ? { machineId: (thread as StateThread).machineId! } : {}) })
}

/**
 * The thread's persistent goal as one quiet header chip (#114): the goal
 * text itself, truncated, muted with a "Paused" prefix while paused. It
 * exists only while a goal does (no empty-state chrome), and clicking it is
 * the one control that opens the editor; the menu item below is the entry
 * point when there is no chip to click.
 */
function SwarmChip({ thread }: { thread: Thread }) {
  const t = useTheme()
  const c = useControls()
  const { swarm } = useSwarm(thread)
  const chord = useCommandChord('toggle-swarm')
  if (!swarm) return null
  const working = swarmHasWorking(swarm)
  const label = swarmChipLabel(swarm)
  const tip = chord ? `Open Swarm board (${chordCaps(chord).join('')})` : 'Open Swarm board'
  return (
    <Tip label={tip} side="bottom">
      <div style={{ display: 'flex', minWidth: 0, flexShrink: 0, pointerEvents: 'auto' }}>
        <HeaderChip testId="header-swarm" onClick={() => openSwarmPanel(thread.id, (thread as StateThread).machineId)}>
          {working && <WorkingGlyph size={10} color={c.accent} />}
          <SwapOnChange active={label}>
            {working ? (
              <Shimmer text={label} color={c.accentFg} size={12} lineHeight={16} />
            ) : (
              <Label color={t.textSecondary} size={12} truncate>
                {label}
              </Label>
            )}
          </SwapOnChange>
        </HeaderChip>
      </div>
    </Tip>
  )
}

function GoalChip({ thread }: { thread: Thread }) {
  const t = useTheme()
  const goal = useApp((s) => (s.open.thread?.id === thread.id ? s.open.goal : null))
  if (!goal) return null
  const label = goal.paused ? `Paused goal: ${goal.text}` : `Goal: ${goal.text}`
  return (
    <Tip label={label} side="bottom">
      <div style={{ display: 'flex', minWidth: 0, flexShrink: 1, pointerEvents: 'auto' }}>
        <HeaderChip testId="header-goal" onClick={() => openGoal(thread)}>
          <Label color={goal.paused ? t.textTertiary : t.textSecondary} truncate>
            {goal.paused ? `Paused · ${goal.text}` : goal.text}
          </Label>
        </HeaderChip>
      </div>
    </Tip>
  )
}

const EMPTY_BLOCKS: Block[] = []

function ThreadParticipants({ thread }: { thread: Thread }) {
  const blocks = useApp((s) => (s.open.thread?.id === thread.id ? s.open.blocks : EMPTY_BLOCKS))
  const participants = useMemo(() => threadPalParticipants(blocks), [blocks])
  if (!participants.length) return null
  return <ThreadParticipantsPopover thread={thread} participants={participants} />
}

/** "Set goal…" / "Edit goal…" in the thread menu, naming the state it opens. */
function GoalMenuItem({ thread }: { thread: Thread }) {
  const goal = useApp((s) => (s.open.thread?.id === thread.id ? s.open.goal : null))
  return (
    <MenuItem
      id="goal"
      testId="header-goal-menu"
      icon={N.goal}
      motion="threadGoal"
      label={goal ? 'Edit goal…' : 'Set goal…'}
      onSelect={() => openGoal(thread)}
    />
  )
}

/** "Refresh context" for a project Coordinator, with the tokens in use on the right. Off while a turn or a refresh runs. No motion (menu item). */
function RefreshContextItem({ thread }: { thread: Thread }) {
  const used = useApp((s) => (s.open.thread?.id === thread.id ? s.open.providerUsage?.context?.used_tokens : undefined))
  const rotating = useApp((s) => s.open.thread?.id === thread.id && (latestRotation(s.open.blocks, 64)?.pending ?? false))
  return <MenuItem id="refresh-context" testId="header-refresh-context" icon={N.refresh} motion="refreshContext" label={ROTATION_COPY.refreshMenu} detail={used ? formatTokens(used) : undefined} disabled={thread.status === 'running' || rotating} onSelect={() => void refreshContext(thread.id, (thread as StateThread).machineId)} />
}

/** The width under which "Hand off" shows its glyph only (spec §6). */
const HANDOFF_COMPACT = 720

/**
 * A group's header (ADE-54): its tab strip (the chat tab is the title: provider mark + thread title, double click renames),
 * then empty space that drags the window, Hand off and the ⋯ thread menu. Without `leafId` it is the single group's header
 * in the title bar, followed by the panel toggles. `size="sm"`: the 32 px strip of a lower split group. A subagent's page
 * keeps its breadcrumb instead of a strip.
 */
export const ThreadHeader = memo(function ThreadHeader({ leafId: given, size = 'md' }: { leafId?: string; size?: 'md' | 'sm' } = {}) {
  const root = useSplitRoot()
  const leafId = given ?? (root.kind === 'leaf' ? root.id : getFocusedPaneId())
  const inSplit = !!given
  const paneId = inSplit ? leafId : undefined
  const split = (direction: 'horizontal' | 'vertical') => paneId ? splitPane(paneId, direction) : splitFocusedPane(direction)
  const t = useTheme()
  const group = useGroup(leafId)
  const selected = useSelectedThread()
  const groupThread = useThreadRecord(group.threadId)
  const thread = inSplit ? groupThread : selected
  const narrow = usePaneNarrower(leafId, HANDOFF_COMPACT)
  const findChord = useCommandChord('find-in-thread')
  const providers = useNav((s) => s.providers)
  const editableFocus = useEditableFocusNote()
  const ownerRef = useKeyboardOwnerRef()
  // The field stays open with the typed title while saving and after a
  // failure, so it can be corrected or retried in place.
  const rename = useInlineRename({
    identity: thread?.id,
    current: () => thread?.title ?? '',
    save: (next) => thread ? updateThread(thread.id, { title: next }, thread as StateThread) : Promise.resolve(),
    onFailure: (e) => { if (thread) toastProblem(e, { action: 'rename the thread', projectId: thread.project_id }) },
  })
  const renaming = rename.open
  const { renderer } = useGpuix()
  const renameInput = useRef<PublicInstance | null>(null)
  const renameEditMenu = useEditMenu({ value: rename.draft, disabled: rename.saving, testId: 'header-rename', elementId: () => renameInput.current?.id ?? null, focus: () => { if (renameInput.current) renderer?.focusElement?.(renameInput.current.id) } })
  // A Pal's conversation shows the Pal (`pals/PalHeader.tsx`) in place of the thread title.
  const pal = usePalForThread(thread?.id)
  const palAvatar = useThreadPalAvatar()
  const openGroupId = useGroupsUi((s) => s.open?.groupId ?? null)
  const openGroupRecord = usePalGroup(openGroupId)
  const parentChord = useCommandChord('open-parent-thread')
  const splitRightChord = useCommandChord('split-right')
  const splitDownChord = useCommandChord('split-down')
  if (openGroupRecord && !inSplit) {
    const box = size === 'md' ? 28 : 24
    return (
      <>
        <div windowDrag style={{ flexGrow: 1, minWidth: 8, height: '100%' }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: size === 'md' ? 8 : 4, flexShrink: 0 }}>
          <GroupTitleActions group={openGroupRecord} size={box} inSplit={false} />
        </div>
      </>
    )
  }
  if (!thread) {
    // Home: only the panel toggles (`SurfaceHeader minimal`).
    return inSplit ? <div windowDrag style={{ flexGrow: 1, height: '100%' }} /> : (
      <>
        <div windowDrag style={{ flexGrow: 1, height: '100%' }} />
        <PanelToggles />
      </>
    )
  }
  const ancestors = ancestorsOf(thread)
  const mainThread = thread.subagent ? undefined : ancestors[0]
  const others = selectableProviders(providers).filter((p) => p.available && p.kind !== thread.provider.kind)
  const compactHandoff = inSplit || narrow
  const box = size === 'md' ? 28 : 24
  const strip = group.threadId === thread.id && !thread.subagent
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0, height: '100%' }}>
        {thread.subagent ? (
          <Breadcrumb thread={thread} ancestors={ancestors} />
        ) : (
          <>
            {/* Where this child sits: its main thread (a ghost button that goes back), a chevron, then its own title. */}
            {mainThread && size === 'md' && (
              <>
                <Tip label="Back to the main thread" side="bottom">
                  <div style={{ display: 'flex', minWidth: 0, flexShrink: 1, pointerEvents: 'auto' }}>
                    <HeaderChip testId="main-thread" onClick={() => openThread(mainThread.id)}>
                      {palAvatar(mainThread.id, 12) ?? <ProviderMark kind={mainThread.provider.kind} size={12} />}
                      <Label color={t.textSecondary} truncate>
                        {mainThread.title || 'Main thread'}
                      </Label>
                    </HeaderChip>
                  </div>
                </Tip>
                <Icon source={N.chevronRight} size={12} color={ink(t, 0.32)} style={{ flexShrink: 0 }} />
              </>
            )}
            {renaming ? (
              <>
                {/* The rename field stands in for the chat tab, so it keeps that tab's glyph. */}
                {palAvatar(thread.id) ?? <ProviderMark kind={thread.provider.kind} size={14} tone="header" />}
                <div onAuxClick={renameEditMenu.onAuxClick} style={{ display: 'flex' }}>
                <input
                  autoFocus
                  value={rename.draft}
                  readOnly={rename.saving}
                  aria-invalid={rename.error ? true : undefined}
                  onChange={(e) => rename.change(e.value ?? '')}
                  onSubmit={() => void rename.submit()}
                  onFocus={editableFocus.onFocus}
                  onBlur={() => { editableFocus.onBlur(); if (!renameEditMenu.isOpen()) void rename.submit('blur') }}
                  onKeyDown={(e) => { if (e.key === 'escape') rename.cancel() }}
                  ref={(el) => { ownerRef(el); renameInput.current = el }} testId="header-rename"
                  style={{ width: 360, height: 22, paddingLeft: 4, paddingRight: 4, borderRadius: 6, borderWidth: 1, borderColor: rename.error ? t.red : t.v('--ring'), color: t.text, fontSize: 14, ...(rename.saving ? { opacity: 0.65 } : {}) }}
                />
                </div>
                {renameEditMenu.menu}
              </>
            ) : pal && (!strip || group.tabs.length <= 1) ? (
              // Single Pal chat keeps the title bar quiet; its floating avatar & chip live inside the canvas.
              null
            ) : strip ? (
              <GroupStrip leafId={leafId} size={size} onRename={isChildThread(thread) ? undefined : rename.begin} />
            ) : (
              <>
                {palAvatar(thread.id) ?? <ProviderMark kind={thread.provider.kind} size={14} tone="header" />}
                <div testId="header-title" style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}>
                  <TitleSwap threadId={thread.id} title={thread.title || 'Untitled'}>
                    <Label color={t.text} truncate>{thread.title || 'Untitled'}</Label>
                  </TitleSwap>
                </div>
              </>
            )}
            {!inSplit && !strip && <MachinePill machineId={(thread as StateThread).machineId} testId="header-machine" />}
            {size === 'md' && !inSplit && <ThreadContextChips thread={thread} />}
            {size === 'md' && !inSplit && thread.provider.kind === 'antigravity' && <SwarmChip thread={thread} />}
            {size === 'md' && !inSplit && !thread.subagent && <GoalChip thread={thread} />}
            {thread.coordinator_project_id && size === 'md' && !inSplit && (
              <Label color={muted(t, 0.6)} size={10} weight={500} style={{ flexShrink: 0 }}>
                Project coordinator
              </Label>
            )}
          </>
        )}
      </div>
      <div windowDrag style={{ flexGrow: 1, minWidth: 8, height: '100%' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: size === 'md' ? 8 : 4, flexShrink: 0 }}>
        {pal && !thread.subagent ? (
          <PalTitleActions pal={pal} threadId={thread.id} paneId={paneId} size={box} inSplit={inSplit} />
        ) : (
          <>
            {!thread.subagent && <ThreadParticipants thread={thread} />}
            {!thread.subagent && others.length > 0 && (
              <Menu
                align="end"
                minWidth={192}
                testId={paneId ? `handoff-menu-${paneId}` : 'handoff-menu'}
                trigger={() => (
                  // No `pointerEvents: 'auto'`: it would occlude the menu's own trigger, so the press never opened it (ADE-67).
                  <Tip label="Hand off" side="bottom" disabled={!compactHandoff}>
                    <Button variant="ghost" icon="handoff" motion="handoff" label="Hand off" size={size}>
                      {compactHandoff ? undefined : 'Hand off'}
                    </Button>
                  </Tip>
                )}
              >
                {others.map((p) => (
                  <MenuItem
                    key={p.kind}
                    id={p.kind}
                    iconNode={<ProviderMark kind={p.kind} size={14} />}
                    label={`Hand off to ${providerLabel(p.kind) ?? p.display_name}`}
                    onSelect={() => setNav({ handoff: { threadId: thread.id, target: p.kind } })}
                  />
                ))}
              </Menu>
            )}
            <Menu
              align="end"
              minWidth={208}
              testId={paneId ? `pane-actions-${paneId}` : "thread-actions"}
              trigger={(open) => <ChromeIcon decorative icon={A.threadActions} motion="threadActions" label="Thread actions" pressed={open} size={box} />}
            >

              <MenuItem id="split-right" testId={paneId ? `pane-right-${paneId}` : "header-split-right"} disabled={paneId ? !canSplitPane(root, paneId, 'horizontal') : false} icon={N.splitRight} motion="splitRight" label="Split right" shortcut={splitRightChord ? chordCaps(splitRightChord).join('') : undefined} onSelect={() => split('horizontal')} />
              <MenuItem id="split-down" testId={paneId ? `pane-down-${paneId}` : "header-split-down"} disabled={paneId ? !canSplitPane(root, paneId, 'vertical') : false} icon={N.splitDown} motion="splitDown" label="Split down" shortcut={splitDownChord ? chordCaps(splitDownChord).join('') : undefined} onSelect={() => split('vertical')} />
              {paneId && <><MenuItem id="expand-pane" icon={A.openDiagram} motion="openDiagram" label="Expand this pane" onSelect={() => maximizePane(paneId)} /><MenuItem id="close-pane" testId={`pane-close-${paneId}`} label="Close pane" icon={A.closePane} motion="closePane" shortcut="⌘⇧W" onSelect={() => closePane(paneId)} /></>}
              <MenuSeparator />
              <MenuItem id="recap" testId={paneId ? `pane-recap-${paneId}` : "header-recap"} icon={N.recap} motion="recap" label="Recap" onSelect={() => openTab(thread.id, { kind: 'recap' }, paneId ? { leaf: paneId } : undefined)} />
              <MenuItem id="find" testId={paneId ? `pane-find-${paneId}` : "header-find"} icon={N.find} motion="findInThread" label="Find in thread" shortcut={findChord ? chordCaps(findChord).join('') : undefined} onSelect={() => openFind(paneId ?? getFocusedPaneId() ?? 'main', thread.id)} />
              <EventJumpMenu paneId={paneId ?? getFocusedPaneId() ?? 'main'} threadId={thread.id} />
              {thread.subagent && (
                <>
                  <MenuSeparator />
                  <MenuItem id="parent" icon={N.backToParent} motion="openParent" label="Open parent" shortcut={parentChord ? chordCaps(parentChord).join('') : undefined} onSelect={() => thread.parent_thread_id && openThread(thread.parent_thread_id, parentMachineOf(thread))} />
                  {subagentPhase(thread.subagent.status) === 'working' && thread.subagent.capabilities?.stop !== false && (
                    <MenuItem id="stop" icon={N.stop} motion="stop" label="Stop" onSelect={() => void callThread(thread.id, 'tasks.stop', { thread_id: thread.id }).catch((e) => toastProblem(e, { action: 'stop the agent', projectId: thread.project_id }))} />
                  )}
                </>
              )}
              {thread.worktree && !thread.subagent && mergeSupported(thread) && <MenuItem id="merge-branch" testId="header-worktree-merge" icon={A.mergeBranch} motion="mergeBranch" label="Merge branch…" onSelect={() => showDialog({ kind: 'worktree-merge', threadId: thread.id, ...((thread as StateThread).machineId ? { machineId: (thread as StateThread).machineId! } : {}) })} />}
              {thread.worktree && !thread.subagent && <MenuItem id="cleanup" testId="header-worktree-cleanup" icon={A.removeWorktree} motion="removeWorktree" label="Remove worktree…" onSelect={() => showDialog({ kind: 'worktree', threadId: thread.id, ...((thread as StateThread).machineId ? { machineId: (thread as StateThread).machineId! } : {}) })} />}
              {thread.coordinator_project_id && !thread.subagent && <><MenuSeparator /><RefreshContextItem thread={thread} /></>}
              {!thread.subagent && goalSupported(thread) && <GoalMenuItem thread={thread} />}
              {!thread.subagent && <MenuItem id="fork-turn" testId="header-fork-turn" icon={A.forkThreadEnv} motion="forkThread" label="Fork thread…" onSelect={() => showDialog({ kind: 'fork-turn', threadId: thread.id })} />}
              {!thread.subagent && forkTargetsOf(thread as StateThread).length > 0 && <MenuItem id="fork-machine" testId="header-fork-machine" icon={N.forkMachine} motion="forkMachine" label="Fork to another machine…" onSelect={() => showDialog({ kind: 'fork', threadId: thread.id, ...((thread as StateThread).machineId ? { machineId: (thread as StateThread).machineId! } : {}) })} />}
              {!thread.subagent && !thread.moved && forkTargetsOf(thread as StateThread).length > 0 && <MenuItem id="move-machine" testId="header-move-machine" icon={N.continueMachine} motion="continueMachine" label="Continue on another machine…" onSelect={() => showDialog({ kind: 'move', threadId: thread.id, ...((thread as StateThread).machineId ? { machineId: (thread as StateThread).machineId! } : {}) })} />}
              <MenuItem id="export" testId="header-export" icon={N.download} motion="exportThread" label="Export thread…" onSelect={() => showDialog({ kind: 'export', threadId: thread.id, ...((thread as StateThread).machineId ? { machineId: (thread as StateThread).machineId! } : {}) })} />
              {/* A subagent thread is read-only: it cannot be renamed, pinned or archived. */}
              {!thread.subagent && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    id="rename"
                    icon={A.rename}
                    motion="rename"
                    label="Rename thread"
                    onSelect={rename.begin}
                  />
                  <MenuItem
                    id="pin"
                    icon={thread.pinned ? N.pinFilled : N.pin}
                    motion="pin"
                    label={thread.pinned ? 'Unpin' : 'Pin'}
                    onSelect={() => void togglePin(thread).catch((e) => toastProblem(e, { action: thread.pinned ? 'unpin the thread' : 'pin the thread', projectId: thread.project_id }))}
                  />
                  <SnoozeMenuItems thread={thread} />
                  <MenuItem
                    id="archive"
                    icon={N.archive}
                    motion="archive"
                    label="Archive"
                    destructive
                    testId="header-archive"
                    onSelect={() => void archiveThread(thread.id).catch((e) => toastProblem(e, { action: 'archive the thread', projectId: thread.project_id }))}
                  />
                </>
              )}
            </Menu>
            {!inSplit && <PanelToggles />}
          </>
        )}
      </div>
    </>
  )
})

/**
 * Split: each top group's header sits in the title bar over its own column (its pane's measured window rect), with a 1 px
 * tick between columns; lower groups draw a 32 px strip in their pane (`split/Workspace.tsx`). The panel toggles stay at the
 * window's trailing edge.
 */
const TOGGLES_ROOM = 92
function SplitStrips({ panelOpen, minLeft }: { panelOpen: boolean; minLeft: number }) {
  const t = useTheme()
  const root = useSplitRoot()
  const rects = usePaneRects()
  const windowWidth = useWindowWidth()
  const leaves = collectThreadPanes(root).filter((leaf) => rects.has(leaf.id) && !isLowerLeaf(rects, leaf.id))
  const { trailing } = useWindowControlsLayout()
  const maxRight = windowWidth - 8 - trailing - TOGGLES_ROOM
  return <>{leaves.map((leaf, index) => {
    const r = rects.get(leaf.id)!
    const left = Math.max(r.x, minLeft)
    const right = Math.min(r.x + r.width, maxRight)
    if (right - left < 60) return null
    return <div key={leaf.id} windowDrag testId={`split-header-${leaf.id}`} onMouseDown={() => focusPane(leaf.id)}
      style={{ position: 'absolute', left, top: 0, width: right - left, height: TITLEBAR, display: 'flex', alignItems: 'center', gap: 8, paddingLeft: index === 0 && !panelOpen ? 4 : 12, paddingRight: 8 }}>
      {index > 0 && r.x >= minLeft && <div style={{ position: 'absolute', left: 0, top: 13, width: 1, height: 20, backgroundColor: t.variant === 'dark' ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.10)' }} />}
      <ThreadHeader leafId={leaf.id} />
    </div>
  })}</>
}

/** The Environment card and right dock toggles. */
function PanelToggles() {
  const pane = usePaneAccess()
  const threadId = useApp((s) => s.selectedId)
  const dock = useDock(threadId)
  const dockChord = useCommandChord('toggle-dock')
  return (
    <>
      {threadId && <EnvironmentTrigger key={threadId} threadId={threadId} />}
      <ChromeIcon icon={N.panelRight} motion="toggleDock" label="Toggle right sidebar" tooltip={`${dock.open ? 'Close' : 'Open'} right sidebar${dockChord ? ` (${chordCaps(dockChord).join('')})` : ''}`} pressed={dock.open} onClick={() => { focusPane(pane.id); toggleDock() }} testId="dock-toggle" />
    </>
  )
}

/** A plain header chip (`ChatHeaderButton tone="plain"`). Without `onClick` it is a menu trigger and leaves the press to the menu. */
function HeaderChip({ children, onClick, testId }: { children: ReactNode; onClick?: () => void; testId?: string }) {
  return (
    <Button variant="ghost" testId={testId} onClick={onClick} style={{ gap: 6, maxWidth: 176, paddingLeft: 6, paddingRight: 6, ...(onClick ? { pointerEvents: 'auto' as const } : {}) }}>
      {children}
    </Button>
  )
}

/** A subagent's location: its ancestors, then its title (`SubagentBreadcrumb`). */
function Breadcrumb({ thread, ancestors }: { thread: Thread; ancestors: Thread[] }) {
  const t = useTheme()
  const palAvatar = useThreadPalAvatar()
  const visible = ancestors.length >= 3 ? [ancestors[0]!, ancestors.at(-1)!] : ancestors
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
      {visible.map((ancestor, index) => (
        <div key={ancestor.id} style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
          <HeaderChip onClick={() => openThread(ancestor.id)}>
            {index === 0 && (palAvatar(ancestor.id, 12) ?? <ProviderMark kind={ancestor.provider.kind} size={12} />)}
            <Label color={t.textSecondary} truncate>
              {ancestor.title || 'Untitled'}
            </Label>
          </HeaderChip>
          {index === 0 && ancestors.length >= 3 && (
            <Menu minWidth={200} trigger={() => <HeaderChip><Label color={t.textSecondary}>…</Label></HeaderChip>}>
              {ancestors.slice(1, -1).map(parent => <MenuItem id={parent.id} key={parent.id} label={parent.title || 'Subagent'} onSelect={() => openThread(parent.id)} />)}
            </Menu>
          )}
          <Icon source={N.chevronRight} size={12} color={ink(t, 0.32)} />
        </div>
      ))}
      <div style={{ display: 'flex', paddingLeft: 4, paddingRight: 4, minWidth: 0 }}>
        <Label color={t.text} truncate>
          {thread.title || 'Subagent'}
        </Label>
        {subagentTypeLabel(thread.subagent?.agent_type) && <Label color={t.textSecondary} size={11} style={{ marginLeft: 8 }}>{subagentTypeLabel(thread.subagent?.agent_type)}</Label>}
      </div>
    </div>
  )
}

/** "Events ›": the wavy event lines this pane shows (`transcript/eventLines.ts`), newest first; one jumps the transcript to it. */
function EventJumpMenu({ paneId, threadId }: { paneId: string; threadId: string }) {
  const events = useThreadEvents(paneId, threadId)
  if (!events.length) return null
  return (
    <MenuSub id="events" testId="header-events" icon={N.events} label="Events" hint={`${events.length}`} width={260} maxHeight={360}>
      {events.slice().reverse().map((event) => (
        <MenuItem key={event.key} id={`event-${event.key}`} label={event.label} detail={eventHint(event.at)} onSelect={() => requestRowJump(paneId, threadId, event.key)} />
      ))}
    </MenuSub>
  )
}
