// Share a message as an image (#341), desktop half: resolve the card's assets with the
// transcript's own renderers (Mermaid and MathJax SVG files, thread images through the
// daemon), build the SVG pages (`shareCard.ts`), and rasterize them in one hidden web
// view's canvas at 2x — the same never-placed renderer pattern as `mermaid.ts`, so the
// picture is drawn by a real text engine and comes back as PNG bytes for the clipboard
// or a file. Without an embedded web view there is no rasterizer and sharing as an
// image says so plainly; Copy keeps working as before.
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { buildShareCard, shareCardNeeds, type ShareAssets, type ShareFigure, type ShareImageAsset, type SharePalette } from '../../../../packages/koko-client/src/shareCard.ts'
import { assetPath, audioReference, imageSource, videoReference } from '../../../../packages/koko-client/src/responseImages.ts'
import { threadClient } from '../state.ts'
import type { Theme } from '../theme.ts'
import { FONT_MONO, FONT_UI } from '../theme.ts'
import { webHost, type WebEvent } from '../native/webview.ts'
import { githubSyntax } from './kit.tsx'
import { imageSize } from './images.tsx'
import { renderMermaid } from './mermaid.ts'
import { formulaColor, renderMath } from './math.ts'
import { threadImageUrl } from './ThreadImage.tsx'

const opaque = (color: string) => /^#[0-9a-f]{3,8}$/i.test(color) || /^rgb\(/.test(color) || /^rgba\([^)]*,\s*1(?:\.0+)?\s*\)$/.test(color)

/** The card palette from the live theme: the transcript's own colors, made opaque for export. */
export function sharePalette(t: Theme): SharePalette {
  const syntax = githubSyntax(t.variant)
  return {
    dark: t.variant === 'dark',
    background: opaque(t.content) ? t.content : t.surface,
    surface: t.codeSurface,
    text: t.text,
    muted: t.textSecondary,
    faint: t.textTertiary,
    accent: t.link,
    border: t.border,
    codeText: t.text,
    syntax: { keyword: syntax.keyword, string: syntax.string, comment: syntax.comment, number: syntax.number },
    fontFamily: FONT_UI === '.SystemUIFont' ? "system-ui, -apple-system, 'Segoe UI', sans-serif" : `'${FONT_UI}', system-ui, sans-serif`,
    monoFamily: `'${FONT_MONO}', ui-monospace, monospace`,
  }
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024

async function figureFrom(file: { path: string; width: number; height: number } | null): Promise<ShareFigure | null> {
  if (!file) return null
  try {
    return { svg: await readFile(file.path, 'utf8'), width: file.width, height: file.height }
  } catch {
    return null
  }
}

async function resolveImage(threadId: string | null, target: string, signal: AbortSignal): Promise<ShareImageAsset | null> {
  if (videoReference(target) || audioReference(target)) return null
  const source = imageSource(target.replace(/^<(.*)>$/, '$1'))
  if (!source) return null
  try {
    let dataUri: string
    if (source.kind === 'inline') {
      dataUri = target
      if (dataUri.length > MAX_IMAGE_BYTES * 1.4) return null
    } else if (source.kind === 'remote') {
      const response = await fetch(source.value, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
      if (!response.ok) return null
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length > MAX_IMAGE_BYTES) return null
      const media = response.headers.get('content-type')?.split(';')[0] ?? ''
      if (!media.startsWith('image/')) return null
      dataUri = `data:${media};base64,${Buffer.from(bytes).toString('base64')}`
    } else {
      if (!threadId) return null
      const owner = threadClient(threadId)
      if (!owner) return null
      const path = source.kind === 'asset' ? assetPath(target) : threadImageUrl(threadId, target, false)
      if (!path) return null
      const response = await owner.fetch(path, { signal })
      if (!response.ok) return null
      const media = response.headers.get('content-type')?.split(';')[0] ?? ''
      if (!media.startsWith('image/')) return null
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length > MAX_IMAGE_BYTES) return null
      dataUri = `data:${media};base64,${Buffer.from(bytes).toString('base64')}`
    }
    const size = imageSize(dataUri)
    if (!size) return null
    return { dataUri, width: size.width, height: size.height }
  } catch {
    return null
  }
}

// --- Rasterizer -------------------------------------------------------------

const ID = 'share-renderer'
const JOB_MS = 30_000
const IDLE_MS = 10_000
const SCALE = 2
// All three native hosts drop JSON over 64 KiB. Leave room for the message envelope.
export const SHARE_CHUNK_SIZE = 60 * 1024

