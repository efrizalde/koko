// Preview browser controls (#439): page zoom, appearance override and find on page for one preview session.
// Zoom and appearance are per preview (never the app theme, never another preview): they live in the preview
// store and are re-applied to the page after every load, because a navigation drops the injected styles.
// Find runs in the page's isolated world (`webHost.frame`): it highlights matches with the CSS Custom
// Highlight API where the engine has it and selects the active match where it does not.
import { webHost } from '../native/webview.ts'
import { previewState, setPreview } from './store.ts'

export type PreviewAppearance = 'system' | 'light' | 'dark'
export const APPEARANCES: { id: PreviewAppearance; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
]

/** Why Light and Dark say less on Linux: WPE settings are per display, and every document shares
 *  Koko's one display, so there is no per preview override for `prefers-color-scheme` there.
 *  `color-scheme` still applies. The menu row says so instead of promising a full flip. */
export function appearanceDescription(platform: string, appearance: PreviewAppearance): string | undefined {
  return platform === 'linux' && appearance !== 'system' ? 'Form controls and scrollbars only' : undefined
}

/** Browser zoom steps, percent. 100 is actual size; stepping past either end stays put. */
export const ZOOM_STEPS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500] as const
export const DEFAULT_ZOOM = 100

export function stepZoom(current: number, direction: -1 | 1): number {
  const steps: readonly number[] = ZOOM_STEPS
  if (direction === 1) return steps.find(step => step > current) ?? steps[steps.length - 1]!
  return [...steps].reverse().find(step => step < current) ?? steps[0]!
}

export const zoomLabel = (percent: number) => `${percent}%`

/** What the find bar says: `3 of 12`, `No results`, or nothing before a query. */
export function findCountLabel(query: string, active: number, total: number): string {
  if (!query) return ''
  if (!total) return 'No results'
  return `${active} of ${total}`
}

/** The next active match (1-based), wrapping at both ends; 0 when there are no matches. */
export function wrapMatch(active: number, total: number, direction: -1 | 1): number {
  if (!total) return 0
  return ((active - 1 + direction) % total + total) % total + 1
}

const documentId = (threadId: string) => `preview:${threadId}`

/** Page zoom as the CSS `zoom` property on the root: layout reflows at the new size, as in a browser.
 *  It composes with the wrapper's device-size scaling and never touches the interface zoom. */
export const zoomScript = (percent: number) =>
  `document.documentElement.style.zoom=${percent === DEFAULT_ZOOM ? "''" : JSON.stringify(String(percent / 100))}`

/** Appearance for the previewed page only: `color-scheme` on the root (form controls, scrollbars and
 *  `light-dark()` follow it) plus the native override where the host has one (`webHost.appearance`:
 *  macOS `NSAppearance` and Windows media emulation flip `prefers-color-scheme` too). System clears both. */
export const appearanceScript = (appearance: PreviewAppearance) => `(()=>{const root=document.documentElement;root.style.colorScheme=${appearance === 'system' ? "''" : JSON.stringify(appearance)};let meta=document.querySelector('meta[name="color-scheme"][data-koko]');if(${appearance === 'system'}){meta?.remove()}else{if(!meta){meta=document.createElement('meta');meta.name='color-scheme';meta.dataset.koko='';document.head?.append(meta)}meta.content=${JSON.stringify(appearance)}}})()`

/**
 * The in-page find, installed once per document in the isolated world. Self-contained: it is stringified
 * into the page, so it may not close over anything here. `search`/`step` return `{active, total}` with
 * `active` 1-based (0 for no matches); stepping wraps; `clear` removes every highlight and the style.
 */
