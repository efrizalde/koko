// A video in an agent reply (`![Demo](out/demo.mp4)` on a line of its own, the image syntax): MP4, WebM or MOV. The daemon
// decodes no video, so the transcript shows a plain card (name, size, ▶) and never plays anything there.
//
// - macOS and Windows, a file on this computer: the card plays inline in its reserved frame (expand opens the viewer's frame) around
//   an embedded web view whose page is only a `<video controls>`, served by the daemon by byte range (`/video/{ticket}`,
//   `thread_video.rs`). The web view exists only while the viewer is open; the host suspends (macOS) or mutes (Windows)
//   it while the window is hidden, and closing destroys it.
// - Linux (the WPE web view is built without GStreamer, `native/wpe/build-wpe.sh`), a video on another machine (a copy is
//   downloaded first, `actOnThreadFile`) or a web address: the system's player or browser.
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { videoReference } from '../../../../packages/koko-client/src/responseImages.ts'
import { formatBytes } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import type { DaemonPage } from '../../../../packages/koko-client/src/client.ts'
import { requireThreadClient, threadClientOrNull, useThreadLive } from '../state.ts'
import { problemSentence } from '../problems/sentence.ts'
import { useEnvironment } from '../shell/environment.ts'
import { glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Rise, webDocumentEnter } from '../motion/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { BAR, GAP, lightboxRect, PREVIEW_RADIUS, SCRIM } from '../motion/ImageMorph.tsx'
import { webHost } from '../native/webview.ts'
import { WebSurface, WEB_SURFACE_HOST } from '../native/WebSurface.tsx'
import { useWebLayer, useWebOcclusion } from '../native/web-occlusion.ts'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { observeElementBounds, type ElementBoundsEvent } from '../native/layout.ts'
import { openTarget, osLabels } from '../platform/os.ts'
import { useTranscriptRowLease } from './Window.tsx'
import { actOnThreadFile, threadFilesAreLocal } from './threadFiles.ts'
import { muted } from './kit.tsx'
import { A } from '../motion/actionGlyphs.ts'

const PLAY = glyph('play')
const VIDEO = glyph('video-01')
const EXPAND = glyph('square-arrow-expand-01')
/** The viewer's frame: 16:9, as large as the image viewer allows. The page letterboxes any other shape in black. */
const FRAME = { width: 1920, height: 1080 }
const INLINE_WIDTH = 440
const INLINE_HEIGHT = 248
const CACHE_ENTRIES = 256

let activeVideoId: string | null = null
const activeVideoListeners = new Set<() => void>()
const emitActiveVideo = () => { for (const listener of [...activeVideoListeners]) listener() }

export const getActiveInlineVideo = (): string | null => activeVideoId
export function activateInlineVideo(id: string) {
  if (activeVideoId === id) return
  activeVideoId = id
  emitActiveVideo()
}
export function deactivateInlineVideo(id?: string) {
  if (id && activeVideoId !== id) return
  if (!activeVideoId) return
  activeVideoId = null
  emitActiveVideo()
}
export function useActiveInlineVideo(id: string): boolean {
  return useSyncExternalStore(
    listener => { activeVideoListeners.add(listener); return () => { activeVideoListeners.delete(listener) } },
    () => activeVideoId === id,
  )
}

/** The reference as the message wrote it: `<…>` destinations unwrapped, `file://` kept for the daemon to read. */
const reference = (source: string) => source.replace(/^<(.*)>$/, '$1')
const baseName = (value: string) => value.split(/[\\/]/).pop() || value

/** Whether this computer plays a thread's video in the app: an embedded web view that plays media, and the file here. */
export function playsInApp(threadId: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'linux' && webHost.available && threadFilesAreLocal(threadId)
}

/** Why a clip cannot play inline here, in one short line under its name; empty when it can. The card still
 *  opens it the way it always did (system player, browser, or a downloaded copy) (#417). */
export function videoFallbackReason(kind: 'local' | 'remote', opts: { platform?: NodeJS.Platform; webAvailable?: boolean; localFiles?: boolean; legacy?: boolean } = {}): string {
  const platform = opts.platform ?? process.platform, webAvailable = opts.webAvailable ?? webHost.available
  if (kind === 'remote') return platform !== 'linux' && webAvailable ? '' : 'Opens in browser'
  if (opts.legacy) return 'Update Koko on that machine to play here'
  if (platform === 'linux' || !webAvailable) return 'Opens in system player'
  if (opts.localFiles === false) return 'Downloads from that machine to play'
  return ''
}

