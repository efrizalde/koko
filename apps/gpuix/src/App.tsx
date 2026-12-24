import { SplitWorkspace, SplitDragLayer, trackThreadDrag, finishSplitDrag, useSplitDragging } from './split/Workspace.tsx'
import { startSplitView } from './split/store.ts'
import { ThreadPage } from './ThreadPage.tsx'
import { CloseGuard } from './shell/CloseGuard.tsx'
import { CloseDirtyDialog } from './tabs/CloseDirty.tsx'
import { OutsideFileDialog } from './transcript/OutsideFileDialog.tsx'
import { WebPageUi } from './native/WebPageUi.tsx'
import { WorkspaceDialogs } from './dialogs/Dialogs.tsx'
import { OnboardingLayer, useOnboardingGate } from './onboarding/Welcome.tsx'
import { HandoffController, useShellReady } from './onboarding/Handoff.tsx'
import { useFlow } from './onboarding/flow.ts'
import { EnvironmentDialogs } from './environments/Dialogs.tsx'
import { useEnvironment } from './shell/environment.ts'
// The window shell (`App.tsx`, `views/chrome.tsx`): a 46px title bar and a 52px
// rail painted on the frame surface, and one 12px-radius card holding the thread
// panel and the page. All geometry follows the desktop. The title bar, rail,
// palette and dialogs live in `nav/`; the thread panel in `Sidebar.tsx`.
import { EnvironmentOverlay } from './environment/Panel.tsx'
import { FILL_ISLAND, ISLAND } from './MatrixLoader.tsx'
import { motion } from '@gpuix/react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { useEffect, useState, type ReactNode } from 'react'
import { installFindKeys } from './find/keys.ts'
import { NotesPage } from './notes/NotesPage.tsx'
import { SettingsScreen } from './settings/SettingsScreen.tsx'
import { UsagePage } from './usage/UsagePage.tsx'
import { PullRequestsPage } from './pulls/PullRequestsPage.tsx'
import { TasksDragLayer, trackTaskDrag, useHeldTask } from './tasks/drag.tsx'
import { TabDragLayer } from './dock/reorder.tsx'
import { finishTabsDrag, moveTabsDrag, TabsDragLayer, useTabsDragging } from './tabs/drag.tsx'
import { ProjectDragLayer } from './sidebar/reorder.tsx'
import { TasksPage } from './tasks/TasksPage.tsx'
import { TasksSidebar } from './tasks/TasksSidebar.tsx'
import { SchedulesSidebar } from './schedules/SchedulesSidebar.tsx'
import { SchedulesPage } from './schedules/SchedulesPage.tsx'
import { startPreview } from './shell/preview.ts'
import { useTasksFeed } from './tasks/store.ts'
import { SubagentPageMotion } from './subagents/Page.tsx'
import { PreviewIntegration } from './preview/Preview.tsx'
import { ComputerLiveView } from './live/ComputerLiveView.tsx'
import { Dock, DockResizeCapture } from './dock/Dock.tsx'
import { Draft } from './Draft.tsx'
import { Icon } from './icons.tsx'
import { N } from './nav/glyphs.ts'
import { HandoffDialog } from './nav/Handoff.tsx'
import { MigrateDialog } from './nav/Migrate.tsx'
import { startNavHistory } from './nav/history.ts'
import { startSpaces } from './spaces/current.ts'
import { startSpaceKeys } from './spaces/keys.ts'
import { startLive } from './nav/live.ts'
import { NavRail } from './nav/NavRail.tsx'
import { Palette } from './nav/Palette.tsx'
import { ThreadSwitcher } from './nav/ThreadSwitcher.tsx'
import { startRecentThreadTracking } from './nav/threadSwitcher.ts'
import { NewChatFromSelectionOverlay } from './transcript/newChatFromSelection.tsx'
import { SessionsDialog } from './nav/Sessions.tsx'
import { ArchivedDialog } from './nav/Archived.tsx'
import { getNav, pointerNav, useNav, type Page } from './nav/store.ts'
import { markUserInput } from './platform/userInput.ts'
import { EASE, HOVER_FADE_ROOT, Rise } from './motion/kit.tsx'
import { drawerSlide } from './shell/motion.ts'
import { usePanelDurationMs } from './motion/panelDuration.ts'
import { exitsInstantly, Presence } from './motion/Presence.tsx'
import { PATCHED_NATIVE } from './native/local-build.ts'
import { TitleBar, usePanelOpen } from './nav/TitleBar.tsx'
import { Sidebar } from './Sidebar.tsx'
import { startAgentToasts } from './shell/agentToasts.ts'
import { startTerminalNotifications } from './terminal/notify.ts'
import { startProactivePanels } from './dock/proactive.ts'
import { startOsBadge, subscribeOnFocusRegain } from './shell/osBadge.ts'
import { isWindowFocused } from './shell/window.ts'
import { onWindowStateChange } from './native/windowState.ts'
import { startTurnAnnouncer } from './shell/turnAnnounce.ts'
import { TurnAnnouncer } from './shell/TurnAnnouncer.tsx'
import { startRequestProgress } from './requests/progress.ts'
import { startFollowWatch } from './pulls/follow.ts'
import { ConnectionShield, useWelcome, Welcome } from './shell/Connection.tsx'
import { MemoryBanner } from './shell/MemoryBanner.tsx'
import { ErrorBoundary } from './shell/ErrorBoundary.tsx'
import { useSidebarDragging, useSidebarWidth } from './shell/layout.ts'
import { SidebarDragLayer, SidebarResizeHandle } from './shell/ResizeHandle.tsx'
import { ResizeCaptureLayer } from './kit/Resize.tsx'
import { ThemeFade } from './motion/themeFade.tsx'
import { toast, Toaster } from './shell/toasts.tsx'
import { offerCrashReport } from './shell/crash.ts'
import { takeStateFileNotice } from './shell/persist.ts'
import { ZoomPill } from './shell/ZoomPill.tsx'
import { startStarPrompt } from './shell/starPromptApp.ts'
import { AppUpdateSurface } from './platform/UpdateSurface.tsx'
import { WhatsNewSurface } from './platform/WhatsNew.tsx'
import { HarnessUpdatesFollower } from './harnessUpdates/store.ts'
import { NetworkIntroSurface } from './machines/NetworkIntro.tsx'
import { AccountOffersSurface } from './accounts/OfferCard.tsx'
import { installWindowSurface } from './platform/surface.ts'
import { useApp } from './state.ts'
import { onFrame } from './native/frame.ts'
import { GUTTER, useMessageColumnWidth } from './transcript/columnWidth.ts'
import { ink, Label, REDUCED_MOTION, useMaterial, useTheme } from './ui.tsx'
import { RAIL, TITLEBAR } from './nav/TitleBar.tsx'
import { ResizeEdges } from './nav/WindowControls.tsx'
import { GhSetupSheet } from './pulls/PrStates.tsx'
import { SINGLE_FILL } from './platform/translucency.ts'

