// `svg` fences in replies (#338): agent-written SVG is untrusted markup, so a fence is drawn only
// after it has been parsed and rebuilt from a whitelist. Scripts, event handlers, links, foreign
// content, animation, and every external reference are dropped; what survives is plain shapes,
// text, gradients, clips, and internal references, which the native SVG renderers draw inertly.
// Pure text work, shared by the desktop and mobile transcripts.

/** The fence tags that mean SVG artwork. */
export function isSvgLanguage(language?: string): boolean {
  return (language ?? '').trim().split(/\s+/)[0]!.toLowerCase() === 'svg'
}

/** Sources over this many bytes stay source: big enough for real diagrams, small enough to bound parse work. */
export const SVG_SOURCE_LIMIT = 128 * 1024

export interface SvgPicture {
  /** Sanitized SVG markup with an explicit size, ready for an inert renderer. */
  svg: string
  width: number
  height: number
  /** The artwork colors itself from currentColor or prefers-color-scheme, so it follows the app theme. */
  themeFollowing: boolean
  /** Lossy simplifications made while sanitizing, as short phrases ("filters removed"). */
  notes: string[]
}

export type SvgFenceResult =
  | { kind: 'picture'; picture: SvgPicture }
  | { kind: 'source'; reason: 'oversized' | 'empty' | 'invalid' }

// --- parsing -----------------------------------------------------------------------------------

interface SvgNode {
  name: string
  attrs: [string, string][]
  children: (SvgNode | string)[]
}

const MAX_NODES = 4000
const MAX_DEPTH = 64

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

/** Decode the five predefined entities and numeric references; anything else is not well-formed here. */
function decodeEntities(text: string): string | null {
  let out = '', at = 0
  for (;;) {
    const amp = text.indexOf('&', at)
    if (amp < 0) return out + text.slice(at)
    out += text.slice(at, amp)
    const end = text.indexOf(';', amp)
    if (end < 0 || end - amp > 12) return null
    const body = text.slice(amp + 1, end)
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return null
      out += String.fromCodePoint(code)
    } else if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return null
      out += String.fromCodePoint(code)
    } else if (body in ENTITIES) out += ENTITIES[body]
    else return null
    at = end + 1
  }
}

const NAME = /^[A-Za-z_][\w:.-]*/

/** A strict little XML reader: one svg root, no entity declarations, no mismatched tags. Null when malformed. */
function parseSvg(source: string): SvgNode | null {
  let at = 0, nodes = 0
  const skipWs = () => { while (at < source.length && /\s/.test(source[at]!)) at++ }
  const prolog = (): boolean => {
    for (;;) {
      skipWs()
      if (source.startsWith('<?', at)) { const end = source.indexOf('?>', at); if (end < 0) return false; at = end + 2; continue }
      if (source.startsWith('<!--', at)) { const end = source.indexOf('-->', at); if (end < 0) return false; at = end + 3; continue }
      if (source.startsWith('<!DOCTYPE', at)) {
        // A bare doctype is fine; an internal subset declares entities and is refused outright.
        const end = source.indexOf('>', at)
        if (end < 0 || source.slice(at, end).includes('[')) return false
        at = end + 1; continue
      }
      return true
    }
  }
  const element = (depth: number): SvgNode | null => {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES || source[at] !== '<') return null
    at++
    const nameMatch = NAME.exec(source.slice(at))
    if (!nameMatch) return null
    const rawName = nameMatch[0]
    at += rawName.length
    const attrs: [string, string][] = []
    for (;;) {
      skipWs()
      if (source.startsWith('/>', at)) { at += 2; return { name: rawName, attrs, children: [] } }
      if (source[at] === '>') { at++; break }
      const attrMatch = NAME.exec(source.slice(at))
      if (!attrMatch) return null
      at += attrMatch[0].length
      skipWs()
      if (source[at] !== '=') return null
      at++; skipWs()
      const quote = source[at]
      if (quote !== '"' && quote !== "'") return null
      const end = source.indexOf(quote, at + 1)
      if (end < 0) return null
      const value = decodeEntities(source.slice(at + 1, end))
      if (value === null || value.includes('<')) return null
      if (!attrs.some(([name]) => name === attrMatch[0])) attrs.push([attrMatch[0], value])
      at = end + 1
    }
    const children: (SvgNode | string)[] = []
    for (;;) {
      if (at >= source.length) return null
      if (source.startsWith('</', at)) {
        at += 2
        const close = NAME.exec(source.slice(at))
        if (!close || close[0] !== rawName) return null
        at += close[0].length
        skipWs()
        if (source[at] !== '>') return null
        at++
        return { name: rawName, attrs, children }
      }
      if (source.startsWith('<!--', at)) { const end = source.indexOf('-->', at); if (end < 0) return null; at = end + 3; continue }
      if (source.startsWith('<![CDATA[', at)) {
        const end = source.indexOf(']]>', at)
        if (end < 0) return null
        children.push(source.slice(at + 9, end))
        at = end + 3; continue
      }
      if (source.startsWith('<?', at)) { const end = source.indexOf('?>', at); if (end < 0) return null; at = end + 2; continue }
      if (source[at] === '<') { const child = element(depth + 1); if (!child) return null; children.push(child); continue }
      const end = source.indexOf('<', at)
      const text = decodeEntities(source.slice(at, end < 0 ? source.length : end))
      if (text === null) return null
      children.push(text)
      at = end < 0 ? source.length : end
    }
  }
  if (!prolog()) return null
  const root = element(0)
  if (!root || localName(root.name) !== 'svg') return null
  skipWs()
  return at >= source.length ? root : null
}