type Info = { name: string; size: number }
type Failure = { reason: string; retryable: boolean }
const cache = new Map<string, Info>()

/** What the card says when the daemon cannot give the video. An older daemon (no `threads.videos.get`) is no failure:
 *  the card still opens the file in the system's player, it only shows no size. */
export function videoFailure(error: unknown): Failure | null {
  const view = describeProblem(error, { action: 'play the video' })
  if (view.kind === 'update_needed') return null
  if (view.kind === 'not_found') return { reason: 'Video not found. Retry once the agent has saved it.', retryable: true }
  if (view.kind === 'invalid_input') return { reason: 'Not an MP4, WebM or MOV video.', retryable: false }
  if (view.kind === 'permission') return { reason: 'This device cannot read files on that machine. Pair it again in Settings → Machines.', retryable: false }
  return { reason: 'Unable to read the video. Try again.', retryable: true }
}

function useVideoInfo(threadId: string | null, path: string | null) {
  const environment = useEnvironment()
  const key = `${environment.revision}:${threadId}:${path}`
  // `legacy`: the machine's daemon predates `threads.videos.get`; its videos open in the system's player.
  const [state, setState] = useState<{ key: string; info?: Info; failure?: Failure; legacy?: boolean; attempt: number }>(() => ({ key, info: cache.get(key), attempt: 0 }))
  const current = state.key === key ? state : { key, info: cache.get(key), attempt: 0 }
  const live = useThreadLive(threadId)
  useEffect(() => {
    if (!threadId || !path || cache.has(key)) return
    const client = threadClientOrNull(threadId)
    if (!client) return
    let alive = true
    void client.call('threads.videos.get', { thread_id: threadId, path }).then(result => {
      if (!alive) return
      const info = { name: result.name, size: result.size }
      cache.delete(key); cache.set(key, info)
      while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
      setState({ key, info, attempt: current.attempt })
    }, error => {
      if (!alive) return
      const failure = videoFailure(error)
      setState(failure ? { key, failure, attempt: current.attempt } : { key, legacy: true, attempt: current.attempt })
    })
    return () => { alive = false }
  }, [key, current.attempt, live])
  return { ...current, retry: () => setState({ key, attempt: current.attempt + 1 }) }
}

