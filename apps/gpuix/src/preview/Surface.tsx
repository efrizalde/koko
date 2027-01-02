import { useEffect, useRef, useState } from 'react'
import { problemSentence } from '../problems/sentence.ts'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds, type ElementBoundsEvent } from '../native/layout.ts'
import { webHost } from '../native/webview.ts'
import { WebSurface } from '../native/WebSurface.tsx'
import { viewportLayout } from '../../../../packages/koko-client/src/previewViewport.ts'
import { validateBridgeMessage } from '../../../../packages/koko-client/src/previewTarget.ts'
import { useTheme } from '../ui.tsx'
import { launchPreview, navigatePreview, openPreview, previewState, releasePreviewEntry, setPreview, usePreview, type Entry } from './store.ts'
import { recordRecent, recentsKeyForThread } from './recents.ts'
import { currentAddress, reloadAddress } from './address.ts'
import { DeviceRails } from './DeviceRails.tsx'
import { applyPreviewControls } from './controls.ts'
import { appendConsole, emptyConsole, installConsoleObserver, validateConsoleReport } from './console.ts'
import { crashReloadDelay, createDebounced, effectiveMuted, installPageStateObserver, swipeStep, validatePageState, validateSwipe, watchableLocalFile, watchedFilePath } from './polish.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { watch } from 'node:fs'
import path from 'node:path'
import { webDocumentEnter } from '../motion/kit.tsx'

type Slot = { kind: 'dock' | 'mini'; bounds: ElementBoundsEvent }
const slots = new Map<string, Map<string, Slot>>(), placements = new Map<string, () => void>()
const dockedSizes = new Map<string, { w: number; h: number }>()
export const previewDockSize = (id: string) => dockedSizes.get(id) ?? { w: 16, h: 10 }
export const previewDocumentId = (id: string) => `preview:${id}`

/** Slots only publish geometry. Dock/mini switches never move or recreate a web view. */
export function PreviewSlot({ threadId, kind }: { threadId: string; kind: 'dock' | 'mini' }) {
  const renderer = useGpuixRequired(), ref = useRef<PublicInstance | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    if (!ref.current) return
    const key = `${kind}:${ref.current.id}`
    const stop = observeElementBounds(renderer, ref.current.id, bounds => {
      let entries = slots.get(threadId)
      if (!entries) slots.set(threadId, entries = new Map())
      entries.set(key, { kind, bounds }); placements.get(threadId)?.()
      if (kind === 'dock' && bounds.rect) { const { width, height } = bounds.rect; setSize(previous => previous.width === width && previous.height === height ? previous : { width, height }) }
    })
    return () => { stop(); slots.get(threadId)?.delete(key); if (!slots.get(threadId)?.size) slots.delete(threadId); placements.get(threadId)?.() }
  }, [renderer, threadId, kind])
  return <div ref={ref} testId={`preview-slot-${kind}`} style={{ flexGrow: 1, minHeight: 0, width: '100%', position: 'relative' }}>{kind === 'dock' && <DeviceRails threadId={threadId} width={size.width} height={size.height} />}<WebSurface id={previewDocumentId(threadId)} slot={kind} /></div>
}

/** Matching PreviewSurfaceLayer: one selected dock document and one floating
 * document. Components are keyed by thread, independent of either slot. */
