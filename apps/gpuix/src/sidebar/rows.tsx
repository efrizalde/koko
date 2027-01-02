import { WorkingGlyph } from '../kit/Working.tsx'
import { useSidebarRowLease } from './Window.tsx'
import { rememberedActivitySections } from './activity.ts'
import { markThreadUnread } from '../nav/attention.ts'
import { chordMatches, commandChord } from '../nav/keybindings.ts'
import { dismissGroupMentionReminders, jumpToMention } from '../nav/mentions.ts'
import { markAllReadHere, markAllThreadsRead } from '../nav/manualUnread.ts'
import { canMarkUnread } from '../../../../packages/koko-client/src/threadAttention.ts'
import { visibleTurnRecap } from '../../../../packages/koko-client/src/turnRecap.ts'
import { toastProblem } from '../problems/toast.ts'
import { startProjectRename, stopProjectRename, useRenamingProject } from './renameProject.ts'
import { PROJECT_RENAME_COPY, renamedProject } from '../../../../packages/koko-client/src/projectName.ts'
import { Button } from '../kit/Button.tsx'
import { useEditMenu } from '../kit/EditMenu.tsx'
import { useEditableFocusNote, useKeyboardOwnerRef } from '../platform/editableFocus.ts'
import { useInlineRename } from '../platform/inlineRename.ts'
import { CONTROL } from '../kit/controls.ts'
import { IconButton, type IconButtonProps } from '../kit/IconButton.tsx'
import { MoveToSpaceMenu } from '../spaces/MoveToSpace.tsx'
import { inCurrentSpace } from '../spaces/current.ts'
import { SPACE_COPY } from '../../../../packages/koko-client/src/spaces.ts'
import { canOpenInSplit, openThreadInSplit } from '../split/store.ts'
import { beginThreadDrag, trackThreadDrag, consumeThreadDrag, finishSplitDrag } from '../split/Workspace.tsx'
import { copyText } from '../transcript/store.ts'
import { threadCopyReference } from '../../../../packages/koko-client/src/threadReferences.ts'
import { showDialog } from '../dialogs/store.ts'
import { addGroup, addRepository, cloneProject, cloneSupported } from '../groups/add.ts'
import { CLONE_COPY } from '../../../../packages/koko-client/src/projectClone.ts'
import { useGroupsSupported } from '../groups/store.ts'
import { GROUP_COPY, groupRowLabel, isGroupProject } from '../../../../packages/koko-client/src/groups.ts'
import { RepoBadge } from '../groups/RepoBadge.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { MachineSetupSheet } from '../provision/MachineSetupSheet.tsx'
import { goneCopyCopy } from './goneCopy.ts'
import { dropFilesOnRow } from './fileDrop.ts'
import { nameIsTruncated } from './projectNameTooltip.ts'
import { threadHasProblem } from '../../../../packages/koko-client/src/threadProblem.ts'
import { threadStatusLabel } from './statusLabel.ts'
import type { GoneCopy } from '../machines/merged.ts'
// Thread panel rows (`views/Sidebar.tsx`, `views/subagents/SubagentSidebarRow.tsx`,
// `lib/kit/sidebarRowStyles.ts`). Rows are 28px with an 8px radius, 14px text,
// `--sidebar-accent` on hover and `--sidebar-accent-active` when selected.
// Hovering a thread swaps its resting glyph for its actions: they fade and slide in
// like `.t-reveal` (sidebar/motion.tsx), and the glyph fades back afterwards.
//
// Each row is memoized and owns its hover state, so moving the pointer re-renders
// one row and a list update re-renders only the rows whose props changed.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { childState, canStopDelegation } from '../../../../packages/koko-client/src/delegations.ts'
import { SUBAGENT_SIDEBAR_HOLD_MS, subagentThreadPhase, type SubagentPhase } from '../../../../packages/koko-client/src/subagents.ts'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread, type ThreadActivityState } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { archiveThread, removeProject, removeProjectCopy, renameProject, setThreadSettled, togglePin, updateThread, wakeThread } from '../nav/actions.ts'
import { isSnoozed, wakeLabel } from '../../../../packages/koko-client/src/snooze.ts'
import { SnoozeMenuItems } from './snoozeMenu.tsx'
import { relativeTime } from '@/lib/format'
import { N } from '../nav/glyphs.ts'
import { newThread, openThread } from '../nav/history.ts'
import { noteThreadRowPress } from '../nav/openThreadFocus.ts'
import { registerThreadRename } from './renameThread.ts'
import { ContextMenu, Menu, MenuCheckboxItem, MenuItem, MenuLabel, MenuSeparator, MenuSub, muted, Tip } from '../nav/overlay.tsx'
import { DEFAULT_FILTER, getNav, setNav, useNav } from '../nav/store.ts'
import { openSessionScope } from '../nav/sessionSource.ts'
import { parentMachineOf } from '../nav/remoteChildren.ts'
import { callThread, getState, machinesOfProject, prefetchThread, projectClientOrNull, toggleProject as toggleProjectState, useApp, type StateThread } from '../state.ts'
import { supportsProjectRoots } from '../../../../packages/koko-client/src/projectRoots.ts'
import { PREFETCH_HOVER_MS } from '../../../../packages/koko-client/src/threadWarmth.ts'
import { glyphOfMachine, machineHub } from '../machines/index.ts'
import { MachineBadge } from './MachineBadge.tsx'
import { CoordinatorMark, ProjectMark, coordinatorIcon, iconGap, markSlot, rowIndent } from './marks.tsx'
import { forkTargetsOf } from '../fork/targets.ts'
import { canProvision } from '../provision/targets.ts'
import { PROVISION_COPY } from '../../../../packages/koko-client/src/provision.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { raisedFill, useGlass } from '../platform/glass.ts'
import type { Theme } from '../theme.ts'
import { beginProjectDrag, consumeProjectDrag, endProjectPending, trackProjectDrag } from './reorder.tsx'
import { leftSource } from '../drag/leave.ts'
import { filterSummary, isFiltering, providerLabel, threadAgents, type Row } from './model.ts'
import { pendingBadge } from '../../../../packages/koko-client/src/threadAttention.ts'
import { nextTurnListLabel } from '../../../../packages/koko-client/src/harnessSwitch.ts'
import { allThreadTags, formatThreadTags, parseThreadTags } from '../../../../packages/koko-client/src/threadTags.ts'
import { popAnimation, popTransform, usePopOnChange } from '../kit/Pop.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { SwapOnChange } from '../motion/kit.tsx'
import { pressRow } from '../shell/motion.ts'
import { highlightRing } from '../kit/highlightRing.ts'
import { TICK_GAP, TreeLines, type TreeShape } from '../tree/Tree.tsx'
import { FadeBack, Leave, markDisclosure, MarqueeLabel, PadTween, Reveal, SubtitleSwap, TitleSwap } from './motion.tsx'
import { activitySubtitleMode, rowAttentionCue, shouldShowThreadPeek, type CueTone } from './threadRowCue.ts'
import { ThreadPeek } from './ThreadPeek.tsx'
import { worktreeFoldKey } from './worktreeGroups.ts'
import { A } from '../motion/actionGlyphs.ts'

/** `DisclosureChevron`: a chevron that turns down with its content (220 ms, `motion/Chevron.tsx`). Rows re-export it for their callers. */
export { Chevron }

/** Open or close a project (or Recents); the rows it adds or removes animate as a block. */
function toggleProject(id: string) {
  markDisclosure()
  toggleProjectState(id)
}

/** Whether a row has been hovered since it mounted: its glyph fades back only after a hover. */
function useWasRevealed(reveal: boolean) {
  const [was, setWas] = useState(false)
  if (reveal && !was) setWas(true)
  return was
}

/** The group's 6px inset, on each row: the virtual list ignores padding. */
export const INSET = { paddingLeft: 6, paddingRight: 6 } as const
const labelInset = rowIndent(0) + markSlot.width + iconGap
const PROJECT_TINT = 0.04
export const SidebarMachines = createContext<ReadonlyMap<string, string> | null>(null)
export const SidebarWide = createContext<boolean>(false)
const settledInk = (t: Theme) => ink(t, t.variant === 'dark' ? 0.57 : 0.64)
const cueInk = (tone: CueTone, t: Theme, secondary: string) =>
  tone === 'done' ? t.link : tone === 'warning' ? amberText(t) : tone === 'failed' ? t.red : secondary
const TRAILING = { position: 'absolute', top: 0, bottom: 0, right: 2, display: 'flex', alignItems: 'center' } as const
const actionInset = (count: number) => TRAILING.right + count * CONTROL.sm.height + iconGap

function cardHeader(t: Theme, open: boolean) {
  return {
    height: 28,
    borderColor: ink(t, 0.12),
    borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1,
    borderTopLeftRadius: 8, borderTopRightRadius: 8,
    ...(open ? { paddingBottom: 1 } : { borderBottomWidth: 1, borderBottomLeftRadius: 8, borderBottomRightRadius: 8 }),
  }
}

export const accent = (t: Theme) => t.v('--sidebar-accent')
export const accentActive = (t: Theme) => t.v('--sidebar-accent-active')
/** `text-foreground/95`: every resting sidebar label and its icon. */
export const resting = (t: Theme) => ink(t, 0.95)

/** amber-600 / dark:amber-300/90 (the "Pending" word). */
const amberText = (t: Theme) => (t.variant === 'dark' ? 'rgba(255, 210, 48, 0.9)' : '#e17100')

/** One native ancestor owns the entire row, including its revealed controls.
 * Child enter/leave counters become unbalanced when controls unmount on reflow.
 */
function useHover() {
  const [hover, setHover] = useState(false)
  return { hover, bind: {
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
  } }
}

/** Right-click opens a context menu at the pointer. */
function useContextMenu() {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  useSidebarRowLease(at !== null)
  return {
    at,
    close: () => setAt(null),
    openAt: (x: number, y: number) => setAt({ x, y }),
    onAuxClick: (e: { isRightClick?: boolean; button?: number; x?: number; y?: number }) => {
      if (e.isRightClick || e.button === 2) setAt({ x: e.x ?? 0, y: e.y ?? 0 })
    },
  }
}

/** The sidebar's keyboard cursor, shared by every actionable row (`Sidebar.tsx` owns the cursor). */
export interface RowKeyboard {
  cursorKey?: string | null
  onFocus: (key: string) => void
  onKey: (key: string, event: RowKeyEvent) => void
  registerRef: (key: string, el: PublicInstance | null) => void
}

export interface RowKeyEvent {
  key?: string
  modifiers?: { shift?: boolean; cmd?: boolean; ctrl?: boolean; alt?: boolean }
}

/** A row's focus ring while the keyboard cursor sits on it: the shared 2 px
 *  inset ring (kit/highlightRing.ts), distinct from the selected row's
 *  background and unclippable by the virtualized list. */
const focusRing = highlightRing

/**
 * Roving focus for one row: only the cursor row is tabbable, focus leases the
 * row so the windowed list keeps it mounted, the Rename chord (F2 by
 * default) renames and Shift+F10 (or the
 * context-menu key) opens the row's menu; everything else goes to the list.
 * While the row's rename field is open the field keeps its keys.
 */
function useRowFocus(kb: RowKeyboard | undefined, rowKey: string, actions: { rename?: () => void; tags?: () => void; menu?: () => void; active?: boolean }, focusedProp?: boolean) {
  const [focused, setFocused] = useState(false)
  useSidebarRowLease(focused)
  const active = actions.active ?? true
  const isCursor = focusedProp ?? (kb ? kb.cursorKey === rowKey : false)
  return {
    focused,
    props: {
      tabIndex: kb && isCursor ? 0 : -1,
      onFocus: () => { setFocused(true); kb?.onFocus(rowKey) },
      onBlur: () => setFocused(false),
      onKeyDown: (e: RowKeyEvent) => {
        if (!active || !kb) return
        const renameChord = commandChord('rename-thread')
        if (renameChord && chordMatches(renameChord, e) && actions.rename) { actions.rename(); return }
        if (e.key === 't' && !e.modifiers?.cmd && !e.modifiers?.ctrl && !e.modifiers?.alt && actions.tags) { actions.tags(); return }
        if (((e.key === 'f10' && e.modifiers?.shift) || e.key === 'contextmenu') && actions.menu) { actions.menu(); return }
        kb.onKey(rowKey, e)
      },
    },
  }
}