const INSET = 8
const CARD_RADIUS = 12

/**
 * Paint only the exposed strips of the frame. On whole-window glass the root already has the
 * lighter coat. Add the sidebar's remaining tint here too, keeping the rail independent of Content.
 * The single-fill benchmark also needs to cover the corners behind the opaque workspace.
 */
function FrameFill({ color, corners = false }: { color: string; corners?: boolean }) {
  const at = (style: object) => <div style={{ position: 'absolute', pointerEvents: 'none', backgroundColor: color, ...style }} />
  return <>
    {at({ left: 0, right: 0, top: 0, height: TITLEBAR })}
    {at({ left: 0, top: TITLEBAR, bottom: 0, width: RAIL })}
    {at({ right: 0, top: TITLEBAR, bottom: 0, width: INSET })}
    {at({ left: RAIL, right: INSET, bottom: 0, height: INSET })}
    {corners && <>
      {at({ left: RAIL, top: TITLEBAR, width: CARD_RADIUS, height: CARD_RADIUS })}
      {at({ right: INSET, top: TITLEBAR, width: CARD_RADIUS, height: CARD_RADIUS })}
      {at({ left: RAIL, bottom: INSET, width: CARD_RADIUS, height: CARD_RADIUS })}
      {at({ right: INSET, bottom: INSET, width: CARD_RADIUS, height: CARD_RADIUS })}
    </>}
  </>
}

// The thread panel slides as a drawer (`drawerSlide`); Reduce Motion, a 0 ms panel duration, and toggles from the keyboard change without movement.

/** Any press makes later navigation pointer-driven again, and counts as the user being here (`platform/userInput.ts`). */
function onAppMouseDown() {
  markUserInput()
  pointerNav()
}

export function App() {
  const env = useEnvironment()
  return <Workspace key={`${env.id}:${env.revision}`} />
}

