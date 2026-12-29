// What a group shows (ADE-54): the chat (the leaf's conversation page) or the active document tab. Only the active tab of each
// group is mounted: switching unmounts the old body and GPUIX releases it. Terminals keep their daemon session (the next mount
// replays it); the browser keeps its one native web view per thread (`preview/Surface.tsx` places it in whichever slot shows).
import { Working } from '../kit/Working.tsx'
import { toastProblem } from '../problems/toast.ts'
import { useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import type { TerminalInfo, Thread } from '../../../../packages/koko-client/src/types.ts'
import { subagentThreadPhase } from '../../../../packages/koko-client/src/subagents.ts'
import { closePaneState, createPane, machineOfThreadId, PaneProvider, requireThreadClient, selectPaneThread, threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { getGroup, updateGroup, useGroup } from '../split/store.ts'
import { observeElementBounds } from '../native/layout.ts'
import { ErrorBoundary } from '../shell/ErrorBoundary.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { Button } from '../kit/Button.tsx'
import { DOCK_ICONS } from '../dock/icons.ts'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { useNav } from '../nav/store.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { LoadingLines } from '../dock/loading.tsx'
import { FileViewer } from '../dock/Explorer.tsx'
import { DiffPane } from '../dock/Diff.tsx'
import { PdfAttachmentTab } from '../dock/PdfPreview.tsx'
import { ReviewPane } from '../dock/Review.tsx'
import { RecapPane } from '../recap/RecapPane.tsx'
import { SwarmCanvasTab } from '../dock/SwarmCanvas.tsx'
import { ArtifactTab } from '../dock/Artifacts.tsx'
import { Screen } from '../terminal/Terminal.tsx'
import { clientFor, useMachines } from '../machines/index.ts'
import { PreviewPane } from '../preview/Preview.tsx'
import { Detail } from '../pulls/PrDetail.tsx'
import { PR_SCROLL_LAYOUT } from '../pulls/scroll-layout.ts'
import { goPage } from '../nav/history.ts'
import { NoteEditor } from '../notes/NoteEditor.tsx'
import { TaskDetail } from '../tasks/TaskDetail.tsx'
import { useTasks } from '../tasks/store.ts'
import { VisualTab } from '../transcript/Visual.tsx'
import { MermaidTab } from '../transcript/MermaidBlock.tsx'
import { SvgTab } from '../transcript/SvgBlock.tsx'
import { loadFull as loadFullThreadImage, useThreadImage } from '../transcript/ThreadImage.tsx'
import { useAssetSource } from '../transcript/assetSource.ts'
import { imageSource } from '../../../../packages/koko-client/src/responseImages.ts'
import { ZoomPane } from '../motion/ZoomSurface.tsx'
import { SkillPage } from '../skills/SkillPage.tsx'
import { skillReadScope, useThreadSkillContext } from '../skills/threadSkills.ts'
import { openSkillFile } from '../transcript/skillChip.ts'
import { resolveWorkspaceFile } from '../transcript/fileLinks.ts'
import { allowOutsideFile } from '../transcript/outsideFile.ts'
import { activeTab, CHAT, tabKey, type Tab } from './model.ts'
import { closeTabAction, keepTab, openTab, registerHostedPane } from './open.ts'
import { useThreadRecord } from './Strip.tsx'
import { ChatHidden, DocumentKeys, type DocumentKey } from './hidden.ts'
import { registerDocumentFocus } from './documentFocus.ts'

/**
 * A leaf's content: `children` is its conversation page. A document tab is drawn over it; the chat stays mounted underneath
 * once it has been shown (opacity 0, no pointer events, never `visibility: hidden`), so ⌘1 returns at once to the same
 * reading position instead of rebuilding the transcript. Other document tabs mount only while active.
 */
export function GroupContent({ leafId, children }: { leafId: string; children: ReactNode }) {
  const group = useGroup(leafId)
  const selected = useApp((s) => s.selectedId)
  const tab = activeTab(group)
  const doc = !!group.threadId && group.threadId === selected && group.active !== CHAT && tab.kind !== 'chat'
  const [chatShown, setChatShown] = useState(!doc)
  if (!doc && !chatShown) setChatShown(true)
  const key = tabKey(tab)
  const preview = group.preview === key
  return <>
    {(chatShown || !doc) && (
      <div testId={doc ? `chat-hidden-${leafId}` : undefined} style={doc
        ? { position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', flexDirection: 'column', opacity: 0, pointerEvents: 'none' }
        : { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, position: 'relative' }}>
        <ChatHidden.Provider value={doc}>{children}</ChatHidden.Provider>
      </div>
    )}
    {doc && (
      <DocumentHost key={key} leafId={leafId} testId={`tab-body-${key}`} onUsed={preview ? () => keepTab(leafId, key) : undefined}>
        <ErrorBoundary label="this tab">
          <TabBody leafId={leafId} threadId={group.threadId!} tab={tab}>{children}</TabBody>
        </ErrorBoundary>
      </DocumentHost>
    )}
  </>
}

/** A document tab's box. It takes keyboard focus when it opens, so typing never lands in the hidden chat's composer. A preview
 *  tab the reader scrolls or types in is kept (single click → italic tab → permanent once used). */

export function DocumentHost({ testId, leafId, onUsed, children }: { testId: string; leafId?: string; onUsed?: () => void; children: ReactNode }) {
  const renderer = useGpuixRequired()
  const [node, setNode] = useState<PublicInstance | null>(null)
  const keys = useRef<((event: DocumentKey) => boolean) | null>(null)
  useEffect(() => { if (node) renderer.focusElement?.(node.id) }, [node, renderer])
  // Re-opening the thread returns focus to the document on top (#771).
  useEffect(() => leafId && node ? registerDocumentFocus(leafId, () => renderer.focusElement?.(node.id)) : undefined, [leafId, node, renderer])
  return <div ref={setNode} testId={testId} tabIndex={-1} onScroll={onUsed}
    onKeyDown={(event: DocumentKey & { preventDefault(): void }) => { if (keys.current?.(event)) { event.preventDefault(); return } onUsed?.() }}
    style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, overflow: 'hidden', position: 'relative' }}><DocumentKeys.Provider value={keys}>{children}</DocumentKeys.Provider></div>
}

function TabBody({ leafId, threadId, tab, children }: { leafId: string; threadId: string; tab: Tab; children: ReactNode }) {
  const thread = useThreadRecord(threadId)
  switch (tab.kind) {
    case 'chat': return children
    // Switching tabs is instant (spec §1.5): no pane entrance on the content.
    case 'file': return <FileViewer key={tabKey(tab)} {...(tab.root === 'project' ? { projectId: thread?.project_id, threadId } : { threadId })} path={tab.path} line={tab.line} instant />
    case 'diff': return thread ? <DiffPane key={tab.path ?? '*'} thread={thread} mode="all" path={tab.path} acceptDiffFocus={!tab.path} /> : <LoadingLines />
    case 'terminal': return <TerminalTab leafId={leafId} threadId={threadId} tab={tab} />
    case 'preview': return <PreviewPane threadId={threadId} />
    case 'review': return thread ? <Measured>{(width) => <ReviewPane thread={thread} width={width} />}</Measured> : <LoadingLines />
    case 'recap': return <RecapPane threadId={threadId} />
    case 'swarm': return <Measured>{(width) => <SwarmCanvasTab threadId={threadId} width={width} />}</Measured>
    case 'pr': return <PrTab projectId={tab.projectId} number={tab.number} repo={tab.repo} viewKey={`${threadId}:${tabKey(tab)}`} onClose={() => closeTabAction(leafId, tabKey(tab))} />
    case 'note': return <Measured>{(width) => <NoteEditor key={tab.id} id={tab.id} width={width} onClose={() => closeTabAction(leafId, tabKey(tab))} />}</Measured>
    case 'task': return <TaskTab id={tab.id} onClose={() => closeTabAction(leafId, tabKey(tab))} />
    case 'visual': return <VisualTab threadId={threadId} visualId={tab.id} />
    case 'artifact': return <ArtifactTab threadId={threadId} path={tab.path} url={tab.url} />
    case 'mermaid': return <MermaidTabWithKeys code={tab.code} />
    case 'svg': return <SvgTab code={tab.code} />
    case 'image': return <ImageTab threadId={threadId} source={tab.source} label={tab.label} />
    case 'pdf': return <PdfAttachmentTab threadId={threadId} assetId={tab.assetId} name={tab.name} />
    case 'thread': return <ChildThreadTab leafId={leafId} childId={tab.id}>{children}</ChildThreadTab>
    case 'skill': return <SkillTab leafId={leafId} threadId={threadId} tab={tab} />
  }
}

/** A skill's page, read with the thread's project and agent on the machine the skill was named on. "Open in editor" opens
 *  a file of it the way a chat file link does (a workspace tab, or read-only once allowed outside the workspace). */
function SkillTab({ leafId, threadId, tab }: { leafId: string; threadId: string; tab: Extract<Tab, { kind: 'skill' }> }) {
  const { context } = useThreadSkillContext(threadId)
  const machineId = tab.machineId ?? context?.machineId
  const client = threadClientOrNull(threadId, machineId)
  const openFile = (path: string) => {
    void (async () => {
      if (!client) throw new Error("This skill's machine isn't connected.")
      await openSkillFile({
        resolveWorkspace: (file) => resolveWorkspaceFile(client, threadId, file),
        allowOutside: (file) => allowOutsideFile(client, threadId, file),
        openTab: (file) => { openTab(threadId, { kind: 'file', path: file, root: 'thread' }, { leaf: leafId }) },
      }, { name: tab.name, path })
    })().catch((error) => toastProblem(error, { action: 'open the file' }))
  }
  return <Measured>{(width) => <SkillPage key={tab.path} path={tab.path} name={tab.name} client={client} scope={context ? skillReadScope(context) : undefined} threadId={threadId} width={width} onOpenFile={openFile} />}</Measured>
}

/** Width for bodies that lay out by it (Review, a PR). */
function Measured({ children, defer = false }: { defer?: boolean; children: (width: number) => ReactNode }) {
  const renderer = useGpuixRequired()
  const [host, setHost] = useState<PublicInstance | null>(null)
  const [width, setWidth] = useState<number | null>(defer ? null : 720)
  useEffect(() => host ? observeElementBounds(renderer, host.id, (e) => { if (e.rect) setWidth((w) => w != null && Math.abs(w - e.rect!.width) < 0.5 ? w : e.rect!.width) }) : undefined, [renderer, host])
  return <div ref={setHost} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>{width == null ? <LoadingLines /> : children(width)}</div>
}

/** One terminal session. A session that is gone (the daemon restarted) offers a fresh shell in the same tab. */
export function TerminalTab({ leafId, threadId, tab, onReplace, onExit }: { leafId?: string; threadId: string; tab: Extract<Tab, { kind: 'terminal' }>; onReplace?: (id: string) => void; onExit?: () => void }) {
  const open = useApp((s) => s.status === 'open')
  // A terminal on another machine follows that machine's connection (it is listed from, and restarted on, that machine).
  // A thread's own terminal follows the machine that owns the thread, when that is another machine.
  const machineId = tab.machineId
  const ownerId = machineId ?? machineOfThreadId(threadId)
  const machine = useMachines().find((m) => m.machineId === ownerId)
  const threadLive = useThreadLive(threadId)
  const connected = machineId ? !!machine && !machine.offline : ownerId ? threadLive : open
  const [info, setInfo] = useState<TerminalInfo | 'missing' | null>(null)
  // A remote thread terminal already found keeps its screen through a drop (the screen resubscribes on reconnect);
  // only a shell not yet found is checked again, and only when its machine flips back to reachable.
  const found = useRef<string | null>(null)
  const checkKey = `${machineId ?? ''}\u0000${threadId}\u0000${tab.id}`
  const key = tabKey(tab)
  useEffect(() => {
    if (!connected) {
      if (machineId) setInfo('missing')
      else if (ownerId) setInfo((prev) => prev && prev !== 'missing' ? prev : 'missing')
      return
    }
    if (!machineId && ownerId && found.current === checkKey) return
    let live = true
    setInfo(null)
    // The away-tolerant read returns nothing while the thread's machine is away, so the away check never throws or toasts.
    try {
      const client = machineId ? clientFor(machineId) : threadClientOrNull(threadId)
      if (!client) setInfo('missing')
      else void client.call('terminals.list', machineId ? {} : { thread_id: threadId }).then((result) => {
        if (!live) return
        const foundInfo = result.terminals.find((t) => t.id === tab.id)
        if (foundInfo) found.current = checkKey
        setInfo(foundInfo ?? 'missing')
      }, () => { if (live) setInfo('missing') })
    } catch { setInfo('missing') }
    return () => { live = false }
  }, [threadId, tab.id, connected, machineId, ownerId, checkKey])
  const restart = async () => {
    const created = machineId
      ? await clientFor(machineId).call('terminals.create', { cols: 100, rows: 24 })
      : await requireThreadClient(threadId).call('terminals.create', { thread_id: threadId, cols: 100, rows: 24 })
    if (!leafId) return onReplace?.(created.id)
    updateGroup(leafId, (g) => ({ ...g, tabs: g.tabs.map((t) => tabKey(t) === key ? { kind: 'terminal', id: created.id, ...(machineId ? { machineId } : {}) } : t), active: `terminal:${created.id}` }))
  }
  if (info === null) return <LoadingLines testId="terminal-tab-loading" />
  if (info === 'missing') {
    // A thread terminal whose machine is away is not known to have ended: name the machine, offer no fresh shell
    // (one could only start on that same machine), and let the reachability flip above re-check this same tab.
    const away = !connected && !!ownerId
    const awayName = machine?.name ?? 'That machine'
    return (
      <Empty testId="terminal-tab-ended">
        <EmptyHeader play={false}>
          <EmptyMedia variant="icon" icon={DOCK_ICONS.terminal} />
          <EmptyTitle>{away && !machineId ? `${awayName} is offline` : 'This terminal has ended'}</EmptyTitle>
          <EmptyDescription>{away
            ? machineId
              ? `${awayName} is offline. Its shell may still be running; reopen this tab when it is back.`
              : `Its shell may still be running; this tab will check again when ${awayName} is back.`
            : 'Its shell is no longer running. Start a new one in this tab.'}</EmptyDescription>
        </EmptyHeader>
        {!(away && !machineId) && <EmptyContent><Button size="sm" testId="terminal-tab-restart" onClick={() => void restart().catch((error) => toastProblem(error, { action: 'start a terminal', retry: () => void restart() }))}>Start a new terminal</Button></EmptyContent>}
      </Empty>
    )
  }
  return <div testId="terminal-tab" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
    <Screen key={info.id} info={info} threadId={threadId} {...(machineId ? { machineId } : {})} width={800}
      onTitle={(title) => { if (leafId && title !== tab.title && !tab.cli) updateGroup(leafId, (g) => ({ ...g, tabs: g.tabs.map((t) => tabKey(t) === key ? { ...tab, title } : t) })) }}
      onExit={() => leafId ? closeTabAction(leafId, key) : onExit?.()} />
  </div>
}

function PrTab({ projectId, number, repo, viewKey, onClose }: { projectId: string; number: number; repo?: string; viewKey: string; onClose: () => void }) {
  const project = useApp((s) => s.projects.find((p) => p.id === projectId))
  const loaded = useApp((s) => s.listsLoaded)
  if (!project) return loaded ? <Empty testId="pr-tab-missing"><EmptyHeader play={false}><EmptyMedia variant="icon" icon={N.pullRequest} /><EmptyTitle>Project unavailable</EmptyTitle><EmptyDescription>This pull request’s project is missing from your project list.</EmptyDescription></EmptyHeader><EmptyContent><Button size="sm" testId="pr-tab-close" onClick={onClose}>Close tab</Button></EmptyContent></Empty> : <LoadingLines />
  return <div {...(process.env.KOKO_PR_TAB_ISLANDS === '0' ? {} : PR_SCROLL_LAYOUT)} testId="pr-tab-viewport" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}><Measured defer>{(width) => <Detail key={number} project={project} number={number} repo={repo} viewKey={viewKey} width={width} showBack={false} onBack={() => goPage('pulls')} onChanged={() => {}} />}</Measured></div>
}