/** The card a reply's video line shows: poster card that plays inline on click, or opens lightbox / external player. */
export function ThreadVideo({ threadId, source, alt, poster, isVideo = false }: { threadId: string | null; source: string; alt: string; poster?: string; isVideo?: boolean }) {
  const t = useTheme()
  const c = useControls()
  const renderer = useGpuixRequired()
  const slotId = useId()
  const playingInline = useActiveInlineVideo(slotId)
  const cleanSource = reference(source).trim()
  const parsed = videoReference(source)
  const video = parsed ?? (isVideo && /^https?:\/\//i.test(cleanSource) ? { kind: 'remote' as const, value: cleanSource } : null)
  const local = video?.kind === 'local' ? cleanSource : null
  const info = useVideoInfo(threadId, local)
  const [open, setOpen] = useState(false)
  const card = useRef<PublicInstance | null>(null)
  if (!video) return null
  const urlName = (() => {
    if (video.kind !== 'remote') return baseName(video.value)
    try { return baseName(new URL(video.value).pathname) || 'Video' } catch { return 'Video' }
  })()
  const name = info.info?.name ?? urlName
  const title = alt || name
  const detail = [alt && alt !== name ? name : '', info.info ? formatBytes(info.info.size) : ''].filter(Boolean).join(' · ')
  const canInline = process.platform !== 'linux' && webHost.available && (video.kind === 'remote' || (!!threadId && !!local && playsInApp(threadId) && !info.legacy))
  const fallback = canInline ? '' : videoFallbackReason(video.kind, { localFiles: threadId ? threadFilesAreLocal(threadId) : false, legacy: info.legacy })
  const play = () => {
    if (canInline) {
      activateInlineVideo(slotId)
      return
    }
    if (video.kind === 'remote') { void openTarget(video.value); return }
    if (!threadId || !local) return
    if (playsInApp(threadId) && !info.legacy) setOpen(true)
    else void actOnThreadFile(threadId, local, 'open')
  }
  const expand = () => {
    deactivateInlineVideo(slotId)
    if (video.kind === 'remote') { void openTarget(video.value); return }
    if (!threadId || !local) return
    if (playsInApp(threadId) && !info.legacy) setOpen(true)
    else void actOnThreadFile(threadId, local, 'open')
  }
  const failure = info.failure
  const safePoster = poster && /^https?:\/\//i.test(poster) ? poster : null
  // One reserved frame (#417): the media box is the inline player's height before, during, and after
  // playback, and the filename row stays under it, so mounting the player never shifts the transcript.
  const iconButton = (testId: string, label: string, icon: Parameters<typeof Icon>[0]['source'], onPress: () => void) => (
    <Tip label={label} side="bottom" size={24}>
      <div testId={testId} role="button" aria-label={label} tabIndex={0} onClick={onPress}
        onKeyDown={(e: { key?: string; preventDefault(): void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); onPress() } }}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: 6, cursor: 'pointer', hover: { backgroundColor: t.buttonTertiaryHover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>
        <Icon source={icon} size={12} color={t.iconSecondary} />
      </div>
    </Tip>
  )
  return <Rise kind="row">
    <div style={{ display: 'flex', flexDirection: 'column', gap: 0, width: '100%', maxWidth: INLINE_WIDTH, marginTop: 12, marginBottom: 12, borderRadius: 12, borderWidth: 1, borderColor: t.border, backgroundColor: t.buttonSecondary, overflow: 'hidden', position: 'relative' }}>
      <div style={{ position: 'relative', width: '100%', height: INLINE_HEIGHT, backgroundColor: playingInline && !failure ? '#000' : t.variant === 'dark' ? 'rgba(0, 0, 0, 0.45)' : 'rgba(13, 13, 13, 0.08)', overflow: 'hidden' }}>
        {playingInline && !failure ? (
          <InlineVideoFrame
            slotId={slotId}
            threadId={threadId}
            video={video}
          />
        ) : failure ? (
          <div testId="thread-video-failed" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%', paddingLeft: 20, paddingRight: 20 }}>
            <Label color={muted(t)} size={12} lineHeight={16} style={{ textAlign: 'center' }}>{failure.reason}</Label>
          </div>
        ) : (
          <>
            {safePoster && <img src={safePoster} objectFit="cover" style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%' }} />}
            <div ref={card} testId="thread-video" role="button" aria-label={`Play ${title}`} tabIndex={0}
              onClick={play}
              onKeyDown={(e: { key?: string; preventDefault(): void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); play() } }}
              style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', hover: { backgroundColor: 'rgba(255, 255, 255, 0.06)' }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(13, 13, 13, 0.72)', borderWidth: 1, borderColor: 'rgba(255, 255, 255, 0.28)' }}>
                <Icon source={PLAY} size={18} color="#ffffff" />
              </div>
            </div>
            {(local || video.kind === 'remote') && (
              <div style={{ position: 'absolute', top: 8, right: 8 }}>
                <Tip label={video.kind === 'local' ? 'Open full player' : 'Open externally'} side="bottom" size={24}>
                  <div testId="thread-video-expand" role="button" aria-label="Expand video" tabIndex={0}
                    onClick={expand}
                    onKeyDown={(e: { key?: string; preventDefault(): void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); expand() } }}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26, borderRadius: 6, backgroundColor: 'rgba(13, 13, 13, 0.65)', cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>
                    <Icon source={EXPAND} size={13} color="#ffffff" />
                  </div>
                </Tip>
              </div>
            )}
          </>
        )}
      </div>
      <div
        {...(failure || playingInline ? {} : { role: 'button', 'aria-label': `Play ${title}`, onClick: play })}
        style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 12, paddingRight: 8, paddingTop: 10, paddingBottom: 10, minWidth: 0, ...(failure || playingInline ? {} : { cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }) }}>
        <Icon source={VIDEO} size={15} color={muted(t)} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <Label color={t.text} size={13} weight={500} truncate>{title}</Label>
          {(detail || fallback) && !failure && <Label color={muted(t)} size={12} truncate>{[detail, fallback].filter(Boolean).join(' · ')}</Label>}
        </div>
        {failure && failure.retryable && <Button size="sm" testId="thread-video-retry" onClick={info.retry}>Retry</Button>}
        {failure && threadId && local && <Button variant="ghost" size="sm" testId="thread-video-reveal" onClick={() => void actOnThreadFile(threadId, local, 'reveal')}>{osLabels().reveal.replace('Reveal', 'Show')}</Button>}
        {playingInline && !failure && iconButton('thread-video-inline-expand', 'Expand', EXPAND, expand)}
        {playingInline && !failure && iconButton('thread-video-inline-close', 'Stop', N.x, () => {
          deactivateInlineVideo(slotId)
          setTimeout(() => { if (card.current) renderer.focusElement?.(card.current.id) }, 0)
        })}
      </div>
    </div>
    {open && threadId && local && <VideoViewer threadId={threadId} path={local} label={title} onClose={() => setOpen(false)} finalFocus={() => { if (card.current) renderer.focusElement?.(card.current.id) }} />}
  </Rise>
}