function Workspace() {
  const splitDragging = useSplitDragging()
  const taskDragging = !!useHeldTask()
  const tabsDragging = useTabsDragging()
  useTasksFeed()
  const t = useTheme()
  const fills = useMaterial()
  const singleFill = SINGLE_FILL && t.scope !== 'window'
  const page = useNav((s) => s.page)
  const settingsOpen = useNav((s) => s.settingsOpen)
  const instant = useNav((s) => s.panelInstant || s.keyboardNav)
  const panelOpen = usePanelOpen() && !settingsOpen
  const sidebarWidth = useSidebarWidth()
  const resizing = useSidebarDragging()
  const welcome = useWelcome()
  // While the first-run flow is open the shell is not mounted at all: GPUIX lays out every element every frame, and a sidebar
  // filling with imported chats would cost each frame of the flow. It mounts under the opaque welcome just before it dissolves.
  const onboarding = useOnboardingGate()
  const releasing = useFlow((s) => s.releasing)
  const shell = !onboarding || releasing
  useShellReady()
  // The slide plays only when the panel opens or closes; a drag or a window resize moves it at once.
  const [seenOpen, setSeenOpen] = useState(panelOpen)
  const [sliding, setSliding] = useState(false)
  // The toggle render itself must carry the slide transition: the render-phase `setSliding` below lands a
  // commit later in this renderer, and that first commit would otherwise pair the new width with a
  // zero-duration transition, snapping the panel open instead of sliding it.
  const toggling = seenOpen !== panelOpen
  if (toggling) {
    setSeenOpen(panelOpen)
    setSliding(true)
  }
  // Keep the panel's rows mounted only while it shows or animates: hidden
  // elements still cost layout on every frame in GPUI.
  const [panelMounted, setPanelMounted] = useState(panelOpen)
  if (panelOpen && !panelMounted) setPanelMounted(true)
  const panelMs = usePanelDurationMs()
  const [lastToggle, setLastToggle] = useState({ open: settingsOpen, keyboard: false, closed: false, leaving: false })
  const instantPanel = REDUCED_MOTION || instant || panelMs === 0
  // Capture the input method on the toggle, including the first commit. A later
  // pointer move or keypress must not restart the exit or re-hide the chat.
  const toggle = lastToggle.open === settingsOpen ? lastToggle : {
    open: settingsOpen,
    keyboard: getNav().keyboardNav,
    closed: !settingsOpen,
    leaving: shell && !settingsOpen && page === 'home' && !instantPanel && !exitsInstantly(SETTINGS_EXIT),
  }
  if (toggle !== lastToggle) setLastToggle(toggle)
  // Settings covers both columns. Restore the sidebar at its final width and
  // let its paint-only entrance run before mounting the conversation and dock.
  const returning = toggle.leaving && page === 'home'
  const showPage = !settingsOpen && !returning
  const still = instantPanel || settingsOpen || returning
  if (still && !panelOpen && panelMounted) setPanelMounted(false)
  // Opening mounts the panel's content before the width animates, and the slide itself starts two frames
  // after that mount: the first layout of the panel's rows can outlast the whole slide on a slow machine,
  // and a motion created before that layout has presented is consumed by the mount instead of sliding
  // (closing never had this problem, since the content stays mounted through the slide). The rows render
  // from `panelOpen` so they mount on the toggle commit; the width follows once the mount has presented.
  // Instant paths (Reduce Motion, keyboard toggles, a 0 ms setting) skip the wait.
  const [slidePhase, setSlidePhase] = useState(panelOpen ? 2 : 0)
  if (!panelOpen && slidePhase !== 0) setSlidePhase(0)
  if (panelOpen && still && slidePhase !== 2) setSlidePhase(2)
  useEffect(() => {
    if (!panelOpen || !panelMounted || slidePhase >= 2) return
    const id = setTimeout(() => setSlidePhase((phase) => phase + 1), 0)
    return () => clearTimeout(id)
  }, [panelOpen, panelMounted, slidePhase])
  const slideArmed = slidePhase >= 2
  const animateWidth = panelOpen && (still || (panelMounted && slideArmed)) ? sidebarWidth : 0
  const atTarget = animateWidth === (panelOpen ? sidebarWidth : 0)
  const edge = t.cardEdge

  useEffect(() => {
    startSplitView()
    startNavHistory()
    startRecentThreadTracking()
    startSpaces()
    startPreview()
    startStarPrompt()
    // A crash from the previous run is consumed once and offered for reporting (`shell/crash.ts`).
    void offerCrashReport().catch(() => {})
    const stateNotice = takeStateFileNotice()
    if (stateNotice) toast.warning(stateNotice.title, { description: stateNotice.description, duration: 10_000 })
    installFindKeys()
    return startSpaceKeys()
  }, [])
  const connectionStatus = useApp(s => s.status)
  useEffect(() => {
    startLive()
    startAgentToasts()
    startTerminalNotifications()
    startProactivePanels()
    startOsBadge(subscribeOnFocusRegain(isWindowFocused, onWindowStateChange))
    startTurnAnnouncer()
    startRequestProgress()
    startFollowWatch()
    installWindowSurface()
  }, [connectionStatus])

  return (
    <div
      testId="app-ready"
      {...HOVER_FADE_ROOT}
      // koko.css:26–35: chrome inherits select-none; document bodies opt in.
      // Any press makes later navigation pointer-driven again (`keyboardNav`).
      onMouseDown={onAppMouseDown}
      onMouseMove={taskDragging || splitDragging || tabsDragging ? (event) => { if (taskDragging) trackTaskDrag(event); if (splitDragging) trackThreadDrag(event); if (tabsDragging) moveTabsDrag(event) } : undefined}
      onMouseUp={splitDragging || tabsDragging ? (event) => { if (splitDragging) finishSplitDrag(event); if (tabsDragging) finishTabsDrag(event) } : undefined}
      style={{ userSelect: 'none', display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: singleFill ? undefined : fills.frame, position: 'relative' }}
    >
      {singleFill && <FrameFill color={fills.frame} corners />}
      {t.scope === 'window' && fills.sidebar !== 'rgba(0, 0, 0, 0)' && <FrameFill color={fills.sidebar} />}
      {shell && <>
      <TitleBar instant={still} panelOpen={panelOpen} panelSlideOpen={panelOpen && (still || slideArmed)} />
      <div style={{ display: 'flex', position: 'absolute', left: 0, right: 0, bottom: 0, top: TITLEBAR, paddingRight: INSET, paddingBottom: INSET }}>
        <NavRail />
        {/* One rounded clipping boundary owns every workspace surface, including
            split panes and the narrow-window dock overlay (kit.css:172-198). */}
        <div testId="workspace-card" style={{ position: 'relative', display: 'flex', flexGrow: 1, minWidth: 0, borderRadius: CARD_RADIUS, overflow: 'hidden' }}>
          <motion.div
            testId="sidebar-panel"
            // An explicit starting width, like the dock's: the panel's content mounts as it opens, which
            // recreates the motion node, and `initial={false}` would snap it to full width. The first mount
            // still lands at once because the transition is zero until the first toggle.
            initial={{ width: 0 }}
            animate={{ width: animateWidth }}
            transition={still || resizing || !(sliding || toggling) || !atTarget ? { duration: 0 } : drawerSlide(panelOpen)}
            onMotionComplete={() => {
              setPanelMounted(panelOpen)
              setSliding(false)
            }}
            style={{ display: 'flex', height: '100%', flexShrink: 0, overflow: 'hidden' }}
          >
            {/* Cached islands (native/README.md): the panel, the content card, the title
                bar and the rail each replay while another of them animates. */}
            <div
              {...ISLAND}
              style={{
                display: 'flex',
                width: sidebarWidth,
                height: '100%',
                flexShrink: 0,
                backgroundColor: fills.panel,
                borderTopLeftRadius: CARD_RADIUS,
                borderBottomLeftRadius: CARD_RADIUS,
                borderTopWidth: 0.6,
                borderLeftWidth: 0.6,
                borderBottomWidth: 0.6,
                borderColor: edge,
              }}
            >
              {!settingsOpen && (panelOpen || panelMounted) && (
                <ErrorBoundary label="the sidebar" compact>
                  {page === 'tasks' ? <TasksSidebar /> : page === 'schedules' ? <SchedulesSidebar /> : <Sidebar returning={returning} />}
                </ErrorBoundary>
              )}
            </div>
          </motion.div>
          <div
            {...FILL_ISLAND}
            style={{
              display: 'flex',
              flexDirection: 'column',
              flexGrow: 1,
              minWidth: 0,
              overflow: 'hidden',
              // Settings paints its sidebar and content side by side over the root coat.
              backgroundColor: settingsOpen ? undefined : fills.content,
              borderWidth: 0.6,
              borderColor: edge,
              borderTopRightRadius: CARD_RADIUS,
              borderBottomRightRadius: CARD_RADIUS,
              borderTopLeftRadius: panelMounted ? 0 : CARD_RADIUS,
              borderBottomLeftRadius: panelMounted ? 0 : CARD_RADIUS,
            }}
          >
            <div style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0, position: 'relative' }}>
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0, position: 'relative' }}>
            {!settingsOpen && (
              <PageEnter page={page} entry={toggle.closed && !toggle.keyboard} returning={returning}>
                <ErrorBoundary label="this page" key={page}>
                  {welcome ? <Welcome kind={welcome} /> : <PageView page={page} />}
                </ErrorBoundary>
              </PageEnter>
            )}
            <MemoryBanner />
            </div>
            {/* Settings covers the workspace, dock included, as on the desktop. */}
            {showPage && <Dock sidebarOpen={panelOpen} />}
            {showPage && page === 'home' && <ComputerLiveView />}
            <PreviewIntegration />
            </div>
          </div>
          {panelOpen && !returning && <SidebarResizeHandle />}
          {/* Keep Settings at full width while the workspace columns change underneath. */}
          <Presence
            show={settingsOpen}
            onGone={() => { if (toggle.leaving) setLastToggle({ ...toggle, leaving: false }) }}
            enter={toggle.keyboard ? undefined : SETTINGS_ENTER()}
            exit={toggle.keyboard ? { ...SETTINGS_EXIT, duration: 0 } : SETTINGS_EXIT}
            style={{ position: 'absolute', left: 0.6, right: 0.6, top: 0.6, bottom: 0.6 }}
          >
            <ErrorBoundary label="this page" key="settings">
              <SettingsScreen />
            </ErrorBoundary>
          </Presence>
        </div>
      </div>
      </>}
      <OnboardingLayer show={onboarding} />
      <HandoffController />
      <TurnAnnouncer />
      <Palette />
      <ThreadSwitcher />
      <NewChatFromSelectionOverlay />
      <HandoffDialog />
      <MigrateDialog />
      <SessionsDialog />
      <ArchivedDialog />
      <EnvironmentOverlay />
      <EnvironmentDialogs />
      <WorkspaceDialogs />
      <CloseGuard />
      <CloseDirtyDialog />
      <OutsideFileDialog />
      <WebPageUi />
      <GhSetupSheet />
      <Toaster />
      <ZoomPill />
      {/* While the daemon connection is lost, nothing in the window takes a click (`shell/Connection.tsx`). */}
      <ConnectionShield paused={onboarding && !releasing} />
      <AppUpdateSurface />
      <WhatsNewSurface />
      <HarnessUpdatesFollower />
      <NetworkIntroSurface />
      <AccountOffersSurface />
      <SidebarDragLayer />
      <ResizeCaptureLayer />
      <DockResizeCapture />
      <TasksDragLayer />
      <ProjectDragLayer />
      <TabDragLayer />
      <SplitDragLayer />
      <TabsDragLayer />
      {/* Linux client-side decorations: the window's resize edges, over everything (`nav/WindowControls.tsx`). */}
      <ResizeEdges />
      <ThemeFade />
    </div>
  )
}

