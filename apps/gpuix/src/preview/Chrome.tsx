// PreviewChromeRow.tsx: segmented rest address, edit focus, adaptive actions.
import { toastProblem } from '../problems/toast.ts'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useGpuix, motion, type PublicInstance } from '@gpuix/react'
import { glyph, Icon, ICONS } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator, MenuSub, Tip } from '../nav/overlay.tsx'
import { Badge } from '../kit/Badge.tsx'
import { portLabel } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { usePorts } from './ports.ts'
import { forwardOf, routeText } from './slow.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { revealTransform, SwapOnChange } from '../motion/kit.tsx'
import { fadeTo } from '../shell/motion.ts'
import type { ReactNode } from 'react'
import { nativeCapabilities } from '../native/api.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { webHost } from '../native/webview.ts'
import { observeElementBounds } from '../native/layout.ts'
import { useElementBounds } from '../native/layout-hooks.ts'
import { getState } from '../state.ts'
import { useForwardSources } from './PortForwardBar.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { copyText } from '../transcript/store.ts'
import { chordCaps, useCommandChord } from '../nav/keybindings.ts'
import { stripUrlCredentials } from '../nav/copySurface.ts'
import { canShowFileInExplorer, showFileInExplorer } from '../dock/explorerSelection.ts'
import { currentAddress } from './address.ts'
import { closePreview, launchPreview, navigatePreview, openPreview, setPreview, setPreviewFast, setPreviewProxy, usePreview } from './store.ts'
import { historyStep } from './polish.ts'
import { browserOwner } from './identity.ts'
import { RecordButton, RecordMenuItems } from './RecordBar.tsx'
import { isUserPicking, startUserPick, stopUserPick, subscribeUserPicks } from '../pick/hub.ts'
import { APPEARANCES, appearanceDescription, DEFAULT_ZOOM, openPreviewFind, setPreviewAppearance, setPreviewZoom, stepZoom, zoomLabel } from './controls.ts'
import { previewCommand, previewDocumentId } from './Surface.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { bookmarkForAddress, newBookmarkId, removeBookmark, saveBookmark, useBookmarks } from './bookmarks.ts'
const deviceIcon = glyph('smart-phone-01'), floatIcon = glyph('picture-in-picture'), externalIcon = glyph('link-square-02'), warningIcon = glyph('alert-02'), fastIcon = glyph('flash'), pickIcon = glyph('cursor-01')
const starIcon = glyph('star'), starFilledIcon = glyph('star-filled')
const reloadIcon = glyph('rotate-clockwise'), stopIcon = glyph('stop'), zoomInIcon = glyph('zoom-in'), zoomOutIcon = glyph('zoom-out'), zoomResetIcon = glyph('search-focus')

