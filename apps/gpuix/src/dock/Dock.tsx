// Native right dock. Only the chosen pane is mounted; the shell keeps it through
// its exit, just like App's thread panel. Each painted edge owns its radii.
//
// Motion (P3): the dock opens and closes on a 300 ms critically damped spring (the desktop's 420/42/0.7 spring, see `dockSlide`) while its content
// fades (250 ms in, 150 ms out; paint-only); a pane switched to by pointer enters as `t-pane` (opacity, 4 px, scale 0.995);
// the strip is the kit `Tabs` (its own open and close motion). Shortcut toggles and keyboard tab changes are instant.
import { SideThread, StartSideChat } from './SideThread.tsx'
import { T } from '../transcript/glyphs.ts'
import { LinkedItems } from './LinkedItems.tsx'
import { DevicePanel, deviceIcon } from '../devices/DevicePanel.tsx'
import { addBrowser, addTerminal, DockDocument, DockTabMenu, documentLabel, receiveTerminal, type TabMenu } from './documents.tsx'
import { parseFileTabActivities, useDirtyKeys, useFileTabActivities } from './fileBuffers.ts'
import { popAnimation } from '../kit/Pop.tsx'
import { motion, useGpuix, type PublicInstance } from '@gpuix/react'
import { useSidebarWidth, useWindowWidth } from '../shell/layout.ts'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { DOCK_ICONS } from './icons.ts'
import { Icon } from '../icons.tsx'
import { ISLAND } from '../MatrixLoader.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { Tabs, type TabsItem } from '../kit/Tabs.tsx'
import { useNav } from '../nav/store.ts'
import { chordCaps, useCommandChord } from '../nav/keybindings.ts'
import { noteRegionFocus, registerFocusRegion, useActiveRegion } from '../nav/focusRegions.ts'
import { IconButton } from '../sidebar/rows.tsx'
import { IconButton as KitIconButton } from '../kit/IconButton.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { threadSyncKey, useApp } from '../state.ts'
import { EASE_OUT, Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Activity, isActiveTask, useRuntimeTasks } from './Activity.tsx'
import { Agents } from './Agents.tsx'
import { SwarmPane } from './Swarm.tsx'
import { useSwarm } from './swarmStore.ts'
import { DiffPane } from './Diff.tsx'
import { Explorer } from './Explorer.tsx'
import { explorerRoot } from './explorerSelection.ts'
import { ProjectPane } from './Project.tsx'
import { MapPane } from './Map.tsx'
import { ArtifactsPane } from './Artifacts.tsx'
import { NotesPane } from './Notes.tsx'
import { TasksPane } from './Tasks.tsx'
import { DockEmpty } from './parts.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { pressTransform } from '../motion/press.ts'
import type { IconMotion } from '../motion/iconMotion.ts'
import { DURATION, EASE, enterTransform } from '../motion/kit.tsx'
import { panelDuration, usePanelDurationMs } from '../motion/panelDuration.ts'
import { nextPresenceGeneration, presenceTransform } from '../motion/Presence.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { TerminalOnMenu } from '../machines/TerminalOnMenu.tsx'
import { leftSource } from '../drag/leave.ts'
import { beginTabDrag, isDraggingTab, consumeTabDrag, endTabPending, setTabContext, TabSlot, trackTabDrag } from './reorder.tsx'
import { AgentBrowserPanel } from '../agentBrowser/Panel.tsx'
import { useAgentBrowser } from '../agentBrowser/store.ts'
import { chooseTab, closeTab, dirtyDockBuffer, dockBufferKey, dockDocument, dockGeometry, finishDockDrag, moveDockDrag, setDock, sideThreadId, startDockDrag, useDock, useDockDrag, type DockTab } from './store.ts'
import { swarmMemberCounts } from '../../../../packages/koko-client/src/swarm.ts'
import { terminalAttention, terminalMarker } from '../terminal/attention.ts'
import { A } from '../motion/actionGlyphs.ts'
import { PalDetailPane } from '../pals/PalDetailPane.tsx'
import { GroupDetailPane, groupDockKey } from '../pals/GroupChat.tsx'
import { useGroup, useGroupsUi } from '../pals/groups.ts'
import { usePalForThread } from '../pals/store.ts'