/** The kit `IconButton` with the sidebar's tooltip (`tooltip` is the text, then any shortcut keys). */
export function SidebarIconButton({ tooltip, tooltipSide = 'top', ...props }: IconButtonProps & { tooltip?: string | string[]; tooltipSide?: 'top' | 'bottom' }) {
  const button = <IconButton {...props} />
  if (!tooltip) return button
  const [text, ...keys] = Array.isArray(tooltip) ? tooltip : [tooltip]
  return (
    <Tip label={text!} shortcut={keys.length ? keys : undefined} side={tooltipSide} size={CONTROL[props.size ?? 'md'].height}>
      {button}
    </Tip>
  )
}

/**
 * The old numeric-size sidebar button, kept as a thin wrapper over `SidebarIconButton` for `dock/Dock.tsx`'s tab strip (the tab-strip
 * lane replaces it). New code uses `kit/IconButton` or `SidebarIconButton`.
 */
function LegacyIconButton({ size = 20, glyph = 14, tooltip, tooltipSide, ...rest }: { icon: string; size?: number; glyph?: number; label: string; tooltip?: string | string[]; tooltipSide?: 'top' | 'bottom'; onClick?: () => void; active?: boolean; testId?: string; press?: boolean; radius?: number; color?: string; hoverColor?: string }) {
  return <SidebarIconButton icon={rest.icon} label={rest.label} onClick={rest.onClick} active={rest.active} testId={rest.testId} size={size >= 32 ? 'lg' : size >= 26 ? 'md' : 'sm'} glyph={glyph} tooltip={tooltip} tooltipSide={tooltipSide} />
}
export { LegacyIconButton as IconButton }

export function Dot({ color, pop = false }: { color: string; /** Pops in (`t-pop`) when it mounts. */ pop?: boolean }) {
  return <div paintTransform={pop ? popTransform() : undefined} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color, flexShrink: 0 }} />
}

type GlyphState = 'pending' | 'working' | 'failed' | 'monitoring' | 'unread' | 'pinned' | 'none'

/**
 * `StatusGlyph`: pending, working, failed, monitoring, unread, in that order (then the pin of a pinned thread). A change cross-swaps
 * the way `IconSwap` does (the old glyph shrinks and blurs out while the new one grows in, 250 ms), and a failed or unread dot that
 * appears after the row first rendered also pops, like "Pending". The box keeps its size, so the swap never moves the row.
 */