function InlineVideoFrame({
  slotId,
  threadId,
  video,
}: {
  slotId: string
  threadId: string | null
  video: { kind: 'local' | 'remote'; value: string }
}) {
  const renderer = useGpuixRequired()
  const layer = useWebLayer()
  const slot = useId()
  useTranscriptRowLease(true)
  const box = useRef<PublicInstance | null>(null)
  const [doc, setDoc] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const place = useRef<() => void>(() => {})

  useEffect(() => {
    setError('')
    let alive = true, id = '', ticket = '', page: DaemonPage | null = null, stop = () => {}
    if (video.kind === 'remote') {
      id = `video-inline:${slotId}`
      let generation = 0
      stop = webHost.subscribe(event => {
        if (event.id !== id || (event.generation !== undefined && event.generation !== generation)) return
        if (event.type === 'created') webDocumentEnter(id, webHost.present)
        if (event.type === 'created' || event.type === 'loaded') place.current()
        if (event.type === 'failed' || event.type === 'terminated') setError('Video playback stopped.')
      })
      generation = webHost.create(id, video.value, 'visual')
      setDoc(id)
      return () => {
        alive = false
        stop()
        if (id) webHost.destroy(id)
      }
    }

    if (!threadId) return
    let client: ReturnType<typeof requireThreadClient>
    try { client = requireThreadClient(threadId) } catch (e) { setError(problemSentence(e, { action: 'play the video' })); return }
    void client.call('threads.videos.get', { thread_id: threadId, path: video.value, play: true }).then(async result => {
      if (!alive || !result.ticket) return
      ticket = result.ticket
      const opened = await client.openPage(`/video/${encodeURIComponent(ticket)}?hold`)
      if (!alive) { opened.close(); return }
      page = opened
      const player = opened.url.replace(/\?hold$/, '')
      id = `video-inline:${slotId}:${ticket}`
      let generation = 0
      stop = webHost.subscribe(event => {
        if (event.id !== id || (event.generation !== undefined && event.generation !== generation)) return
        if (event.type === 'created') webDocumentEnter(id, webHost.present)
        if (event.type === 'created' || event.type === 'loaded') place.current()
        if (event.type === 'message' && event.data?.kind === 'loaded') webHost.post(id, playerScript(player))
        if (event.type === 'failed' || event.type === 'terminated') setError('Video playback stopped.')
      })
      generation = webHost.create(id, opened.url, 'visual')
      setDoc(id)
    }).catch(failure => { if (alive) setError(videoFailure(failure)?.reason ?? 'Unable to play video inline.') })

    return () => {
      alive = false
      stop()
      if (id) webHost.destroy(id)
      page?.close()
      if (ticket) void client.call('previews.close', { ticket }).catch(() => {})
    }
  }, [slotId, threadId, video.kind, video.value, attempt])

  useEffect(() => {
    if (!doc || !box.current) return
    let latest: ElementBoundsEvent | undefined
    let seenVisible = false
    place.current = () => {
      const at = latest?.rect, clip = latest?.clippedRect
      if (!at || !clip || clip.width < 24 || clip.height < 24) {
        webHost.hide(doc)
        if (seenVisible) deactivateInlineVideo(slotId)
        return
      }
      seenVisible = true
      webHost.place(doc, at, clip, { width: at.width, height: at.height, scale: 1, left: 0, top: 0, radius: 10, roundedClips: latest?.roundedClips, slot }, true, layer)
    }
    const stop = observeElementBounds(renderer, box.current.id, bounds => { latest = bounds; place.current() })
    return () => { stop(); place.current = () => {}; webHost.hide(doc) }
  }, [renderer, doc, layer, slot, slotId])

  return <div testId="thread-video-inline" ref={box} style={{ width: '100%', height: '100%', backgroundColor: '#000', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, ...WEB_SURFACE_HOST }}>
    {doc && !error && <WebSurface id={doc} slot={slot} />}
    {error && <Label color="rgba(255, 255, 255, 0.8)" size={12} lineHeight={16} style={{ textAlign: 'center', paddingLeft: 20, paddingRight: 20 }}>{error}</Label>}
    {error && <Button size="sm" testId="thread-video-inline-retry" onClick={() => { setDoc(null); setAttempt(attempt + 1) }}>Retry</Button>}
  </div>
}