/**
 * The dock's width (`App.tsx`: stiffness 420, damping 42, mass 0.7, an overdamped spring that is visually done in ~300 ms). The width
 * is a layout tween (every frame re-lays out the window), and the physical spring's tail takes ~850 ms to fall under half a pixel,
 * all of it per-frame relayout nobody can see (measured: 45 island renders over 450 ms against 19 for the old 220 ms tween). The
 * critically damped duration spring has the same shape and ends at 300 ms, scaled by the panel-duration setting
 * (`motion/panelDuration.ts`; the spring's duration scales, its shape and bounce do not).
 */
const dockSlide = () => ({ type: 'spring' as const, duration: panelDuration(0.3), bounce: 0 })
/** The spring ends at 300 ms (scaled); the guard that releases the content after a close waits a little longer. */
const dockExitGuardMs = () => Math.max(420, Math.round(panelDuration(0.3) * 1000) + 120)
const PANELS: { id: DockTab; label: string; icon: string; motion: IconMotion; width: number }[] = [
  { id: 'agents', label: 'Lineage', icon: A.panelLineage, motion: 'panelLineage', width: 102 },
  { id: 'swarm', label: 'Swarm', icon: A.panelSwarm, motion: 'panelSwarm', width: 96 },
  { id: 'side', label: 'New side chat', icon: T.chatBubble, motion: 'panelSideChat', width: 132 },
  { id: 'project', label: 'Project', icon: A.panelProject, motion: 'panelProject', width: 104 },
  { id: 'map', label: 'Map', icon: DOCK_ICONS.map, motion: 'panelMap', width: 90 },
  { id: 'activity', label: 'Activity', icon: DOCK_ICONS.activity, motion: 'panelActivity', width: 104 },
  { id: 'changes', label: 'Changes', icon: A.panelChanges, motion: 'panelChanges', width: 104 },
  { id: 'review', label: 'Review', icon: A.panelReview, motion: 'panelReview', width: 96 },
  { id: 'links', label: 'PRs & issues', icon: A.panelLinks, motion: 'panelLinks', width: 128 },
  { id: 'devices', label: 'Devices', icon: deviceIcon, motion: 'panelDevices', width: 100 },
  { id: 'agent-browser', label: 'Agent browser', icon: N.agentBrowser, motion: 'panelAgentBrowser', width: 132 },
  { id: 'artifacts', label: 'Artifacts', icon: A.panelArtifacts, motion: 'panelArtifacts', width: 110 },
  { id: 'explorer', label: 'Explorer', icon: A.panelExplorer, motion: 'panelExplorer', width: 110 },
  { id: 'notes', label: 'Notes', icon: A.panelNotes, motion: 'panelNotes', width: 96 },
  { id: 'tasks', label: 'Tasks', icon: A.panelTasks, motion: 'panelTasks', width: 96 },
]

/** Panels that exist only on a project's Coordinator thread. */
const COORDINATOR_ONLY = new Set<DockTab | null>(['project', 'map'])
/** `agentBrowser`: the chat's machine lets agents use a browser. */
export const dockPanels = (coordinator: boolean, agentBrowser = false, hasSwarm = false) =>
  PANELS.filter(
    (panel) =>
      (coordinator || !COORDINATOR_ONLY.has(panel.id)) &&
      (agentBrowser || panel.id !== 'agent-browser') &&
      (hasSwarm || panel.id !== 'swarm'),
  )

export function Dock({ sidebarOpen }: { sidebarOpen: boolean }) {
  const t = useTheme()
  const openGroupId = useGroupsUi((s) => s.open?.groupId ?? null)
  const openGroupRecord = useGroup(openGroupId)
  const selectedId = useApp((s) => s.selectedId)
  const selectedScope = useApp(s => s.selectedId ? threadSyncKey(s.selectedId, s.selectedMachineId) : 'home')
  const threadId = openGroupRecord ? groupDockKey(openGroupRecord.id) : selectedId
  const scope = openGroupRecord ? groupDockKey(openGroupRecord.id) : selectedScope
  const page = useNav((s) => s.page)
  const settings = useNav((s) => s.settingsOpen)
  const dock = useDock(threadId)
  const open = dock.open && page === 'home' && !settings
  const [mounted, setMounted] = useState(open)
  const [mountedFor, setMountedFor] = useState(scope)
  if (mountedFor !== scope) { setMountedFor(scope); setMounted(open) }
  if (open && !mounted) setMounted(true)
  const drag = useDockDrag()
  const panelMs = usePanelDurationMs()
  const still = REDUCED_MOTION || dock.instant || !!drag || panelMs === 0
  if (still && !open && mounted) setMounted(false)
  useEffect(() => {
    if (open || !mounted || still) return
    // GPUIX 0.10 can omit motionComplete when the final frame has zero width
    // inside a cached parent. A one-shot exit guard also releases the content.
    const timer = setTimeout(() => setMounted(false), dockExitGuardMs())
    return () => clearTimeout(timer)
  }, [open, mounted, still, threadId])
  if (!mounted && !open) return null
  return <DockShell key={scope} threadId={threadId} open={open} mounted={mounted} setMounted={setMounted} sidebarOpen={sidebarOpen} still={still} background={t.content} />
}

