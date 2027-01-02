// Live visual documents (ADE-69). A visual on screen is live: its web document sits in its place, and off screen it
// shows its picture. The document belongs to this module, not to a component, so "Open in a tab" and "Full screen" move
// the same document (owner `inline` → `tab` or `modal`) with its state, and a row the virtualiser unmounts does not
// reload it. At most MAX_DOCS documents exist, live or warm: a warm one is hidden with its state for WARM_MS, then
// destroyed. An interactive app card releases its document the same way for a shorter grace (`appRetention.ts`), with
// `onGone` so its host is torn down when the document expires or is evicted; claiming it again cancels both. Inline
// figures are live only while on screen, at most MAX_LIVE of them (`useLiveSlot`), leaving room for a tab or the
// full-screen viewer; past MAX_DOCS the least recently used warm or retained one goes first, so a live figure is
// never starved by a retained one, and only then is a live one retired: its owner first turns it back into a picture
// (`retire`), then it is destroyed.
import { readFile, unlink } from 'node:fs/promises'
import { visualHeight, visualLink, visualThemeFragment, type VisualTheme } from '../../../../packages/koko-client/src/visuals.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { threadClient } from '../state.ts'
import { launchBrowser, launchPage } from '../preview/browser.ts'
import { toastProblem } from '../problems/toast.ts'
import { webHost, type WebEvent } from '../native/webview.ts'
import { VISUAL_NO_WEB_VIEW } from './visualFallback.ts'
import { imageCachePath } from './imageFiles.ts'

export const MAX_DOCS = 5
/** Inline figures live at once: the ones with the most of themselves on screen. */
export const MAX_LIVE = 4
const WARM_MS = 60_000
/** How long a retiring owner may take to freeze its document before it is destroyed anyway. */
const RETIRE_MS = 600

export type DocOwner = 'inline' | 'tab' | 'modal'
export type DocMessage =
  | { kind: 'ready'; height: number | null }
  | { kind: 'size'; height: number }
  | { kind: 'draft'; value: unknown; label?: string }
  | { kind: 'submit' }
  | { kind: 'escape' }
  | { kind: 'hover'; over: boolean }
  | { kind: 'outsidePress'; x: number; y: number }
  | { kind: 'snapshot'; token: number; path: string | null }
  | { kind: 'error'; message: string }
  | { kind: 'retire' }
  /** The reader pressed inside the page (reported by the native host, so a page cannot fake it). */
  | { kind: 'press' }
  /** An MCP App's JSON-RPC message, confirmed to come from its own document; `pressed` when a press in it produced it. */
  | { kind: 'mcp'; message: unknown; pressed: boolean }
  /** The MCP App's frame left its page; the wrapper stopped it. */
  | { kind: 'navigated' }

/** What a document shows: an agent's visual, or the MCP App a tool call opened. */
export type DocSource = { kind: 'visual'; visualId: string } | { kind: 'mcp'; toolCallId: string; allow: string }

/** The page as it last looked, for the figure to show while the chat scrolls and while the page is off screen. `look` is
 * the width, theme and answer it was drawn with. */
export type DocFrame = { path: string; height: number; look: string; hash: number | bigint }

interface Doc {
  id: string
  threadId: string
  visualId: string
  source: DocSource
  generation: number
  ticket?: string
  /** Ends the frame's loopback relay (a visual on another machine). */
  closePage?: () => void
  ready: boolean
  error: string
  owner: DocOwner | null
  usedAt: number
  /** Leaving to make room; its owner is turning it back into a picture. */
  retiring?: boolean
  warm?: ReturnType<typeof setTimeout>
  /** Which release the warm timer belongs to; a timer from an earlier round must not destroy a re-claimed document. */
  warmRound: number
  /** Told when a released document is destroyed (expiry or eviction), so an app card can tear its host down with it. */
  onGone?: () => void
  listeners: Set<(message: DocMessage) => void>
  theme: VisualTheme
  /** Goes with the document: a new one starts from the beginning again. */
  frame?: DocFrame
  capturing?: { look: string; done: Promise<boolean> }
}