export function PreviewChrome({ threadId, addressRef }: { threadId: string; /** The address control, input or rest row, so the bookmark list can land focus on it. */ addressRef?: { current: PublicInstance | null } }) {
  const t = useTheme(), s = usePreview(threadId), entry = s.entries[s.index], environment = activeEnvironment()
  const copySurfaceChord = useCommandChord('copy-surface')
  const picking = useSyncExternalStore(subscribeUserPicks, () => isUserPicking(threadId))
  const { renderer } = useGpuix(), input = useRef<PublicInstance | null>(null), ports = usePorts(threadId), forwardFrom = useForwardSources()
  const [editing, setEditing] = useState(!entry), [draft, setDraft] = useState(''), [focus, setFocus] = useState(0), [hover, setHover] = useState(false)
  const bounds = useElementBounds('preview-chrome')?.rect, narrow = (bounds?.width ?? 480) < 360
  const owner = browserOwner(threadId)
  const thread = getState().threads.find(th => th.id === owner), project = getState().projects.find(p => p.id === thread?.project_id)
  const address = entry ? currentAddress(entry, s.pagePath, { projectRoot: thread?.cwd ?? project?.path, projectName: project?.name }) : null
  const history = { kind: entry?.kind, bridgeBack: s.bridge?.back, bridgeForward: s.bridge?.forward, index: s.index, count: s.entries.length }
  const back = historyStep(history, -1) !== null
  const forward = historyStep(history, 1) !== null
  const fileRemote = entry?.kind === 'file' && !environment.local
  const start = () => { setDraft(address?.full ?? ''); setEditing(true); setFocus(n => n + 1); setPreview(threadId, { error: null }) }
  const cancel = () => { setEditing(false); setDraft(''); setPreview(threadId, { error: null }) }
  useEffect(() => { setEditing(!entry); setDraft('') }, [entry])
  useEffect(() => { if (s.focusAddress) { start(); setPreview(threadId, { focusAddress: undefined }) } }, [s.focusAddress])
  useEffect(() => {
    if (!editing || !input.current || !renderer) return
    let focused = false
    return observeElementBounds(renderer, input.current.id, event => {
      if (!event.rect || focused || !input.current) return
      focused = true; renderer.focusElement?.(input.current.id)
      try { nativeCapabilities(renderer).setInputSelection(input.current.id, 0, draft.length, false) } catch { /* host text not committed yet */ }
    })
  }, [renderer, editing, focus])
  const submit = async () => {
    if (!draft.trim()) { cancel(); return }
    if (s.busy) return
    const opened = await openPreview(threadId, draft)
    if (opened) { setEditing(false); setDraft('') }
    else if (input.current) renderer?.focusElement?.(input.current.id)
  }
  const go = (direction: -1 | 1) => {
    if (historyStep(history, direction) === 'bridge') previewCommand(threadId, direction === -1 ? 'back' : 'forward')
    else navigatePreview(threadId, direction)
  }
  const explorerPath = address?.full.split(/[?#]/)[0] ?? ''
  const showExplorer = () => {
    if (entry?.target?.kind !== 'file' || !entry.target.in_project || !thread?.project_id) return
    // Handoff is registered by Explorer without changing preview document ownership.
    showFileInExplorer(owner, thread.project_id, explorerPath)
  }
  // Device sizes and the mini player drive the embedded page; with no web view the page is in the browser.
  const embedded = webHost.available
  const pageControls = embedded && !!entry && entry.kind !== 'external'
  const zoom = s.zoom ?? DEFAULT_ZOOM
  const bookmarks = useBookmarks(), bookmark = entry && address ? bookmarkForAddress(bookmarks, address.full) : undefined
  const toggleBookmark = () => { if (!entry || !address) return; if (bookmark) removeBookmark(bookmark.id); else saveBookmark({ id: newBookmarkId(), title: s.pageTitle || entry.title || address.full, address: address.full }) }
  const clearData = (kind: 'cookies' | 'cache') => {
    webHost.clearData(previewDocumentId(threadId), kind)
    // Reload so the signed-out / fresh-assets state is what the preview shows, not the page it replaced.
    previewCommand(threadId, 'reload', kind === 'cache')
  }
  const deviceLabel = s.device ? 'Hide device toolbar' : 'Show device toolbar', floatLabel = s.floating ? 'Return to tab' : 'Float over chat'
  return <div testId="preview-chrome" style={{ display: 'flex', alignItems: 'center', height: 36, flexShrink: 0, gap: 4, paddingLeft: 8, paddingRight: 6, position: 'relative', borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    <div role="group" aria-label="Navigation" style={{ display: 'flex', gap: 2 }}>
      <Dim on={back}><IconButton testId="preview-back" icon={N.arrowLeft} motion="previewBack" size="sm" label="Back" onClick={() => back && go(-1)} /></Dim>
      {!narrow && <Dim on={forward}><IconButton testId="preview-forward" icon={N.arrowRight} motion="previewForward" size="sm" label="Forward" onClick={() => forward && go(1)} /></Dim>}
      <Dim on={!!entry}><ReloadButton loading={s.loading} onClick={() => entry && previewCommand(threadId, s.loading ? 'stop' : 'reload')} /></Dim>
    </div>
    <div onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} style={{ display: 'flex', alignItems: 'center', flexGrow: 1, minWidth: 0, height: 28, gap: 6, paddingLeft: 8, paddingRight: 8, borderRadius: 8, backgroundColor: editing ? t.v('--color-background-elevated-secondary') : undefined, borderWidth: editing ? 1 : 0, borderColor: t.variant === 'dark' ? 'rgba(115, 115, 115, 0.45)' : 'rgba(163, 163, 163, 0.45)', hover: { backgroundColor: t.buttonSecondary } }}>
      {/* The page's own site icon when the daemon probe found one; the state glyphs still win. */}
      {entry?.favicon && s.load.phase !== 'blocked' && s.load.phase !== 'waiting' && s.load.phase !== 'error'
        ? <img testId="preview-favicon" src={entry.favicon} alt="" objectFit="contain" style={{ width: 14, height: 14, flexShrink: 0, pointerEvents: 'none' }} />
        : <Icon source={s.load.phase === 'blocked' ? ICONS.shield : s.load.phase === 'waiting' || s.load.phase === 'error' ? warningIcon : entry?.kind === 'file' ? ICONS.file : N.globe} size={14} color={t.textSecondary} />}
      {!editing && entry?.kind === 'server' && !environment.local && <Label color={t.textSecondary} size={10}>{environment.name}</Label>}
      {!editing && entry?.machine && <Label color={t.textSecondary} size={10}>{[`on ${entry.machine.name}`, routeText(forwardOf(ports.forwards, entry.machine))].filter(Boolean).join(' ')}</Label>}
      {/* Fast mode (HTTP/2 over Koko's own certificate): on, it says so here and one click goes back to plain HTTP. */}
      {!editing && entry?.fast?.on && <Tip label={`Loading over HTTP/2${entry.fast.rttMs !== undefined ? ` · ${entry.fast.rttMs} ms to ${entry.machine?.name ?? 'the machine'}` : ''}. Click to use plain HTTP.`}><div><Badge testId="preview-fast" variant="info" size="sm" icon={fastIcon} onClick={() => setPreviewFast(threadId, false)}>Fast</Badge></div></Tip>}
      {/* A user-muted page says so at rest; hidden pages are silenced on their own and restore on return. */}
      {!editing && s.muted && <Tip label="This page is muted. Click to unmute."><div><Badge testId="preview-muted" variant="secondary" size="sm" onClick={() => setPreview(threadId, { muted: false })}>Muted</Badge></div></Tip>}
      {/* A page playing sound says so at rest; one click mutes it, the same choice as the menu. */}
      {!editing && !s.muted && s.audible && <Tip label="This page is playing sound. Click to mute."><div><Badge testId="preview-audible" variant="secondary" size="sm" onClick={() => setPreview(threadId, { muted: true })}>Playing</Badge></div></Tip>}
      {editing ? <TextField bare mono size="sm" ref={el => { input.current = el; if (addressRef) addressRef.current = el }} testId="preview-address" label="Address" value={draft} placeholder="Enter a URL or file path" onChange={setDraft} onSubmit={() => void submit()} onBlur={() => { if (!s.busy) cancel() }} onKeyDown={e => { if (e.key === 'escape') cancel() }} shell={{ flexGrow: 1, height: 26 }} style={{ fontSize: 12 }} />
      : <div ref={addressRef} testId="preview-address-rest" role="button" aria-label="Address" tabIndex={0} onClick={start} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') start() }} style={{ display: 'flex', flexGrow: 1, minWidth: 0, overflow: 'hidden', alignItems: 'center', cursor: 'text', borderRadius: 6, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>
        {address?.segments.length ? address.segments.map((part, i) => <Label key={i} color={part.emphasis && !s.navigatedAway ? t.text : t.textSecondary} size={12} truncate style={{ flexShrink: part.emphasis ? 0 : 1, pointerEvents: 'none' }}>{part.text}</Label>) : <Label color={t.textSecondary} size={12} truncate>Enter a URL or file path</Label>}
      </div>}
      {/* Shown while the bar is hovered: `t-reveal` (150 ms in with a 4 px slide, 100 ms out), inert while hidden. */}
      {entry && !editing && <div paintTransform={revealTransform(hover)} style={{ ...(hover ? {} : { pointerEvents: 'none' }), ...(PATCHED_NATIVE ? {} : { opacity: hover ? 1 : 0 }) }}><div style={{ opacity: fileRemote ? 0.4 : 1 }}><IconButton testId="preview-browser" icon={externalIcon} motion="previewBrowser" size="sm" glyph={13} label={fileRemote ? `This file is on ${environment.name}` : 'Open in browser'} onClick={() => !fileRemote && void launchPreview(threadId)} /></div></div>}
    </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
      {entry && address && <IconButton testId="preview-bookmark" icon={bookmark ? starFilledIcon : starIcon} motion="bookmarkPage" size="md" label={bookmark ? 'Remove bookmark' : 'Bookmark this page'} active={!!bookmark} onClick={toggleBookmark} />}
      {entry && embedded && entry.kind !== 'external' && <IconButton testId="preview-pick" icon={pickIcon} motion="pickElement" size="md" label={picking ? 'Stop picking' : 'Pick an element or region for your message'} active={picking} onClick={() => picking ? stopUserPick(threadId) : startUserPick(threadId)} />}
      {entry && embedded && entry.kind !== 'external' && <RecordButton threadId={threadId} />}
      {entry && !narrow && embedded && <><IconButton testId="preview-device" icon={A.devicePreview} motion="devicePreview" size="md" label={deviceLabel} active={s.device} onClick={() => setPreview(threadId, { device: !s.device })} /><IconButton testId="preview-float" icon={floatIcon} motion="floatPreview" size="md" label={floatLabel} active={s.floating} onClick={() => entry.kind !== 'external' && setPreview(threadId, { floating: !s.floating })} /></>}
      <Menu align="end" testId="preview-more" minWidth={224} trigger={() => <IconButton icon={A.menuPreview} motion="menuPreview" label="More" size="md" />}>
        {entry && narrow && embedded && <><MenuItem id="device" testId="preview-device" label={deviceLabel} icon={deviceIcon} onSelect={() => setPreview(threadId, { device: !s.device })} /><MenuItem id="float" testId="preview-float" label={floatLabel} icon={floatIcon} disabled={entry.kind === 'external'} onSelect={() => setPreview(threadId, { floating: !s.floating })} /></>}
        {entry && embedded && entry.kind !== 'external' && <RecordMenuItems threadId={threadId} />}
        {/* Page controls (#439): disabled, menu still readable, when no page is open or it lives in the browser. */}
        <MenuItem id="find" testId="preview-find" label="Find on page" icon={A.findOnPage} shortcut="⌘F" disabled={!pageControls} onSelect={() => openPreviewFind(threadId)} />
        <MenuItem id="console" testId="preview-console-toggle" label="Console" checked={!!s.consoleOpen} disabled={!pageControls} onSelect={() => setPreview(threadId, { consoleOpen: !s.consoleOpen })} />
        <MenuItem id="mute" testId="preview-mute" label="Mute page" checked={!!s.muted} disabled={!pageControls} onSelect={() => setPreview(threadId, { muted: !s.muted })} />
        <MenuSub id="appearance" testId="preview-appearance" label="Appearance" icon={A.appearanceToggle} hint={APPEARANCES.find(a => a.id === (s.appearance ?? 'system'))?.label} disabled={!pageControls}>
          {APPEARANCES.map(a => <MenuItem key={a.id} id={`appearance-${a.id}`} testId={`preview-appearance-${a.id}`} label={a.label} description={appearanceDescription(process.platform, a.id)} checked={(s.appearance ?? 'system') === a.id} onSelect={() => setPreviewAppearance(threadId, a.id)} />)}
        </MenuSub>
        <div testId="preview-zoom" role="group" aria-label="Zoom" onMouseDown={() => {}} style={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 26, paddingLeft: 8, paddingRight: 4, opacity: pageControls ? 1 : 0.64 }}>
          <Label color={t.text} style={{ flexGrow: 1 }}>Zoom</Label>
          <IconButton testId="preview-zoom-out" icon={zoomOutIcon} motion="zoomOut" size="sm" label="Zoom out" disabled={!pageControls || zoom <= 25} onClick={() => setPreviewZoom(threadId, stepZoom(zoom, -1))} />
          <div testId="preview-zoom-value" role="status" aria-live="polite" aria-label={`Zoom ${zoomLabel(zoom)}`} style={{ display: 'flex', minWidth: 44, justifyContent: 'center' }}><Label color={t.textSecondary} size={12} weight={500}>{zoomLabel(zoom)}</Label></div>
          <IconButton testId="preview-zoom-in" icon={A.zoomIn} motion="zoomIn" size="sm" label="Zoom in" disabled={!pageControls || zoom >= 500} onClick={() => setPreviewZoom(threadId, stepZoom(zoom, 1))} />
          <IconButton testId="preview-zoom-reset" icon={zoomResetIcon} motion="zoomReset" size="sm" label="Reset zoom" disabled={!pageControls || zoom === DEFAULT_ZOOM} onClick={() => setPreviewZoom(threadId, DEFAULT_ZOOM)} />
        </div>
        <MenuSeparator />
        {embedded && <MenuItem id="fresh" testId="preview-fresh" label="Reload without cache" icon={A.reloadNoCache} disabled={!entry} onSelect={() => previewCommand(threadId, 'reload', true)} />}
        <MenuItem id="copy" label="Copy address" icon={A.copyAddress} shortcut={copySurfaceChord ? chordCaps(copySurfaceChord).join('') : undefined} disabled={!entry} onSelect={() => copyText(stripUrlCredentials(address?.full ?? ''))} />
        <MenuItem id="browser" label="Open in browser" icon={externalIcon} disabled={!entry || fileRemote} onSelect={() => void launchPreview(threadId)} />
        {entry?.target?.kind === 'file' && entry.target.in_project && <MenuItem id="explorer" testId="preview-explorer" label="Show file in Explorer" icon={A.showFileExplorer} disabled={!thread?.project_id || !canShowFileInExplorer(owner, thread.project_id, explorerPath)} onSelect={showExplorer} />}
        <MenuSeparator />
        {entry?.kind === 'server' && environment.local && !entry.fast && <MenuItem id="proxy" testId="preview-proxy" checked={!!entry.proxy} label="Preview through Koko" onSelect={() => setPreviewProxy(threadId, !entry.proxy)} />}
        {entry?.fast && <MenuItem id="fast" testId="preview-fast-toggle" checked={entry.fast.on} label="Fast loading (HTTP/2)" icon={fastIcon} onSelect={() => setPreviewFast(threadId, !entry.fast!.on)} />}
        {environment.local && forwardFrom.length > 0 && <MenuItem id="forward" testId="preview-forward-open" label="Forward a port from…" icon={A.forwardPort} onSelect={() => setPreview(threadId, { forwardOpen: true, forwardMachine: entry?.machine?.id })} />}
        {ports.forwards.length > 0 && <>
          <MenuLabel>Forwarded ports</MenuLabel>
          {/* A manual forward stays until it is stopped; a preview's closes by itself once no browser shows it (#350). */}
          {ports.forwards.map(f => <MenuItem key={f.id} id={`port-${f.id}`} testId={`preview-port-${f.local_port}`} label={portLabel(f)} icon={N.x} trailing={f.origin === 'preview' ? undefined : <Tip label="Stays open until you stop it" size={14}><div testId={`preview-port-pinned-${f.local_port}`} style={{ display: 'flex', flexShrink: 0 }}><Icon source={ICONS.pin} size={14} color={t.textSecondary} /></div></Tip>} onSelect={() => void ports.stop(f.id).catch(e => toastProblem(e, { action: 'stop the forward' }))} />)}
          <MenuSeparator />
        </>}
        <MenuSeparator />
        <MenuItem id="clear-cookies" testId="preview-clear-cookies" label="Clear cookies" description="Signs this preview out. Other previews and your browser keep theirs." disabled={!pageControls} onSelect={() => clearData('cookies')} />
        <MenuItem id="clear-cache" testId="preview-clear-cache" label="Clear cache" description="Forces fresh assets on the next load of this preview." disabled={!pageControls} onSelect={() => clearData('cache')} />
        <MenuItem id="close" testId="preview-close" label="Close page" icon={A.closePage} disabled={!entry} onSelect={() => closePreview(threadId)} />
      </Menu>
    </div>
    {s.loading && <motion.div testId="preview-loading" initial={{ width: (bounds?.width ?? 360) * (REDUCED_MOTION ? 0.9 : 0.04) }} animate={{ width: (bounds?.width ?? 360) * 0.9 }} transition={{ duration: REDUCED_MOTION ? 0 : 5.3, ease: [0.1, 0.5, 0.2, 1] }} style={{ position: 'absolute', left: 0, bottom: 0, height: 2, backgroundColor: t.link, borderTopRightRadius: 9999, borderBottomRightRadius: 9999, pointerEvents: 'none' }} />}
  </div>
}

/** A nav button that is unavailable: it eases to 35 % (`transition-opacity duration-150`) instead of switching. */
export function Dim({ on, children }: { on: boolean; children: ReactNode }) {
  const dim = fadeTo(on ? 1 : 0.35)
  return <div paintTransform={dim.paintTransform} style={dim.style}>{children}</div>
}

/** Reload while idle, Stop while a page loads: the glyph swaps like `t-icon-swap` (the old one shrinks and blurs out, the new one grows in). */
export function ReloadButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  const t = useTheme()
  return (
    <IconButton testId="preview-reload" label={loading ? 'Stop loading' : 'Reload'} icon={loading ? stopIcon : reloadIcon} motion={loading ? 'stopLoading' : 'reloadPreview'} size="sm" onClick={onClick}>
      <SwapOnChange kind="icon" active={loading ? 'stop' : 'reload'} style={{ width: 14, height: 14 }}>
        <Icon source={loading ? stopIcon : reloadIcon} size={14} color={t.iconSecondary} style={{ pointerEvents: 'none' }} />
      </SwapOnChange>
    </IconButton>
  )
}