// The card SVG is self-contained (data URIs only), so the canvas is never tainted and
// nothing reaches the network: CSP refuses everything but inline script and data/blob.
const WRAPPER = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:"><body><script>
const send = message => window.webkit.messageHandlers.koko.postMessage(message)
window.kokoRaster = async job => {
  try {
    const blob = new Blob([job.svg], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const img = new Image()
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('The card did not draw.')); img.src = url })
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(job.width * job.scale)
    canvas.height = Math.round(job.height * job.scale)
    const g = canvas.getContext('2d')
    g.fillStyle = job.background
    g.fillRect(0, 0, canvas.width, canvas.height)
    g.drawImage(img, 0, 0, canvas.width, canvas.height)
    URL.revokeObjectURL(url)
    const data = canvas.toDataURL('image/png').split(',')[1]
    const CHUNK = ${SHARE_CHUNK_SIZE}
    const chunks = Math.ceil(data.length / CHUNK)
    for (let i = 0; i < chunks; i++) send({ kind: 'share-chunk', id: job.id, index: i, data: data.slice(i * CHUNK, (i + 1) * CHUNK) })
    send({ kind: 'share-done', id: job.id, chunks })
  } catch (error) { send({ kind: 'share-error', id: job.id }) }
}
send({ kind: 'share-wrapper' })
</script>`

interface RasterJob {
  id: number
  svg: string
  width: number
  height: number
  background: string
  scale: number
  parts: Map<number, string>
  resolve: (png: Uint8Array) => void
  reject: (error: Error) => void
}

let queue: RasterJob[] = []
let active: RasterJob | undefined
let ready = false
let created = false
let stopListening: (() => void) | undefined
let deadline: ReturnType<typeof setTimeout> | undefined
let idle: ReturnType<typeof setTimeout> | undefined
let nextId = 1

/** Join chunked base64 from the renderer page; exported for tests. */
export function assembleChunks(parts: Map<number, string>, count: number): string {
  let out = ''
  for (let i = 0; i < count; i++) {
    const part = parts.get(i)
    if (part === undefined) throw Error('The image came back incomplete.')
    out += part
  }
  return out
}

function release(failure?: Error) {
  clearTimeout(deadline)
  clearTimeout(idle)
  if (created) { webHost.destroy(ID); created = false; ready = false }
  stopListening?.()
  stopListening = undefined
  const error = failure ?? Error('The image renderer stopped.')
  active?.reject(error)
  active = undefined
  for (const job of queue) job.reject(error)
  queue = []
}

function listen() {
  if (stopListening) return
  stopListening = webHost.subscribe((event: WebEvent) => {
    if (event.id !== ID) return
    if (event.type === 'failed' || event.type === 'terminated') { release(); return }
    const data = event.data as { kind?: string; id?: number; index?: number; data?: string; chunks?: number; message?: string } | undefined
    if (event.type !== 'message' || !data) return
    if (data.kind === 'share-wrapper') { ready = true; pump(); return }
    if (!active || data.id !== active.id) return
    if (data.kind === 'share-chunk' && data.index !== undefined && data.data !== undefined) active.parts.set(data.index, data.data)
    else if (data.kind === 'share-done' && data.chunks !== undefined) {
      const job = active
      active = undefined
      clearTimeout(deadline)
      try { job.resolve(new Uint8Array(Buffer.from(assembleChunks(job.parts, data.chunks), 'base64'))) }
      catch (error) { job.reject(error as Error) }
      pump()
    } else if (data.kind === 'share-error') {
      const job = active
      active = undefined
      clearTimeout(deadline)
      job.reject(Error('The image did not render.'))
      pump()
    }
  })
}

function pump() {
  clearTimeout(idle)
  if (active || !ready) return
  const job = queue.shift()
  if (!job) { idle = setTimeout(() => release(), IDLE_MS); return }
  active = job
  clearTimeout(deadline)
  deadline = setTimeout(() => release(Error('The image took too long to render.')), JOB_MS)
  webHost.post(ID, `window.kokoRaster(${JSON.stringify({ id: job.id, svg: job.svg, width: job.width, height: job.height, scale: job.scale, background: job.background })})`)
}

/** Rasterize one SVG page to PNG bytes on `background` (the share card's pages, a diagram copied as an image).
 *  `scale` defaults to 2x; a marked-up image passes its own so the burn lands at full resolution. */
export function rasterizeSvg(svg: string, width: number, height: number, background: string, scale = SCALE): Promise<Uint8Array> {
  if (!webHost.available) return Promise.reject(Error('Sharing as an image needs the embedded web view, which this build does not have. Copy the message instead.'))
  return new Promise((resolve, reject) => {
    queue.push({ id: nextId++, svg, width, height, background, scale, parts: new Map(), resolve, reject })
    listen()
    if (!created) { created = true; webHost.createDocument(ID, WRAPPER) }
    else pump()
  })
}

// --- Rendering --------------------------------------------------------------

export interface ShareImagePage {
  png: Uint8Array
  /** Card size in CSS pixels (the PNG is 2x). */
  width: number
  height: number
}

export interface ShareImageResult {
  pages: ShareImagePage[]
  paginated: boolean
}

const cache = new Map<string, ShareImageResult>()
const CACHE_ENTRIES = 4

/** Render a message to PNG pages. Diagrams and formulas reuse the transcript's renderers. */
export async function renderShareImage(
  markdown: string,
  palette: SharePalette,
  options: { threadId?: string | null; plain?: boolean; signal?: AbortSignal } = {},
): Promise<ShareImageResult> {
  const key = createHash('sha1').update(JSON.stringify([markdown, palette.dark, options.plain ?? false])).digest('hex')
  const hit = cache.get(key)
  if (hit) return hit
  const signal = options.signal ?? new AbortController().signal
  const needs = shareCardNeeds(markdown)
  const assets: ShareAssets = { diagrams: new Map(), formulas: new Map(), images: new Map() }
  await Promise.all([
    ...needs.diagrams.map(async (source) => assets.diagrams!.set(source, await figureFrom(await renderMermaid(source, palette.dark, signal)))),
    ...needs.formulas.map(async (tex) => assets.formulas!.set(tex, await figureFrom(await renderMath(tex, formulaColor(palette.text, palette.dark), 16, signal)))),
    ...needs.images.map(async (target) => assets.images!.set(target, await resolveImage(options.threadId ?? null, target, signal))),
  ])
  const card = buildShareCard(markdown, palette, assets, { plain: options.plain })
  const pages: ShareImagePage[] = []
  for (const page of card.pages) pages.push({ png: await rasterizeSvg(page.svg, page.width, page.height, palette.background), width: page.width, height: page.height })
  const result = { pages, paginated: card.paginated }
  cache.delete(key)
  cache.set(key, result)
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
  return result
}
