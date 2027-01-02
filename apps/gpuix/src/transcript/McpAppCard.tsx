// An MCP App (SEP-1865) in the thread, in place of the tool call that opened it — T3 Code's `McpAppFrame.tsx` on Koko's
// visuals host. The app's page is the daemon's snapshot of its `ui://` document, served once per frame ticket with the
// app's own CSP (`crates/koko-daemon/src/mcp_apps.rs`) inside the trusted wrapper (`native/webview.ts` `mcpDocument`).
// Its JSON-RPC goes through the shared host (`packages/koko-client/src/mcpApps.ts`) with T3's consent rules; tool calls
// and reads reach the thread's live session through `threads.mcp_apps.*`, which never starts one, so an app whose session
// ended stays viewable and says it is view only. The figure is borderless like a visual unless the app prefers a border,
// as tall as the app reports (80–2,000 px), and follows the theme through `ui/notifications/host-context-changed`.
// It is live while on screen (`liveSlot`); leaving the screen retains its document and host hidden and muted for a
// short grace period (`appRetention.ts`, longer when the chat or window hides), counted against the shared document
// cap in `visualDocs.ts`, so coming back inside the grace shows the same live app with its state intact and no
// reload, while expiry, eviction, explicit close, and in-app navigation stop it as before. A consent question
// raised while it is hidden waits until the card is back on screen, and the answer outlives a reload (`answers`), so
// a call the app repeats on every load asks once. Full screen keeps its row mounted. A dialog
// that asks the person returns the app inline and hides the page so the question stays on top.
// `ui/request-display-mode` takes it full screen (T3's rules: only from a press in the app with no input elsewhere in the
// window for 5 s, never while the thread or Koko is asking something, one app at a time): the same live document moves into
// the full-window view (`McpAppFullscreen.tsx`), so it keeps its state, and comes back inline when focus leaves it.
import { Working } from '../kit/Working.tsx'
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useGpuixRequired } from '@gpuix/react'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import {
  clampMcpAppHeight, makeMcpAppAnswers, makeMcpAppHost, mcpAppAllowAttribute, mcpAppConsent, mcpAppMayGoFullscreen, mcpAppStyleVariables, mcpAppToolResult,
  MCP_APP_DEFAULT_HEIGHT, MCP_APP_MAX_HEIGHT, McpAppRefusal, type McpAppAnswers, type McpAppAsk, type McpAppDisplayMode, type McpAppHost, type McpAppHostContext,
} from '../../../../packages/koko-client/src/mcpApps.ts'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { callThread, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { sinceUserInput } from '../platform/userInput.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toastProblem } from '../problems/toast.ts'
import { useTranscriptRowLease } from './Window.tsx'
import { ProblemState } from '../kit/Problem.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { glyph, Icon } from '../icons.tsx'
import { webHost } from '../native/webview.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { launchBrowser } from '../preview/browser.ts'
import { saveAppFile } from '../platform/files.ts'
import { sendToThread } from '../composer/store.ts'
import { useChatHidden } from '../tabs/hidden.ts'
import { useNav } from '../nav/store.ts'
import { observeElementBounds } from '../native/layout.ts'
import { webDocumentEnter } from '../motion/kit.tsx'
import { hydrateToolOutput } from './store.ts'
import { claimDoc, docState, dropDoc, listenDoc, liveSlot, markDocReady, mcpDocId, releaseDoc, reloadDoc, subscribeDocs, themeDoc, type DocSource } from './visualDocs.ts'
import { figureTheme, VisualSlot } from './Visual.tsx'
import { McpAppFullscreen } from './McpAppFullscreen.tsx'
import { visualMode } from './visualFallback.ts'
import { AppAskQueue, AppRetention, type AppRetainReason } from './appRetention.ts'

type ToolBlock = Extract<Block, { kind: 'tool' }>
const APP = glyph('dashboard-square-01')
const LIVE = visualMode(webHost.available) === 'live'
/** Each app's last reported height, so a remount keeps the figure's size. */
const heights = new Map<string, number>()
/** What the person answered each app's tool calls, kept while Koko runs. */
const answers = new Map<string, McpAppAnswers>()

/** The app that is full screen now, if any: one at a time. */
let fullscreenApp: string | null = null
/** The daemon's words when the thread's session is gone (`orchestrator/mcp_apps.rs` `SESSION_STOPPED`). */
const SESSION_STOPPED = 'session has ended'

/** Why the app is not running in place. */
type Stopped = null | 'navigated' | 'closed' | 'retired'

/** What the mounted card lends a live or retained app: its setters and renderer, withdrawn when it unmounts. */
interface Presenter {
  renderer: object
  setHeight: (height: number) => void
  setDisplayMode: (mode: McpAppDisplayMode) => void
  setConnected: (connected: boolean) => void
  setStopped: (stopped: Stopped) => void
}

/** Values the host reads without being rebuilt (a rebuild would lose the app's session). */
interface LiveValues {
  theme: ReturnType<typeof figureTheme>
  width: number
  status: string | null
  toolDefinition: unknown
  displayMode: McpAppDisplayMode
  viewer: { width: number; height: number }
}

/** One app's document host, kept across the card leaving the screen until its grace period or the cap ends it. */
interface AppEntry {
  id: string
  host: McpAppHost
  retention: AppRetention
  asks: AppAskQueue<McpAppAsk>
  pressed: boolean
  live: LiveValues
  presenter: Presenter | null
  renderer: object
  stopListening: () => void
  fallback: ReturnType<typeof setTimeout>
}

const entries = new Map<string, AppEntry>()
const entryWatchers = new Set<() => void>()
const notifyEntries = () => { for (const watch of entryWatchers) watch() }
const subscribeEntries = (watch: () => void) => { entryWatchers.add(watch); return () => { entryWatchers.delete(watch) } }
const isCurrent = (entry: AppEntry) => entries.get(entry.id) === entry

/**
 * End an app now: waiting consent questions end unanswered, the host is torn down, and the document is destroyed
 * (revoking its ticket). A stale entry, already replaced by a newer round, ends nothing.
 */
function destroyEntry(entry: AppEntry, stopped: Stopped, host: 'teardown' | 'dispose' = 'teardown') {
  if (!isCurrent(entry)) return
  entries.delete(entry.id)
  entry.asks.dropAll()
  entry.stopListening()
  clearTimeout(entry.fallback)
  if (stopped) entry.presenter?.setStopped(stopped)
  if (host === 'teardown') void entry.host.teardown()
  else entry.host.dispose()
  dropDoc(entry.id)
  notifyEntries()
}

/**
 * Keep the app alive off screen for its grace period: hidden, muted, its last press forgotten so nothing it does
 * while hidden counts as the person acting in it, and counted against the shared document cap. A round already
 * running keeps its original deadline, however the card leaves again meanwhile.
 */
function retainEntry(entry: AppEntry, reason: AppRetainReason) {
  if (!isCurrent(entry)) return
  const started = entry.retention.begin(reason, Date.now())
  if (!started) return
  entry.pressed = false
  webHost.mute(entry.id, true)
  releaseDoc(entry.id, docState(entry.id)?.owner ?? null, {
    graceMs: Math.max(0, started.deadline - Date.now()),
    onGone: () => destroyEntry(entry, null),
  })
  notifyEntries()
}

function useDocReady(id: string) {
  return useSyncExternalStore(subscribeDocs, () => { const d = docState(id); return d ? `${d.owner ?? ''}|${d.ready ? 1 : 0}|${d.error ? 1 : 0}` : '' })
}

/** The question for each kind of request, worded for the person: what the app wants, then the app's own words. */
function question(ask: McpAppAsk): { title: string; action: string } {
  switch (ask.kind) {
    case 'tool': return { title: `Allow ${ask.server} to run ${ask.tool}?`, action: 'Run tool' }
    case 'message': return { title: `Send this message from ${ask.server}?`, action: 'Send message' }
    case 'download': return { title: `Save files from ${ask.server}?`, action: 'Save' }
  }
}
const clip = (text: string, max = 600) => (text.length > max ? `${text.slice(0, max)}…` : text)

export const McpAppCard = memo(function McpAppCard({ block, threadId }: { block: ToolBlock; threadId: ThreadId }) {
  const app = block.mcpApp!
  const t = useTheme(), renderer = useGpuixRequired()
  const id = mcpDocId(threadId, block.call.id)
  const theme = useMemo(() => figureTheme(t), [t])
  const status = useApp(s => s.open.thread?.id === threadId ? s.open.thread.status : null)
  const raw = useDocReady(id)
  const [owner, readyFlag, errorFlag] = raw.split('|')
  const inline = owner === 'inline', ready = readyFlag === '1', failed = errorFlag === '1'
  const [height, setHeight] = useState(() => heights.get(id) ?? MCP_APP_DEFAULT_HEIGHT)
  const [width, setWidth] = useState(0)
  const [wanted, setWanted] = useState(false)
  const [stopped, setStopped] = useState<Stopped>(null)
  /** Whether the thread's session can run the app's requests (unknown until the first answer). */
  const [connected, setConnected] = useState<boolean | null>(null)
  const [toolDefinition, setToolDefinition] = useState<unknown>(undefined)
  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>('inline')
  const [viewer, setViewer] = useState({ width: 0, height: 0 })
  const windowVisible = useSyncExternalStore(onWindowVisibility, isWindowVisible)
  const fullscreen = displayMode === 'fullscreen'
  const figure = useRef<{ id: number } | null>(null)
  const hidden = useChatHidden()
  const shown = useNav(state => state.page === 'home' && !state.settingsOpen) && !hidden && windowVisible
  const canLive = LIVE && shown && !stopped
  // Full screen keeps its row mounted and the app live wherever the row scrolled to (the row is pinned in its list).
  useTranscriptRowLease(fullscreen)
  const active = (wanted || fullscreen) && canLive
  const source: DocSource = { kind: 'mcp', toolCallId: block.call.id, allow: mcpAppAllowAttribute(app) }
  // The consent question waiting for the person, shown only while this card is on screen to ask it.
  const askSeq = useSyncExternalStore(subscribeEntries, () => entries.get(id)?.asks.current?.seq ?? 0)
  const asking = askSeq ? entries.get(id)?.asks.current ?? null : null
  const shownAsk = shown && !stopped ? asking : null

  const presenter = useMemo<Presenter>(() => ({ renderer, setHeight, setDisplayMode, setConnected, setStopped }), [renderer])
  const liveValues: LiveValues = { theme, width, status, toolDefinition, displayMode, viewer }
  const latest = useRef({ active, shown, stopped, liveValues })
  latest.current = { active, shown, stopped, liveValues }

  // The tool's definition, for `hostContext.toolInfo`; a failure means the session cannot serve the app now.
  const probe = () => void callThread(threadId, 'threads.mcp_apps.tool', { thread_id: threadId, tool_call_id: block.call.id, name: app.tool })
    .then(info => { setConnected(true); setToolDefinition(info.tool ?? undefined) }, () => setConnected(false))
  useEffect(probe, [threadId, block.call.id, status === 'running'])
  // The app's own result is part of what it shows; fetch an omitted one.
  useEffect(() => { if (block.outputOmitted) void hydrateToolOutput(threadId, block) }, [threadId, block.outputOmitted])

  // Live while on screen, like a visual.
  const slot = useRef<ReturnType<typeof liveSlot> | null>(null)
  useEffect(() => { const claim = liveSlot(id, setWanted); slot.current = claim; return () => { claim.release(); slot.current = null } }, [id])
  useEffect(() => {
    if (figure.current === null) return
    return observeElementBounds(renderer, figure.current.id, e => {
      const r = e.rect
      if (r) setWidth(w => Math.abs(w - r.width) < 1 ? w : Math.round(r.width))
      slot.current?.update(r && e.clippedRect ? Math.max(0, e.clippedRect.height) : 0)
    })
  }, [renderer, id])

  // The card lends itself to the app while mounted. Unmounting (the row virtualised away, another thread opened)
  // retains the app instead of destroying it; a card that was live counts as hidden, one already off screen keeps
  // the deadline its scroll-away set.
  useEffect(() => {
    const entry = entries.get(id)
    if (entry) { entry.presenter = presenter; entry.renderer = renderer }
    return () => {
      const current = entries.get(id)
      if (!current || current.presenter !== presenter) return
      current.presenter = null
      if (!latest.current.stopped) retainEntry(current, latest.current.active ? 'hidden' : 'scroll')
    }
  }, [id, presenter, renderer])

  // One host per document, in the registry: created when the card first claims the document, resumed as the same
  // host when the card comes back inside the grace period, retained when it leaves.
  useEffect(() => {
    if (!active) {
      const entry = entries.get(id)
      if (entry && !stopped) retainEntry(entry, shown ? 'scroll' : 'hidden')
      return
    }
    const existing = entries.get(id)
    if (existing) {
      existing.presenter = presenter
      existing.renderer = renderer
      existing.live = { ...latest.current.liveValues, displayMode: existing.live.displayMode }
      if (existing.live.displayMode !== displayMode) setDisplayMode(existing.live.displayMode)
      existing.retention.resume()
      const wasReady = docState(id)?.ready
      claimDoc(threadId, app.id, existing.live.displayMode === 'fullscreen' ? 'modal' : 'inline', theme, source)
      webHost.mute(id, false)
      if (wasReady) webDocumentEnter(id, webHost.present)
      notifyEntries()
      return
    }
    const entry: AppEntry = {
      id, host: null as never, retention: new AppRetention(), asks: new AppAskQueue<McpAppAsk>(notifyEntries),
      pressed: false, live: latest.current.liveValues, presenter, renderer, stopListening: () => {}, fallback: 0 as never,
    }
    const hostContext = (): McpAppHostContext => ({
      theme: entry.live.theme.appearance === 'light' ? 'light' : 'dark',
      styles: { variables: mcpAppStyleVariables(entry.live.theme.variables) },
      displayMode: entry.live.displayMode,
      availableDisplayModes: ['inline', 'fullscreen'],
      // Full screen is a fixed box the app must fit; inline, the figure grows to the height the app reports.
      containerDimensions: entry.live.displayMode === 'fullscreen'
        ? { width: entry.live.viewer.width, height: entry.live.viewer.height }
        : { width: entry.live.width, maxHeight: MCP_APP_MAX_HEIGHT },
      platform: 'desktop',
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      userAgent: 'koko',
      deviceCapabilities: { touch: false, hover: true },
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      ...(entry.live.toolDefinition === undefined ? {} : { toolInfo: { tool: entry.live.toolDefinition } }),
    })
    // The app hears why its request failed, in the daemon's words.
    const request = async <T,>(run: () => Promise<T>): Promise<T> => {
      try { return await run() } catch (error) {
        if (error instanceof McpAppRefusal) throw error
        if (errorMessage(error).includes(SESSION_STOPPED)) entry.presenter?.setConnected(false)
        throw new McpAppRefusal(problemSentence(error, { action: 'finish the app’s request' }))
      }
    }
    const scope = { thread_id: threadId, tool_call_id: block.call.id }
    const exitFullscreen = () => {
      entry.live.displayMode = 'inline'
      entry.presenter?.setDisplayMode('inline')
    }
    const answered = answers.get(id) ?? makeMcpAppAnswers()
    answers.set(id, answered)
    const consent = mcpAppConsent({
      app, answers: answered,
      toolInfo: name => request(() => callThread(threadId, 'threads.mcp_apps.tool', { ...scope, name })),
      call: (name, args) => request(() => callThread(threadId, 'threads.mcp_apps.call', { ...scope, name, arguments: args as never })),
      read: uri => request(() => callThread(threadId, 'threads.mcp_apps.read', { ...scope, uri })),
      // The app returns inline first, so the question shows over the thread. While the app is retained the
      // question waits in line and is only asked once the card is back on screen, with the same consent as a
      // visible app; it is never answered for a hidden one.
      ask: req => { exitFullscreen(); return entry.asks.ask(req) },
      pressedInApp: () => entry.pressed && !entry.retention.retained,
      openUrl: url => void launchBrowser(url).catch(error => toastProblem(error, { action: 'open the link' })),
      send: async text => { await sendToThread(threadId, { parts: [{ type: 'text', text }] }, entry.live.status === 'running' ? 'queue' : 'send') },
      setContext: context => request(() => callThread(threadId, 'threads.mcp_apps.context', { ...scope, content: (context.content ?? null) as never, structured_content: (context.structuredContent ?? null) as never })).then(() => {}),
      save: async file => { await saveAppFile(entry.presenter?.renderer ?? entry.renderer, file.name, file.bytes) },
    })
    entry.host = makeMcpAppHost({
      app, hostVersion: 'koko', post: message => webHost.sendMcp(id, message), hostContext,
      requestDisplayMode: async mode => {
        const current = entry.live.displayMode
        if (mode === 'fullscreen' && (entry.retention.retained || !mcpAppMayGoFullscreen({
          pressedInApp: entry.pressed, sincePageInputMs: sinceUserInput(),
          asking: entry.asks.current !== null || entry.live.status === 'awaiting-approval', otherFullscreen: fullscreenApp !== null && fullscreenApp !== id,
        }))) return current
        entry.live.displayMode = mode
        entry.presenter?.setDisplayMode(mode)
        return mode
      },
      onRequestTeardown: () => {
        if (!isCurrent(entry)) return
        if (entry.live.displayMode === 'fullscreen') { exitFullscreen(); return }
        void entry.host.teardown().then(() => destroyEntry(entry, 'closed', 'dispose'))
      },
      onSizeChanged: size => {
        // Full screen is a fixed box: its height says nothing about the inline figure.
        if (size.height === undefined || entry.live.displayMode === 'fullscreen') return
        const next = clampMcpAppHeight(size.height)
        heights.set(id, next); entry.presenter?.setHeight(next)
        markDocReady(id)
      },
      ...consent,
    })
    entries.set(id, entry)
    const wasReady = docState(id)?.ready
    claimDoc(threadId, app.id, 'inline', theme, source)
    webHost.mute(id, false)
    if (wasReady) webDocumentEnter(id, webHost.present)
    // An app that never reports a size (an error before its first layout) still shows after a moment.
    entry.fallback = setTimeout(() => { if (isCurrent(entry) && !docState(id)?.error) markDocReady(id) }, 1500)
    entry.stopListening = listenDoc(id, message => {
      if (!isCurrent(entry)) return
      if (message.kind === 'mcp') { entry.pressed = message.pressed; entry.host.receive(message.message); return }
      if (message.kind === 'navigated') { destroyEntry(entry, 'navigated', 'dispose'); return }
      // Retired to make room for another figure: stop at once and offer to show it again, like a closed app.
      if (message.kind === 'retire') { destroyEntry(entry, 'retired'); return }
      if (message.kind === 'ready' && !entry.retention.retained) webDocumentEnter(id, webHost.present)
    })
    notifyEntries()
  }, [active, id])

  // Full screen moves the same document into the viewer, and back inline when it ends. A retained app is left
  // where retention put it; resuming claims it for whichever mode it is in.
  useEffect(() => {
    if (!fullscreen || !docState(id)) return
    fullscreenApp = id
    const move = (owner: 'inline' | 'modal') => {
      const wasReady = docState(id)?.ready
      claimDoc(threadId, app.id, owner, theme, source)
      webHost.mute(id, false)
      if (wasReady) webDocumentEnter(id, webHost.present)
    }
    if (!entries.get(id)?.retention.retained) move('modal')
    return () => {
      if (fullscreenApp === id) fullscreenApp = null
      if (!docState(id) || entries.get(id)?.retention.retained) return
      releaseDoc(id, 'modal')
      move('inline')
    }
  }, [fullscreen, id])
  const changeDisplayMode = (mode: McpAppDisplayMode) => {
    const entry = entries.get(id)
    if (entry) entry.live.displayMode = mode
    setDisplayMode(mode)
  }
  // The thread asking for approval takes the app out of full screen, so the question is seen.
  useEffect(() => { if (status === 'awaiting-approval') changeDisplayMode('inline') }, [status])

  // The call's input and result reach the app once it has initialized.
  const result = useMemo(() => mcpAppToolResult(block.output), [block.output])
  useEffect(() => { entries.get(id)?.host.setToolCall({ arguments: block.call.input, result }) }, [id, block.call.input, result, ready, askSeq])
  // Theme and width changes reach a live app at once, and a retained one keeps the latest for its return.
  useEffect(() => {
    const entry = entries.get(id)
    if (entry && entry.presenter === presenter) entry.live = { ...liveValues, displayMode: entry.live.displayMode }
    themeDoc(id, theme)
    entry?.host.updateHostContext()
  }, [id, theme, width, toolDefinition, displayMode, viewer, status])

  const answer = (yes: boolean) => { if (shownAsk) entries.get(id)?.asks.answer(shownAsk.seq, yes) }
  const reopen = () => { setStopped(null); setHeight(heights.get(id) ?? MCP_APP_DEFAULT_HEIGHT) }
  const border = app.prefers_border === true
  const q = shownAsk ? question(shownAsk.request) : null
  return <div testId="mcp-app-card" data-status={stopped ?? (failed ? 'error' : ready ? 'ready' : 'loading')} style={{ display: 'flex', flexDirection: 'column', marginTop: 14, marginBottom: 12 }}>
    <div ref={figure as never} testId="mcp-app-figure" aria-label={`${app.server} app`}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: stopped ? 'auto' : height, overflow: 'hidden', borderRadius: border ? 12 : 4,
        ...(border ? { borderWidth: 1, borderColor: t.borderLight } : {}) }}>
      {stopped ? <StoppedApp server={app.server} reason={stopped} onShow={reopen} /> : <>
        {failed && <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <ProblemState testId="mcp-app-error" title={`Couldn’t open the ${app.server} app`} body="Reload the app to try again." primary={{ label: 'Reload', onClick: () => reloadDoc(id) }} detail={docState(id)?.error} />
        </div>}
        {!ready && !failed && <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          {LIVE ? <Working size={12} label="Opening app" />
            : <Label color={t.textSecondary} size={13} style={{ textAlign: 'center', maxWidth: 360 }}>Apps need Koko’s built-in web view, which isn’t available on this computer.</Label>}
        </div>}
        <div style={{ position: 'absolute', left: 0, top: 0, right: 0, height }}><VisualSlot id={id} height={height} active={active && inline && !shownAsk} /></div>
      </>}
    </div>
    <div testId="mcp-app-caption" style={{ display: 'flex', alignItems: 'center', gap: 6, height: 24, marginTop: 8, minWidth: 0 }}>
      <Icon source={APP} size={14} color={t.textTertiary} />
      <Label color={t.textSecondary} size={12} lineHeight={16} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{app.server}</Label>
      {connected === false && <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>· View only. Send a message to use the app again.</Label>}
    </div>
    {fullscreen && <McpAppFullscreen server={app.server} onSize={setViewer} onExit={() => { webHost.releaseFocus(); changeDisplayMode('inline') }}>
      {height => <VisualSlot id={id} height={height} active={owner === 'modal' && shown && !shownAsk} />}
    </McpAppFullscreen>}
    {q && shownAsk && <AlertDialog open onOpenChange={open => { if (!open) answer(false) }} testId="mcp-app-ask">
      <AlertDialogHeader>
        <AlertDialogTitle>{q.title}</AlertDialogTitle>
        <AlertDialogDescription>{clip(shownAsk.request.detail)}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="secondary" testId="mcp-app-ask-cancel" onClick={() => answer(false)}>Cancel</AlertDialogClose>
        <AlertDialogClose variant="default" testId="mcp-app-ask-allow" onClick={() => answer(true)}>{q.action}</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>}
  </div>
})

function StoppedApp({ server, reason, onShow }: { server: string; reason: Exclude<Stopped, null>; onShow: () => void }) {
  const t = useTheme()
  return <div testId="mcp-app-stopped" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44, paddingLeft: 12, paddingRight: 8, borderRadius: 12, backgroundColor: t.codeSurface, borderWidth: 1, borderColor: t.borderLight }}>
    <Label color={t.textSecondary} size={13} lineHeight={18} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      {reason === 'navigated' ? `The ${server} app left its page, so Koko stopped it`
        : reason === 'retired' ? `The ${server} app was closed to make room for another figure`
        : `The ${server} app was closed`}
    </Label>
    <Button size="sm" variant="secondary" testId="mcp-app-show" onClick={onShow}>Show app</Button>
  </div>
}