/** Settings is a layer over the workspace (`App.tsx:325-333`): it enters 8px from the right (spring, 300 ms) and leaves 6px to the right in 120 ms. */
const SETTINGS_ENTER = (): PaintTransformProps | undefined => {
  if (!PATCHED_NATIVE) return undefined
  if (REDUCED_MOTION) return { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.15, ease: [...EASE.out] } }
  // `paintTransform` has no spring: a critically damped one (`bounce: 0`) settles like smooth-out, which is what this uses.
  return { initial: { opacity: 0, translateX: 8 }, animate: { opacity: 1, translateX: 0 }, transition: { duration: 0.3, ease: [...EASE.smoothOut] } }
}
const SETTINGS_EXIT = { to: { opacity: 0, translateX: 6 }, duration: 0.12 } as const

function HomePlaceholder() {
  const t = useTheme()
  const color = ink(t, 0.085)
  const chat = useApp(s => !!s.selectedId)
  return (
    <div testId="home-placeholder" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, paddingLeft: GUTTER, paddingRight: GUTTER, paddingBottom: 16, justifyContent: 'flex-end', overflow: 'hidden' }}>
      <div style={{ width: '100%', maxWidth: useMessageColumnWidth(), alignSelf: 'center', display: 'flex', flexDirection: 'column', gap: 12 }}>
        {chat && <>
          <div style={{ width: '45%', height: 38, borderRadius: 18, backgroundColor: color, alignSelf: 'flex-end', marginBottom: 20 }} />
          {(['72%', '91%', '56%'] as const).map(width => <div key={width} style={{ width, height: 10, borderRadius: 5, backgroundColor: color }} />)}
          <div style={{ width: '100%', height: 132, borderRadius: 12, backgroundColor: ink(t, 0.045), marginTop: 8, marginBottom: 72 }} />
        </>}
        <div style={{ width: '100%', height: 80, borderRadius: 16, backgroundColor: color }} />
      </div>
    </div>
  )
}