function TaskTab({ id, onClose }: { id: string; onClose: () => void }) {
  const task = useTasks((s) => s.tasks[id])
  const loaded = useTasks((s) => s.loaded)
  if (!task) return loaded ? <Empty testId="task-tab-missing"><EmptyHeader play={false}><EmptyMedia variant="icon" icon={N.tasks} /><EmptyTitle>This task is gone</EmptyTitle><EmptyDescription>It was deleted or moved to another workspace.</EmptyDescription></EmptyHeader><EmptyContent><Button size="sm" testId="task-tab-close" onClick={onClose}>Close tab</Button></EmptyContent></Empty> : <LoadingLines />
  return <Measured>{(width) => <TaskDetail task={task} sequence={[task.id]} width={width} />}</Measured>
}

function MermaidTabWithKeys({ code }: { code: string }) {
  const keys = useContext(DocumentKeys)
  return <MermaidTab code={code} keys={keys} />
}

function ImageTab({ threadId, source, label }: { threadId: string; source: string; label?: string }) {
  const target = imageSource(source)
  const keys = useContext(DocumentKeys)
  if (target?.kind === 'asset') return <AssetImageTab path={target.value} label={label} keys={keys} />
  if (target?.kind === 'local') return <LocalImageTab threadId={threadId} source={source} label={label} keys={keys} />
  return <DirectImageTab src={target?.kind ? source : undefined} label={label} keys={keys} />
}