function DockShell({ threadId, open, mounted, setMounted, sidebarOpen, still, background }: {
  threadId: string | null; open: boolean; mounted: boolean; setMounted: (value: boolean) => void; sidebarOpen: boolean; still: boolean; background: string
}) {
  const t = useTheme()
  // The shell's native resize subscription supplies width; geometry stays derived.
  const windowWidth = useWindowWidth()
  const sidebarWidth = useSidebarWidth()
  const dock = useDock(threadId)
  const geometry = dockGeometry(windowWidth, sidebarOpen ? sidebarWidth : 0, dock.width)
  const thread = useApp((s) => s.open.thread?.id === threadId ? s.open.thread : s.threads.find((th) => th.id === threadId && th.machineId === s.selectedMachineId))
  // The content fades with the width: in over 250 ms, out over 150 ms, scaled with the spring (`generation` follows `open`, so a reversal retargets).
  const phase = useRef({ open, generation: nextPresenceGeneration(), mounted: 0 })
  if (phase.current.mounted === 0) phase.current.mounted = phase.current.generation
  if (phase.current.open !== open) phase.current = { ...phase.current, open, generation: nextPresenceGeneration() }
  const fade = still ? undefined : presenceTransform({ show: open, enter: { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: panelDuration(DURATION.fast), ease: [...EASE.smoothOut] } }, exit: { to: { opacity: 0 }, duration: panelDuration(DURATION.quick) }, generation: phase.current.generation, fresh: phase.current.generation === phase.current.mounted })
  // The dock is an F6 area while open; focus lands on its content surface.
  const { renderer } = useGpuix()
  const surface = useRef<PublicInstance | null>(null)
  const openLive = useRef(open)
  openLive.current = open
  useEffect(() => registerFocusRegion('dock', {
    focus: () => {
      if (!openLive.current || !surface.current) return false
      renderer?.focusElement?.(surface.current.id)
      return true
    },
    visible: () => openLive.current,
  }), [renderer])
  const activeRegion = useActiveRegion()
  const keyboardNav = useNav((s) => s.keyboardNav)
  return <motion.div {...{ testId: 'right-dock' }} initial={still ? false : { width: 0 }} animate={{ width: open ? geometry.width : 0 }} transition={still ? { duration: 0 } : dockSlide()}
    onMotionComplete={() => setMounted(open)}
    style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, height: '100%', minHeight: 0, overflow: 'hidden', position: geometry.overlay ? 'absolute' : 'relative', ...(geometry.overlay ? { top: 0, right: 0, bottom: 0, boxShadow: { offsetX: -8, offsetY: 0, blurRadius: 24, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.16)' } } : {}), borderTopRightRadius: 12, borderBottomRightRadius: 12 }}>
    <div testId={geometry.overlay ? 'dock-overlay' : 'dock-inline'} ref={surface} tabIndex={0} onMouseDown={() => noteRegionFocus('dock')} onFocus={() => noteRegionFocus('dock')} paintTransform={fade} style={{ display: 'flex', flexDirection: 'column', width: geometry.width, height: '100%', flexShrink: 0, minHeight: 0, borderLeftWidth: 0.6, borderColor: t.borderLight, backgroundColor: geometry.overlay ? t.surface : background, borderTopRightRadius: 12, borderBottomRightRadius: 12, ...(activeRegion === 'dock' && keyboardNav ? { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: t.v('--ring'), inset: true }] } : {}) }}>
      {mounted && <DockContent key={threadId ?? 'home'} threadId={threadId} thread={thread ?? null} width={geometry.width} />}
    </div>
    <div testId="dock-resize" role="separator" aria-label="Resize right sidebar" tabIndex={0}
      onMouseDown={(event) => { if (event.button === 0 && event.x !== undefined) startDockDrag({ id: threadId, x: event.x, width: dock.width, max: geometry.max }) }}
      onKeyDown={(event) => { if (event.key === 'left' || event.key === 'right') setDock(threadId, { width: Math.min(Math.max(geometry.max, dock.width), Math.max(416, dock.width + (event.key === 'left' ? 24 : -24))) }) }}
      style={{ position: 'absolute', top: 4, bottom: 4, left: 0, width: 5, cursor: 'col-resize', hover: { backgroundColor: t.selected } }} />
  </motion.div>
}