const docs = new Map<string, Doc>()
const watchers = new Set<() => void>()
let version = 0
const changed = () => { version++; for (const watch of watchers) watch() }

export const docId = (threadId: string, visualId: string) => `visual:${threadId}:${visualId}`
export const mcpDocId = (threadId: string, toolCallId: string) => `mcp:${threadId}:${toolCallId}`
/** An MCP App's document is ready once the app reports its first size (its host decides). */
export function markDocReady(id: string) {
  const doc = docs.get(id)
  if (!doc || doc.ready) return
  doc.ready = true; doc.error = ''; changed()
  for (const listener of doc.listeners) listener({ kind: 'ready', height: null })
}
export function subscribeDocs(watch: () => void) { watchers.add(watch); return () => { watchers.delete(watch) } }
export const docsVersion = () => version
export function docState(id: string): { owner: DocOwner | null; ready: boolean; error: string } | null {
  const doc = docs.get(id)
  return doc ? { owner: doc.owner, ready: doc.ready, error: doc.error } : null
}
/** Documents alive now (live and warm). The RAM check reads it. */
export const liveDocCount = () => docs.size

let routed = false
function route() {
  if (routed) return
  routed = true
  webHost.subscribe((event: WebEvent) => {
    const doc = docs.get(event.id)
    if (!doc || (event.generation !== undefined && event.generation !== doc.generation)) return
    const tell = (message: DocMessage) => { for (const listener of doc.listeners) listener(message) }
    // Placed but invisible until it reports its size: an unplaced web view runs no frames, so it could not measure itself.
    if (event.type === 'created' && !doc.ready) webHost.present(doc.id, { opacity: 0 })
    if (event.type === 'created' || event.type === 'loaded') { webHost.theme(doc.id, doc.theme); return }
    if (event.type === 'failed' || event.type === 'terminated') { doc.error = event.message ?? 'The page stopped responding. Reload to open it again.'; changed(); tell({ kind: 'error', message: doc.error }); return }
    if (event.type === 'outsidePress' && event.x !== undefined && event.y !== undefined) { tell({ kind: 'outsidePress', x: event.x, y: event.y }); return }
    if (event.type === 'press') { tell({ kind: 'press' }); return }
    if (event.type === 'snapshot') { tell({ kind: 'snapshot', token: event.token ?? 0, path: event.ok && event.path ? event.path : null }); return }
    if (event.type !== 'message' || !event.data) return
    const data = event.data
    switch (data.kind) {
      case 'koko-visual-size': {
        const height = visualHeight(data.height)
        if (height === null) return
        if (!doc.ready) { doc.ready = true; doc.error = ''; changed(); tell({ kind: 'ready', height }) } else tell({ kind: 'size', height })
        return
      }
      case 'koko-visual-ready':
        // A page that never posts a size (an error before its first layout) still shows after a second.
        setTimeout(() => { if (docs.get(doc.id) === doc && !doc.ready) { doc.ready = true; changed(); tell({ kind: 'ready', height: null }) } }, 1000)
        return
      case 'koko-visual-draft': tell({ kind: 'draft', value: data.value, label: typeof data.label === 'string' ? data.label : undefined }); return
      case 'koko-visual-submit': tell({ kind: 'submit' }); return
      case 'koko-visual-escape': tell({ kind: 'escape' }); return
      case 'koko-visual-hover': tell({ kind: 'hover', over: !!data.value }); return
      case 'koko-mcp': tell({ kind: 'mcp', message: data.message, pressed: data.pressed === true }); return
      case 'koko-mcp-navigated': tell({ kind: 'navigated' }); return
      case 'koko-mcp-missing':
        doc.error = 'This app needs a newer Koko on the machine that ran it. Update Koko there, then reload the app.'
        changed(); tell({ kind: 'error', message: doc.error })
        return
      case 'koko-visual-link': {
        const link = visualLink(data.url)
        if (link) void launchBrowser(link).catch(error => toastProblem(error, { action: 'open the link' }))
        return
      }
    }
  })
}