/** The page's frame gains what the host's wrapper leaves out (sound may start on its own, and the controls' full-screen
 *  button works), then loads the player itself: the wrapper first shows the same page without the video (`?hold`), so
 *  the video loads once. */
export function playerScript(url: string): string {
  return `{const f=document.querySelector('iframe');if(f&&!f.dataset.kokoVideo){f.dataset.kokoVideo='1';f.setAttribute('allow','autoplay; fullscreen');f.allowFullscreen=true;f.src=${JSON.stringify(url).replaceAll('<', '\\u003c')}}}`
}

/** The open video: the image viewer's scrim and toolbar around the player page, on its own top layer. */
export function VideoViewer({ threadId, path, label, onClose, finalFocus }: { threadId: string; path: string; label: string; onClose: () => void; finalFocus?: () => void }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  useTranscriptRowLease(true)
  const window = useNativeWindowSize()
  const rect = lightboxRect(window, FRAME)
  const web = useWebOcclusion(undefined, 0, 0.6)
  const box = useRef<PublicInstance | null>(null)
  const root = useRef<PublicInstance | null>(null)
  const [doc, setDoc] = useState<string | null>(null)
  const [error, setError] = useState('')
  const focus = useRef(finalFocus)
  focus.current = finalFocus
  useLayoutEffect(() => () => { queueMicrotask(() => { try { focus.current?.() } catch { /* Window closed. */ } }) }, [])
  const place = useRef<() => void>(() => {})
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  // The ticket, the page and the web view live exactly as long as the viewer. One that could not open because the machine
  // was away opens once it is back; a connection blip never reloads a video that plays.
  const live = useThreadLive(threadId)
  const reopen = error ? live : true
  useEffect(() => {
    let client: ReturnType<typeof requireThreadClient>
    try { client = requireThreadClient(threadId) } catch (e) { setError(problemSentence(e, { action: 'play the video' })); return }
    setError('')
    let alive = true, id = '', ticket = '', page: DaemonPage | null = null, stop = () => {}
    void client.call('threads.videos.get', { thread_id: threadId, path, play: true }).then(async result => {
      if (!alive || !result.ticket) return
      ticket = result.ticket
      const opened = await client.openPage(`/video/${encodeURIComponent(ticket)}?hold`)
      if (!alive) { opened.close(); return }
      page = opened
      const player = opened.url.replace(/\?hold$/, '')
      id = `video:${ticket}`
      let generation = 0
      stop = webHost.subscribe(event => {
        if (event.id !== id || (event.generation !== undefined && event.generation !== generation)) return
        if (event.type === 'created') webDocumentEnter(id, webHost.present)
        if (event.type === 'created' || event.type === 'loaded') place.current()
        // An Escape the page left alone (not fullscreen's own) while it held the keyboard: one press closes the viewer.
        if (event.type === 'escape' && !kitOverlayOpen()) closeRef.current()
        if (event.type === 'message' && event.data?.kind === 'loaded') webHost.post(id, playerScript(player))
        if (event.type === 'failed' || event.type === 'terminated') setError('The video stopped. Close it and open it again.')
      })
      generation = webHost.create(id, opened.url, 'visual')
      setDoc(id)
    }).catch(failure => { if (alive) setError(videoFailure(failure)?.reason ?? 'Update Koko on that machine to play videos here.') })
    return () => {
      alive = false
      stop()
      if (id) webHost.destroy(id)
      page?.close()
      if (ticket) void client.call('previews.close', { ticket }).catch(() => {})
    }
  }, [threadId, path, reopen])

  // The page sits over the frame's box, above the scrim's cut-out (`web.layer`).
  useEffect(() => {
    if (!doc || !box.current) return
    let latest: ElementBoundsEvent | undefined
    place.current = () => {
      const at = latest?.rect, clip = latest?.clippedRect
      if (!at || !clip) { webHost.hide(doc); return }
      webHost.place(doc, at, clip, { width: at.width, height: at.height, scale: 1, left: 0, top: 0, radius: PREVIEW_RADIUS }, true, web.layer)
    }
    const stop = observeElementBounds(renderer, box.current.id, bounds => { latest = bounds; place.current() })
    return () => { stop(); place.current = () => {}; webHost.hide(doc) }
  }, [renderer, doc, web.layer])

  const close = () => onClose()
  return (
    <anchored backdrop={{ blur: 0 }} position={{ x: 0, y: 0 }} fit="snap" snapMargin={0} deferred priority={4} occlude>
      <div testId={web.id} style={{ display: 'flex' }}>
        <div ref={root} testId="video-viewer" tabIndex={0} autoFocus
          onKeyDown={(e: { key?: string; modifiers?: { shift?: boolean }; preventDefault(): void; stopPropagation?(): void }) => {
            // Escape closes, as in the image viewer; the keys it takes stop here (an empty composer's Escape cancels a turn).
            if (e.key === 'escape' && !kitOverlayOpen()) { e.preventDefault(); e.stopPropagation?.(); close() }
            else if (e.key === 'tab' && root.current) { e.preventDefault(); (e.modifiers?.shift ? renderer.focusPreviousWithin : renderer.focusNextWithin)?.call(renderer, root.current.id) }
          }}
          style={{ position: 'relative', width: window.width, height: window.height }}>
          <div testId="video-viewer-scrim" onClick={close} style={{ position: 'absolute', left: 0, top: 0, width: window.width, height: window.height, backgroundColor: SCRIM }} />
          <div ref={box} testId="video-viewer-frame"
            style={{ position: 'absolute', left: rect.x, top: rect.y, width: rect.width, height: rect.height, borderRadius: PREVIEW_RADIUS, backgroundColor: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', paddingLeft: 24, paddingRight: 24,
              boxShadow: { offsetX: 0, offsetY: 16, blurRadius: 50, spreadRadius: -12, color: 'rgba(0, 0, 0, 0.6)' } }}>
            {error && <div testId="video-viewer-error"><Label color="rgba(255, 255, 255, 0.8)" size={13} lineHeight={18}>{error}</Label></div>}
          </div>
          <div testId="video-viewer-bar" style={{ position: 'absolute', left: rect.x, top: rect.y - BAR - GAP, width: rect.width, height: BAR, display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 16, paddingRight: 116, borderRadius: 14, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover }}>
            <Label color={t.text} size={13} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{label}</Label>
            <BarButton label="Copy file" testId="video-viewer-copy-file" right={80} onPress={() => void actOnThreadFile(threadId, path, 'copy')} icon={A.copyFile} />
            <BarButton label={osLabels().reveal.replace('Reveal', 'Show')} testId="video-viewer-reveal" right={44} onPress={() => void actOnThreadFile(threadId, path, 'reveal')} icon={N.folderOpen} />
            <BarButton label="Close" testId="video-viewer-close" right={8} onPress={close} icon={A.closeDialog} />
          </div>
        </div>
      </div>
    </anchored>
  )
}

function BarButton({ label, testId, right, onPress, icon }: { label: string; testId: string; right: number; onPress: () => void; icon: Parameters<typeof Icon>[0]['source'] }) {
  const t = useTheme()
  return <div style={{ position: 'absolute', top: 10, right }}>
    <Tip label={label} side="bottom" size={28}>
      <div testId={testId} role="button" aria-label={label} tabIndex={0} onClick={onPress}
        onKeyDown={(e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') onPress() }}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: t.buttonTertiaryHover } }}>
        <Icon source={icon} size={14} color={t.iconSecondary} />
      </div>
    </Tip>
  </div>
}