export function PreviewSurface({ threadId }: { threadId: string }) {
  const s = usePreview(threadId), t = useTheme(), id = previewDocumentId(threadId), entry = s.entries[s.index]
  const live = useRef(s), ready = useRef(false)
  const hiddenTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), suspended = useRef<Entry | null>(null)
  const visibility = useRef<(visible: boolean) => void>(() => {})
  const shown = useRef(true)
  // Automatic crash reloads for the current entry (`polish.ts` bounds them);
  // a new entry (a manual retry, another page) starts with a fresh budget.
  const crashAttempts = useRef<{ entry: Entry | undefined; at: number[] }>({ entry: undefined, at: [] })
  const crashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  live.current = s
  useEffect(() => { if (ready.current) webHost.mute(id, effectiveMuted(s.muted, shown.current)) }, [id, s.muted])
  useEffect(() => {
    visibility.current = visible => {
      // Hidden pages are silenced; returning restores sound unless the
      // person muted the page (`polish.ts`). The native hosts enforce the
      // same rule, so this holds even between placements.
      shown.current = visible || live.current.floating
      if (ready.current) webHost.mute(id, effectiveMuted(live.current.muted, shown.current))
      if (visible || live.current.floating) { clearTimeout(hiddenTimer.current); hiddenTimer.current = undefined; return }
      if (hiddenTimer.current || !ready.current) return
      hiddenTimer.current = setTimeout(() => {
        hiddenTimer.current = undefined
        const current = live.current, entry = current.entries[current.index]
        if (!entry || current.floating) return
        suspended.current = entry; ready.current = false; webHost.destroy(id); releasePreviewEntry(entry)
      }, 5 * 60_000)
    }
    const place = () => {
      const current = live.current, kind = current.floating ? 'mini' : 'dock'
      const slot = [...(slots.get(threadId)?.values() ?? [])].find(value => value.kind === kind)
      const rect = slot?.bounds.rect, clip = slot?.bounds.clippedRect
      if (!rect || !clip || current.busy || current.load.phase !== 'ready') { if (ready.current) webHost.hide(id); visibility.current(false); return }
      visibility.current(true)
      // A page suspended while hidden comes back only while it is still the browser's page: a closed tab's page never does.
      if (suspended.current) { const entry = suspended.current; suspended.current = null; if (current.entries[current.index] === entry) { void openPreview(threadId, currentAddress(entry, current.pagePath).full, false, false, true); return } }
      if (!ready.current) return
      if (kind === 'dock') { dockedSizes.delete(threadId); dockedSizes.set(threadId, { w: rect.width, h: rect.height }); if (dockedSizes.size > 40) dockedSizes.delete(dockedSizes.keys().next().value!) }
      const logical = current.device ? { w: current.width, h: current.height } : kind === 'mini' ? dockedSizes.get(threadId) ?? { w: 512, h: 320 } : { w: rect.width, h: rect.height }
      const scale = Math.min(1, rect.width / logical.w, rect.height / logical.h)
      const fit = kind === 'mini' ? { scale, left: (rect.width - logical.w * scale) / 2, top: (rect.height - logical.h * scale) / 2 } : current.device ? viewportLayout(logical, { w: rect.width, h: rect.height }) : { scale: 1, left: 0, top: 0 }
      const frame = { x: rect.x + fit.left, y: rect.y + fit.top, width: logical.w * fit.scale, height: logical.h * fit.scale }
      const x = Math.max(frame.x, clip.x), y = Math.max(frame.y, clip.y)
      const clipped = { x, y, width: Math.max(0, Math.min(frame.x + frame.width, clip.x + clip.width) - x), height: Math.max(0, Math.min(frame.y + frame.height, clip.y + clip.height) - y) }
      webHost.place(id, frame, clipped, { width: logical.w, height: logical.h, scale: fit.scale, left: 0, top: 0, radius: kind === 'mini' ? 12 : 0, roundedClips: slot?.bounds.roundedClips, slot: kind, slotRect: rect, panel: kind === 'dock' })
    }
    placements.set(threadId, place); place()
    return () => { clearTimeout(hiddenTimer.current); placements.delete(threadId); webHost.hide(id) }
  }, [threadId, id])
  useEffect(() => {
    if (!entry || entry.kind === 'external' || s.load.phase !== 'ready') return
    if (entry.released) { void openPreview(threadId, currentAddress(entry, live.current.pagePath).full, false, false, true); return }
    let alive = true, generation = 0
    const stop = webHost.subscribe(event => {
      if (event.id !== id || !alive || (event.generation !== undefined && event.generation !== generation)) return
      if (event.type === 'created') { webHost.mute(id, effectiveMuted(live.current.muted, shown.current)); webDocumentEnter(id, webHost.present) }
      if (event.type === 'created' || event.type === 'loaded') { ready.current = true; placements.get(threadId)?.(); webHost.theme(id, { appearance: t.variant, variables: { '--background': t.surface, '--foreground': t.text } }); applyPreviewControls(threadId); installPageState(id); if (entry.kind === 'server') installConsole(id) }
      if (event.type === 'failed') setPreview(threadId, { loading: false, audible: undefined, load: { phase: 'error', message: event.message ?? 'The page stopped responding. Reload to try again.' } })
      if (event.type === 'terminated') {
        // A crashed renderer reloads itself a bounded number of times with
        // growing delay (`polish.ts`); past that, an honest error state
        // with manual retry instead of an unbounded reload loop.
        if (crashAttempts.current.entry !== entry) crashAttempts.current = { entry, at: [] }
        const now = Date.now(), delay = crashReloadDelay(crashAttempts.current.at, now)
        if (delay === null) {
          setPreview(threadId, { loading: false, audible: undefined, load: { phase: 'error', message: 'This page keeps crashing, so Koko stopped reloading it. Try again when you are ready.' } })
        } else {
          crashAttempts.current.at.push(now)
          setPreview(threadId, { loading: true })
          clearTimeout(crashTimer.current)
          crashTimer.current = setTimeout(() => {
            crashTimer.current = undefined
            if (alive && live.current.entries[live.current.index] === entry) previewCommand(threadId, 'reload')
          }, delay)
        }
      }
      if (event.type === 'navigation') { setPreview(threadId, { loading: false, audible: undefined, navigatedAway: entry.kind === 'server' && event.url !== (entry.frameUrl ?? entry.url) }); applyPreviewControls(threadId); installPageState(id); if (entry.kind === 'server') installConsole(id) }
      if (event.type === 'visibility') visibility.current(!!event.visible)
      if (event.type === 'externalNavigation') setPreview(threadId, { error: 'This link opens outside the preview. Use Open in browser to continue.' })
      if (event.type === 'swipe') {
        // A native host reports the gesture; `polish.ts` decides whether
        // the page keeps it, and the step is the chrome's own, so the
        // entries, title, and icon stay in sync. The web view's own
        // history is never walked.
        const swipe = validateSwipe(event.data), current = live.current
        const step = swipe && swipeStep({ kind: entry.kind, bridgeBack: current.bridge?.back, bridgeForward: current.bridge?.forward, index: current.index, count: current.entries.length }, swipe.direction, swipe.origin)
        if (swipe && step === 'bridge') previewCommand(threadId, swipe.direction === -1 ? 'back' : 'forward')
        else if (swipe && step === 'entries') navigatePreview(threadId, swipe.direction)
      }
      if (event.type === 'frameMessage') {
        // Title and audible state from the page itself (`polish.ts`), so a
        // server page that renames itself or starts playing says so in the
        // tab and chrome. File pages already sync title through the bridge;
        // the same value arriving here changes nothing.
        const state = validatePageState(event.data)
        // Server page errors (#217) buffer like file entries, panel open or
        // not. File pages report through the bridge instead, so one error
        // is never counted twice.
        const report = entry.kind === 'server' ? validateConsoleReport(event.data) : null
        if (report) setPreview(threadId, { console: appendConsole(live.current.console ?? emptyConsole, { level: 'error', message: report.message, at: report.at, receivedAt: Date.now() }) })
        if (state) {
          const pageTitle = state.title || undefined
          if (pageTitle !== live.current.pageTitle || state.audible !== !!live.current.audible)
            setPreview(threadId, { pageTitle, audible: state.audible })
        }
      }
      if (event.type === 'message') {
        const message = validateBridgeMessage(event.data)
        if (event.data?.kind === 'loaded') setPreview(threadId, { loading: false })
        // Console entries (#217) buffer from page load, panel open or not.
        if (message?.type === 'console') setPreview(threadId, { console: appendConsole(live.current.console ?? emptyConsole, { level: message.level, message: message.message, at: message.at, receivedAt: Date.now() }) })
        if (message?.type === 'nav-start') setPreview(threadId, { loading: true })
        if (entry.kind === 'file' && message?.type === 'nav') {
          if (message.title && message.title !== live.current.pageTitle) recordRecent(recentsKeyForThread(threadId), { kind: 'file', value: entry.address, title: message.title, at: Date.now() })
          setPreview(threadId, { loading: false, bridge: { back: message.back, forward: message.forward }, pageTitle: message.title, pagePath: message.path })
        }
      }
    })
    try { generation = webHost.create(id, entry.frameUrl ?? entry.url, entry.kind, entry.trust) }
    catch (error) { setPreview(threadId, { error: problemSentence(error, { action: 'show the page' }) }) }
    return () => { alive = false; ready.current = false; clearTimeout(hiddenTimer.current); hiddenTimer.current = undefined; clearTimeout(crashTimer.current); crashTimer.current = undefined; stop(); webHost.destroy(id); releasePreviewEntry(entry) }
  }, [id, threadId, entry])
  // A local HTML file reloads itself when it is saved (`polish.ts` decides
  // what may be watched; remote sessions never watch the filesystem). The
  // folder is watched, not the file, so an editor's write-and-rename save
  // is seen too, and a burst of writes coalesces into one reload.
  useEffect(() => {
    if (!watchableLocalFile(entry, activeEnvironment().local) || s.load.phase !== 'ready') return
    const file = watchedFilePath(entry!, s.pagePath)
    if (!file) return
    const reload = createDebounced(() => {
      const current = live.current
      if (current.entries[current.index] !== entry || current.busy) return
      if (current.loading) { reload.poke(); return }
      previewCommand(threadId, 'reload')
    }, 250)
    let watcher: ReturnType<typeof watch> | undefined
    try {
      watcher = watch(path.dirname(file), (_event, filename) => {
        if (filename && filename.toString() !== path.basename(file)) return
        reload.poke()
      })
      watcher.on('error', () => {})
    } catch { /* the folder is gone; the page's own error state says so */ }
    return () => { reload.cancel(); watcher?.close() }
  }, [threadId, entry, s.pagePath, s.load.phase])
  useEffect(() => { placements.get(threadId)?.() }, [s.floating, s.device, s.width, s.height, s.busy, s.load.phase])
  useEffect(() => { if (ready.current) webHost.theme(id, { appearance: t.variant, variables: { '--background': t.surface, '--foreground': t.text } }) }, [id, t])
  useEffect(() => {
    if (!s.loading) return
    const timer = setTimeout(() => setPreview(threadId, { loading: false }), 15000)
    return () => clearTimeout(timer)
  }, [threadId, s.loading])
  return null
}

