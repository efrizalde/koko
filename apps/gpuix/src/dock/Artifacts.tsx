import { Working } from '../kit/Working.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { useEffect, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds, type ElementBoundsEvent } from '../native/layout.ts'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { useWebLayer } from '../native/web-occlusion.ts'
import { webHost } from '../native/webview.ts'
import { WebSurface, WEB_SURFACE_HOST } from '../native/WebSurface.tsx'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { visualTheme } from '../preview/theme.ts'
import { visualLink } from '../../../../packages/koko-client/src/visuals.ts'
import { artifactView, publishArtifactPrompt, type ArtifactView } from '../../../../packages/koko-client/src/artifacts.ts'
import type { ArtifactTool, FilesReadResult, Thread } from '../../../../packages/koko-client/src/types.ts'
import { callThread, requireThreadClient, useThreadLive } from '../state.ts'
import { launchBrowser, launchPage } from '../preview/browser.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { TaskWindow, type TaskWindowEntry } from '../tasks/TaskWindow.tsx'
import { Label, useTheme } from '../ui.tsx'
import { ErrorLine, Section } from './parts.tsx'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { Button } from '../kit/Button.tsx'
import { artifactBrowserCopy, type ArtifactBrowserPhase } from './artifactFallback.ts'
import { TextField } from '../kit/Field.tsx'
import { openTab } from '../tabs/open.ts'
import { artifactsSpoken } from './artifactsSpoken.ts'

/** `--font-mono-family` (kit.css): JetBrains Mono first. */
const FONT_CODE = 'JetBrains Mono'

