// Pure policy for preview page polish (#309): how hidden and user mute
// combine, how a crashed page may reload itself, which local files are
// watched for changes, how a page reports its title and audible state,
// which site icon the chrome may show, and where a back or forward step
// lands. `Surface.tsx` owns the live wiring;
// everything here is testable without a page.

/** A page is silent while it is hidden, and stays silent on return only
 *  when the person muted it. The native hosts enforce the same rule; this
 *  is the state the chrome sends them. */
export const effectiveMuted = (userMuted: boolean | undefined, visible: boolean): boolean => !!userMuted || !visible

/** Crash auto-reload bounds: at most this many reloads inside the window,
 *  with growing delay, then an honest error state with manual retry. */
export const CRASH_MAX_RELOADS = 3
export const CRASH_WINDOW_MS = 60_000

/**
 * The delay before the next automatic reload after a renderer crash, or
 * null when the budget inside the window is spent. `attempts` holds the
 * times of earlier automatic reloads; stale ones outside the window do
 * not count, so a page that crashes once an hour keeps recovering while a
 * crash loop stops instead of spinning forever.
 */
export function crashReloadDelay(attempts: readonly number[], now: number): number | null {
  const recent = attempts.filter(at => now - at < CRASH_WINDOW_MS)
  if (recent.length >= CRASH_MAX_RELOADS) return null
  return 1000 * 2 ** recent.length
}

/** Only a local file preview on this machine is watched: a remote session
 *  never watches a filesystem it cannot see, and a server page reloads
 *  through its own live-reload channel. */
export function watchableLocalFile(entry: { kind: string; machine?: unknown } | undefined, local: boolean): boolean {
  return !!entry && entry.kind === 'file' && !entry.machine && local
}

/**
 * The file a file preview is showing now: the opened file, or the sibling
 * the bridge navigated to under the preview root. Returns null when the
 * bridge path would escape the root, so a page can never point the watcher
 * at a file outside its preview folder.
 */
export function watchedFilePath(entry: { address: string; target?: { kind: string; root?: string } }, pagePath?: string): string | null {
  if (!pagePath || entry.target?.kind !== 'file' || !entry.target.root) return entry.address
  const root = entry.target.root.replace(/\/+$/, '')
  const relative = pagePath.split(/[?#]/)[0]!.replace(/^\/+/, '')
  let decoded: string
  try { decoded = decodeURIComponent(relative) } catch { return null }
  const parts = decoded.split('/').filter(part => part && part !== '.')
  if (parts.some(part => part === '..')) return null
  return parts.length ? `${root}/${parts.join('/')}` : entry.address
}

/** Coalesce a burst (an editor saving in several writes) into one call
 *  after the burst goes quiet. */
export function createDebounced(run: () => void, waitMs: number): { poke(): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    poke() {
      clearTimeout(timer)
      timer = setTimeout(() => { timer = undefined; run() }, waitMs)
    },
    cancel() { clearTimeout(timer); timer = undefined },
  }
}

/** What a page reports about itself: its current title and whether any of
 *  its media is playing sound. Server pages had neither after the first
 *  probe, so a single-page app kept its opening title in the tab and a
 *  playing page gave no sign in the chrome. */
export interface PageState { title: string; audible: boolean }

export const PAGE_STATE_MAX_TITLE = 256

/** A page-state report is page data, so it is bounded again here: the
 *  right kind, a short title, and a plain boolean. Anything else is
 *  dropped, never shown. */
export function validatePageState(data: unknown): PageState | null {
  if (!data || typeof data !== 'object') return null
  const { kind, title, audible } = data as Record<string, unknown>
  if (kind !== 'page-state') return null
  if (typeof title !== 'string' || title.length > PAGE_STATE_MAX_TITLE) return null
  if (typeof audible !== 'boolean') return null
  return { title, audible }
}

/**
 * Installed in the page's isolated world (`webHost.frame`), like find and
 * the recorder: the page shares the DOM but cannot reach this script's
 * globals or the `kokoFrame` handler it reports through. It posts only on
 * change. Audible means a media element that is playing at a nonzero
 * rate, unmuted, and above zero volume, including one inside an open
 * shadow root; Web Audio output has no element to see, so a page
 * sounding only through Web Audio still reports silent.
 */
export function installPageStateObserver() {
  const w = window as unknown as { __kokoPageState?: () => void; webkit?: { messageHandlers?: { kokoFrame?: { postMessage(data: unknown): void } } } }
  // Already installed in this document: report again, in case the host
  // cleared its copy across a same-document navigation.
  if (w.__kokoPageState) { w.__kokoPageState(); return }
  let last = '', timer: ReturnType<typeof setTimeout> | undefined
  const sounding = (root: ParentNode): boolean => {
    const media = root.querySelectorAll('audio, video')
    for (let i = 0; i < media.length; i++) {
      const el = media[i] as HTMLMediaElement
      if (!el.paused && !el.ended && !el.muted && el.volume > 0 && el.playbackRate !== 0) return true
    }
    return false
  }
  const post = () => {
    timer = undefined
    let audible = sounding(document)
    if (!audible) {
      // A player built as a web component keeps its media in an open
      // shadow root, where the document query cannot see it. Walk hosts
      // with a bound so a huge page cannot stall the report.
      const hosts = document.querySelectorAll('*')
      for (let i = 0; i < hosts.length && i < 5000 && !audible; i++) {
        const shadow = (hosts[i] as Element).shadowRoot
        if (shadow) audible = sounding(shadow)
      }
    }
    const state = { kind: 'page-state', title: (document.title || '').slice(0, 256), audible }
    const key = JSON.stringify(state)
    if (key === last) return
    last = key
    try { w.webkit?.messageHandlers?.kokoFrame?.postMessage(state) } catch { /* the host is gone; nothing to tell */ }
  }
  // Coalesce bursts: a busy app mutates its DOM constantly, and only the
  // settled title and audible state matter.
  const schedule = () => { if (timer === undefined) timer = setTimeout(post, 100) }
  for (const type of ['play', 'playing', 'pause', 'ended', 'volumechange', 'ratechange', 'emptied']) document.addEventListener(type, schedule, true)
  // A title edit, or a playing element leaving the page, fires no media
  // event, so watch for those two shapes only. Media often arrives or
  // leaves nested inside a container, or inside a shadow host, so the
  // direct child alone is not enough.
  const carriesMedia = (node: Element): boolean => {
    if (node.tagName === 'AUDIO' || node.tagName === 'VIDEO' || node.shadowRoot) return true
    if (!node.querySelector?.('audio, video')) {
      const inner = node.querySelectorAll?.('*') ?? []
      for (let i = 0; i < inner.length && i < 500; i++) if ((inner[i] as Element).shadowRoot) return true
      return false
    }
    return true
  }
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if ((record.target as Element).tagName === 'TITLE' || record.target.parentNode?.nodeName === 'TITLE') { schedule(); return }
      for (const nodes of [record.addedNodes, record.removedNodes])
        for (let i = 0; i < nodes.length; i++) {
          const node = nodes[i] as Element
          if (node.tagName && carriesMedia(node)) { schedule(); return }
        }
    }
  })
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true })
  w.__kokoPageState = post
  post()
}