function DockContent({ threadId, thread, width }: { threadId: string | null; thread: Thread | null; width: number }) {
  const openGroupId = useGroupsUi((s) => s.open?.groupId ?? null)
  const openGroupRecord = useGroup(openGroupId)
  const pal = usePalForThread(thread?.id)
  if (openGroupRecord) return <GroupDetailPane key={openGroupRecord.id} group={openGroupRecord} width={width} />
  if (!thread) return <>
    <TabStrip threadId={threadId} width={width} coordinator={false} hasSwarm={false} swarmWorking={0} activeTasks={0} stats={[0, 0]} />
    <DockEmpty icon={N.panelRight} title="Open a thread" body="Open a thread to see its agents, activity and files." />
  </>
  if (pal) return <PalDetailPane key={pal.id} pal={pal} thread={thread} width={width} />
  return <ThreadDock key={thread.id} thread={thread} width={width} />
}

/**
 * Every panel closed. The desktop shows a bare "Add a panel with +." (`RightPanel.tsx`); the user asked for more, so this is the kit's
 * `Empty` (icon card, title, description) plus the `+` menu's panels as quick actions, from the same `PANELS` list and `chooseTab`,
 * so they stay in step with the menu. A deliberate divergence from the desktop.
 */
function NoPanels({ threadId, coordinator, hasSwarm, instant }: { threadId: string; coordinator: boolean; hasSwarm: boolean; instant: boolean }) {
  const machine = useApp(s => s.selectedMachineId)
  const panels = dockPanels(coordinator, useAgentBrowser(threadId, machine).enabled, hasSwarm)
  return (
    <Empty testId="dock-empty" style={{ padding: 24 }}>
      <EmptyHeader play={!instant}>
        <EmptyMedia variant="icon" icon={N.panelRight} />
        <EmptyTitle>No panels open</EmptyTitle>
        <EmptyDescription>Panels show a thread's activity, changes, files and more.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 6 }}>
        {panels.map((panel) => (
          <PickerChip key={panel.id} testId={`dock-empty-${panel.id}`} icon={panel.icon} motion={panel.motion} chevron={false} label={`Open ${panel.label} panel`} onClick={() => chooseTab(threadId, panel.id)}>{panel.label}</PickerChip>
        ))}
        <PickerChip testId="dock-empty-preview" icon={DOCK_ICONS.preview} motion="panelBrowser" chevron={false} label="Open browser" onClick={() => addBrowser(threadId)}>Browser</PickerChip>
        <PickerChip testId="dock-empty-terminal" icon={DOCK_ICONS.terminal} motion="panelTerminal" chevron={false} label="New terminal" onClick={() => void addTerminal(threadId)}>Terminal</PickerChip>
      </EmptyContent>
    </Empty>
  )
}