/**
 * A page switch from the rail or a menu rises in like `t-section-enter` (6px,
 * 250 ms smooth-out). The first page, and switches from a shortcut, appear at once.
 * `entry`: the page was just uncovered by closing settings with the pointer.
 */
function PageEnter({ page, entry, returning, children }: { page: string; entry: boolean; returning: boolean; children: ReactNode }) {
  // Give the list a layout frame before starting the fade. Otherwise a slow
  // first commit can consume the entire entrance while the chat is blank.
  const [waiting, setWaiting] = useState(returning)
  const loading = useApp(s => waiting && !!s.selectedId && !s.open.loaded)
  const hold = waiting && page === 'home'
  useEffect(() => {
    if (!waiting || returning) return
    if (page !== 'home') { setWaiting(false); return }
    // Hand a prolonged load or connection failure back to the page's own
    // sync indicator so the composer and navigation always become usable.
    if (loading) {
      const timer = setTimeout(() => setWaiting(false), 400)
      return () => clearTimeout(timer)
    }
    const stop = onFrame(() => { stop(); setWaiting(false) })
    return stop
  }, [waiting, returning, loading, page])
  const [shown, setShown] = useState({ page, play: entry, homeEntry: entry && page === 'home' })
  if (shown.page !== page) setShown({ page, play: !getNav().keyboardNav, homeEntry: false })
  return (
    <>
      {!returning && <Rise key={shown.page} hold={hold} kind={shown.homeEntry ? 'surface' : 'section'} play={shown.play && shown.page === page} style={{ flexGrow: 1, minHeight: 0 }}>
        {children}
      </Rise>}
      <Presence show={hold} exit={{ to: { opacity: 0 }, duration: 0.12 }} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, pointerEvents: 'none' }}>
        <HomePlaceholder />
      </Presence>
    </>
  )
}