export function ArtifactsPane({ thread }: { thread: Thread }) {
  const t = useTheme()
  const [items, setItems] = useState<ArtifactTool[]>([])
  const [before, setBefore] = useState<number | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const failed = useRef<'load' | 'older' | 'publish'>('load')
  const [busy, setBusy] = useState(false)
  const [listBusy, setListBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [refresh, setRefresh] = useState(0)
  // An away machine shows as the list's error ("SatyaMas is offline"); the list is read again when it is back.
  const live = useThreadLive(thread.id)
  const [path, setPath] = useState('')
  const [selected, setSelected] = useState<ArtifactView | null>(null)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    let alive = true
    setBusy(true); setListBusy(true)
    void callThread(thread.id, 'threads.artifacts.list', { thread_id: thread.id }).then(result => { if (alive) { setItems(result.artifacts); setBefore(result.next_before_seq); setError(null); setLoaded(true) } }, e => { if (alive) { failed.current = 'load'; setError(asError(e)); setLoaded(true) } }).finally(() => { if (alive) { setBusy(false); setListBusy(false) } })
    return () => { alive = false }
  }, [thread.id, thread.status, refresh, live])
  const older = async () => {
    if (before === null || busy) return
    setBusy(true); setListBusy(true)
    try { const result = await requireThreadClient(thread.id).call('threads.artifacts.list', { thread_id: thread.id, before_seq: before }); setItems(old => [...old, ...result.artifacts.filter(a => !old.some(b => a.seq === b.seq))]); setBefore(result.next_before_seq) }
    catch (e) { failed.current = 'older'; setError(asError(e)) } finally { setBusy(false); setListBusy(false) }
  }
  const publish = async (artifact: Pick<ArtifactView, 'path' | 'url'>) => {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const message = { parts: [{ type: 'text' as const, text: publishArtifactPrompt(artifact) }] }
      const client = requireThreadClient(thread.id)
      if (thread.status === 'running' || thread.status === 'awaiting-approval') {
        await client.call('queue.add', { id: crypto.randomUUID(), thread_id: thread.id, message })
        setNotice('Publishing capability check queued.')
      } else { await client.call('threads.send', { thread_id: thread.id, message }); setNotice('Claude is checking which publishing tools are available.') }
    } catch (e) { failed.current = 'publish'; setError(asError(e)) } finally { setBusy(false) }
  }
  const entries: TaskWindowEntry[] = items.flatMap(item => {
    const artifact = artifactView(item)
    return artifact ? [{ key: String(item.seq), height: 138, intrinsic: true, render: () => <div testId={`artifact-${item.seq}`} style={{ display: 'flex', flexDirection: 'column', marginLeft: 12, marginRight: 12, marginBottom: 12, padding: 12, borderRadius: 14, backgroundColor: t.buttonSecondary, borderWidth: 1, borderColor: t.border }}>
      <Label color={t.text} size={14} lineHeight={20} weight={500} truncate>{artifact.title}</Label>
      <Label color={t.textSecondary} size={12} lineHeight={16} style={{ marginTop: 4 }}>{artifact.status === 'published' ? 'Published on Claude' : artifact.status === 'publishing' ? 'Waiting for Claude to publish' : artifact.status === 'failed' ? 'Publication failed' : 'Check Claude’s publication result'}</Label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>{artifact.path && <Button size="sm" onClick={() => openTab(thread.id, { kind: 'artifact', path: artifact.path!, title: artifact.title, ...(artifact.url ? { url: artifact.url } : {}) })}>Preview</Button>}{artifact.url && <Button size="sm" onClick={() => openUrl(artifact.url!)}>Open in Claude</Button>}{artifact.url && <Button size="sm" variant="ghost" onClick={() => openUrl(artifact.url!)}>Share and versions</Button>}{artifact.path && artifact.status !== 'publishing' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void publish(artifact)}>{busy ? 'Sending…' : artifact.url ? 'Ask to update publication' : 'Check publishing options'}</Button>}</div>
    </div> }] : []
  })
  const emptyText = thread.provider.kind === 'claude-code' ? 'Preview a local file or check whether Claude has a publishing tool available.' : 'Local previews stay on your computer. Hosting requires a publishing tool available to the agent.'
  const spoken = artifactsSpoken(loaded, listBusy, entries.length, before !== null, !!error, emptyText)
  return <div testId="dock-artifacts" style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
    <div testId="artifacts-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 12, marginBottom: 12 }}><Label color={t.text} size={14} lineHeight={20} weight={500} style={{ flexGrow: 1 }}>Artifacts</Label><Button size="sm" variant="ghost" disabled={busy} onClick={() => setRefresh(n => n + 1)}>Refresh</Button></div>
    <ErrorLine error={error} action={failed.current === 'older' ? 'load earlier artifacts' : failed.current === 'publish' ? 'check the publishing tools' : 'load the artifacts'} retry={failed.current === 'older' ? () => void older() : failed.current === 'load' ? () => setRefresh((n) => n + 1) : undefined} projectId={thread.project_id} />{notice && <Section label={notice} />}
    {thread.provider.kind === 'claude-code' && <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 12, paddingRight: 12, paddingBottom: 16 }}><TextField testId="artifact-path" label="Artifact file path" placeholder="artifacts/dashboard.html" value={path} onChange={setPath} width="100%" /><div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}><Button size="sm" testId="artifact-preview" disabled={!path.trim()} onClick={() => setSelected({ id: 'local', seq: 0, title: path.split('/').pop() || 'Artifact', path: path.trim(), url: null, status: 'completed' })}>Preview file</Button><Button size="sm" disabled={!path.trim() || busy} onClick={() => void publish({ path: path.trim(), url: null })}>Check publishing options</Button></div></div>}
    {entries.length ? <TaskWindow entries={entries} card testId="artifacts-list" /> : busy ? <Working size={12} label="Loading artifacts" style={{ paddingLeft: 12, paddingRight: 12 }} /> : <Label color={t.textSecondary} size={12} lineHeight={19.5} style={{ paddingLeft: 12, paddingRight: 12, whiteSpace: 'normal' }}>{emptyText}</Label>}
    {before !== null && <div style={{ display: 'flex', paddingLeft: 12, paddingTop: 12 }}><Button size="sm" variant="ghost" disabled={busy} onClick={() => void older()}>Load earlier artifacts</Button></div>}
    {selected && <ArtifactPreview key={`${thread.id}:${selected.path}`} thread={thread} artifact={selected} close={() => setSelected(null)} />}
  </div>
}
/** An artifact's file and, for HTML, its preview ticket's page: on another machine, a loopback relay that closes with the tab or dialog. */
function useArtifactFile(threadId: string, path: string) {
  const [file, setFile] = useState<FilesReadResult | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [url, setUrl] = useState<string | null>(null)
  const markdown = /\.(md|markdown)$/i.test(path)
  // A preview that failed while the machine was away opens again once it is back; a blip never reloads one that works.
  const live = useThreadLive(threadId)
  const reopen = error ? live : true
  useEffect(() => {
    let alive = true, close = () => {}
    setFile(null); setError(null); setUrl(null)
    let client: ReturnType<typeof requireThreadClient>
    try { client = requireThreadClient(threadId) } catch (e) { setError(asError(e)); return }
    void client.call('threads.artifacts.read', { thread_id: threadId, path: path }).then(async result => {
      if (result.binary || result.truncated) throw new Error('This file is binary or larger than 1 MB. Open the hosted artifact instead.')
      if (!alive) return
      setFile(result)
      // Without a web view no frame will show the page: the ticket is minted when the reader opens it in the browser.
      if (!markdown && webHost.available) {
        const preview = await client.call('threads.artifacts.preview', { thread_id: threadId, path: path })
        if (!alive) return
        const page = await client.openPage(`/artifact-preview/${encodeURIComponent(preview.ticket)}`)
        if (alive) { close = page.close; setUrl(page.url) } else page.close()
      }
    }).catch(e => { if (alive) setError(asError(e)) })
    return () => { alive = false; close() }
  }, [threadId, path, reopen])
  return { file, error, setError, url, markdown }
}