/** Longest site icon the chrome accepts: the daemon caps the icon at
 *  16 KB, so its base64 data URL stays under this. */
export const FAVICON_MAX_LENGTH = 24_000

/**
 * The site icon the chrome may show, or undefined for the plain globe.
 * The daemon fetches the icon from the page's own host and sends a data
 * URL; it is still bounded again here, so a wrong or oversized value from
 * any daemon drops to the globe instead of reaching the address bar.
 */
export function validateFavicon(data: unknown): string | undefined {
  if (typeof data !== 'string' || data.length > FAVICON_MAX_LENGTH) return undefined
  return /^data:image\/(?:png|jpeg|gif|webp|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/.test(data) ? data : undefined
}

/** Where a back or forward step lands: inside a file page, through its
 *  bridge history, or on the neighbouring entry the app itself holds.
 *  One resolver for the chrome buttons and swipe navigation, so a gesture
 *  can never walk a history the chrome does not show. */
export type HistoryStep = 'bridge' | 'entries'

export interface PreviewHistory {
  kind?: string
  bridgeBack?: number
  bridgeForward?: number
  index: number
  count: number
}

export function historyStep(history: PreviewHistory, direction: -1 | 1): HistoryStep | null {
  if (history.kind === 'file' && (direction === -1 ? history.bridgeBack : history.bridgeForward)) return 'bridge'
  const next = history.index + direction
  return next >= 0 && next < history.count ? 'entries' : null
}

/** Where a swipe started: at the page edge, or anywhere on the page. */
export type SwipeOrigin = 'edge' | 'page'

/**
 * The step a swipe may take, or null when the page keeps the gesture.
 * A file preview is an interactive page (HTML, a chart, 3D, an inline
 * PDF), so a swipe across it belongs to the page and only an edge swipe
 * navigates. A server page swipes like a browser page. Either way the
 * step itself is the chrome's own step, never the web view's history.
 */
export function swipeStep(history: PreviewHistory, direction: -1 | 1, origin: SwipeOrigin): HistoryStep | null {
  if (origin === 'page' && history.kind === 'file') return null
  return historyStep(history, direction)
}

/** A swipe report from a native host is bounded again here: a plain
 *  direction and a known origin, or it is dropped. */
export function validateSwipe(data: unknown): { direction: -1 | 1; origin: SwipeOrigin } | null {
  if (!data || typeof data !== 'object') return null
  const { direction, origin } = data as Record<string, unknown>
  if (direction !== -1 && direction !== 1) return null
  if (origin !== 'edge' && origin !== 'page') return null
  return { direction, origin }
}