const localName = (name: string) => name.slice(name.indexOf(':') + 1)
const prefixOf = (name: string) => (name.includes(':') ? name.slice(0, name.indexOf(':')) : '')

// --- sanitizing --------------------------------------------------------------------------------

const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'use', 'image'])
const ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'switch', 'marker', 'clipPath', 'mask', 'pattern',
  'linearGradient', 'radialGradient', 'stop', 'title', 'desc', 'tspan', 'textPath',
  ...SHAPES,
])
/** Elements whose removal changes the picture, with the phrase the note uses. */
const LOSSY_DROPS: Record<string, string> = {
  filter: 'filters removed', foreignObject: 'embedded content removed',
  animate: 'animation removed', animateTransform: 'animation removed', animateMotion: 'animation removed',
  animateColor: 'animation removed', set: 'animation removed',
}

const ATTRS = new Set([
  'id', 'transform', 'opacity', 'display', 'visibility', 'color',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset',
  'clip-rule', 'clip-path', 'mask', 'marker', 'marker-start', 'marker-mid', 'marker-end',
  'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant', 'letter-spacing', 'word-spacing',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'text-decoration',
  'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'points', 'd', 'pathLength',
  'viewBox', 'preserveAspectRatio', 'gradientUnits', 'gradientTransform', 'spreadMethod',
  'offset', 'stop-color', 'stop-opacity', 'markerUnits', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient',
  'patternUnits', 'patternTransform', 'patternContentUnits', 'clipPathUnits', 'maskUnits', 'maskContentUnits', 'mask-type',
  'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust', 'startOffset', 'side', 'method', 'spacing',
  'fx', 'fy', 'fr', 'href',
])
const PAINT_ATTRS = new Set(['fill', 'stroke', 'stop-color', 'color'])
const URL_ATTRS = new Set(['clip-path', 'mask', 'marker', 'marker-start', 'marker-mid', 'marker-end'])
const RASTER_DATA = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i
const FRAGMENT = /^#[^\s'")]+$/