/** Open the artifact's page in the default browser with a fresh preview ticket (single use, 60 s: "open again" asks for another). */
async function openArtifactInBrowser(threadId: string, path: string) {
  const client = requireThreadClient(threadId)
  const preview = await client.call('threads.artifacts.preview', { thread_id: threadId, path })
  await launchPage(await client.openPage(`/artifact-preview/${encodeURIComponent(preview.ticket)}`))
}

/** Where the artifact's frame would be: the page lives in the browser (`artifactFallback.ts`). */
function ArtifactInBrowser({ threadId, path, title, hidden }: { threadId: string; path: string; title: string; hidden: boolean }) {
  const t = useTheme(), [phase, setPhase] = useState<ArtifactBrowserPhase>('idle')
  const open = () => {
    if (phase === 'opening') return
    setPhase('opening')
    openArtifactInBrowser(threadId, path).then(() => setPhase('opened'), () => setPhase('failed'))
  }
  if (hidden) return null
  const copy = artifactBrowserCopy(phase, title)
  return <div testId="artifact-browser" data-phase={phase} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, paddingTop: 32, paddingBottom: 32, paddingLeft: 24, paddingRight: 24, borderRadius: 8, backgroundColor: t.buttonSecondary }}>
    <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ textAlign: 'center' }}>{copy.title}</Label>
    <Label color={t.textSecondary} size={12} lineHeight={18} style={{ textAlign: 'center', whiteSpace: 'normal', maxWidth: 360 }}>{copy.body}</Label>
    <div style={{ display: 'flex', marginTop: 8 }}><Button size="sm" variant="primary" testId="artifact-open-browser" busy={phase === 'opening'} onClick={open}>{copy.action}</Button></div>
  </div>
}

/** An artifact opened as a tab (ADE-54): Source and Preview over the whole tab, the page in its own sandboxed document. */
export function ArtifactTab({ threadId, path, url: hosted }: { threadId: string; path: string; url?: string }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const { file, error, setError, url, markdown } = useArtifactFile(threadId, path)
  const [source, setSource] = useState(false)
  const [host, setHost] = useState<PublicInstance | null>(null)
  const [height, setHeight] = useState(400)
  useEffect(() => host ? observeElementBounds(renderer, host.id, e => { if (e.rect) setHeight(h => Math.abs(h - e.rect!.height) < 0.5 ? h : e.rect!.height) }) : undefined, [renderer, host])
  return <div testId="artifact-tab" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, gap: 12, padding: 16 }}>
    <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
      <Button size="sm" testId="artifact-source" onClick={() => setSource(!source)}>{source ? 'Preview' : 'Source'}</Button>
      {hosted && <Button size="sm" variant="ghost" onClick={() => openUrl(hosted)}>Open in Claude</Button>}
    </div>
    <div ref={setHost} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      {error ? <ProblemLine error={error} action="open the artifact" testId="artifact-problem" />
        : !file ? <Working size={14} label="Loading preview" />
        : <>
          {source && <div testId="artifact-source-text" style={{ height, overflow: 'scroll' }}><Label color={t.text} size={12} lineHeight={16} font={FONT_CODE} style={{ whiteSpace: 'normal', width: '100%' }}>{file.content}</Label></div>}
          {markdown ? !source && <div style={{ height, overflow: 'scroll' }}><FencedMarkdown wiki threadId={threadId} style={{ userSelect: 'text' }} source={file.content} theme={cachedMarkdownTheme(t)} /></div>
            : !webHost.available ? <ArtifactInBrowser threadId={threadId} path={path} title={path.split('/').pop() || 'This artifact'} hidden={source} />
            : url ? <ArtifactFrame id={`artifact-tab:${threadId}:${path}`} url={url} height={height} hidden={source} onFailed={setError} /> : !source && <Working size={14} label="Loading preview" />}
        </>}
    </div>
  </div>
}