export function StatusGlyph({ status, activity, unread, pinned = false, badge, problem = false, tipOpen }: { status: Thread['status'] | null; activity?: ThreadActivityState; unread?: boolean; pinned?: boolean; badge?: string | null; problem?: boolean; tipOpen?: boolean }) {
  const t = useTheme()
  const state: GlyphState = status === 'awaiting-approval' ? 'pending' : status === 'running' || activity === 'working' ? 'working' : problem || status === 'failed' ? 'failed' : activity === 'monitoring' ? 'monitoring' : unread ? 'unread' : pinned ? 'pinned' : 'none'
  // Every state owns a silhouette, not a dot told apart by colour alone:
  // hourglass waits, octagon failed, radar watches, envelope is unread.
  const glyph =
    state === 'pending' ? <Icon source={N.statusPending} size={13} color={amberText(t)} />
    : state === 'working' ? <WorkingGlyph />
    : state === 'failed' ? <Icon source={N.statusFailed} size={13} color={t.red} />
    : state === 'monitoring' ? <Icon source={N.statusMonitoring} size={13} color={muted(t, 0.75)} />
    : state === 'unread' ? <Icon source={N.statusUnread} size={13} color={t.link} />
    : state === 'pinned' ? <Icon source={N.pinFilled} size={12} color={muted(t, 0.34)} />
    : null
  const label = threadStatusLabel(status, activity, unread, pinned, badge, problem)
  const box = (
    <SwapOnChange kind="icon" active={state} style={{ width: 15, height: 15 }}>
      {glyph}
    </SwapOnChange>
  )
  if (!label || state === 'none') return box
  // The glyph is never icon-only: its words ride a tooltip on hover (or while
  // its row holds keyboard focus) and an accessible name of its own.
  return (
    <Tip label={label} size={15} open={tipOpen}>
      <div aria-label={label} style={{ display: 'flex', width: 15, height: 15, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        {box}
      </div>
    </Tip>
  )
}

/** `DraftMarker`: the 12px pencil for an unsent composer draft. */
function DraftMarker({ compact = false, side = 'top' }: { compact?: boolean; side?: 'top' | 'right' }) {
  const t = useTheme()
  const width = compact ? 12 : 16
  const height = compact ? 18 : 16
  return (
    <Tip label="Unsent draft" side={side} size={side === 'right' ? height : width}>
      <div aria-label="Unsent draft" style={{ display: 'flex', width, height, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <Icon source={N.pencil} size={12} color={muted(t, 0.65)} />
      </div>
    </Tip>
  )
}

/** `WorktreeMarker`: the 12px fork icon for a thread running in its own git worktree. */
function WorktreeMarker({ branch, side = 'top' }: { branch?: string; side?: 'top' | 'right' }) {
  const t = useTheme()
  const label = branch ? `Worktree: ${branch}` : 'Worktree'
  const height = side === 'right' ? 18 : 16
  return (
    <Tip label={label} side={side} size={side === 'right' ? height : 12}>
      <div aria-label={label} style={{ display: 'flex', width: 12, height, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <Icon source={N.worktree} size={12} color={muted(t, 0.55)} />
      </div>
    </Tip>
  )
}

/**
 * Tree connectors for a nested row (`../tree`), in the row box's coordinates (the `INSET` padding included). A parent at
 * level L hangs its children from a stem under its provider mark; each child's tick stops 3px short
 * of its own mark, the last child ends the stem in the elbow, and a child with children of its own wears its chevron
 * on the junction. `anchor` is the mark's centre line.
 */
function rowTree({ depth, last, rails, open, toggle, anchor }: { depth: number; last: boolean; rails: number; open: boolean; toggle: boolean; anchor: number }): TreeShape {
  const stem = (level: number) => INSET.paddingLeft + rowIndent(level) + markSlot.width / 2
  const outer: number[] = []
  for (let level = 0; level < depth - 1; level++) if (rails & (1 << level)) outer.push(stem(level))
  return {
    anchor,
    rails: outer,
    ...(depth > 0 ? { branch: { x: stem(depth - 1), joint: toggle ? 'toggle' : 'node', last, tickEnd: stem(depth) - 6 - TICK_GAP } } : {}),
    // Under the 12px mark, a hairline gap below its glyph.
    ...(open ? { below: { x: stem(depth), from: anchor + 6 + TICK_GAP } } : {}),
  }
}

function useRowTree(input: Parameters<typeof rowTree>[0]) {
  const { depth, last, rails, open, toggle, anchor } = input
  return useMemo(() => rowTree({ depth, last, rails, open, toggle, anchor }), [depth, last, rails, open, toggle, anchor])
}

/** The expand control for a row's nested children (`size-6`). */
function ChildToggle({ depth, open, onToggle, label, testId }: { depth: number; open: boolean; onToggle: () => void; label: string; testId?: string }) {
  const t = useTheme()
  const { hover, bind } = useHover()
  return (
    <div
      testId={testId}
      aria-label={label}
      role="button"
      {...bind}
      onClick={onToggle}
      // Roots swap their mark for the disclosure on hover. Nested toggles sit on the parent's stem.
      style={{ position: 'absolute', left: rowIndent(Math.max(0, depth - 1)) + markSlot.width / 2 - 12, top: 2, width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6, cursor: 'pointer' }}
    >
      <Chevron open={open} color={hover ? t.text : muted(t, 1)} />
    </div>
  )
}

/** Add project: pick a folder with the system panel, then open its draft (`onAddProject`). */
export function useAddProject() {
  const { renderer } = useGpuix()
  return () => addRepository(renderer)
}

/**
 * The Projects "+" (L3 sheet 1): with group projects available it opens a two-row menu, Repository… (today's flow) and
 * Group of repositories…; on an older daemon it adds a repository directly, as before.
 */
function AddProjectButton() {
  const { renderer } = useGpuix()
  const groups = useGroupsSupported()
  const [open, setOpen] = useState(false)
  useSidebarRowLease(open)
  const clone = cloneSupported()
  if (!groups && !clone) return <SidebarIconButton icon={N.folderAdd} motion="folderAdd" size="sm" glyph={15} label="Add project" tooltip="Add project" onClick={() => void addRepository(renderer)} testId="add-project" />
  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      align="start"
      width={288}
      testId="add-project"
      trigger={() => <SidebarIconButton icon={N.folderAdd} motion="folderAdd" size="sm" glyph={15} label="Add project" tooltip={open ? undefined : 'Add project'} active={open} />}
    >
      <MenuItem id="repository" testId="add-project-repository" icon={N.folder} motion="addRepository" label={GROUP_COPY.addMenuRepository} description={GROUP_COPY.addMenuRepositoryDetail} onSelect={() => void addRepository(renderer)} />
      {groups && <MenuItem id="group" testId="add-project-group" icon={N.folders} motion="addGroup" label={GROUP_COPY.addMenuGroup} description={GROUP_COPY.addMenuGroupDetail} onSelect={() => void addGroup(renderer)} />}
      {clone && <MenuItem id="clone" testId="add-project-clone" icon={A.cloneRepository} motion="cloneRepository" label={CLONE_COPY.menu} description={CLONE_COPY.menuDetail} onSelect={cloneProject} />}
    </Menu>
  )
}

// ---- section label ("Projects", with filter and add) ----

function ProjectActions({ id, hasCoordinator, open, hover, sticky = false }: {
  id: string; hasCoordinator: boolean; open: boolean; hover: boolean; sticky?: boolean
}) {
  const t = useTheme()
  return (
    <div style={TRAILING}>
      {!hasCoordinator && (
        <SidebarIconButton icon={coordinatorIcon.source} motion="coordinator" size="sm" glyph={coordinatorIcon.size} label="Create coordinator" tooltip="Create coordinator" onClick={() => newThread(id, 'coordinator')} testId={`${sticky ? 'sticky-' : ''}create-coordinator-${id}`} />
      )}
      <SidebarIconButton icon={N.newThread} motion="newThread" size="sm" glyph={15} label="New thread" tooltip="New thread" onClick={() => newThread(id)} testId={`${sticky ? 'sticky-' : ''}project-new-${id}`} />
      <div
        testId={`${sticky ? 'sticky-' : ''}project-toggle-${id}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={open ? 'Collapse project' : 'Expand project'}
        onClick={() => toggleProject(id)}
        onKeyDown={(e) => {
          const k = e.key?.toLowerCase()
          if (k === 'enter' || k === 'space' || e.key === ' ') {
            e.preventDefault?.()
            toggleProject(id)
          }
        }}
        style={{ width: CONTROL.sm.height, height: CONTROL.sm.height, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
      >
        <Chevron open={open} color={ink(t, hover ? 0.9 : 0.55)} />
      </div>
    </div>
  )
}

export const SectionLabel = memo(function SectionLabel({ text }: { text?: string }) {
  const t = useTheme()
  const view = useNav(s => s.sidebarView)
  const filter = useNav((s) => s.filter)
  const hideEmptyProjects = useNav((s) => s.hideEmptyProjects)
  const groupByWorktree = useNav((s) => s.groupByWorktree)
  const threads = useApp((s) => s.threads)
  const unread = useNav((s) => s.unread)
  // Fixed in the header either way, dimmed when a sweep would clear nothing:
  // appearing only with unread would shift the controls beside it.
  const markAllCount = useMemo(() => markAllReadHere(threads, unread).length, [threads, unread])
  const [menuOpen, setMenuOpen] = useState(false)
  useSidebarRowLease(menuOpen)
  const filtering = isFiltering(filter)
  const summaryPop = usePopOnChange(filtering)
  const agents = useMemo(() => threadAgents(threads, filter), [threads, filter])
  const tags = useMemo(() => allThreadTags(threads), [threads])
  return (
    <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 10, paddingBottom: 4, ...INSET }}>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', height: 28, paddingLeft: rowIndent(0), paddingRight: actionInset(view === 'activity' ? 4 : 3), gap: iconGap }}>
        <Menu testId="sidebar-view" minWidth={164} rootStyle={{ flexShrink: 0 }}
          trigger={open => (
            <div role="button" tabIndex={0} aria-label="Sidebar view" style={{ display: 'flex', alignItems: 'center', gap: iconGap, height: 26, cursor: 'pointer', borderRadius: 5, hover: { backgroundColor: accent(t) }, backgroundColor: open ? accent(t) : undefined }}>
              <Label color={ink(t, 0.78)} weight={500}>{view === 'activity' ? 'Activity' : 'Projects'}</Label>
              <Icon source={N.chevronDown} size={12} color={ink(t, 0.65)} />
            </div>
          )}>
          <MenuItem id="projects" testId="view-projects" icon={A.projectsView} motion="projectsView" label="Projects" checked={view === 'projects'}
            onSelect={() => setNav(s => ({ sidebarView: 'projects', activityCollapsed: rememberedActivitySections(s.activityCollapsed) }))} />
          <MenuItem id="activity" testId="view-activity" icon={N.activity} motion="activityView" label="Activity" checked={view === 'activity'} onSelect={() => setNav({ sidebarView: 'activity' })} />
        </Menu>
        {text && !filtering && <Label color={t.textSecondary} size={12} truncate>{text}</Label>}
        {filtering && (
          <>
            <Label color={muted(t, 0.58)}>·</Label>
            <Label color={ink(t, 0.7)} truncate paintAnimation={summaryPop ? popAnimation() : undefined}>
              {filterSummary(filter)}
            </Label>
          </>
        )}
        {/* Creation affordances stay on screen (muted, brighter under the pointer): Filter, Add project and (in Activity) New thread are not hover reveals. Mark all as read holds its slot the same way, dimmed at zero. */}
        <div style={TRAILING}>
            <SidebarIconButton
              icon={N.markAllRead}
              motion="markAllRead"
              size="sm"
              glyph={15}
              label="Mark all as read on this machine"
              tooltip={markAllCount > 0 ? 'Mark all as read on this machine' : 'No unread threads on this machine'}
              disabled={markAllCount === 0}
              onClick={markAllThreadsRead}
              testId="mark-all-read"
            />
            <Menu
              open={menuOpen}
              onOpenChange={setMenuOpen}
              align="end"
              minWidth={192}
              testId="sidebar-filter"
              trigger={() => <SidebarIconButton icon={N.filter} motion="filter" size="sm" glyph={15} label="Filter threads" tooltip={menuOpen ? undefined : 'Filter threads'} active={filtering || (view === 'projects' && hideEmptyProjects)} />}
            >
              <MenuLabel>Show</MenuLabel>
              {(['all', 'pinned', 'working'] as const).map((value) => (
                <MenuItem
                  key={value}
                  id={`show-${value}`}
                  label={value === 'all' ? 'All threads' : value === 'pinned' ? 'Pinned' : 'Working'}
                  checked={filter.threads === value}
                  onSelect={() => setNav({ filter: { ...getNav().filter, threads: value } })}
                />
              ))}
              {view === 'projects' && (
                <>
                  <MenuSeparator />
                  <MenuCheckboxItem id="hide-empty-projects" testId="filter-hide-empty-projects" label="Hide empty projects" checked={hideEmptyProjects}
                    onCheckedChange={(checked) => setNav({ hideEmptyProjects: checked })} />
                  <MenuCheckboxItem id="group-by-worktree" testId="filter-group-by-worktree" label="Group by worktree" checked={groupByWorktree}
                    onCheckedChange={(checked) => setNav({ groupByWorktree: checked })} />
                </>
              )}
              {/* Agent and Tag each stay one row showing the current choice; their lists open beside the
                  menu, capped and scrolling, so this menu never grows with the number of agents or tags
                  and Clear filters stays in reach. */}
              {agents.length > 1 && (
                <>
                  <MenuSeparator />
                  <MenuSub id="agent" testId="filter-agent" label="Agent" hint={filter.agent ? providerLabel(filter.agent) : 'All agents'}>
                    <MenuItem id="agent-all" label="All agents" checked={!filter.agent} onSelect={() => setNav({ filter: { ...getNav().filter, agent: null } })} />
                    {agents.map((kind) => (
                      <MenuItem key={kind} id={`agent-${kind}`} label={providerLabel(kind)} checked={filter.agent === kind} onSelect={() => setNav({ filter: { ...getNav().filter, agent: kind } })} />
                      ))}
                  </MenuSub>
                </>
              )}
              {tags.length > 0 && (
                <>
                  {agents.length <= 1 && <MenuSeparator />}
                  <MenuSub id="tag" testId="filter-tag" label="Tag" hint={filter.tag ?? 'All tags'}>
                    <MenuItem id="tag-all" label="All tags" checked={!filter.tag} onSelect={() => setNav({ filter: { ...getNav().filter, tag: null } })} />
                    {tags.map((tag) => (
                      <MenuItem key={tag} id={`tag-${tag}`} testId={`filter-tag-${tag}`} icon={N.tag} motion="tagFilter" label={tag} checked={filter.tag === tag} onSelect={() => setNav({ filter: { ...getNav().filter, tag } })} />
                    ))}
                  </MenuSub>
                </>
              )}
              {filtering && (
                <>
                  <MenuSeparator />
                  <MenuItem id="clear" label="Clear filters" onSelect={() => setNav({ filter: DEFAULT_FILTER })} />
                </>
              )}
            </Menu>
            <AddProjectButton />
            {view === 'activity' && <SidebarIconButton icon={N.newThread} motion="newThread" size="sm" glyph={15} label="New thread" tooltip="New thread" onClick={() => newThread()} testId="activity-new-thread" />}
        </div>
      </div>
    </div>
  )
})

export const StickySectionHeader = memo(function StickySectionHeader({
  sticky,
  top,
  onReturn,
}: {
  sticky: Extract<Row, { kind: 'project' | 'section' }>
  top: number
  onReturn: (key: string) => void
}) {
  const t = useTheme()
  const title = sticky.kind === 'section' ? sectionNames[sticky.section] : sticky.project.name
  return (
    <div style={{ position: 'absolute', left: 0, right: 0, top, ...INSET }}>
      <div style={{ position: 'relative', flexShrink: 0 }}>
        <div
          testId={sticky.kind === 'project' ? `sticky-project-${sticky.key}` : `sticky-activity-${sticky.section}`}
          role="button"
          tabIndex={0}
          aria-label={`Scroll to ${title}`}
          onClick={() => onReturn(sticky.key)}
          onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onReturn(sticky.key) }}
          style={{
            ...cardHeader(t, sticky.open),
            ...(sticky.open ? { paddingBottom: 0, borderBottomWidth: 1 } : {}),
            display: 'flex',
            alignItems: 'center',
            gap: iconGap,
            paddingLeft: 7,
            paddingRight: sticky.kind === 'project' ? actionInset(sticky.hasCoordinator ? 2 : 3) - 1 : 10,
            minWidth: 0,
            cursor: 'pointer',
            backgroundColor: ink(t, PROJECT_TINT),
            hover: { backgroundColor: ink(t, 0.075) },
            focusVisible: { boxShadow: focusRing(t) },
            ...pressRow(t, ink(t, 0.075)),
          }}
        >
          <div style={markSlot}>
            {sticky.kind === 'project' ? <ProjectMark project={sticky.project} open sticky /> : <Chevron open={sticky.open} size={14} color={t.textSecondary} />}
          </div>
          <Label color={t.text} weight={600} truncate style={{ flexGrow: 1, minWidth: 0 }}>{title}</Label>
          {sticky.kind === 'section' && <Label size={12} color={t.textSecondary}>{String(sticky.count)}</Label>}
        </div>
        {sticky.kind === 'project' && <ProjectActions id={sticky.project.id} hasCoordinator={sticky.hasCoordinator} open={sticky.open} hover={false} sticky />}
      </div>
    </div>
  )
})

/** Empty states under "Projects". */
export const MessageRow = memo(function MessageRow({ text, clearFilter, showEmptyProjects }: { text: string; clearFilter?: boolean; showEmptyProjects?: boolean }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 6, paddingLeft: 14, paddingRight: 14, paddingTop: 8, paddingBottom: 8, minWidth: 0 }}>
      {/* `flexShrink` + `minWidth: 0` let the sentence wrap inside the column instead of running out of it. */}
      <Label color={muted(t, clearFilter || showEmptyProjects ? 0.6 : 0.48)} lineHeight={21} style={{ minWidth: 0, flexShrink: 1 }}>{text}</Label>
      {clearFilter && (
        <Button variant="ghost" size="sm" onClick={() => setNav({ filter: DEFAULT_FILTER })}>Show all threads</Button>
      )}
      {showEmptyProjects && (
        <Button variant="ghost" size="sm" onClick={() => setNav({ hideEmptyProjects: false })}>Show empty projects</Button>
      )}
    </div>
  )
})

// ---- project header ----

function CollapsedStatus({ threads }: { threads: readonly Thread[] }) {
  const signal = useNav(({ activity, pending }) => {
    let result: ThreadActivityState | undefined
    for (const thread of threads) {
      if (thread.status === 'awaiting-approval' || pending[thread.id]?.child) return 'awaiting-approval'
      if (thread.status === 'running' || activity[thread.id] === 'working') result = 'working'
      else if (!result) result = activity[thread.id]
    }
    return result
  })
  if (!signal) return null
  return signal === 'awaiting-approval' ? <StatusGlyph status={signal} /> : <StatusGlyph status="idle" activity={signal} />
}

export const ProjectHeader = memo(function ProjectHeader({
  project,
  first,
  open,
  active,
  collapsedThreads,
  hasDraft,
  hasCoordinator,
  canMoveUp,
  canMoveDown,
  kb,
  cursorFocused,
}: {
  project: Project
  first: boolean
  open: boolean
  active: boolean
  collapsedThreads?: readonly Thread[]
  hasDraft: boolean
  hasCoordinator: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  kb?: RowKeyboard
  cursorFocused?: boolean
}) {
  const t = useTheme()
  const { hover, bind } = useHover()
  const menu = useContextMenu()
  const { renderer } = useGpuix()
  const headerRef = useRef<PublicInstance | null>(null)
  const g = useGlass()
  const renameRequested = useRenamingProject(project.id)
  // The field stays open with the typed name while saving and after a failure,
  // so it can be corrected or retried in place; success and Escape close it.
  const rename = useInlineRename({
    open: renameRequested,
    identity: project.id,
    current: () => project.name,
    normalize: renamedProject,
    save: (next) => renameProject(project.id, next),
    onFailure: (e) => toastProblem(e, { action: 'rename the project', projectId: project.id }),
    onOpenChange: (open) => { if (!open) stopProjectRename(project.id) },
  })
  const renaming = renameRequested || rename.open
  useSidebarRowLease(renaming)
  const renameInput = useRef<PublicInstance | null>(null)
  const renameEditMenu = useEditMenu({ value: rename.draft, disabled: rename.saving, testId: `rename-project-${project.id}`, elementId: () => renameInput.current?.id ?? null, focus: () => { if (renameInput.current) renderer?.focusElement?.(renameInput.current.id) } })
  // A cut-off project name shows in full on hover or keyboard focus; a name that fits shows no
  // tooltip. Measured against a hidden full-width copy when the heading is hovered or focused,
  // before the tooltip delay elapses. The row's aria-label always carries the full name.
  const nameBoxRef = useRef<PublicInstance | null>(null)
  const nameFullRef = useRef<PublicInstance | null>(null)
  const [nameTruncated, setNameTruncated] = useState(false)
  const [namePressed, setNamePressed] = useState(false)
  const rowFocus = useRowFocus(kb, project.id, {
    active: !renaming,
    rename: () => startProjectRename(project.id),
    menu: () => { const b = headerRef.current ? renderer?.getElementBounds?.(headerRef.current.id) : null; menu.openAt(b?.x ?? 0, (b?.y ?? 0) + (b?.height ?? 0)) },
  }, cursorFocused)
  useEffect(() => {
    if (!hover && !rowFocus.focused) return
    const box = nameBoxRef.current ? renderer?.getElementBounds?.(nameBoxRef.current.id)?.width : undefined
    const full = nameFullRef.current ? renderer?.getElementBounds?.(nameFullRef.current.id)?.width : undefined
    setNameTruncated(nameIsTruncated(box, full))
  }, [hover, rowFocus.focused, project.name, renderer])
  const group = isGroupProject(project)
  const [fileOver, setFileOver] = useState(false)
  const fill = ink(t, fileOver ? 0.16 : active ? 0.09 : hover ? 0.075 : PROJECT_TINT)
  const editableFocus = useEditableFocusNote()
  const ownerRef = useKeyboardOwnerRef()
  const move = (offset: -1 | 1) => {
    const visible = getState()
      .projects.filter((p) => inCurrentSpace(p.id))
      .map((p) => p.id)
      .filter((id) => id !== FREE_CHAT_PROJECT_ID)
    const order = [...getNav().projectOrder.filter((id) => visible.includes(id)), ...visible.filter((id) => !getNav().projectOrder.includes(id)).sort((a, b) => nameOf(a).localeCompare(nameOf(b)))]
    const from = order.indexOf(project.id)
    const to = from + offset
    if (from < 0 || to < 0 || to >= order.length) return
    order.splice(from, 1)
    order.splice(to, 0, project.id)
    setNav({ projectOrder: order })
  }
  return (
    <div style={{ paddingTop: first ? 0 : 12, ...INSET }}>
      <div {...bind} style={{ position: 'relative' }}>
        <div
          testId={`project-${project.id}`}
          aria-label={group ? groupRowLabel(project.name, project.members?.length ?? 0) : project.name}
          ref={(el) => { headerRef.current = el; kb?.registerRef(project.id, el) }}
          {...rowFocus.props}
          onMouseDown={(e) => { if (!renaming) beginProjectDrag(project.id, e, renderer, (headerRef.current && renderer?.getElementBounds?.(headerRef.current.id)) || null) }}
          onMouseMove={trackProjectDrag}
          onMouseUp={endProjectPending}
          onMouseLeave={(e) => { if (!leftSource(e, renderer)) return; trackProjectDrag(e, true); endProjectPending() }}
          onAuxClick={(e) => { if (!renaming) menu.onAuxClick(e) }}
          onFileDragChange={(e) => setFileOver(hasDraft && !renaming && !!e.hovered)}
          onFileDrop={(e) => {
            setFileOver(false)
            if (!hasDraft || renaming) return
            if (dropFilesOnRow(`project:${project.id}`, e.paths) > 0) newThread(project.id)
          }}
          onClick={() => {
            if (renaming || consumeProjectDrag(project.id)) return
            if (active) toggleProject(project.id)
            else newThread(project.id)
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: iconGap,
            ...cardHeader(t, open),
            paddingLeft: rowIndent(0) - 1,
            paddingRight: actionInset(hasCoordinator ? 2 : 3) - 1,
            cursor: 'pointer',
            backgroundColor: fill,
            ...(fileOver || rowFocus.focused ? { boxShadow: focusRing(t) } : {}),
            ...pressRow(t, fill),
          }}
        >
          <div style={markSlot}><ProjectMark project={project} open={open} /></div>
          <div style={{ display: 'flex', alignItems: 'center', gap: iconGap, flexGrow: 1, minWidth: 0 }} onAuxClick={rename.open ? renameEditMenu.onAuxClick : undefined}>
            {rename.open ? (
              <input
                autoFocus
                value={rename.draft}
                readOnly={rename.saving}
                aria-label={PROJECT_RENAME_COPY.field}
                aria-invalid={rename.error ? true : undefined}
                onChange={(e) => rename.change(e.value ?? '')}
                onSubmit={() => void rename.submit()}
                onFocus={editableFocus.onFocus}
                onBlur={() => { editableFocus.onBlur(); if (!renameEditMenu.isOpen()) void rename.submit('blur') }}
                onKeyDown={(e) => { if (e.key === 'escape') rename.cancel() }}
                ref={(el) => { ownerRef(el); renameInput.current = el }} testId={`rename-project-${project.id}`}
                style={{ flexGrow: 1, minWidth: 0, height: 20, paddingLeft: 4, paddingRight: 4, borderRadius: 4, borderWidth: 1, borderColor: rename.error ? t.red : t.v('--ring'), backgroundColor: raisedFill(g, t.surface), color: t.text, fontSize: 14, ...(rename.saving ? { opacity: 0.65 } : {}) }}
              />
            ) : (
              <Tip
                label={project.name}
                side="right"
                sideOffset={6}
                disabled={!nameTruncated || namePressed}
                open={rowFocus.focused && nameTruncated && !namePressed ? true : undefined}
                rootStyle={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}
              >
                <div
                  ref={nameBoxRef}
                  onMouseDown={() => setNamePressed(true)}
                  onMouseUp={() => setNamePressed(false)}
                  onMouseLeave={() => setNamePressed(false)}
                  style={{ position: 'relative', flexGrow: 1, minWidth: 0, overflow: 'hidden' }}
                >
                  <Label color={t.text} weight={600} truncate>
                    {project.name}
                  </Label>
                  <div ref={nameFullRef} aria-hidden style={{ position: 'absolute', left: 0, top: 0, opacity: 0, pointerEvents: 'none' }}>
                    <Label color={t.text} weight={600}>{project.name}</Label>
                  </div>
                </div>
              </Tip>
            )}
            {group && !renaming && <RepoBadge project={project} emphasized={active || hover} />}
            {hasDraft && !renaming && <DraftMarker />}
          </div>
          {!renaming && collapsedThreads && <CollapsedStatus threads={collapsedThreads} />}
        </div>
        <ProjectActions id={project.id} hasCoordinator={hasCoordinator} open={open} hover={hover} />
        {renameEditMenu.menu}
      </div>
      {menu.at && (
        <ContextMenu at={menu.at} onClose={menu.close} testId="project-menu">
          <MenuItem id="new" icon={N.newThread} motion="newThread" label="New thread" onSelect={() => newThread(project.id)} />
          <MenuItem id="resume" icon={N.resume} motion="resume" label="Resume session" onSelect={() => {
            const { machineFilter } = getNav()
            openSessionScope(project.id, machineFilter && machinesOfProject(project.id).includes(machineFilter) ? machineFilter : undefined)
          }} />
          <MenuItem id="rename" testId="project-menu-rename" icon={A.rename} motion="rename" label={PROJECT_RENAME_COPY.menu} onSelect={() => startProjectRename(project.id)} />
          {group && <MenuItem id="repositories" testId="project-menu-repositories" icon={A.repositories} motion="repositories" label={GROUP_COPY.repositoriesMenuItem} onSelect={() => showDialog({ kind: 'repositories', projectId: project.id })} />}
          {supportsProjectRoots(projectClientOrNull(project.id)?.info?.features) && project.id !== FREE_CHAT_PROJECT_ID && <MenuItem id="folders" testId="project-menu-folders" icon={N.folderAdd} motion="folderAdd" label="Add projects or folders…" onSelect={() => showDialog({ kind: 'folders', projectId: project.id })} />}
          {(canMoveUp || canMoveDown) && (
            <>
              <MenuSeparator />
              <MenuItem id="up" icon={A.moveUp} motion="moveUp" label="Move up" disabled={!canMoveUp} onSelect={() => move(-1)} />
              <MenuItem id="down" icon={A.moveDown} motion="moveDown" label="Move down" disabled={!canMoveDown} onSelect={() => move(1)} />
            </>
          )}
          <MoveToSpaceMenu project={project} />
          {canProvision(project.id) && <MenuItem id="provision" testId="project-menu-provision" icon={N.server} motion="provision" label={PROVISION_COPY.menu} onSelect={() => showDialog({ kind: 'provision', projectId: project.id })} />}
          <MenuSeparator />
          <MenuItem
            id="remove"
            icon={N.removeProject}
            motion="removeProject"
            label="Remove project"
            destructive
            onSelect={() => void removeProject(project.id).catch((e) => toastProblem(e, { action: 'remove the project', projectId: project.id }))}
          />
        </ContextMenu>
      )}
    </div>
  )
})

const nameOf = (id: string) => getState().projects.find((p) => p.id === id)?.name ?? id

type SectionRow = Extract<Row, { kind: 'section' }>
const sectionNames = { pinned: 'Pinned', active: 'Active', working: 'Working', snoozed: 'Snoozed', settled: 'Settled' }

export function toggleActivitySection({ section, open }: SectionRow) {
  markDisclosure()
  setNav(s => ({ activityCollapsed: { ...s.activityCollapsed, [section]: open } }))
}

export function ActivityHeader({ row, kb, cursorFocused }: { row: SectionRow; kb?: RowKeyboard; cursorFocused: boolean }) {
  const t = useTheme()
  const focus = useRowFocus(kb, row.key, {}, cursorFocused)
  const label = sectionNames[row.section]
  const { hover, bind } = useHover()
  const dim = row.section === 'settled' && !hover && !focus.focused
  const fill = ink(t, hover ? 0.075 : dim ? 0.02 : PROJECT_TINT)
  return (
    <div style={{ paddingTop: row.first ? 0 : 12, ...INSET }}>
      <div {...bind} testId={`activity-${row.section}`} role="button" aria-expanded={row.open} aria-label={`${row.open ? 'Collapse' : 'Expand'} ${label}, ${row.count}`}
        ref={el => kb?.registerRef(row.key, el)} {...focus.props} onClick={() => toggleActivitySection(row)}
        style={{ ...cardHeader(t, row.open), paddingLeft: 7, paddingRight: 10, gap: iconGap, display: 'flex', alignItems: 'center', cursor: 'pointer', backgroundColor: fill, ...pressRow(t, fill), ...(focus.focused ? { boxShadow: focusRing(t) } : {}) }}>
        <div style={markSlot}><Chevron open={row.open} size={14} color={dim ? settledInk(t) : t.textSecondary} /></div>
        <Label weight={600} color={dim ? settledInk(t) : t.text} style={{ flexGrow: 1 }}>{label}</Label>
        <Label size={12} color={dim ? settledInk(t) : t.textSecondary}>{String(row.count)}</Label>
      </div>
    </div>
  )
}

type SettleAction = { label: string; icon: string; motion: 'settle' | 'reopen'; run: () => void }

// ---- thread rows ----

/** A thread's tags on its row (#307): one quiet chip, then "+N" for the rest.
 *  One chip and a "+N" for the rest: the chip keeps its width and the title
 *  truncates, so a tagged row never breaks its 28px line. Pressing the
 *  chip filters the sidebar to that tag (on mouse-down: a nested click
 *  inside the row never arrives, the row's own click opens the thread);
 *  pressing it again clears the filter. */
function TagChips({ thread }: { thread: Thread }) {
  const t = useTheme()
  const filterTag = useNav((s) => s.filter.tag)
  const tags = thread.tags ?? []
  if (!tags.length) return null
  const shown = tags.slice(0, 1)
  const chip = (label: string, tag: string | null) => (
    <div
      key={label}
      testId={tag ? `tag-chip-${thread.id}-${tag}` : `tag-more-${thread.id}`}
      role={tag ? 'button' : undefined}
      aria-label={tag ? `Filter by tag ${tag}` : `${tags.length - shown.length} more tags: ${tags.slice(shown.length).join(', ')}`}
      onMouseDown={tag ? (e) => { (e as { stopPropagation?: () => void }).stopPropagation?.(); setNav({ filter: { ...getNav().filter, tag: filterTag === tag ? null : tag } }) } : undefined}
      style={{
        display: 'flex', alignItems: 'center', height: 16, paddingLeft: 6, paddingRight: 6, borderRadius: 999,
        flexShrink: 0, minWidth: 0, maxWidth: 80,
        backgroundColor: filterTag === tag && tag ? ink(t, 0.16) : ink(t, 0.07),
        ...(tag ? { cursor: 'pointer', hover: { backgroundColor: ink(t, 0.14) } } : {}),
      }}
    >
      <Label color={ink(t, 0.72)} size={11} weight={500} truncate style={{ minWidth: 0, pointerEvents: 'none' }}>{label}</Label>
    </div>
  )
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, minWidth: 0 }}>
      {shown.map((tag) => chip(tag, tag))}
      {tags.length > shown.length && chip(`+${tags.length - shown.length}`, null)}
    </div>
  )
}

/**
 * "Compare 1 of 3" with tabular digits: GPUIX text has no font-variant-numeric, so each digit
 * sits in a fixed cell (the Elapsed pattern) and the run number pads to the total's digit
 * count. Every row of a set then reserves the same label width, so identical titles truncate
 * identically; the label itself never truncates, since it tells same-title runs apart.
 */
function CompareLabel({ label, color, testId }: { label: string; color: string; testId: string }) {
  const match = label.match(/^Compare (\d+) of (\d+)$/)
  if (!match) return <div testId={testId} style={{ display: 'flex', flexShrink: 0 }}><Label color={color} size={11}>{label}</Label></div>
  const [, index, total] = match as unknown as [string, string, string]
  const digits = (text: string, pad: number) => (
    <>
      {Array.from({ length: pad }, (_, i) => <div key={`pad-${i}`} style={{ width: 7, flexShrink: 0 }} />)}
      {[...text].map((digit, i) => (
        <div key={i} style={{ display: 'flex', justifyContent: 'center', width: 7, flexShrink: 0 }}>
          <Label color={color} size={11}>{digit}</Label>
        </div>
      ))}
    </>
  )
  return (
    <div testId={testId} style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
      <Label color={color} size={11} style={{ flexShrink: 0 }}>{'Compare '}</Label>
      {digits(index, total.length - index.length)}
      <Label color={color} size={11} style={{ flexShrink: 0 }}>{' of '}</Label>
      {digits(total, 0)}
    </div>
  )
}

export const ThreadRow = memo(function ThreadRow({
  thread,
  depth,
  childCount,
  childrenOpen,
  nested,
  activityProject,
  activityProjectName,
  settle,
  compareLabel,
  last = false,
  rails = 0,
  selected,
  unread,
  hasDraft,
  revealed = false,
  onToggleChildren,
  kb,
  cursorFocused,
}: {
  thread: Thread
  depth: number
  childCount: number
  childrenOpen: boolean
  nested: boolean
  activityProject?: Project | null
  activityProjectName?: string
  settle?: 'settle' | 'reopen'
  compareLabel?: string
  last?: boolean
  rails?: number
  selected: boolean
  unread: boolean
  hasDraft: boolean
  /** The brief outline after Show current thread lands on this row. */
  revealed?: boolean
  onToggleChildren: (id: string, open: boolean) => void
  kb?: RowKeyboard
  cursorFocused?: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  const { hover, bind } = useHover()
  const menu = useContextMenu()
  const editableFocus = useEditableFocusNote()
  const ownerRef = useKeyboardOwnerRef()
  // Same keep-open-until-settled rename as the project row above.
  const rename = useInlineRename({
    identity: thread.id,
    current: () => thread.title,
    save: (next) => updateThread(thread.id, { title: next }, thread as StateThread),
    onFailure: (e) => toastProblem(e, { action: 'rename the thread', projectId: thread.project_id }),
  })
  const renaming = rename.open
  const [tagging, setTagging] = useState(false)
  const [tagText, setTagText] = useState('')
  useSidebarRowLease(renaming || tagging)
  const { renderer } = useGpuix()
  const fieldInput = useRef<PublicInstance | null>(null)
  const focusField = () => { if (fieldInput.current) renderer?.focusElement?.(fieldInput.current.id) }
  const renameEditMenu = useEditMenu({ value: rename.draft, disabled: rename.saving, testId: `rename-${thread.id}`, elementId: () => fieldInput.current?.id ?? null, focus: focusField })
  const tagsEditMenu = useEditMenu({ value: tagText, testId: `tags-${thread.id}`, elementId: () => fieldInput.current?.id ?? null, focus: focusField })
  // A row hovered for a moment fetches its thread's first page, so the click draws it at once (#248).
  useEffect(() => {
    if (!hover) return
    const timer = setTimeout(() => prefetchThread(thread.id, (thread as StateThread).machineId), PREFETCH_HOVER_MS)
    return () => clearTimeout(timer)
  }, [hover, thread.id])
  const remote = thread as StateThread
  const machines = useContext(SidebarMachines)
  const wide = useContext(SidebarWide)
  const machineName = remote.machineId ? machines?.get(remote.machineId) : undefined
  const machineGlyph = machineName && remote.machineId && activityProject === undefined ? glyphOfMachine(remote.machineId) : undefined
  const rowRef = useRef<PublicInstance | null>(null)
  const startTagging = () => { setTagText(formatThreadTags(thread.tags)); setTagging(true) }
  const rowFocus = useRowFocus(kb, thread.id, {
    active: !renaming && !tagging,
    rename: rename.begin,
    tags: startTagging,
    menu: () => { const b = rowRef.current ? renderer?.getElementBounds?.(rowRef.current.id) : null; menu.openAt(b?.x ?? 0, (b?.y ?? 0) + (b?.height ?? 0)) },
  }, cursorFocused)
  // F2 after re-clicking the open thread: focus is in the composer, so the
  // window shortcut opens this row's rename through the registry (#771).
  useEffect(() => registerThreadRename(thread.id, () => { if (renaming || tagging) return false; rename.begin(); return true }), [thread.id, renaming, tagging, rename.begin])
  const activity = useNav((s) => s.activity[thread.id])
  // Unseen personal mentions in this group (#443): a quiet `@` on the row itself,
  // apart from the unread dot; it stays until the mention is seen or dismissed.
  const mentionCount = useNav((s) => s.mentionReminders.reduce((n, r) => n + (r.group_id === thread.id ? 1 : 0), 0))
  const badge = pendingBadge(thread.status, useNav((s) => s.pending[thread.id]))
  const problem = threadHasProblem(thread)
  const snoozed = isSnoozed(thread)
  const wakeText = snoozed ? wakeLabel(thread) : undefined
  // The latest turn's recap (#178), only while the thread needs attention for it: unseen, failed or waiting.
  // The pending badge, the snooze wake time, damage and a running turn each name the state already, so they win.
  const recapLine = visibleTurnRecap(thread.recap ?? undefined, unread || !!badge || thread.status === 'failed', !!badge || snoozed || problem || thread.status === 'running' || activity === 'working')
  const cue = rowAttentionCue({ badge, snoozed, wakeText, recap: thread.recap ?? undefined, recapLine, compareLabel })
  // A pending next-turn pick (#496) reads beside the title, quiet like a tag;
  // the provider mark already names what the thread runs now.
  const nextTurn = nextTurnListLabel(thread)
  const statusLabel = threadStatusLabel(badge ? 'awaiting-approval' : thread.status, activity, unread, thread.pinned, badge, problem)
  // Spoken once: a shown recap already says Failed or that the turn finished unseen.
  const spokenStatus = recapLine && (statusLabel === 'Failed' || statusLabel === 'Unread') ? (thread.pinned ? 'Pinned' : null) : statusLabel
  const hasGlyph = thread.status !== 'idle' || problem || !!activity || unread || !!badge
  const activityView = activityProject !== undefined
  const dim = settle === 'reopen' && !selected && !hover && !rowFocus.focused && !renaming
  const secondary = dim ? settledInk(t) : t.textSecondary
  const settleAction = settle && {
    label: settle === 'settle' ? 'Settle thread' : 'Reopen thread',
    icon: settle === 'settle' ? N.circleCheck : N.backToParent,
    motion: settle === 'settle' ? 'settle' as const : 'reopen' as const,
    run: () => void setThreadSettled(remote, settle === 'settle').catch(e => toastProblem(e, { action: `${settle} the thread`, projectId: thread.project_id })),
  }
  const [fileOver, setFileOver] = useState(false)
  const [pressed, setPressed] = useState(false)
  const reveal = hover && !renaming && !tagging
  const revealing = (hover || rowFocus.focused) && !renaming && !tagging
  const subtitleMode = activitySubtitleMode({ hasCue: !!cue, revealing, wide })
  const peekEligible = shouldShowThreadPeek({
    title: thread.title || 'Untitled',
    swapped: activityView && !!cue && !wide,
    fullStatus: cue?.full ?? (problem ? statusLabel : null),
    hasWorktree: !!thread.worktree,
    hasMachine: !!machineName,
    hasDraft,
    tagCount: thread.tags?.length ?? 0,
    hasCompare: !!compareLabel,
    mentionCount,
  })
  const showToggle = childCount > 0 && (depth > 0 || hover)
  const fill = fileOver ? accentActive(t) : selected ? accentActive(t) : reveal ? accent(t) : undefined
  const pendingPop = usePopOnChange(!!badge)
  const wasRevealed = useWasRevealed(reveal)
  const tree = useRowTree({ depth, last, rails, open: nested && childrenOpen && childCount > 0, toggle: childCount > 0, anchor: 16 })
  const commitTags = () => {
    setTagging(false)
    const next = parseThreadTags(tagText)
    if (formatThreadTags(next) !== formatThreadTags(thread.tags))
      void updateThread(thread.id, { tags: next }, remote).catch((e) => toastProblem(e, { action: 'tag the thread', projectId: thread.project_id }))
  }
  // Keep Activity View's trailing reserve matched between resting (time + glyph) and
  // hover (Pin + Settle/Wake) so hovering never shifts or squeezes the title.
  const activityActionWidth = actionInset(settleAction || snoozed ? 2 : 1)
  // Reserve 40 px for the time, right inset and title gap, plus 20 for the optional glyph.
  const trailingPad = activityView
    ? Math.max(activityActionWidth, hasGlyph || thread.pinned ? 60 : 40)
    : (reveal ? actionInset(2) : hasGlyph || thread.pinned ? 28 : 8)
  const showProjectLineCue = !activityView && !renaming && !tagging && !!cue
  const showProjectLineExtras = !activityView && !renaming && !tagging && (wide || !cue)
  return (
    <div style={{ position: 'relative', paddingTop: 2, ...INSET }}>
      <div
        onMouseEnter={bind.onMouseEnter}
        onMouseLeave={() => { setPressed(false); bind.onMouseLeave() }}
        style={{
          position: 'relative',
          borderRadius: 8,
          backgroundColor: fill,
          ...(fileOver || rowFocus.focused || revealed ? { boxShadow: focusRing(t) } : {}),
          ...(remote.offline ? { opacity: 0.5 } : {}),
        }}
      >
        <div
          testId={`thread-${thread.id}`}
          ref={(el) => { rowRef.current = el; kb?.registerRef(thread.id, el) }}
          {...rowFocus.props}
          aria-label={[activityView && machineName ? `${thread.title || 'Untitled'}, ${activityProjectName ?? activityProject?.name ?? 'Free chat'}, remote machine: ${machineName}` : thread.title || 'Untitled', compareLabel ?? '', recapLine ?? '', snoozed ? `Snoozed ${wakeText}` : '', mentionCount > 0 ? `${mentionCount} mention${mentionCount === 1 ? '' : 's'} of you` : '', nextTurn ?? ''].filter(Boolean).join(', ')}
          aria-description={spokenStatus ?? undefined}
          onMouseDown={e => { setPressed(true); noteThreadRowPress(thread.id, !e.modifiers?.cmd && !e.modifiers?.ctrl && !e.modifiers?.shift && !e.modifiers?.alt); beginThreadDrag(thread.id, e, () => renderer?.clearSelection?.(), { title: thread.title || 'Untitled', kind: thread.provider.kind, bounds: () => (rowRef.current ? renderer?.getElementBounds?.(rowRef.current.id) : null) ?? null }); }}
          onMouseMove={trackThreadDrag}
          onMouseUp={() => { setPressed(false); finishSplitDrag() }}
          onAuxClick={(e) => { if (!renaming && !tagging) menu.onAuxClick(e) }}
          onFileDragChange={(e) => setFileOver(!renaming && !tagging && !!e.hovered)}
          onFileDrop={(e) => {
            setFileOver(false)
            if (renaming || tagging) return
            if (dropFilesOnRow(`thread:${thread.id}`, e.paths) > 0) openThread(thread.id)
          }}
          onClick={e => {
            if (consumeThreadDrag(thread.id) || renaming || tagging) return
            if (e.clickCount === 2) rename.begin()
            else openThread(thread.id)
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: iconGap,
            height: activityView ? 46 : 28,
            paddingBottom: activityView ? 18 : 0,
            position: 'relative',
            paddingLeft: rowIndent(depth),
            borderRadius: 8,
            overflow: 'hidden',
            cursor: 'pointer',
            userSelect: 'none',
            ...pressRow(t, fill ?? accent(t)),
          }}
        >
          <div style={dim ? { ...markSlot, opacity: 0.6 } : markSlot}>
            {!(showToggle && depth === 0) && (thread.coordinator_project_id
              ? <CoordinatorMark />
              : <ProviderMark kind={thread.provider.kind} size={12} />)}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: iconGap, flexGrow: 1, minWidth: 0 }} onAuxClick={renaming ? renameEditMenu.onAuxClick : tagging ? tagsEditMenu.onAuxClick : undefined}>
            {tagging ? (
              <input
                autoFocus
                value={tagText}
                placeholder="urgent, waiting"
                aria-label={`Tags for ${thread.title || 'Untitled'}, comma separated`}
                onChange={(e) => setTagText(e.value ?? '')}
                onSubmit={commitTags}
                onFocus={editableFocus.onFocus}
                onBlur={() => { editableFocus.onBlur(); if (!tagsEditMenu.isOpen()) commitTags() }}
                onKeyDown={(e) => {
                  if (e.key === 'escape') setTagging(false)
                }}
                ref={(el) => { ownerRef(el); fieldInput.current = el }} testId={`tags-${thread.id}`}
                style={{ flexGrow: 1, minWidth: 0, height: 20, paddingLeft: 4, paddingRight: 4, borderRadius: 4, borderWidth: 1, borderColor: t.v('--ring'), backgroundColor: raisedFill(g, t.surface), color: t.text, fontSize: 13 }}
              />
            ) : renaming ? (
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
                ref={(el) => { ownerRef(el); fieldInput.current = el }} testId={`rename-${thread.id}`}
                style={{ flexGrow: 1, minWidth: 0, height: 20, paddingLeft: 4, paddingRight: 4, borderRadius: 4, borderWidth: 1, borderColor: rename.error ? t.red : t.v('--ring'), backgroundColor: raisedFill(g, t.surface), color: t.text, fontSize: 14, ...(rename.saving ? { opacity: 0.65 } : {}) }}
              />
            ) : thread.coordinator_project_id ? (
              <>
                <Label color={dim ? secondary : selected || hover ? t.text : ink(t, 0.8)} truncate>Coordinator</Label>
                <ProviderMark kind={thread.provider.kind} size={12} />
              </>
            ) : (
              <TitleSwap text={thread.title || 'Untitled'}>
                <MarqueeLabel hover={hover} text={thread.title || 'Untitled'} color={dim ? secondary : selected ? t.text : resting(t)} />
              </TitleSwap>
            )}
            {showProjectLineExtras && hasDraft && <DraftMarker />}
            {!activityView && !renaming && !tagging && mentionCount > 0 && (wide || !cue) && (
              <div testId={`mention-hint-${thread.id}`} style={{ flexShrink: 0 }}>
                <Label color={t.link} size={11} weight={600}>{mentionCount > 1 ? `@${mentionCount}` : '@'}</Label>
              </div>
            )}
            {showProjectLineExtras && <TagChips thread={thread} />}
            {showProjectLineExtras && nextTurn && (
              <Label color={secondary} size={11} truncate style={{ flexShrink: 0, maxWidth: wide ? 140 : 96, minWidth: 0 }}>
                {nextTurn}
              </Label>
            )}
            {showProjectLineCue && cue && (
              cue.kind === 'compare' && compareLabel ? (
                <CompareLabel label={compareLabel} color={secondary} testId={`compare-label-${thread.id}`} />
              ) : (
                <Label
                  color={cueInk(cue.tone, t, secondary)}
                  size={11}
                  weight={cue.tone === 'warning' || cue.tone === 'done' || cue.tone === 'failed' ? 500 : 400}
                  truncate
                  style={{ flexShrink: 0, maxWidth: wide ? '45%' : 72, minWidth: 0 }}
                  paintAnimation={cue.kind === 'badge' && pendingPop ? popAnimation() : undefined}
                >
                  {wide ? cue.text : cue.compact}
                </Label>
              )
            )}
          </div>
          {showProjectLineExtras && thread.worktree && <WorktreeMarker branch={thread.worktree.branch} />}
          {showProjectLineExtras && machineGlyph && <MachineBadge glyph={machineGlyph} name={machineName} testId={`machine-${thread.id}`} />}
          <PadTween width={trailingPad} cancelGap={iconGap} />
          {activityView && (
            <div style={{ position: 'absolute', left: labelInset, right: 8, top: 24, height: 18, display: 'flex', alignItems: 'center', gap: iconGap }}>
              {activityProject && <div style={{ ...markSlot, opacity: dim ? 0.55 : 1 }}><ProjectMark project={activityProject} open={false} sticky /></div>}
              {subtitleMode === 'both' && cue ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: iconGap, flexGrow: 1, minWidth: 0, height: 18 }}>
                  <Label color={secondary} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                    {activityProjectName ?? activityProject?.name ?? 'Free chat'}
                  </Label>
                  {machineName && (
                    <Tip label={`Remote machine: ${machineName}`} side="right" size={18}>
                      <div testId={`machine-${thread.id}`} aria-label={`Remote machine: ${machineName}`}
                        style={{ display: 'flex', alignItems: 'center', height: 18, gap: iconGap, maxWidth: 80 }}>
                        <Icon source={N.server} size={14} color={secondary} />
                        <Label color={secondary} size={12} weight={500} truncate style={{ pointerEvents: 'none' }}>{machineName}</Label>
                      </div>
                    </Tip>
                  )}
                  {!renaming && !tagging && <TagChips thread={thread} />}
                  {mentionCount > 0 && !renaming && !tagging && (
                    <div testId={`mention-hint-${thread.id}`} style={{ flexShrink: 0 }}>
                      <Label color={t.link} size={11} weight={600}>{mentionCount > 1 ? `@${mentionCount}` : '@'}</Label>
                    </div>
                  )}
                  <Label
                    color={cueInk(cue.tone, t, secondary)}
                    size={11}
                    weight={cue.tone === 'warning' ? 500 : 400}
                    truncate
                    style={{ flexShrink: 0, maxWidth: 132, minWidth: 0 }}
                    paintAnimation={cue.kind === 'badge' && pendingPop ? popAnimation() : undefined}
                  >
                    {machineName && (thread.tags?.length ?? 0) > 0 ? cue.compact : cue.text}
                  </Label>
                  {hasDraft && !renaming && !tagging && <DraftMarker compact side="right" />}
                  {thread.worktree && <WorktreeMarker branch={thread.worktree.branch} side="right" />}
                </div>
              ) : cue ? (
                <SubtitleSwap
                  showSecondary={subtitleMode === 'project'}
                  primary={(
                    <>
                      <Label
                        color={cueInk(cue.tone, t, secondary)}
                        size={12}
                        weight={cue.tone === 'warning' ? 500 : 400}
                        truncate
                        style={{ flexGrow: 1, minWidth: 0 }}
                        paintAnimation={cue.kind === 'badge' && pendingPop ? popAnimation() : undefined}
                      >
                        {cue.text}
                      </Label>
                      {mentionCount > 0 && !renaming && !tagging && (
                        <div testId={`mention-hint-${thread.id}`} style={{ flexShrink: 0 }}>
                          <Label color={t.link} size={11} weight={600}>{mentionCount > 1 ? `@${mentionCount}` : '@'}</Label>
                        </div>
                      )}
                      {!renaming && !tagging && cue.kind !== 'recap' && <TagChips thread={thread} />}
                      {hasDraft && !renaming && !tagging && <DraftMarker compact side="right" />}
                      {thread.worktree && <WorktreeMarker branch={thread.worktree.branch} side="right" />}
                    </>
                  )}
                  secondary={(
                    <>
                      <Label color={ink(t, 0.88)} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                        {activityProjectName ?? activityProject?.name ?? 'Free chat'}
                      </Label>
                      {!renaming && !tagging && <TagChips thread={thread} />}
                      {mentionCount > 0 && !renaming && !tagging && (
                        <div testId={`mention-hint-${thread.id}`} style={{ flexShrink: 0 }}>
                          <Label color={t.link} size={11} weight={600}>{mentionCount > 1 ? `@${mentionCount}` : '@'}</Label>
                        </div>
                      )}
                      {machineName && (
                        <Tip label={`Remote machine: ${machineName}`} side="right" size={18}>
                          <div testId={`machine-${thread.id}`} aria-label={`Remote machine: ${machineName}`}
                            style={{ display: 'flex', alignItems: 'center', height: 18, gap: iconGap, maxWidth: 80 }}>
                            <Icon source={N.server} size={14} color={secondary} />
                            <Label color={secondary} size={12} weight={500} truncate style={{ pointerEvents: 'none' }}>{machineName}</Label>
                          </div>
                        </Tip>
                      )}
                      {hasDraft && !renaming && !tagging && <DraftMarker compact side="right" />}
                      {thread.worktree && <WorktreeMarker branch={thread.worktree.branch} side="right" />}
                    </>
                  )}
                />
              ) : (
                <div style={{ display: 'flex', alignItems: 'center', gap: iconGap, flexGrow: 1, minWidth: 0, height: 18 }}>
                  <Label color={secondary} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                    {activityProjectName ?? activityProject?.name ?? 'Free chat'}
                  </Label>
                  {!renaming && !tagging && <TagChips thread={thread} />}
                  {mentionCount > 0 && !renaming && !tagging && (
                    <div testId={`mention-hint-${thread.id}`} style={{ flexShrink: 0 }}>
                      <Label color={t.link} size={11} weight={600}>{mentionCount > 1 ? `@${mentionCount}` : '@'}</Label>
                    </div>
                  )}
                  {machineName && (
                    <Tip label={`Remote machine: ${machineName}`} side="right" size={18}>
                      <div testId={`machine-${thread.id}`} aria-label={`Remote machine: ${machineName}`}
                        style={{ display: 'flex', alignItems: 'center', height: 18, gap: iconGap, maxWidth: 80 }}>
                        <Icon source={N.server} size={14} color={secondary} />
                        <Label color={secondary} size={12} weight={500} truncate style={{ pointerEvents: 'none' }}>{machineName}</Label>
                      </div>
                    </Tip>
                  )}
                  {hasDraft && !renaming && !tagging && <DraftMarker compact side="right" />}
                  {thread.worktree && <WorktreeMarker branch={thread.worktree.branch} side="right" />}
                </div>
              )}
            </div>
          )}
        </div>
        {showToggle && (
          <ChildToggle
            depth={depth}
            open={childrenOpen}
            onToggle={() => onToggleChildren(thread.id, !childrenOpen)}

            testId={`children-${thread.id}`}
            label={`${childrenOpen ? 'Collapse' : 'Expand'} ${childCount} nested ${childCount === 1 ? 'thread' : 'threads'} of ${thread.title || 'Untitled'}`}
          />
        )}
        {/* The resting time + glyph and the hover actions share the row's right edge: they crossfade in place over the same footprint
            so hovering never shifts or squeezes the title. The glyph box stays mounted so a status change cross-swaps (`StatusGlyph`). */}
        {!reveal && (
          <div style={{ position: 'absolute', top: 0, bottom: activityView ? 18 : 0, right: 6, display: 'flex', alignItems: 'center', pointerEvents: 'none' }}>
            <FadeBack play={wasRevealed} style={{ gap: 5 }}>
              {activityView && (
                <Label color={secondary} size={12} style={{ flexShrink: 0 }}>{relativeTime(thread.updated_at)}</Label>
              )}
              {(hasGlyph || thread.pinned) && (
                <div style={{ width: 15, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <StatusGlyph status={badge ? 'awaiting-approval' : thread.status} activity={activity} unread={unread} pinned={thread.pinned} badge={badge} problem={problem} tipOpen={rowFocus.focused && !peekEligible ? true : undefined} />
                </div>
              )}
            </FadeBack>
          </div>
        )}
        <div style={{ ...TRAILING, bottom: activityView ? 18 : 0 }}>
          <Reveal show={reveal}>
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <SidebarIconButton
                icon={thread.pinned ? N.pinFilled : N.pin}
                motion="pin"
                size="sm"
                glyph={15}
                label={thread.pinned ? 'Unpin' : 'Pin'}
                tooltip={thread.pinned ? 'Unpin' : 'Pin'}
                testId={`pin-${thread.id}`}
                onClick={() => void togglePin(thread).catch((e) => toastProblem(e, { action: thread.pinned ? 'unpin the thread' : 'pin the thread', projectId: thread.project_id }))}
              />
              {snoozed ? (
                <SidebarIconButton icon={N.wake} motion="wake" size="sm" glyph={15} label="Wake" tooltip="Wake" testId={`wake-${thread.id}`}
                  onClick={() => void wakeThread(thread).catch((e) => toastProblem(e, { action: 'wake the thread', projectId: thread.project_id }))} />
              ) : settleAction ? (
                <SidebarIconButton icon={settleAction.icon} motion={settleAction.motion} size="sm" glyph={15} label={settleAction.label} tooltip={settleAction.label} testId={`${settle}-${thread.id}`} onClick={settleAction.run} />
              ) : !activityView && (
                <SidebarIconButton icon={N.archive} motion="archive" size="sm" glyph={15} label="Archive" tooltip="Archive" testId={`archive-${thread.id}`}
                  onClick={() => void archiveThread(thread.id).catch((e) => toastProblem(e, { action: 'archive the thread', projectId: thread.project_id }))} />
              )}
            </div>
          </Reveal>
        </div>
      </div>
      {peekEligible && (
        <ThreadPeek
          active={revealing && !pressed && !menu.at}
          instant={rowFocus.focused && !hover}
          anchorRef={rowRef}
          title={thread.title || 'Untitled'}
          fullStatus={cue?.full ?? (problem ? statusLabel : null)}
          statusTone={cue?.tone ?? (problem ? 'failed' : undefined)}
          project={activityProject}
          projectName={activityProjectName}
          showProject={activityView}
          branch={thread.worktree?.branch}
          machineName={machineName}
          hasDraft={hasDraft}
          compareLabel={compareLabel}
          tags={thread.tags ?? []}
          mentionCount={mentionCount}
          testId={`thread-peek-${thread.id}`}
        />
      )}
      {nested && <TreeLines shape={tree} />}
      {renameEditMenu.menu}
      {tagsEditMenu.menu}
      {menu.at && (
        <ThreadRowContextMenu
          at={menu.at}
          thread={thread}
          remote={remote}
          unread={unread}
          settleAction={settleAction}
          onClose={menu.close}
          onRename={rename.begin}
          onTags={startTagging}
        />
      )}
    </div>
  )
})

function ThreadRowContextMenu({
  at,
  thread,
  remote,
  unread,
  settleAction,
  onClose,
  onRename,
  onTags,
}: {
  at: { x: number; y: number }
  thread: Thread
  remote: StateThread
  unread: boolean
  settleAction?: SettleAction
  onClose: () => void
  onRename: () => void
  onTags: () => void
}) {
  const pending = useNav((s) => s.pending)
  const newestMention = useNav((s) => s.mentionReminders.filter((r) => r.group_id === thread.id).sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq)[0])
  return (
    <ContextMenu at={at} onClose={onClose} testId="thread-menu">
      {newestMention && <MenuItem id="jump-mention" testId="thread-menu-jump-mention" icon={A.mentionJump} motion="mentionJump" label="Jump to mention" onSelect={() => jumpToMention(newestMention)} />}
      {newestMention && <MenuItem id="dismiss-mentions" testId="thread-menu-dismiss-mentions" icon={N.dismissMentions} motion="dismissMentions" label="Dismiss mentions" onSelect={() => dismissGroupMentionReminders(thread.id)} />}
      <MenuItem id="rename" icon={A.rename} motion="rename" label="Rename thread" onSelect={onRename} />
      <MenuItem id="tags" testId="thread-menu-tags" icon={A.tags} motion="tags" label="Tags…" shortcut="T" onSelect={onTags} />
      {settleAction && <MenuItem id="settlement" testId="thread-menu-settlement" label={settleAction.label} icon={settleAction.icon} motion={settleAction.motion} onSelect={settleAction.run} />}
      <MenuItem
        id="pin"
        icon={thread.pinned ? N.pinFilled : N.pin}
        motion="pin"
        label={thread.pinned ? 'Unpin' : 'Pin'}
        onSelect={() => void togglePin(thread)}
      />
      <SnoozeMenuItems thread={thread} />
      {canMarkUnread(thread, { pending }) && (
        <MenuItem
          id="mark-unread"
          testId="thread-menu-mark-unread"
          icon={N.markUnread}
          motion="markUnread"
          label="Mark unread"
          disabled={unread}
          onSelect={() => markThreadUnread(thread.id)}
        />
      )}
      {!thread.coordinator_project_id && (
        <MenuItem id="keep-out-of-older" testId="thread-menu-keep-out-of-older" icon={N.neverSettle} motion="neverSettle" label="Never auto-settle" checked={!!thread.keep_out_of_older} onSelect={() => void updateThread(thread.id, { keep_out_of_older: !thread.keep_out_of_older }, remote).catch((e) => toastProblem(e, { action: 'update the thread', projectId: thread.project_id }))} />
      )}
      <MenuItem id="copy-reference" testId="thread-menu-copy-reference" icon={A.copyReference} motion="copyReference" label="Copy reference" onSelect={() => copyText(threadCopyReference(thread, remote.machineId))} />
      <MenuItem id="export" testId="thread-menu-export" icon={N.download} motion="exportThread" label="Export thread…" onSelect={() => showDialog({ kind: 'export', threadId: thread.id, ...(remote.machineId ? { machineId: remote.machineId } : {}) })} />
      <MenuItem id="handoff" icon={N.handoff} motion="handoff" label="Hand off to another agent" onSelect={() => setNav({ handoff: { threadId: thread.id, target: null } })} />
      {!thread.coordinator_project_id && !thread.parent_thread_id && <MenuItem id="migrate" testId="thread-menu-migrate" icon={N.migrate} motion="migrateThread" label="Migrate to project…" onSelect={() => setNav({ migrate: { threadId: thread.id } })} />}
      {forkTargetsOf(remote).length > 0 && <MenuItem id="fork-machine" icon={N.forkMachine} motion="forkMachine" label="Fork to another machine…" onSelect={() => showDialog({ kind: 'fork', threadId: thread.id, ...(remote.machineId ? { machineId: remote.machineId } : {}) })} />}
      {!thread.moved && forkTargetsOf(remote).length > 0 && <MenuItem id="move-machine" icon={N.continueMachine} motion="continueMachine" label="Continue on another machine…" onSelect={() => showDialog({ kind: 'move', threadId: thread.id, ...(remote.machineId ? { machineId: remote.machineId } : {}) })} />}
      <MenuSeparator />
      <MenuItem id="right" icon={N.splitRight} motion="splitRight" label="Open to the right" disabled={!canOpenInSplit(thread.id, 'horizontal')} onSelect={() => { openThreadInSplit(thread.id, 'horizontal') }} />
      <MenuItem id="below" icon={N.splitDown} motion="splitDown" label="Open below" disabled={!canOpenInSplit(thread.id, 'vertical')} onSelect={() => { openThreadInSplit(thread.id, 'vertical') }} />
      <MenuSeparator />
      {thread.worktree && <MenuItem id="cleanup" icon={A.removeWorktree} motion="removeWorktree" label="Remove worktree…" onSelect={() => showDialog({ kind: 'worktree', threadId: thread.id, ...(remote.machineId ? { machineId: remote.machineId } : {}) })} />}
      {thread.worktree && <MenuItem id="branch" icon={N.branch} motion="branchInfo" label={thread.worktree.branch} disabled onSelect={() => {}} />}
      <MenuItem id="archive" icon={N.archive} motion="archive" label="Archive" destructive onSelect={() => void archiveThread(thread.id)} />
    </ContextMenu>
  )
}

/** Working, done, failed or stopped, for either kind of child (`rowPhase`). */
export function rowPhase(thread: Thread): SubagentPhase {
  if (thread.subagent) return subagentThreadPhase(thread)
  const { phase } = childState(thread)
  return phase === 'working' || phase === 'waiting' ? 'working' : phase === 'done' ? 'done' : phase === 'failed' ? 'failed' : 'stopped'
}

/** Indentation stops growing here; deeper rows keep the cap. */
const MAX_DEPTH = 3

/**
 * A subagent or delegated child nested under its parent. It shows while it
 * works and while it is open; when it finishes it holds its check for 600ms,
 * then leaves.
 */
export const ChildRow = memo(function ChildRow({
  thread: snapshot,
  depth,
  childCount,
  childrenOpen,
  last = false,
  rails = 0,
  selected,
  settled,
  revealed = false,
  onToggleChildren,
  kb,
  cursorFocused,
}: {
  thread: Thread
  depth: number
  childCount: number
  childrenOpen: boolean
  last?: boolean
  rails?: number
  selected: boolean
  settled?: boolean
  revealed?: boolean
  onToggleChildren: (id: string, open: boolean) => void
  kb?: RowKeyboard
  cursorFocused?: boolean
}) {
  const thread = useNav((s) => s.children[snapshot.id] ?? snapshot)
  const t = useTheme()
  const { hover, bind } = useHover()
  const menu = useContextMenu()
  const { renderer } = useGpuix()
  const rowRef = useRef<PublicInstance | null>(null)
  const rowFocus = useRowFocus(kb, thread.id, {
    menu: () => { const b = rowRef.current ? renderer?.getElementBounds?.(rowRef.current.id) : null; menu.openAt(b?.x ?? 0, (b?.y ?? 0) + (b?.height ?? 0)) },
  }, cursorFocused)
  const info = (thread.subagent ?? thread.delegation)!
  // A child another machine runs wears that machine's glyph, as a top-level thread row does.
  const machineId = (thread as StateThread).machineId
  const machines = useContext(SidebarMachines)
  const machineName = machineId ? machines?.get(machineId) : undefined
  const machineGlyph = machineName && machineId ? glyphOfMachine(machineId) : undefined
  const dim = settled && !hover && !selected && !rowFocus.focused
  const delegated = !thread.subagent
  const phase = rowPhase(thread)
  const working = phase === 'working'
  const level = Math.min(depth, MAX_DEPTH)
  const completedAt = info.completed_at ? Date.parse(info.completed_at) : NaN
  // The hold elapsed (or Dismiss was pressed): the row collapses, then is dismissed.
  // Viewing the row, or it working again, stops the leave.
  const [leaveAsked, setLeaveAsked] = useState(false)
  const canLeave = !working && !selected && childCount === 0
  const leaving = leaveAsked && canLeave
  useSidebarRowLease(canLeave)
  if (leaveAsked && !canLeave) setLeaveAsked(false)

  // A finished row that is not open holds its check, then leaves.
  useEffect(() => {
    if (!canLeave || leaveAsked) return
    const age = Number.isFinite(completedAt) ? Date.now() - completedAt : SUBAGENT_SIDEBAR_HOLD_MS
    const hold = Math.min(SUBAGENT_SIDEBAR_HOLD_MS, Math.max(0, SUBAGENT_SIDEBAR_HOLD_MS - age))
    const timer = setTimeout(() => setLeaveAsked(true), hold)
    return () => clearTimeout(timer)
  }, [canLeave, leaveAsked, completedAt, thread.id])

  const reveal = hover && canLeave && !leaving
  const badge = pendingBadge(thread.status, useNav((s) => s.pending[thread.id]))
  const pendingPop = usePopOnChange(!!badge)
  const wasRevealed = useWasRevealed(reveal)
  const tree = useRowTree({ depth: level, last, rails, open: childrenOpen && childCount > 0, toggle: childCount > 0, anchor: 17 })
  const body = (
    <div style={{ position: 'relative', paddingTop: 3, paddingBottom: 1, ...INSET }}>
      <div {...bind} style={{ position: 'relative' }}>
        <div
          testId={`child-${thread.id}`}
          ref={(el) => { rowRef.current = el; kb?.registerRef(thread.id, el) }}
          {...rowFocus.props}
          onMouseDown={e => { noteThreadRowPress(thread.id, !e.modifiers?.cmd && !e.modifiers?.ctrl && !e.modifiers?.shift && !e.modifiers?.alt); beginThreadDrag(thread.id, e, () => renderer?.clearSelection?.(), { title: thread.title || 'Untitled', kind: thread.provider.kind, bounds: () => (rowRef.current ? renderer?.getElementBounds?.(rowRef.current.id) : null) ?? null }); }}
          onMouseMove={trackThreadDrag}
          onMouseUp={finishSplitDrag}
          onAuxClick={menu.onAuxClick}
          onClick={() => { if (!consumeThreadDrag(thread.id)) openThread(thread.id, machineId) }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: iconGap,
            height: 28,
            paddingLeft: rowIndent(level),
            paddingRight: actionInset(1),
            borderRadius: 8,
            overflow: 'hidden',
            cursor: 'pointer',
            ...(selected ? { backgroundColor: accentActive(t) } : hover ? { backgroundColor: accent(t) } : {}),
            ...(rowFocus.focused || revealed ? { boxShadow: focusRing(t) } : {}),
            ...pressRow(t, selected ? accentActive(t) : accent(t)),
          }}
        >
          <div style={dim ? { ...markSlot, opacity: 0.6 } : markSlot}>
            <ProviderMark kind={thread.provider.kind} size={12} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: iconGap, flexGrow: 1, minWidth: 0 }}>
            {/* A little quieter than its parent, so the parent stays dominant. */}
            <MarqueeLabel hover={hover} text={thread.title || (delegated ? 'Agent' : 'Subagent')} color={dim ? settledInk(t) : selected ? t.text : ink(t, 0.82)} />
            {/* One trailing label, never squeezed out by a long title: the title truncates first. */}
            {badge && (
              <Label color={amberText(t)} size={10} weight={500} truncate style={{ flexShrink: 0, minWidth: 0 }} paintAnimation={pendingPop ? popAnimation() : undefined}>
                {badge}
              </Label>
            )}
          </div>
          {machineGlyph && <MachineBadge glyph={machineGlyph} name={machineName} testId={`machine-${thread.id}`} />}
        </div>
        {childCount > 0 && (
          <ChildToggle
            depth={level}
            open={childrenOpen}
            onToggle={() => onToggleChildren(thread.id, !childrenOpen)}

            testId={`children-${thread.id}`}
            label={`${childrenOpen ? 'Collapse' : 'Expand'} ${childCount} nested ${delegated ? 'agent' : 'subagent'}${childCount === 1 ? '' : 's'}`}
          />
        )}
        {/* No glyph while it works: its presence says so, and the parent shows the loader. */}
        {!reveal && !working && (
          <div style={{ position: 'absolute', top: 0, bottom: 0, right: 6, display: 'flex', alignItems: 'center', pointerEvents: 'none' }}>
            <FadeBack play={wasRevealed} style={{ width: 15 }} testId={`child-result-${thread.id}`}>
              {phase === 'failed' ? (
                <Icon source={N.statusFailed} size={12} color={t.red} />
              ) : phase === 'stopped' ? (
                <Icon source={N.stop} size={10} color={muted(t, 0.5)} />
              ) : (
                <Icon source={N.check} size={12} color={muted(t, 0.55)} />
              )}
            </FadeBack>
          </div>
        )}
        <div style={TRAILING}>
          <Reveal show={reveal}>
            <SidebarIconButton icon={A.dismissThread} motion="dismiss" size="sm" glyph={15} label="Dismiss" tooltip="Dismiss" onClick={() => setLeaveAsked(true)} />
          </Reveal>
        </div>
      </div>
      <TreeLines shape={tree} />
      {menu.at && (
        <ContextMenu at={menu.at} onClose={menu.close} testId="child-menu">
          <MenuItem id="open" label="Open" onSelect={() => openThread(thread.id, machineId)} />
          <MenuItem id="parent" icon={N.backToParent} motion="openParent" label="Open parent" onSelect={() => thread.parent_thread_id && openThread(thread.parent_thread_id, parentMachineOf(thread))} />
          {working && !delegated && thread.subagent?.capabilities?.stop !== false && (
            <MenuItem id="stop" icon={N.stop} motion="stop" label="Stop" onSelect={() => void callThread(thread.id, 'tasks.stop', { thread_id: thread.id }).catch((e) => toastProblem(e, { action: 'stop the agent', projectId: thread.project_id }))} />
          )}
          {canStopDelegation(thread) && (
            <MenuItem id="stop-delegated" icon={N.stop} motion="stop" label="Stop" onSelect={() => void callThread(thread.id, 'threads.interrupt', { thread_id: thread.id, seen_through: thread.last_seq }).catch((e) => toastProblem(e, { action: 'stop the agent', projectId: thread.project_id }))} />
          )}
          {delegated && <MenuItem id="archive" icon={N.archive} motion="archive" label="Archive" onSelect={() => void archiveThread(thread.id)} />}
        </ContextMenu>
      )}
    </div>
  )
  return leaving ? (
    <div testId={`leaving-${thread.id}`}>
      <Leave height={32} onDone={() => dismissChild(thread.id)}>
        {body}
      </Leave>
    </div>
  ) : (
    <div>{body}</div>
  )
})

function dismissChild(id: string) {
  if (getNav().dismissed[id]) return
  setNav({ dismissed: { ...getNav().dismissed, [id]: true } })
}

/** A machine's copy of the project whose folder is gone there (every repository deleted): add it again, or remove it. */
export const GoneCopyRow = memo(function GoneCopyRow({ project, copy }: { project: Project; copy: GoneCopy }) {
  const hub = machineHub()
  const words = goneCopyCopy({ machineName: hub.set.displayName(copy.machineId) ?? copy.machineId, isLocal: copy.machineId === hub.localMachineId })
  const [setup, setSetup] = useState(false)
  const [removing, setRemoving] = useState(false)
  const remove = () => {
    setRemoving(true)
    void removeProjectCopy(copy.projectId, copy.machineId)
      .catch((e) => toastProblem(e, { action: 'remove the project', projectId: copy.projectId }))
      .finally(() => setRemoving(false))
  }
  return (
    <div style={{ paddingTop: 4, paddingBottom: 4, ...INSET }}>
      <ProblemRow
        tone="warning"
        testId={`gone-copy-${copy.machineId}-${copy.projectId}`}
        title={words.title}
        body={words.body}
        primary={{ label: words.addAgain, onClick: () => setSetup(true) }}
        secondary={{ label: words.remove, onClick: remove, busy: removing }}
      />
      {setup && (
        <MachineSetupSheet
          projectId={project.id}
          targetId={copy.machineId}
          close={() => setSetup(false)}
          onReady={() => hub.refreshMachineLists(copy.machineId)}
        />
      )}
    </div>
  )
})

/** The Older group's disclosure: the project's settled threads, collapsed until opened (remembered per project). */
/** Fold or unfold one worktree cluster (#267); the choice is kept across restarts. */
export function toggleWorktreeFold(projectId: string, cluster: string) {
  markDisclosure()
  const key = worktreeFoldKey(projectId, cluster)
  const folded = { ...getNav().worktreeFolded }
  if (folded[key]) delete folded[key]
  else folded[key] = true
  setNav({ worktreeFolded: folded })
}

/** A worktree's cluster heading inside its project: the branch, and how many chats run there. */
export const WorktreeRow = memo(function WorktreeRow({ rowKey, projectId, cluster, label, count, open, kb, cursorFocused }: { rowKey: string; projectId: string; cluster: string; label: string; count: number; open: boolean; kb?: RowKeyboard; cursorFocused?: boolean }) {
  const t = useTheme()
  const rowFocus = useRowFocus(kb, rowKey, {}, cursorFocused)
  const chats = count === 1 ? '1 chat' : `${count} chats`
  return (
    <div style={{ paddingTop: 2, ...INSET }}>
      <div
        testId={`worktree-${projectId}-${label}`}
        ref={(el) => kb?.registerRef(rowKey, el)}
        {...rowFocus.props}
        aria-label={`Worktree ${label}, ${chats}, ${open ? 'expanded' : 'collapsed'}`}
        onClick={() => toggleWorktreeFold(projectId, cluster)}
        style={{ display: 'flex', alignItems: 'center', gap: iconGap, height: 28, paddingLeft: rowIndent(0), paddingRight: 8, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: accent(t) }, ...(rowFocus.focused ? { boxShadow: focusRing(t) } : {}), ...pressRow(t, accent(t)) }}
      >
        <div style={markSlot}>
          <Chevron open={open} size={12} color={muted(t, 0.65)} />
        </div>
        <Icon source={N.worktree} size={13} color={muted(t, 0.58)} />
        <Label color={muted(t, 0.72)} truncate>{label}</Label>
        {!open && <Label color={muted(t, 0.5)} size={12}>{String(count)}</Label>}
      </div>
    </div>
  )
})

export const OlderRow = memo(function OlderRow({ projectId, open, onToggle, kb, cursorFocused }: { projectId: string; open: boolean; onToggle: (id: string) => void; kb?: RowKeyboard; cursorFocused?: boolean }) {
  const t = useTheme()
  const rowFocus = useRowFocus(kb, `${projectId}:older`, {}, cursorFocused)
  return (
    <div style={{ paddingTop: 2, ...INSET }}>
      <div
        testId={`older-${projectId}`}
        ref={(el) => kb?.registerRef(`${projectId}:older`, el)}
        {...rowFocus.props}
        onClick={() => onToggle(projectId)}
        style={{ display: 'flex', alignItems: 'center', gap: iconGap, height: 28, paddingLeft: rowIndent(0), paddingRight: 8, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: accent(t) }, ...(rowFocus.focused ? { boxShadow: focusRing(t) } : {}), ...pressRow(t, accent(t)) }}
      >
        <div style={markSlot}>
          <Chevron open={open} size={12} color={muted(t, 0.65)} />
        </div>
        <Label color={muted(t, 0.58)} truncate>
          Settled
        </Label>
      </div>
    </div>
  )
})

/** A project's Snoozed group disclosure (#47), like Older but for snoozed threads. */
export const SnoozedRow = memo(function SnoozedRow({ projectId, open, onToggle, kb, cursorFocused }: { projectId: string; open: boolean; onToggle: (id: string) => void; kb?: RowKeyboard; cursorFocused?: boolean }) {
  const t = useTheme()
  const rowFocus = useRowFocus(kb, `${projectId}:snoozed`, {}, cursorFocused)
  return (
    <div style={{ paddingTop: 2, ...INSET }}>
      <div
        testId={`snoozed-group-${projectId}`}
        ref={(el) => kb?.registerRef(`${projectId}:snoozed`, el)}
        {...rowFocus.props}
        onClick={() => onToggle(projectId)}
        style={{ display: 'flex', alignItems: 'center', gap: iconGap, height: 28, paddingLeft: rowIndent(0), paddingRight: 8, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: accent(t) }, ...(rowFocus.focused ? { boxShadow: focusRing(t) } : {}), ...pressRow(t, accent(t)) }}
      >
        <div style={markSlot}>
          <Chevron open={open} size={12} color={muted(t, 0.65)} />
        </div>
        <Label color={muted(t, 0.58)} truncate>
          Snoozed
        </Label>
      </div>
    </div>
  )
})

/** The last row of a project with archived threads: opens their list. */
export const ArchivedRow = memo(function ArchivedRow({ projectId, kb, cursorFocused }: { projectId: string; kb?: RowKeyboard; cursorFocused?: boolean }) {
  const t = useTheme()
  const rowFocus = useRowFocus(kb, `${projectId}:archived`, {}, cursorFocused)
  return (
    <div style={{ paddingTop: 2, ...INSET }}>
      <div
        testId={`archived-${projectId}`}
        ref={(el) => kb?.registerRef(`${projectId}:archived`, el)}
        {...rowFocus.props}
        onClick={() => setNav({ archived: { projectId } })}
        style={{ display: 'flex', alignItems: 'center', gap: iconGap, height: 28, paddingLeft: rowIndent(0), paddingRight: 8, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: accent(t) }, ...(rowFocus.focused ? { boxShadow: focusRing(t) } : {}), ...pressRow(t, accent(t)) }}
      >
        <div style={markSlot}><Icon source={N.archive} size={12} color={muted(t, 0.58)} /></div>
        <Label color={muted(t, 0.58)} truncate>
          Archived
        </Label>
      </div>
    </div>
  )
})

export const MoreRow = memo(function MoreRow({ projectId, projectName, count, showAll, onToggle, older = false, kb, cursorFocused }: { projectId: string; projectName?: string; count: number; showAll: boolean; onToggle: (id: string) => void; older?: boolean; kb?: RowKeyboard; cursorFocused?: boolean }) {
  const t = useTheme()
  const rowKey = `${projectId}:${older ? 'older-more' : 'more'}`
  const rowFocus = useRowFocus(kb, rowKey, {}, cursorFocused)
  return (
    <div style={{ paddingTop: 2, ...INSET }}>
      <div ref={(el) => kb?.registerRef(rowKey, el)} {...rowFocus.props} style={{ display: 'flex', borderRadius: 8, ...(rowFocus.focused ? { boxShadow: focusRing(t) } : {}) }}>
        <Button variant="ghost" size="sm" testId={`${older ? 'older-more' : 'more'}-${projectId}`} onClick={() => onToggle(projectId)} style={{ alignSelf: 'flex-start' }}>
          {showAll ? 'Show less' : `Show ${count} more${projectName ? ` · ${projectName}` : ''}`}
        </Button>
      </div>
    </div>
  )
})

/** A space without projects (`spaces.md` §7.9): a compact `Empty`, left-aligned in the panel inset. */
export const EmptySpaceRow = memo(function EmptySpaceRow({ onlySpace }: { onlySpace: boolean }) {
  const t = useTheme()
  const onAddProject = useAddProject()
  return (
    <div testId="empty-space" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, minWidth: 0 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <Label color={t.text} size={13} lineHeight={19.5} weight={500}>{SPACE_COPY.emptyTitle}</Label>
        {!onlySpace && <Label color={t.textSecondary} size={12} lineHeight={18} style={{ minWidth: 0, flexShrink: 1 }}>{SPACE_COPY.emptyDescription}</Label>}
      </div>
      <Button size="sm" testId="empty-space-add" onClick={() => void onAddProject()}>{SPACE_COPY.emptyAction}</Button>
    </div>
  )
})

export const NoThreadsRow = memo(function NoThreadsRow() {
  const t = useTheme()
  return (
    <div style={{ paddingTop: 2, ...INSET }}>
      <div style={{ display: 'flex', alignItems: 'center', paddingLeft: labelInset, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}>
        <Label color={muted(t, 0.48)} lineHeight={20}>
          No threads yet
        </Label>
      </div>
    </div>
  )
})

/** The Recents disclosure (free chats). */
export const RecentsHeader = memo(function RecentsHeader({ open }: { open: boolean }) {
  const t = useTheme()
  return (
    <div style={{ paddingTop: 12, ...INSET }}>
      <div
        testId="recents"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label="Recents"
        onClick={() => toggleProject(FREE_CHAT_PROJECT_ID)}
        onKeyDown={(e) => {
          const k = e.key?.toLowerCase()
          if (k === 'enter' || k === 'space' || e.key === ' ') {
            e.preventDefault?.()
            toggleProject(FREE_CHAT_PROJECT_ID)
          }
        }}
        style={{ display: 'flex', alignItems: 'center', gap: iconGap, height: 28, paddingLeft: rowIndent(0), paddingRight: 8, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: accent(t) }, ...pressRow(t, accent(t)) }}
      >
        <Label color={muted(t, 0.58)}>Recents</Label>
        <Chevron open={open} size={12} color={muted(t, 0.65)} />
      </div>
    </div>
  )
})