function destroy(doc: Doc, notify = true) {
  clearTimeout(doc.warm)
  const onGone = notify ? doc.onGone : undefined
  doc.onGone = undefined
  docs.delete(doc.id)
  webHost.destroy(doc.id)
  if (doc.frame) discard(doc.frame.path)
  doc.closePage?.()
  let client: ReturnType<typeof threadClient> = null
  try { client = threadClient(doc.threadId) } catch { /* that machine is offline: its ticket expires on its own */ }
  if (doc.ticket && client) void client.call('threads.visuals.revoke', { thread_id: doc.threadId, ticket: doc.ticket }).catch(() => {})
  changed()
  onGone?.()
}

/** Drop a document now (an app that closed, navigated away, or was retired: no grace period). */
export function dropDoc(id: string) { const doc = docs.get(id); if (doc) destroy(doc) }

/** Make room for one more document: the least recently used warm or retained one goes first, else the oldest live one is retired. */
function evict(except: string) {
  for (;;) {
    const kept = [...docs.values()].filter(doc => !doc.retiring)
    if (kept.length < MAX_DOCS) return
    const oldest = kept.filter(doc => doc.id !== except).sort((a, b) => (a.owner ? 1 : 0) - (b.owner ? 1 : 0) || a.usedAt - b.usedAt)[0]
    if (!oldest) return
    if (!oldest.owner) { destroy(oldest); continue }
    // Its owner freezes it to a picture first (the snapshot still routes here), then it goes.
    oldest.retiring = true
    for (const listener of oldest.listeners) listener({ kind: 'retire' })
    const doc = oldest
    setTimeout(() => { if (docs.get(doc.id) === doc) destroy(doc) }, RETIRE_MS)
  }
}

/**
 * Claim the visual's document for `owner`, creating it (hidden until it reports its size) when there is none. A tab or
 * the full-screen viewer takes it from the inline figure; the figure takes it back only when neither holds it.
 */
export function claimDoc(threadId: string, visualId: string, owner: DocOwner, theme: VisualTheme, source: DocSource = { kind: 'visual', visualId }): string {
  route()
  const id = source.kind === 'mcp' ? mcpDocId(threadId, source.toolCallId) : docId(threadId, visualId)
  let doc = docs.get(id)
  if (doc?.retiring) { destroy(doc); doc = undefined }
  if (doc) {
    if (doc.owner && doc.owner !== 'inline' && owner === 'inline') return id
    clearTimeout(doc.warm)
    doc.warmRound += 1
    doc.onGone = undefined
    doc.owner = owner; doc.usedAt = Date.now(); doc.theme = theme
    changed()
    return id
  }
  evict(id)
  doc = { id, threadId, visualId, source, generation: 0, ready: false, error: '', owner, usedAt: Date.now(), warmRound: 0, listeners: new Set(), theme }
  docs.set(id, doc)
  changed()
  const created = doc, environment = activeEnvironment()
  let client: ReturnType<typeof threadClient> = null
  try { client = threadClient(threadId) } catch (e) { created.error = String((e as Error)?.message ?? e) } // that machine is offline
  // No embedded web view: nothing can show a live page, and a frame ticket minted for it would never be served.
  if (!webHost.available) { created.error = VISUAL_NO_WEB_VIEW; changed(); return id }
  if (!client) { created.error ||= 'Koko is not connected. Reconnect, then reload the visual.'; changed(); return id }
  const current = () => docs.get(id) === created && environment === activeEnvironment()
  const frame = source.kind === 'mcp'
    ? client.call('threads.mcp_apps.frame', { thread_id: threadId, tool_call_id: source.toolCallId })
    : client.call('threads.visuals.frame', { thread_id: threadId, visual_id: visualId })
  void frame.then(async result => {
    if (!current()) { void client.call('threads.visuals.revoke', { thread_id: threadId, ticket: result.ticket }).catch(() => {}); return }
    created.ticket = result.ticket
    const page = await client.openPage(`/visual-frame/${encodeURIComponent(result.ticket)}`)
    if (!current()) { page.close(); return }
    created.closePage = page.close
    // The app paints before `ui/initialize`, so its first color scheme rides in the URL.
    created.generation = source.kind === 'mcp'
      ? webHost.create(id, `${page.url}#koko-color-scheme=${created.theme.appearance === 'light' ? 'light' : 'dark'}`, 'mcp', undefined, source.allow)
      : webHost.create(id, page.url + visualThemeFragment(created.theme), 'visual')
  }).catch(error => { if (docs.get(id) === created) { created.error = String(error?.message ?? error); changed(); for (const l of created.listeners) l({ kind: 'error', message: created.error }) } })
  return id
}