function ThreadDock({ thread, width }: { thread: Thread; width: number }) {
  const machineId = useApp(s => s.selectedMachineId)
  const t = useTheme()
  const dock = useDock(thread.id)
  const tasks = useRuntimeTasks(thread.id)
  const swarmState = useSwarm(thread, { open: dock.tab === 'swarm' })
  const hasSwarm = !!swarmState.swarm || thread.provider.kind === 'antigravity' && swarmState.supported && dock.tabs.includes('swarm')
  const swarmWorking = swarmMemberCounts(swarmState.swarm).working
  const [stats, setStats] = useState<[number, number]>([0, 0])
  const onStats = useCallback((adds: number, dels: number) => setStats((previous) => previous[0] === adds && previous[1] === dels ? previous : [adds, dels]), [])
  const hiddenTab = (COORDINATOR_ONLY.has(dock.tab) && !thread.coordinator_project_id) || (dock.tab === 'swarm' && !hasSwarm)
  const tab = hiddenTab ? dock.tabs.find((id) => !COORDINATOR_ONLY.has(id) && (id !== 'swarm' || hasSwarm)) ?? null : dock.tab
  const sideId = sideThreadId(tab)
  const keyboard = useNav((s) => s.keyboardNav)
  // `t-pane`: only a pane switched to after the dock was up, by pointer, enters (the first pane, keyboard and instant changes do not).
  const seen = useRef<DockTab | null | undefined>(undefined)
  const entering = useRef<DockTab | null>(null)
  if (seen.current !== tab) {
    entering.current = seen.current !== undefined && !dock.instant && !keyboard ? tab : null
    seen.current = tab
  }
  return <>
    <TabStrip threadId={thread.id} width={width} coordinator={!!thread.coordinator_project_id} hasSwarm={hasSwarm} swarmWorking={swarmWorking} activeTasks={tasks.tasks.filter(isActiveTask).length} stats={stats} />
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, overflow: 'hidden', borderBottomRightRadius: 12 }}>
      {tab === null ? <NoPanels threadId={thread.id} coordinator={!!thread.coordinator_project_id} hasSwarm={hasSwarm} instant={dock.instant || keyboard} /> : <PaneEnter key={tab} tab={tab} play={entering.current === tab}>
        {tab === 'agents' ? <Agents thread={thread} runtime={tasks} />
        : tab === 'swarm' ? <SwarmPane thread={thread} width={width} />
        : tab === 'links' ? <LinkedItems thread={thread} width={width} />
        : tab === 'devices' ? <DevicePanel threadId={thread.id} />
        : tab === 'agent-browser' ? <AgentBrowserPanel thread={thread} machineId={machineId} />
        : tab === 'side' ? <StartSideChat thread={thread} />
        : sideId ? <SideThread ownerId={thread.id} targetId={sideId} />
        : tab === 'artifacts' ? <ArtifactsPane thread={thread} />
        : tab === 'notes' ? <NotesPane thread={thread} />
        : tab === 'tasks' ? <TasksPane thread={thread} />
        : tab === 'activity' ? <Activity {...tasks} />
        : tab === 'changes' ? <DiffPane thread={thread} onStats={onStats} />
        : tab === 'explorer' ? <ExplorerPane thread={thread} width={width} />
        : tab === 'project' && thread.coordinator_project_id ? <ProjectPane thread={thread} />
        : tab === 'map' && thread.coordinator_project_id ? <MapPane thread={thread} />
        : <DockDocument thread={thread} tab={tab} width={width} preview={dock.preview === tab} />}
      </PaneEnter>}
    </div>
  </>
}

/** The Explorer lists the project, or a worktree thread's own folder; a new root is a new tree. */
function ExplorerPane({ thread, width }: { thread: Thread; width: number }) {
  const { explorer, root } = explorerRoot(thread.id, thread.project_id)
  return <Explorer key={`${thread.project_id}:${explorer}:${root}`} projectId={thread.project_id} thread={thread} rootKind={explorer} width={width} />
}

/**
 * The pane of the chosen tab. `play` (decided once per tab by the caller) enters it as `t-pane`: opacity 0 → 1, 4 px low and
 * scale 0.995 → 1, 250 ms smooth-out, paint-only. The terminal only fades (its text must not shift), and the preview never
 * moves: its page is a native web view that a paint transform cannot carry. The outgoing pane unmounts at once (GPUIX releases it).
 */
function PaneEnter({ tab, play, children }: { tab: DockTab; play: boolean; children: React.ReactNode }) {
  const transform = !play || !PATCHED_NATIVE || tab.startsWith('browser:') ? undefined
    : tab.startsWith('terminal:') ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: DURATION.quick, ease: [...EASE.out] as [number, number, number, number] } }
    : enterTransform('pane')
  return <div paintTransform={transform} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>{children}</div>
}

