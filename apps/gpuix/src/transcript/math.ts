// Math formulas for the transcript (#75). Like Mermaid diagrams (`mermaid.ts`), a display formula is
// typeset in one hidden, never-placed web view and drawn natively as an SVG image: sharp at any
// scale, no bitmap, nothing evaluated in the transcript itself. The typesetter is MathJax's SVG
// output (Apache-2.0), bundled locally as `mathjax-tex-svg.js` (the full TeX package set, so no
// extension is ever fetched): glyphs travel as paths, so no font is fetched either. Same limits as
// diagrams: one job at a time, an 8 KiB TeX cap, a 512 KiB SVG cap, macro expansion bounded by the
// TeX input jax, `\require` and autoloading removed so a formula cannot reach the network or the
// DOM, links and scripts stripped from the SVG before it is written, a 32-entry result cache,
// cancellation, and the renderer is released ~10 s after the last job. A formula that cannot be
// typeset stays readable as its TeX source (`MathBlock.tsx`).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { webHost, type WebEvent } from '../native/webview.ts'

export type FormulaImage = { path: string; width: number; height: number }
const TEX_LIMIT = 8192
const SVG_LIMIT = 512 * 1024
const IDLE_MS = 10_000
const JOB_MS = 15_000
const ID = 'math-renderer'
const dir = path.join(tmpdir(), `koko-gpuix-math-${process.pid}`)

function bundlePath(): string | null {
  const candidates = [
    process.env.KOKO_GPUIX_RESOURCES && path.join(process.env.KOKO_GPUIX_RESOURCES, 'mathjax-tex-svg.js'),
    fileURLToPath(new URL('../../node_modules/mathjax/es5/tex-svg-full.js', import.meta.url)),
  ]
  return candidates.find((file): file is string => !!file && existsSync(file)) ?? null
}
/** The typesetter is a hidden web document: without an embedded web view nothing is drawn and the formula keeps its source. */
export const mathAvailable = () => webHost.available && bundlePath() !== null

/** A concrete color the SVG renderer can use: the theme's resolved text color, or a per-variant stand-in. */
export function formulaColor(text: string, dark: boolean): string {
  return /^#[0-9a-f]{3,8}$/i.test(text) || /^rgba?\([\d\s.,%]+\)$/i.test(text) ? text : dark ? '#ededf0' : '#27272a'
}