type ZoomKeys = ComponentProps<typeof ZoomPane>['keys']

function LocalImageTab({ threadId, source, label, keys }: { threadId: string; source: string; label?: string; keys: ZoomKeys }) {
  const t = useTheme()
  const loaded = useThreadImage(threadId, source)
  const [full, setFull] = useState<string | null>(null)
  useEffect(() => {
    setFull(null)
    let alive = true
    void loadFullThreadImage(threadId, source).then((resolved) => { if (alive && resolved) setFull(resolved) })
    return () => { alive = false }
  }, [threadId, source])
  const src = full ?? loaded.image?.source
  if (src) return <div testId="image-tab" style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0 }}><ZoomPane src={src} label={label ?? 'Image'} keys={keys} /></div>
  return <div testId="image-tab" style={{ display: 'flex', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
    {loaded.failure ? <Label color={t.textSecondary}>{loaded.failure.reason}</Label> : <Working size={14} label="Loading image" />}
  </div>
}

function AssetImageTab({ path, label, keys }: { path: string; label?: string; keys: ZoomKeys }) {
  const t = useTheme()
  const asset = useAssetSource(path)
  const [full, setFull] = useState<string | null>(null)
  useEffect(() => {
    setFull(null)
    let alive = true
    void asset.loadFull().then((resolved) => { if (alive && resolved) setFull(resolved) })
    return () => { alive = false }
  }, [path])
  const src = full ?? asset.source
  if (src) return <div testId="image-tab" style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0 }}><ZoomPane src={src} label={label ?? 'Image'} keys={keys} /></div>
  return <div testId="image-tab" style={{ display: 'flex', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
    {asset.failed ? <Label color={t.textSecondary}>Unable to load image.</Label> : <Working size={14} label="Loading image" />}
  </div>
}

function DirectImageTab({ src, label, keys }: { src?: string; label?: string; keys: ZoomKeys }) {
  // The picture zooms and pans like the lightbox's (`motion/ZoomSurface.tsx`); the margin is the surface's own.
  if (src) return <div testId="image-tab" style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0 }}><ZoomPane src={src} label={label ?? 'Image'} keys={keys} /></div>
  return <div testId="image-tab" style={{ display: 'flex', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
    <Working size={14} label="Loading image" />
  </div>
}

/**
 * A pinned child thread (native subagent, delegated agent or helper): its live transcript in a pane of its own (`tab:<leaf>:<id>`,
 * never focused: focus stays with the host group). A native subagent is read-only as on its page; a delegated child has its
 * own composer. The tab stays after the child finishes, marked done. "Open thread" leaves for its page.
 */
function ChildThreadTab({ leafId, childId, children }: { leafId: string; childId: string; children: ReactNode }) {
  const paneId = `tab:${leafId}:${childId}`
  const [ready, setReady] = useState(false)
  useEffect(() => {
    createPane(paneId)
    const stop = registerHostedPane(paneId, leafId)
    void selectPaneThread(paneId, childId).catch(console.error)
    setReady(true)
    return () => { stop(); closePaneState(paneId) }
  }, [paneId, leafId, childId])
  if (!ready) return <LoadingLines />
  return <PaneProvider id={paneId}>
    <div testId={`child-tab-${childId}`} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative' }}>
      <ChildBar childId={childId} />
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative' }}>{children}</div>
    </div>
  </PaneProvider>
}

function ChildBar({ childId }: { childId: string }) {
  const t = useTheme()
  const listed = useNav((s) => s.children[childId]) as Thread | undefined
  const open = useApp((s) => (s.open.thread?.id === childId ? s.open.thread : undefined))
  const child = open ?? listed
  const phase = child ? subagentThreadPhase(child) : null
  return <div testId="child-tab-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, height: 36, paddingLeft: 16, paddingRight: 8, flexShrink: 0, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    {child && <ProviderMark kind={child.provider.kind} size={12} />}
    <Label color={t.textSecondary} size={12} truncate style={{ flexShrink: 1 }}>{child?.subagent ? 'Subagent · read-only' : 'Delegated agent'}</Label>
    {phase && <Label color={phase === 'failed' ? t.red : t.textTertiary} size={12}>{phase === 'working' ? 'Working' : phase === 'done' ? 'Done' : phase === 'failed' ? 'Failed' : 'Stopped'}</Label>}
    <div style={{ flexGrow: 1 }} />
    <Button size="sm" variant="ghost" testId="child-tab-open" onClick={() => openThread(childId)}>Open thread</Button>
  </div>
}

/** Pin a child thread (Agents tab, a launch group row, a delegation row) as a tab of the thread on screen. */
export function pinChildThread(parentId: string, child: { id: string; title?: string }, leaf?: string) {
  return openTab(parentId, { kind: 'thread', id: child.id, title: child.title }, { leaf })
}
export { getGroup }