/** The owner lets go: the document stays warm (hidden, state kept) for `graceMs`, unless another owner holds it.
 * Claiming it again cancels the expiry; the app card's retention rounds keep a later departure from extending it. */
export function releaseDoc(id: string, owner: DocOwner | null, options: { graceMs?: number; onGone?: () => void } = {}) {
  const doc = docs.get(id)
  if (!doc || doc.owner !== owner) return
  doc.owner = null
  doc.usedAt = Date.now()
  doc.onGone = options.onGone
  webHost.hide(id)
  clearTimeout(doc.warm)
  const round = ++doc.warmRound
  doc.warm = setTimeout(() => { if (docs.get(id) === doc && !doc.owner && doc.warmRound === round) destroy(doc) }, options.graceMs ?? WARM_MS)
  changed()
}

/** Reload: a fresh document for the same owner. */
export function reloadDoc(id: string) {
  const doc = docs.get(id)
  if (!doc) return
  const { threadId, visualId, owner, theme, source } = doc
  // A reload replaces the document under the same owner and host; it is not the document going away.
  destroy(doc, false)
  if (owner) claimDoc(threadId, visualId, owner, theme, source)
}

export function listenDoc(id: string, listener: (message: DocMessage) => void) {
  const attach = () => docs.get(id)?.listeners.add(listener)
  attach()
  // A document claimed after the listener mounted picks it up on the next change.
  const stop = subscribeDocs(attach)
  return () => { stop(); docs.get(id)?.listeners.delete(listener) }
}

export function themeDoc(id: string, theme: VisualTheme) {
  const doc = docs.get(id)
  if (!doc) return
  doc.theme = theme
  if (doc.generation) webHost.theme(id, theme)
}

let tokens = 0
/** Ask for the document as it looks now (`snapshot` message with the returned token). */
export function freezeDoc(id: string, path: string): number {
  const token = ++tokens
  webHost.snapshot(id, path, token)
  return token
}