/** The rail destination's page. */
function PageView({ page }: { page: Page }) {
  switch (page) {
    case 'home':
      return <SplitWorkspace><HomePage /></SplitWorkspace>
    case 'notes': return <NotesPage />
    case 'tasks': return <TasksPage />
    case 'schedules': return <SchedulesPage />
    case 'usage':
      return <UsagePage />
    case 'pulls':
      return <PullRequestsPage />
    default:
      return <ElsewherePage page={page} />
  }
}

function HomePage() {
  return <SubagentPageMotion><ConversationPage /></SubagentPageMotion>
}

function ConversationPage() {
  const selectedId = useApp((s) => s.selectedId)
  if (!selectedId) return <Draft />
  return <ThreadPage selectedId={selectedId} />
}

const ELSEWHERE: Record<Exclude<Page, 'home'> | 'settings', { icon: string; title: string }> = {
  notes: { icon: N.note, title: 'Notes' },
  tasks: { icon: N.tasks, title: 'Tasks' },
  schedules: { icon: N.schedules, title: 'Schedules' },
  pulls: { icon: N.pullRequest, title: 'Pull requests' },
  usage: { icon: N.usage, title: 'Usage' },
  settings: { icon: N.settings, title: 'Settings' },
}

function ElsewherePage({ page }: { page: Exclude<Page, 'home'> | 'settings' }) {
  const t = useTheme()
  const { icon, title } = ELSEWHERE[page]
  return (
    <div testId={`page-${page}`} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 10 }}>
      <Icon source={icon} size={28} color={t.iconTertiary} />
      <Label color={t.text} size={15}>
        {title}
      </Label>
      <Label color={t.textSecondary}>{`Not in the GPUIX build yet. Open the desktop app to use ${title}.`}</Label>
    </div>
  )
}