/** A paint value is a plain color, currentColor, none, or an internal url(#id) with an optional fallback color. */
function safePaint(value: string): boolean {
  const v = value.trim()
  if (/^(none|currentColor|transparent)$/i.test(v)) return true
  if (/^#[0-9a-f]{3,8}$/i.test(v)) return true
  if (/^(rgb|rgba|hsl|hsla)\([\d\s.,%/]+\)$/i.test(v)) return true
  if (/^[a-z]+$/i.test(v)) return true
  const url = /^url\(\s*(#[^\s'")]+)\s*\)\s*(.*)$/i.exec(v)
  return !!url && (url[2] === '' || safePaint(url[2]!))
}

function safeAttr(name: string, value: string): boolean {
  if (PAINT_ATTRS.has(name)) return safePaint(value)
  if (URL_ATTRS.has(name)) return value.trim() === 'none' || /^url\(\s*#[^\s'")]+\)$/i.test(value.trim())
  if (name === 'href') return FRAGMENT.test(value.trim())
  // Everything else is inert geometry or text once the markup is re-escaped; only reference forms matter.
  return !/url\s*\(/i.test(value) && !/^\s*(javascript|data|https?|file):/i.test(value)
}

/** Inline style declarations, keeping only whitelisted properties with safe values. */
function styleDecls(style: string): [string, string][] {
  const out: [string, string][] = []
  for (const part of style.split(';')) {
    const colon = part.indexOf(':')
    if (colon < 0) continue
    const prop = part.slice(0, colon).trim().toLowerCase()
    const value = part.slice(colon + 1).trim().replace(/\s*!important\s*$/i, '')
    if (ATTRS.has(prop) && safeAttr(prop, value)) out.push([prop, value])
  }
  return out
}

interface CssRule { selectors: string[][]; decls: [string, string][]; order: number }

/** The simple selectors a style element may use here: `*`, element, .class, #id, descendants, comma lists. */
function parseSelectors(text: string): string[][] | null {
  const out: string[][] = []
  for (const part of text.split(',')) {
    const chain = part.trim().split(/\s+/).filter(Boolean)
    if (!chain.length || chain.some(step => !/^(\*|[a-zA-Z][\w-]*|\.[\w-]+|#[\w-]+)$/.test(step))) return null
    out.push(chain)
  }
  return out
}

/** Rules from a style element for the active scheme; `dropped` counts rules too complex to apply. */
function cssRules(css: string, dark: boolean): { rules: CssRule[]; dropped: number; scheme: boolean } {
  const rules: CssRule[] = []
  let dropped = 0, scheme = false, order = 0
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const read = (text: string, active: boolean) => {
    let at = 0
    while (at < text.length) {
      const open = text.indexOf('{', at)
      if (open < 0) break
      const head = text.slice(at, open).trim()
      let depth = 1, end = open + 1
      while (end < text.length && depth > 0) { if (text[end] === '{') depth++; else if (text[end] === '}') depth--; end++ }
      const inner = text.slice(open + 1, end - 1)
      at = end
      const media = /^@media\s*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i.exec(head)
      if (media) { scheme = true; read(inner, active && (media[1]!.toLowerCase() === 'dark') === dark); continue }
      if (!active) continue
      if (head.startsWith('@')) { dropped++; continue }
      const selectors = parseSelectors(head)
      if (!selectors) { dropped++; continue }
      rules.push({ selectors, decls: styleDecls(inner), order: order++ })
    }
  }
  read(body, true)
  return { rules, dropped, scheme }
}

const specificity = (chain: string[]) => chain.reduce((sum, step) => sum + (step.startsWith('#') ? 100 : step.startsWith('.') ? 10 : step === '*' ? 0 : 1), 0)

function matches(node: SvgNode, chain: string[], ancestors: SvgNode[]): boolean {
  const step = (n: SvgNode, s: string) => {
    if (s === '*') return true
    if (s.startsWith('#')) return n.attrs.some(([name, value]) => name === 'id' && value === s.slice(1))
    if (s.startsWith('.')) return n.attrs.some(([name, value]) => name === 'class' && value.split(/\s+/).includes(s.slice(1)))
    return localName(n.name) === s
  }
  if (!step(node, chain[chain.length - 1]!)) return false
  let ai = ancestors.length - 1
  for (let ci = chain.length - 2; ci >= 0; ci--) {
    let found = false
    while (ai >= 0) { if (step(ancestors[ai]!, chain[ci]!)) { found = true; ai--; break } ai-- }
    if (!found) return false
  }
  return true
}

interface Clean { notes: Set<string>; themeFollowing: boolean; drawable: boolean }

function sanitize(node: SvgNode, rules: CssRule[], ancestors: SvgNode[], clean: Clean, inDefs: boolean): SvgNode | null {
  const name = localName(node.name)
  const prefix = prefixOf(node.name)
  if (prefix && prefix !== 'svg') { clean.notes.add('embedded content removed'); return null }
  if (name === 'a') {
    // Links are dropped; the artwork inside them still draws.
    const children: (SvgNode | string)[] = []
    for (const child of node.children) {
      if (typeof child === 'string') { children.push(child); continue }
      const kept = sanitize(child, rules, [...ancestors, node], clean, inDefs)
      if (kept) children.push(kept)
    }
    return { name: 'g', attrs: [], children }
  }
  if (name === 'switch') {
    const first = node.children.find((child): child is SvgNode => typeof child !== 'string')
    return first ? sanitize(first, rules, ancestors, clean, inDefs) : null
  }
  if (!ELEMENTS.has(name)) {
    const note = LOSSY_DROPS[name]
    if (note) clean.notes.add(note)
    return null
  }
  if (name === 'image') {
    const href = node.attrs.find(([attr]) => localName(attr) === 'href')?.[1]?.trim() ?? ''
    if (!RASTER_DATA.test(href) || href.length > 96 * 1024) { clean.notes.add('external images removed'); return null }
  }
  if (SHAPES.has(name) && !inDefs) clean.drawable = true
  if (name === 'use' && !inDefs) clean.drawable = true
  // Cascade: matching style rules by specificity, then the style attribute, over presentation attributes.
  const applied = new Map<string, { value: string; rank: number }>()
  for (const rule of rules) for (const chain of rule.selectors) {
    if (!matches(node, chain, ancestors)) continue
    const rank = specificity(chain) * 1000 + rule.order
    for (const [prop, value] of rule.decls) if (rank >= (applied.get(prop)?.rank ?? -1)) applied.set(prop, { value, rank })
  }
  const attrs: [string, string][] = []
  const put = (attr: string, value: string) => {
    const at = attrs.findIndex(([name]) => name === attr)
    if (at >= 0) attrs[at] = [attr, value]; else attrs.push([attr, value])
  }
  for (const [raw, value] of node.attrs) {
    const attr = localName(raw)
    if (attr === 'style' || attr === 'class' || attr.startsWith('on') || raw.startsWith('xmlns')) continue
    if (name === 'image' && attr === 'href') { put('href', value.trim()); continue }
    if (!ATTRS.has(attr) || !safeAttr(attr, value)) continue
    put(attr, value)
  }
  for (const [prop, { value }] of applied) put(prop, value)
  const style = node.attrs.find(([attr]) => localName(attr) === 'style')?.[1]
  if (style) for (const [prop, value] of styleDecls(style)) put(prop, value)
  if (node.attrs.some(([attr]) => localName(attr) === 'filter')) clean.notes.add('filters removed')
  if (attrs.some(([, value]) => /currentColor/i.test(value))) clean.themeFollowing = true
  const childDefs = inDefs || name === 'defs' || name === 'clipPath' || name === 'mask' || name === 'pattern' || name === 'marker' || name === 'symbol'
  const children: (SvgNode | string)[] = []
  for (const child of node.children) {
    if (typeof child === 'string') { children.push(child); continue }
    const kept = sanitize(child, rules, [...ancestors, node], clean, childDefs)
    if (kept) children.push(kept)
  }
  return { name, attrs, children }
}

const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escapeAttr = (value: string) => escapeText(value).replace(/"/g, '&quot;')

function serialize(node: SvgNode): string {
  const attrs = node.attrs.map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join('')
  const inner = node.children.map(child => (typeof child === 'string' ? escapeText(child) : serialize(child))).join('')
  return inner ? `<${node.name}${attrs}>${inner}</${node.name}>` : `<${node.name}${attrs}/>`
}

/** A length in user units: plain numbers and px; anything else (%, em) is not a size the picture can claim. */
function lengthOf(value: string | undefined): number | null {
  const match = value ? /^\s*([\d.]+)(px)?\s*$/.exec(value) : null
  const n = match ? Number.parseFloat(match[1]!) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * One svg fence as a drawable picture, or the reason it stays source. `ink` is the theme's text
 * color, used wherever the artwork asks for currentColor; `dark` picks its prefers-color-scheme side.
 */
export function renderSvgFence(source: string, dark: boolean, ink: string): SvgFenceResult {
  if (source.length > SVG_SOURCE_LIMIT) return { kind: 'source', reason: 'oversized' }
  const root = parseSvg(source)
  if (!root) return { kind: 'source', reason: 'invalid' }
  const rules: CssRule[] = []
  const clean: Clean = { notes: new Set(), themeFollowing: false, drawable: false }
  const collectStyles = (node: SvgNode) => {
    for (const child of node.children) {
      if (typeof child === 'string') continue
      if (localName(child.name) === 'style') {
        const css = child.children.filter((c): c is string => typeof c === 'string').join('')
        const parsed = cssRules(css, dark)
        rules.push(...parsed.rules)
        if (parsed.scheme) clean.themeFollowing = true
        if (parsed.dropped > 0) clean.notes.add('some styling simplified')
        if (/currentColor/i.test(css)) clean.themeFollowing = true
      } else collectStyles(child)
    }
  }
  collectStyles(root)
  const picture = sanitize(root, rules, [], clean, false)
  if (!picture || !clean.drawable) return { kind: 'source', reason: 'empty' }
  const attr = (name: string) => picture.attrs.find(([n]) => n === name)?.[1]
  const box = (attr('viewBox') ?? '').split(/[\s,]+/).filter(Boolean).map(Number)
  let width = box.length === 4 && box[2]! > 0 ? box[2]! : lengthOf(attr('width')) ?? 300
  let height = box.length === 4 && box[3]! > 0 ? box[3]! : lengthOf(attr('height')) ?? 150
  const scale = Math.min(1, 4096 / Math.max(width, height))
  width = Math.max(1, Math.round(width * scale)); height = Math.max(1, Math.round(height * scale))
  picture.attrs = picture.attrs.filter(([name]) => name !== 'width' && name !== 'height' && name !== 'color')
  picture.attrs.push(['width', String(width)], ['height', String(height)], ['color', ink])
  return { kind: 'picture', picture: { svg: serialize(picture), width, height, themeFollowing: clean.themeFollowing, notes: [...clean.notes] } }
}