/** Ask the page to report its title and audible state (`polish.ts`). A
 *  navigation drops the isolated world, so this runs after every load and
 *  navigation; the observer itself installs only once per document. */
function installPageState(id: string) {
  void webHost.frame(id, `(${installPageStateObserver.toString()})()`).catch(() => { /* the page is still loading; the load handler installs again */ })
}

/** Ask a server page to report its errors (`console.ts`). Same timing as
 *  the page-state observer: after every load and navigation, once per
 *  document. */
function installConsole(id: string) {
  void webHost.frame(id, `(${installConsoleObserver.toString()})()`).catch(() => { /* the page is still loading; the load handler installs again */ })
}

export function previewCommand(threadId: string, action: 'reload' | 'back' | 'forward' | 'stop', fresh = false) {
  const s = previewState(threadId), entry = s.entries[s.index]
  if (!entry) return
  // The page lives in the browser: Reload opens it there again; the other commands have nothing to drive.
  if (!webHost.available) { if (action === 'reload') void launchPreview(threadId); else setPreview(threadId, { loading: false }); return }
  if (action === 'stop') { webHost.action(previewDocumentId(threadId), action); setPreview(threadId, { loading: false }); return }
  if (action === 'reload') {
    if (s.load.phase !== 'ready' || entry.released || (fresh && entry.kind === 'file')) {
      const address = currentAddress(entry, s.pagePath).full
      void openPreview(threadId, address, false, false, true, { suffix: /[?#].*$/.exec(address)?.[0] })
      return
    }
    setPreview(threadId, { loading: true })
    webHost.navigate(previewDocumentId(threadId), reloadAddress(entry, s.pagePath, fresh))
    return
  }
  setPreview(threadId, { loading: true }); webHost.action(previewDocumentId(threadId), action)
}