/** How long a capture may take before the scroll goes on without it. */
const CAPTURE_MS = 1500
let frames = 0
/** The image may still be on screen or decoding: delete the file once nothing asks for it. */
const discard = (path: string) => { setTimeout(() => void unlink(path).catch(() => {}), 10_000).unref?.() }
export const docFrame = (id: string): DocFrame | null => docs.get(id)?.frame ?? null
/** Keep the page as it looks now as the document's frame. An unchanged page keeps its file, so it is not decoded again. */
export function captureFrame(id: string, look: string, height: number): Promise<boolean> {
  const doc = docs.get(id)
  if (!doc?.ready) return Promise.resolve(false)
  if (doc.capturing?.look === look) return doc.capturing.done
  const file = imageCachePath(`visual-scroll-${process.pid}-${++frames}.png`)
  const done = new Promise<string | null>(resolve => {
    const finish = (path: string | null) => { clearTimeout(timer); doc.listeners.delete(listen); resolve(path) }
    const listen = (message: DocMessage) => { if (message.kind === 'snapshot' && message.token === token) finish(message.path) }
    const timer = setTimeout(() => finish(null), CAPTURE_MS)
    doc.listeners.add(listen)
    const token = freezeDoc(id, file)
  }).then(async path => {
    const hash = path ? Bun.hash(await readFile(path)) : null
    if (!path || hash === null || docs.get(id) !== doc) { discard(file); return false }
    const old = doc.frame
    if (old && old.hash === hash && old.look === look && old.height === height) { discard(path); return true }
    doc.frame = { path, height, look, hash }
    if (old) discard(old.path)
    changed()
    return true
  }).catch(() => false).finally(() => { if (doc.capturing?.done === done) doc.capturing = undefined })
  doc.capturing = { look, done }
  return done
}

// ---- Which inline figures are live ----

type Slot = { visible: number; live: boolean; set: (live: boolean) => void }
const slots = new Map<string, Slot>()
let deciding = false
/** A figure keeps its place against a newcomer showing about as much of itself, so two at the edge do not swap. */
const KEEP = 48
function decide() {
  deciding = false
  // A tab or the full-screen viewer holds a document too; inline figures share what is left.
  const others = [...docs.values()].filter(doc => doc.owner && doc.owner !== 'inline').length
  const cap = Math.max(0, Math.min(MAX_LIVE, MAX_DOCS - others))
  const chosen = new Set([...slots].filter(([, slot]) => slot.visible > 0)
    .sort((a, b) => (b[1].visible + (b[1].live ? KEEP : 0)) - (a[1].visible + (a[1].live ? KEEP : 0)))
    .slice(0, cap).map(([id]) => id))
  for (const [id, slot] of slots) {
    const live = chosen.has(id)
    if (live !== slot.live) { slot.live = live; slot.set(live) }
  }
}
const schedule = () => { if (!deciding) { deciding = true; queueMicrotask(decide) } }
subscribeDocs(schedule)
/**
 * An inline figure's claim to be live: `visible` is how many of its pixels are on screen (0 off screen, hidden, or when it
 * cannot be live). `set` hears the decision. Returns the update and the release.
 */
export function liveSlot(id: string, set: (live: boolean) => void) {
  const slot: Slot = { visible: 0, live: false, set }
  slots.set(id, slot)
  return {
    update(visible: number) { if (Math.abs(slot.visible - visible) < 1) return; slot.visible = visible; schedule() },
    release() { if (slots.get(id) === slot) { slots.delete(id); schedule() } },
  }
}
/** Figures that want to be live now (the RAM check reads it). */
export const liveSlotCount = () => [...slots.values()].filter(slot => slot.live).length

/**
 * Open the visual's page in the default browser (no embedded web view). It takes a fresh frame ticket, which the daemon serves
 * once and drops after 60 s, so "open again" always asks for another; a ticket the browser never received is revoked. The
 * page runs as a plain top-level document there: it can be explored but cannot answer (its bridge posts to a parent frame
 * only), so a question is answered in Koko.
 */
export async function openVisualInBrowser(threadId: string, visualId: string, theme: VisualTheme): Promise<void> {
  const client = threadClient(threadId)
  if (!client) throw Error('Koko is not connected. Reconnect, then open the visual again.')
  const { ticket } = await client.call('threads.visuals.frame', { thread_id: threadId, visual_id: visualId })
  try { await launchPage(await client.openPage(`/visual-frame/${encodeURIComponent(ticket)}`), visualThemeFragment(theme)) }
  catch (error) { void client.call('threads.visuals.revoke', { thread_id: threadId, ticket }).catch(() => {}); throw error }
}