export function installPreviewFind() {
  const w = window as unknown as { __kokoFind?: unknown }
  if (w.__kokoFind) return
  let ranges: Range[] = [], active = 0, query = ''
  const highlights = () => (window as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
  const HighlightCtor = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
  function paint() {
    const registry = highlights()
    if (registry && HighlightCtor) {
      if (!document.getElementById('koko-find-style')) {
        const style = document.createElement('style')
        style.id = 'koko-find-style'
        style.textContent = '::highlight(koko-find){background-color:#fde047;color:#000}::highlight(koko-find-active){background-color:#fb923c;color:#000}'
        document.head?.append(style)
      }
      registry.set('koko-find', new HighlightCtor(...ranges))
      const current = ranges[active - 1]
      if (current) registry.set('koko-find-active', new HighlightCtor(current))
      else registry.delete('koko-find-active')
    } else {
      const selection = window.getSelection()
      selection?.removeAllRanges()
      const current = ranges[active - 1]
      if (current) selection?.addRange(current.cloneRange())
    }
  }
  function reveal() {
    const current = ranges[active - 1]
    const element = current?.startContainer.parentElement
    element?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }
  function result() { return { active, total: ranges.length } }
  w.__kokoFind = {
    search(next: string) {
      query = next
      ranges = []
      active = 0
      if (query) {
        const needle = query.toLowerCase()
        const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT, {
          acceptNode(node: Node) {
            const parent = node.parentElement
            if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|TITLE)$/.test(parent.tagName)) return NodeFilter.FILTER_REJECT
            if (parent.checkVisibility && !parent.checkVisibility()) return NodeFilter.FILTER_REJECT
            return NodeFilter.FILTER_ACCEPT
          },
        })
        for (let node = walker.nextNode(); node && ranges.length < 1000; node = walker.nextNode()) {
          const text = (node.textContent ?? '').toLowerCase()
          for (let at = text.indexOf(needle); at >= 0 && ranges.length < 1000; at = text.indexOf(needle, at + needle.length)) {
            const range = document.createRange()
            range.setStart(node, at)
            range.setEnd(node, at + needle.length)
            ranges.push(range)
          }
        }
        active = ranges.length ? 1 : 0
      }
      paint()
      if (active) reveal()
      return result()
    },
    step(direction: number) {
      if (!ranges.length) return result()
      active = ((active - 1 + direction) % ranges.length + ranges.length) % ranges.length + 1
      paint()
      reveal()
      return result()
    },
    clear() {
      query = ''
      ranges = []
      active = 0
      const registry = highlights()
      registry?.delete('koko-find')
      registry?.delete('koko-find-active')
      document.getElementById('koko-find-style')?.remove()
      if (!registry) window.getSelection()?.removeAllRanges()
      return result()
    },
  }
}

const findCall = (call: string) => `(${installPreviewFind.toString()})();window.__kokoFind.${call}`

interface FindResult { active: number; total: number }
const asFindResult = (value: unknown): FindResult | null => {
  if (!value || typeof value !== 'object') return null
  const { active, total } = value as Record<string, unknown>
  return typeof active === 'number' && typeof total === 'number' ? { active, total } : null
}

// One sequence per preview: a slow answer for an older query never overwrites a newer count.
const findSequences = new Map<string, number>()
async function runFind(threadId: string, call: string) {
  const sequence = (findSequences.get(threadId) ?? 0) + 1
  findSequences.set(threadId, sequence)
  try {
    const result = asFindResult(await webHost.frame(documentId(threadId), findCall(call)))
    if (result && findSequences.get(threadId) === sequence && previewState(threadId).findOpen)
      setPreview(threadId, { findActive: result.active, findTotal: result.total })
  } catch { /* the page is still loading; the load handler searches again while the bar is open */ }
}

export function setPreviewZoom(threadId: string, percent: number) {
  setPreview(threadId, { zoom: percent })
  void webHost.frame(documentId(threadId), zoomScript(percent)).catch(() => {})
}

export function setPreviewAppearance(threadId: string, appearance: PreviewAppearance) {
  setPreview(threadId, { appearance })
  webHost.appearance(documentId(threadId), appearance)
  void webHost.frame(documentId(threadId), appearanceScript(appearance)).catch(() => {})
}

/** Re-apply zoom and appearance after a load, and search again while the find bar is open. */
export function applyPreviewControls(threadId: string) {
  const s = previewState(threadId)
  if ((s.zoom ?? DEFAULT_ZOOM) !== DEFAULT_ZOOM)
    void webHost.frame(documentId(threadId), zoomScript(s.zoom!)).catch(() => {})
  if (s.appearance && s.appearance !== 'system') {
    webHost.appearance(documentId(threadId), s.appearance)
    void webHost.frame(documentId(threadId), appearanceScript(s.appearance)).catch(() => {})
  }
  if (s.findOpen && s.findQuery) void runFind(threadId, `search(${JSON.stringify(s.findQuery)})`)
}

export function openPreviewFind(threadId: string) {
  const s = previewState(threadId)
  setPreview(threadId, { findOpen: true, findFocus: (s.findFocus ?? 0) + 1 })
  if (s.findQuery) void runFind(threadId, `search(${JSON.stringify(s.findQuery)})`)
}

/** Closing the bar stops searching: highlights and the count go, the query stays for the next open. */
export function closePreviewFind(threadId: string) {
  findSequences.set(threadId, (findSequences.get(threadId) ?? 0) + 1)
  setPreview(threadId, { findOpen: false, findActive: 0, findTotal: 0 })
  void webHost.frame(documentId(threadId), findCall('clear()')).catch(() => {})
}

export function setPreviewFindQuery(threadId: string, query: string) {
  setPreview(threadId, { findQuery: query })
  void runFind(threadId, `search(${JSON.stringify(query)})`)
}

export function stepPreviewFind(threadId: string, direction: -1 | 1) {
  void runFind(threadId, `step(${direction})`)
}