/** The dock's strip: the kit `Tabs` (closable panels), reordered by drag (`reorder.tsx`), then + and collapse. */
function TabStrip({ threadId, width: _width, coordinator, hasSwarm, swarmWorking, activeTasks, stats }: { threadId: string | null; width: number; coordinator: boolean; hasSwarm: boolean; swarmWorking: number; activeTasks: number; stats: [number, number] }) {
  const t = useTheme()
  const dock = useDock(threadId)
  const [menu, setMenu] = useState<TabMenu | null>(null)
  useDirtyKeys()
  const activity = parseFileTabActivities(useFileTabActivities())
  const keyboard = useNav((s) => s.keyboardNav)
  const dockChord = useCommandChord('toggle-dock')
  const { renderer } = useGpuix()
  const nodes = useRef(new Map<string, PublicInstance>())
  const strip = useRef<PublicInstance | null>(null)
  const machine = useApp(s => s.selectedMachineId)
  // An open panel keeps its tab when the setting goes off, so it can be closed.
  const hasAgentBrowser = useAgentBrowser(threadId, machine).enabled || dock.tabs.includes('agent-browser')
  const panels = dockPanels(coordinator, hasAgentBrowser, hasSwarm)
  const hasSide = dock.tabs.some(sideThreadId)
  const threads = useApp(s => hasSide ? s.threads : null)
  const children = useNav(s => hasSide ? s.children : null)
  // Unseen finished/failed terminals carry a Done/Failed/Idle marker (#115).
  useSyncExternalStore(terminalAttention.subscribe, () => terminalAttention.version)
  const liveTabs = useMemo(() => dock.tabs.flatMap((id) => {
    const side = sideThreadId(id)
    if (side) {
      const target = threads?.find(th => th.id === side && th.machineId === machine) ?? children?.[side]
      return [{ id, label: target?.title || 'Side chat', icon: T.chatBubble, motion: 'panelSideChat' as const, width: 140 }]
    }
    const document = documentLabel(id)
    if (document) return [{ id, ...document, width: 120 }]
    const panel = panels.find(p => p.id === id)
    return panel ? [panel] : []
  }).map(panel => dock.labels?.[panel.id] ? { ...panel, label: dock.labels[panel.id]! } : panel), [dock.tabs, dock.labels, coordinator, hasAgentBrowser, hasSwarm, threads, children, machine])
  const tab = (COORDINATOR_ONLY.has(dock.tab) && !coordinator) || (dock.tab === 'swarm' && !hasSwarm) ? liveTabs[0]?.id ?? null : dock.tab
  const widths = liveTabs.map((panel) => { const node = nodes.current.get(panel.id); return (node && renderer?.getElementBounds?.(node.id)?.width) || panel.width })
  setTabContext({ threadId, ids: liveTabs.map((p) => p.id), widths, icons: liveTabs.map((p) => p.icon), labels: liveTabs.map((p) => p.label), scroll: strip.current, row: strip.current })
  const select = (id: DockTab, instant = false) => chooseTab(threadId, id, instant)
  const items: TabsItem[] = liveTabs.map((panel) => {
    const doc = dockDocument(panel.id)
    const unseen = doc?.kind === 'terminal' ? terminalAttention.unseenFor(doc.id) : undefined
    return {
    key: panel.id,
    label: panel.label,
    preview: panel.id === dock.preview,
    dirty: !!dirtyDockBuffer(threadId, panel.id),
    ...(activity.has(dockBufferKey(threadId, panel.id) ?? '') ? { status: activity.get(dockBufferKey(threadId, panel.id)!) } : {}),
    ...(unseen ? { detail: terminalMarker(unseen.outcome) } : {}),
    tooltip: panel.id.startsWith('file:') ? panel.id.slice(panel.id.indexOf(':', 5) + 1) : panel.label + (unseen ? ` · ${unseen.outcome === 'idle' ? 'output stopped' : unseen.outcome}, not viewed yet` : ''),
    icon: panel.icon,
    motion: panel.motion,
    testId: `dock-tab-${panel.id}`,
    closeTestId: `dock-tab-close-${panel.id}`,
    ...(panel.id === 'activity' && activeTasks > 0 ? { extra: <Label key={activeTasks} color={t.textSecondary} size={10} paintAnimation={popAnimation()}>{String(activeTasks)}</Label> } : {}),
    ...(panel.id === 'swarm' && swarmWorking > 0 ? { extra: <Label key={swarmWorking} color={t.textSecondary} size={10} paintAnimation={popAnimation()}>{String(swarmWorking)}</Label> } : {}),
    ...(panel.id === 'changes' && stats[0] + stats[1] > 0 ? { extra: <div key={`${stats[0]}:${stats[1]}`} style={{ display: 'flex', gap: 3, flexShrink: 0 }}><Label color={t.green} size={10} paintAnimation={popAnimation()}>{`+${stats[0]}`}</Label><Label color={t.red} size={10} paintAnimation={popAnimation()}>{`−${stats[1]}`}</Label></div> } : {}),
    }
  })
  return <div {...ISLAND} testId="dock-tabs" style={{ display: 'flex', width: '100%', height: 46, alignItems: 'center', gap: 4, paddingLeft: 6, paddingRight: 6, flexShrink: 0, backgroundColor: t.content, borderTopRightRadius: 12, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    <Tabs
      testId="dock-tab-strip"
      items={items}
      active={tab}
      gap={4}
      minWidth={0}
      animate={!keyboard && !dock.instant}
      underlineGap={8}
      onSelect={(id) => { if (!consumeTabDrag(id as DockTab)) select(id as DockTab) }}
      onClose={(id) => closeTab(threadId, id as DockTab)}
      onDoubleClick={id => { if (id === dock.preview) setDock(threadId, { preview: undefined }) }}
      onTabMenu={(id, at) => setMenu({ tab: id as DockTab, at, label: liveTabs.find(t => t.id === id)?.label ?? '' })}
      onTabMouseDown={(id, e, rect) => beginTabDrag(id as DockTab, e, renderer, rect ? { ...rect, height: 28 } : null)}
      onTabMouseMove={(_id, e, left) => { if (!left) { trackTabDrag(e); return } if (!leftSource(e, renderer)) return; if (!isDraggingTab()) trackTabDrag(e, true); endTabPending() }}
      onTabMouseUp={() => endTabPending()}
      registerTab={(id, node) => { if (node) nodes.current.set(id, node); else nodes.current.delete(id) }}
      stripRef={(node) => { strip.current = node }}
      wrapTab={(id, node) => <TabSlot id={id as DockTab}>{node}</TabSlot>}
    />
    <Menu align="end" minWidth={196} testId="dock-add" trigger={() => <KitIconButton icon={N.plus} motion="addPanel" label="Add panel" />}>
      {panels.map((panel) => <MenuItem key={panel.id} id={panel.id} icon={panel.icon} label={panel.label} shortcut={dock.tabs.includes(panel.id) ? 'Open' : undefined} testId={`dock-add-${panel.id}`} onSelect={() => select(panel.id, keyboard)} />)}
      {threadId && <>
        <MenuSeparator />
        <MenuItem id="preview" label="Browser" icon={DOCK_ICONS.preview} testId="dock-open-preview" onSelect={() => addBrowser(threadId)} />
        <MenuItem id="terminal" label="New terminal" icon={DOCK_ICONS.terminal} testId="dock-open-terminal" onSelect={() => void addTerminal(threadId)} />
        <TerminalOnMenu threadId={threadId} onCreated={receiveTerminal(threadId)} />
      </>}
    </Menu>
    {threadId && menu && <DockTabMenu key={menu.tab} id={threadId} menu={menu} dismiss={() => setMenu(null)} />}
    <Tip label={`Collapse panel${dockChord ? ` (${chordCaps(dockChord).join('')})` : ''}`} side="top" size={28}><KitIconButton icon={N.panelRight} motion="collapsePanel" label="Collapse panel" onClick={() => setDock(threadId, { open: false, instant: false })} testId="dock-collapse" /></Tip>
  </div>
}

/** Capture drag movement across the whole window, including the chat and rail. */
export function DockResizeCapture() {
  const drag = useDockDrag()
  if (!drag) return null
  return <div testId="dock-resize-capture" onMouseMove={(event) => {
    if (event.pressedButton !== 0) { finishDockDrag(); return }
    if (event.x !== undefined) moveDockDrag(event.x)
  }} onMouseUp={finishDockDrag} onMouseDownOutside={finishDockDrag}
    style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, cursor: 'col-resize' }} />
}