// Nothing in the renderer needs the network: the bundle and jobs arrive through evaluateJavaScript,
// which CSP does not gate, and everything else is refused. The MathJax configuration is set before
// the bundle loads: SVG output with a local glyph cache (each formula's SVG stands alone), no menu
// or enrichment, bounded macro expansion, and `\require`/autoload removed so TeX cannot pull in
// code. A parse error throws instead of painting MathJax's error box, so the formula falls back to
// its source.
const WRAPPER = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data:; font-src data:"><body><script>
const send = message => window.webkit.messageHandlers.koko.postMessage(message)
window.addEventListener('error', event => send({ kind: 'math-error', message: String(event.message) }))
window.MathJax = {
  // The full TeX package set minus the ones that reach outside the formula: no \require or
  // autoloading (nothing is fetched), no \href/\style (the html package), no interactive actions,
  // and no noundefined (an unknown macro is an error, so the formula falls back to its source
  // instead of baking red text into the picture).
  tex: { inlineMath: [], displayMath: [], processEscapes: false,
    packages: ['base', 'ams', 'newcommand', 'configmacros', 'amscd', 'bbox', 'boldsymbol', 'braket', 'bussproofs', 'cancel', 'cases', 'centernot', 'color', 'colortbl', 'empheq', 'enclose', 'extpfeil', 'gensymb', 'mathtools', 'mhchem', 'physics', 'textcomp', 'textmacros', 'unicode', 'upgreek', 'verb'],
    maxBuffer: ${TEX_LIMIT}, maxMacros: 256, formatError: (jax, err) => { throw err } },
  svg: { fontCache: 'local', scale: 1, minScale: 0.5 },
  options: { enableMenu: false, enableEnrichment: false, enableExplorer: false, enableAssistiveMml: false, renderActions: { addMenu: [] } },
  startup: { typeset: false },
}
window.kokoBundle = () => send({ kind: 'math-bundle', has: typeof window.MathJax.tex2svg })
/** The formula as a standalone SVG: explicit pixel size from the viewBox (1000 units per em at the job's font size), glyphs in the theme color, and nothing a formula could link or run. Internal glyph references (use elements pointing at fragment ids) stay; links, scripts, styles and event attributes go. */
function sized(svg, fontPx, color) {
  const box = (svg.getAttribute('viewBox') || '').split(/[ ,]+/).map(Number)
  const w = Math.max(1, Math.round((box[2] || 1000) / 1000 * fontPx)), h = Math.max(1, Math.round((box[3] || 1000) / 1000 * fontPx))
  svg.setAttribute('width', w); svg.setAttribute('height', h); svg.removeAttribute('style')
  let text = new XMLSerializer().serializeToString(svg)
  text = text.replace(/<a\\b[^>]*>/g, '').replace(/<\\/a>/g, '').replace(/<script[\\s\\S]*?<\\/script>/g, '').replace(/<style[\\s\\S]*?<\\/style>/g, '')
    .replace(/\\s(?:xlink:href|href)="(?!#)[^"]*"/g, '').replace(/\\son\\w+="[^"]*"/g, '').split('currentColor').join(color)
  return { svg: text, width: w, height: h }
}
window.kokoRender = async job => {
  try {
    await MathJax.startup.promise
    // Compile and typeset directly with explicit metrics: the hidden document has no layout to
    // measure, and the picture must come out at the transcript's text size either way.
    const doc = MathJax.startup.document
    const item = new doc.options.MathItem(job.tex, doc.inputJax[0], true)
    item.setMetrics(job.fontPx, job.fontPx / 2, 100000, 100000, 1)
    item.compile(doc)
    item.typeset(doc)
    const node = item.typesetRoot
    const svg = node && node.querySelector('svg')
    if (!svg || node.querySelector('merror, [data-mjx-error]')) return send({ kind: 'math-result', id: job.id, ok: false })
    const out = sized(svg, job.fontPx, job.color)
    if (out.svg.length > ${SVG_LIMIT}) return send({ kind: 'math-result', id: job.id, ok: false })
    send({ kind: 'math-result', id: job.id, ok: true, ...out })
  } catch (error) { send({ kind: 'math-error', message: String(error && error.stack || error) }); send({ kind: 'math-result', id: job.id, ok: false }) }
  document.body.replaceChildren()
}
send({ kind: 'math-wrapper' })
</script>`

type Job = { id: number; tex: string; color: string; fontPx: number; resolve: (image: FormulaImage | null) => void; signal: AbortSignal; key: string }
let queue: Job[] = []
let active: Job | undefined
let ready = false, created = false, stopListening: (() => void) | undefined
let deadline: ReturnType<typeof setTimeout> | undefined, idle: ReturnType<typeof setTimeout> | undefined
let nextId = 1
const cache = new Map<string, FormulaImage | null>()

function release() {
  clearTimeout(deadline); clearTimeout(idle)
  if (created) { webHost.destroy(ID); created = false; ready = false }
  stopListening?.(); stopListening = undefined
  const failed = active; active = undefined
  failed?.resolve(null)
  for (const job of queue) job.resolve(null)
  queue = []
  for (const image of cache.values()) if (image) rmSync(image.path, { force: true })
  cache.clear()
  rmSync(dir, { recursive: true, force: true })
}
function remember(key: string, image: FormulaImage | null) {
  cache.delete(key); cache.set(key, image)
  while (cache.size > 32) { const [old, value] = cache.entries().next().value!; cache.delete(old); if (value) rmSync(value.path, { force: true }) }
}
function listen() {
  if (stopListening) return
  stopListening = webHost.subscribe((event: WebEvent) => {
    if (event.id !== ID) return
    if (process.env.KOKO_MATH_DEBUG) console.error('[math]', JSON.stringify(event).slice(0, 300))
    if (event.type === 'failed' || event.type === 'terminated') { release(); return }
    const data = event.data as { kind?: string; id?: number; ok?: boolean; svg?: string; width?: number; height?: number } | undefined
    if (event.type !== 'message' || !data) return
    if (data.kind === 'math-wrapper') {
      const bundle = bundlePath()
      if (!bundle) { release(); return }
      webHost.post(ID, readFileSync(bundle, 'utf8'))
      webHost.post(ID, 'window.kokoBundle()')
      ready = true; pump()
      return
    }
    if (data.kind !== 'math-result' || !active || data.id !== active.id) return
    const job = active; active = undefined; clearTimeout(deadline)
    let image: FormulaImage | null = null
    if (data.ok && data.svg) {
      mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${createHash('sha1').update(job.key).digest('hex').slice(0, 16)}.svg`)
      writeFileSync(file, data.svg)
      image = { path: file, width: data.width!, height: data.height! }
    }
    remember(job.key, image)
    job.resolve(job.signal.aborted ? null : image)
    pump()
  })
}
function pump() {
  clearTimeout(idle)
  if (active || !ready) return
  while (queue.length && queue[0]!.signal.aborted) queue.shift()!.resolve(null)
  const job = queue.shift()
  if (!job) { idle = setTimeout(release, IDLE_MS); return }
  active = job
  // Covers import and render failures too: no waiting consumer is left stranded.
  clearTimeout(deadline); deadline = setTimeout(release, JOB_MS)
  webHost.post(ID, `window.kokoRender(${JSON.stringify({ id: job.id, tex: job.tex, color: job.color, fontPx: job.fontPx })})`)
}

/** The formula as an SVG file, or null when it cannot be typeset (invalid or too large TeX, no renderer, cancelled). */
export function renderMath(tex: string, color: string, fontPx: number, signal: AbortSignal): Promise<FormulaImage | null> {
  if (signal.aborted || tex.length > TEX_LIMIT || !mathAvailable()) return Promise.resolve(null)
  const key = `${color}\0${fontPx}\0${tex}`
  if (cache.has(key)) { const hit = cache.get(key)!; cache.delete(key); cache.set(key, hit); return Promise.resolve(hit && existsSync(hit.path) ? hit : null) }
  return new Promise(resolve => {
    queue.push({ id: nextId++, tex, color, fontPx, signal, key, resolve })
    listen()
    if (!created) {
      created = true; webHost.createDocument(ID, WRAPPER)
    } else pump()
  })
}
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Best effort. */ } })
/** Drop cached formulas and the renderer (a hidden window). */
export function releaseMath() { release() }