/** The desktop's sandboxed `<iframe sandbox="allow-scripts">`: one native web document in a slot, shared with inline visuals. */
function ArtifactFrame({ id, url, height, hidden, onFailed }: { id: string; url: string; height: number; hidden: boolean; onFailed: (error: Error) => void }) {
  const renderer = useGpuixRequired(), ref = useRef<PublicInstance | null>(null), layer = useWebLayer(), t = useTheme()
  const hiddenRef = useRef(hidden); hiddenRef.current = hidden
  const theme = useRef(visualTheme(t)); theme.current = visualTheme(t)
  const place = useRef<() => void>(() => {}), ready = useRef(false)
  useEffect(() => {
    if (!ref.current) return
    let latest: ElementBoundsEvent | undefined, generation = 0
    place.current = () => {
      const rect = latest?.rect, clip = latest?.clippedRect
      if (!rect || !clip || !ready.current || hiddenRef.current) { webHost.hide(id); return }
      webHost.place(id, rect, clip, { width: rect.width, height: rect.height, scale: 1, left: 0, top: 0 }, true, layer)
    }
    const stop = webHost.subscribe(event => {
      if (event.id !== id || (event.generation !== undefined && event.generation !== generation)) return
      if (event.type === 'created' || event.type === 'loaded') { ready.current = true; place.current(); webHost.theme(id, theme.current) }
      if (event.type === 'failed' || event.type === 'terminated') onFailed(new Error(event.message ?? 'The page stopped responding.'))
      if (event.type === 'message' && event.data?.kind === 'koko-visual-link') { const link = visualLink(event.data.url); if (link) void launchBrowser(link).catch(error => onFailed(asError(error))) }
    })
    const bounds = observeElementBounds(renderer, ref.current.id, next => { latest = next; place.current() })
    try { generation = webHost.create(id, url, 'visual') } catch (error) { onFailed(asError(error)) }
    return () => { bounds(); stop(); ready.current = false; webHost.destroy(id) }
  }, [renderer, id, url, layer])
  useEffect(() => { if (ready.current) webHost.theme(id, theme.current) }, [id, t])
  useEffect(() => { place.current() }, [hidden])
  // Source keeps the page loaded under it, like the desktop's `hidden` iframe.
  return <div ref={ref} testId="artifact-frame" style={{ height: hidden ? 0 : height, width: '100%', borderRadius: 8, backgroundColor: '#ffffff', flexShrink: 0, ...WEB_SURFACE_HOST }}><WebSurface id={id} /></div>
}

/** Desktop `ArtifactPreview`: a dialog with Source and Preview, the page in a sandboxed frame, Markdown rendered natively. */
function ArtifactPreview({ thread, artifact, close }: { thread: Thread; artifact: ArtifactView; close: () => void }) {
  const t = useTheme(), size = useNativeWindowSize()
  const { file, error, setError, url, markdown } = useArtifactFile(thread.id, artifact.path!)
  const [source, setSource] = useState(false)
  const width = Math.min(1024, Math.max(320, size.width - 64)), height = Math.max(160, Math.min(800, size.height * 0.9) - 170)
  return <Dialog width={width} onClose={close} testId="artifact-file-preview">
    <DialogHeader title={artifact.title} description="Local preview. Open in Claude for live connectors, sharing, and version history." onClose={close} />
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
      <div style={{ display: 'flex', gap: 8 }}>
        <Button size="sm" testId="artifact-source" onClick={() => setSource(!source)}>{source ? 'Preview' : 'Source'}</Button>
        {artifact.url && <Button size="sm" variant="ghost" onClick={() => openUrl(artifact.url!)}>Open in Claude</Button>}
      </div>
      {error ? <ProblemLine error={error} action="open the artifact" testId="artifact-problem" />
        : !file ? <Working size={14} label="Loading preview" />
        : <>
          {/* Desktop `<pre className="text-xs whitespace-pre-wrap">`: the raw file in the mono family, wrapped. */}
          {source && <div testId="artifact-source-text" style={{ height, overflow: 'scroll' }}><Label color={t.text} size={12} lineHeight={16} font={FONT_CODE} style={{ whiteSpace: 'normal', width: '100%' }}>{file.content}</Label></div>}
          {markdown ? !source && <div style={{ height, overflow: 'scroll' }}><FencedMarkdown wiki threadId={thread.id} style={{ userSelect: 'text' }} source={file.content} theme={cachedMarkdownTheme(t)} /></div>
            : !webHost.available ? <ArtifactInBrowser threadId={thread.id} path={artifact.path!} title={artifact.title} hidden={source} />
            : url ? <ArtifactFrame id={`artifact:${thread.id}:${artifact.path}`} url={url} height={height} hidden={source} onFailed={setError} /> : !source && <Working size={14} label="Loading preview" />}
        </>}
    </div>
  </Dialog>
}
